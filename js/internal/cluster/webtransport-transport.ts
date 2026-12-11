/**
 * internal:cluster/webtransport-transport - WebTransport implementations of ClusterTransport.
 *
 * Two transports connect a fino cluster over HTTP/3: `WebTransportSeedTransport`
 * hosts the seed endpoint that workers dial, and `WebTransportWorkerTransport`
 * maintains a worker's single session to that seed. Both implement the
 * `ClusterTransport` contract from `internal:cluster/transport`; the seed
 * variant additionally satisfies `ClusterSeedTransport` (`listen()` plus
 * `broadcastExcept()`) so `SeedServer` can route on it. Sessions negotiate the
 * `fino-cluster-v1` WebTransport protocol.
 *
 * Every message travels on its own short-lived reliable bidirectional stream.
 * The first frame on a stream is a `ClusterStreamMetadata` protobuf frame that
 * tags the stream as control-plane or as data for one logical port pair (see
 * `internal:cluster/webtransport-framing`); message frames follow. Each
 * `PORT_MSG` uses a separate stream tagged with the canonical logical port
 * pair, so one noisy realm link does not share stream ordering with the
 * control plane. Sends to a given peer connection are serialized through a
 * per-connection promise queue so writes complete in submission order.
 *
 * `fino:cluster` composes these transports with `SeedServer` and
 * `ClusterClient`; use this module directly only when wiring cluster plumbing
 * by hand.
 *
 * ```ts no_run
 * import { WebTransportSeedTransport, WebTransportWorkerTransport } from 'internal:cluster/webtransport-transport';
 *
 * const seed = new WebTransportSeedTransport('__seed__', {
 *   port: 9999,
 *   tls: { cert: './cert.pem', key: './key.pem' },
 * });
 * await seed.listen();
 * seed.on((from, msg) => console.log(`seed saw ${msg.t} from ${from}`));
 *
 * const worker = new WebTransportWorkerTransport('worker-1');
 * await worker.connect('https://127.0.0.1:9999', { cpu: 0, memory: 0 }, {
 *   tls: { rejectUnauthorized: false },
 * });
 * ```
 *
 * @internal
 */
import { serve } from 'fino:net/http/server';
import { HttpClient } from 'fino:net/http/client';
import type {
  WebTransport,
  WebTransportBidirectionalStream,
  WebTransportHash,
} from 'fino:net/http/webtransport';
import { Response } from 'internal:net/http/wire';
import type { ClusterTransport } from './transport.ts';
import { SerialExecutor } from '../serial-executor.ts';
import { decode, encode, nodeIdFromId, type ClusterMessage } from './protocol.ts';
import { runtimeLogger } from '../runtime-log.ts';
import {
  canonicalPortPair,
  ClusterStreamFrameReader,
  decodeClusterStreamMetadata,
  encodeClusterStreamFrame,
  encodeClusterStreamMetadata,
  type ClusterStreamMetadata,
} from './webtransport-framing.ts';

const clusterLog = runtimeLogger('fino:cluster');
/**
 * Default HTTP/3 path the cluster WebTransport endpoint is served and dialed on.
 *
 * The seed transport mounts its WebTransport handler here unless
 * `WebTransportSeedOptions.path` overrides it, and `normalizeSeedUrl` fills this
 * in for worker seed URLs that carry only an origin (a bare `/` pathname). Using
 * an obscure, namespaced path keeps the cluster endpoint from colliding with an
 * application's own routes when a seed shares its HTTP/3 server.
 *
 * ```ts no_run
 * import { DEFAULT_CLUSTER_PATH } from 'internal:cluster/webtransport-transport';
 *
 * const seedUrl = new URL('https://seed.internal:4433');
 * seedUrl.pathname = DEFAULT_CLUSTER_PATH; // https://seed.internal:4433/__fino_cluster
 * ```
 */
export const DEFAULT_CLUSTER_PATH = '/__fino_cluster';
const CLUSTER_PROTOCOL = 'fino-cluster-v1';
type ServerHandle = {
  ready: Promise<void>;
  port?: number;
  close(): Promise<unknown>;
};
type Handler = (from: string, msg: ClusterMessage) => void;
type LoadInfo = {
  cpu: number;
  memory: number;
};
type StreamWriter = WritableStreamDefaultWriter<Uint8Array>;
/**
 * Configuration for a `WebTransportSeedTransport`'s HTTP/3 listener.
 *
 * These options are forwarded almost verbatim to `serve()` when `listen()` is
 * called. TLS is mandatory because WebTransport runs over HTTP/3, which requires
 * QUIC and therefore a certificate and key — there is no cleartext mode. The
 * `path` narrows which request URL is accepted as a cluster session; requests to
 * any other path are rejected with a plain HTTP response so the same server can
 * still host unrelated routes.
 *
 * ```ts no_run
 * import { WebTransportSeedTransport, type WebTransportSeedOptions } from 'internal:cluster/webtransport-transport';
 *
 * const options: WebTransportSeedOptions = {
 *   port: 4433,
 *   hostname: '0.0.0.0',
 *   tls: { cert: '/etc/cluster/cert.pem', key: '/etc/cluster/key.pem' },
 *   path: '/__fino_cluster',
 *   h3: { quic: { maxIdleTimeout: 30_000 } },
 * };
 * const seed = new WebTransportSeedTransport('__seed__', options);
 * await seed.listen();
 * ```
 */
export interface WebTransportSeedOptions {
  /**
   * TCP/UDP port the HTTP/3 seed listener binds to.
   */
  port: number;
  /**
   * Interface address to bind on; defaults to the `serve()` default when
   * omitted. Set `'0.0.0.0'` to accept workers from other hosts.
   */
  hostname?: string;
  /**
   * PEM certificate and private key paths for the QUIC/TLS listener. Required —
   * WebTransport has no cleartext transport. `listen()` rejects if the material
   * is missing or invalid.
   */
  tls: {
    cert: string;
    key: string;
  };
  /**
   * Request path accepted as a cluster session. Defaults to
   * `DEFAULT_CLUSTER_PATH`; a leading slash is added if absent. Requests to any
   * other path receive a plain HTTP response instead of a WebTransport upgrade.
   */
  path?: string;
  /**
   * HTTP/3 enablement passed to `serve()`. `true` (the default when omitted)
   * turns on HTTP/3 with defaults; the object form additionally passes
   * per-connection QUIC tuning through to the listener.
   */
  h3?:
    | true
    | {
        quic?: Record<string, unknown>;
      };
}
/**
 * Per-connection options for `WebTransportWorkerTransport.connect()`.
 *
 * All fields are optional; the defaults dial the seed with the platform's
 * standard HTTP/3 client trust settings. Supply `tls` to point at a private CA
 * or, for development, to disable certificate verification. For self-signed
 * seeds that publish a certificate fingerprint out of band,
 * `serverCertificateHashes` pins the expected certificate directly, mirroring
 * the browser WebTransport API.
 *
 * ```ts no_run
 * import { WebTransportWorkerTransport, type WebTransportWorkerConnectOptions } from 'internal:cluster/webtransport-transport';
 *
 * const options: WebTransportWorkerConnectOptions = {
 *   tls: { ca: '/etc/cluster/ca.pem' },
 *   quic: { maxIdleTimeout: 30_000 },
 * };
 * const worker = new WebTransportWorkerTransport('worker-1');
 * await worker.connect('https://seed.internal:4433', { cpu: 0, memory: 0 }, options);
 * ```
 */
export interface WebTransportWorkerConnectOptions {
  /**
   * TLS trust configuration for the HTTP/3 client. `ca` supplies a private
   * root; `rejectUnauthorized: false` disables verification for development
   * against self-signed seeds. Omit for the platform default trust store.
   */
  tls?: {
    ca?: string;
    rejectUnauthorized?: boolean;
  };
  /**
   * QUIC transport tuning passed through to the underlying connection, matching
   * the seed's `h3.quic` knobs.
   */
  quic?: Record<string, unknown>;
  /**
   * Expected server certificate fingerprints. When present the connection is
   * accepted only if the seed presents a matching certificate, allowing
   * self-signed seeds to be pinned without a CA. Mirrors the browser
   * WebTransport `serverCertificateHashes` option.
   */
  serverCertificateHashes?: readonly WebTransportHash[];
}
/**
 * Per-connection FIFO for outbound cluster writes.
 *
 * Writes to one WebTransport session run one at a time so frames leave in send
 * order. Each `send()` promise settles with its own write's outcome — a failed
 * write rejects that caller instead of being swallowed — and does not block
 * later writes. Callers that fire and forget are safe: the rejection is marked
 * handled, so an ignored failure never becomes an unhandled rejection.
 * `close()` stops admission and waits for accepted writes to settle.
 *
 * @internal
 */
export class ClusterSendQueue {
  readonly #serial = new SerialExecutor();
  /** Run `write` after every earlier write; resolves or rejects with its outcome. */
  send(write: () => Promise<void>): Promise<void> {
    const result = this.#serial.run(write);
    result.catch(() => {});
    return result;
  }
  /** Stop accepting writes and wait for accepted ones to settle. */
  close(): Promise<void> {
    return this.#serial.close();
  }
}
function normalizePath(path: string | undefined): string {
  if (path === undefined || path === '') return DEFAULT_CLUSTER_PATH;
  return path.startsWith('/') ? path : `/${path}`;
}
function normalizeSeedUrl(seed: string | URL): URL {
  const url = new URL(String(seed));
  if (url.protocol !== 'https:')
    throw new TypeError('WebTransport cluster seeds must use https: URLs');
  if (url.pathname === '/') url.pathname = DEFAULT_CLUSTER_PATH;
  return url;
}
function isPortMessage(msg: ClusterMessage): msg is Extract<ClusterMessage, { t: 'PORT_MSG' }> {
  return msg.t === 'PORT_MSG';
}
const MAX_PORT_LANES = 256;

function isExpectedCloseError(error: unknown): boolean {
  return /connection is closed|stream is closed|transport is closed|session is closed/i.test(
    String(error),
  );
}
function isSessionCloseError(error: unknown): boolean {
  return /connection is closed|transport is closed|session is closed/i.test(String(error));
}
function releaseWriter(writer: StreamWriter): void {
  try {
    writer.releaseLock();
  } catch {}
}
async function finishWriter(writer: StreamWriter): Promise<void> {
  try {
    await writer.close();
  } finally {
    releaseWriter(writer);
  }
}
function concatPair(a: Uint8Array, b: Uint8Array): Uint8Array {
  const out = new Uint8Array(a.byteLength + b.byteLength);
  out.set(a);
  out.set(b, a.byteLength);
  return out;
}

interface PersistentLane {
  readonly key: string;
  readonly queue: ClusterSendQueue;
  writer: StreamWriter | null;
  lastUsed: number;
}

/**
 * Framed WebTransport session shared by both seed and worker cluster
 * transports.
 *
 * Owns one `WebTransport` instance and persistent bidirectional stream lanes
 * (one control lane plus per-port-pair lanes, each with its own FIFO
 * `ClusterSendQueue`), handling length-prefixed stream framing, automatic
 * stream re-open on stream-level write errors, incoming stream loops, and
 * orderly teardown.
 *
 * @internal
 */
export class ClusterSession {
  readonly #wt: WebTransport;
  readonly #role: 'seed' | 'worker';
  readonly #controlLane: PersistentLane;
  readonly #portLanes = new Map<string, PersistentLane>();
  #useSeq = 0;
  #closed = false;

  constructor(wt: WebTransport, role: 'seed' | 'worker') {
    this.#wt = wt;
    this.#role = role;
    this.#controlLane = {
      key: '__control__',
      queue: new ClusterSendQueue(),
      writer: null,
      lastUsed: 0,
    };
    this.#wt.closed
      .finally(() => {
        this.#closed = true;
      })
      .catch(() => {});
  }

  /** Invoke `callback` once the underlying WebTransport session closes. */
  onClosed(callback: () => void): void {
    this.#wt.closed.finally(callback).catch(() => {});
  }

  /**
   * Send one `ClusterMessage` on its persistent lane's serialized write queue.
   *
   * `PORT_MSG` values reuse a persistent stream per canonical port pair and
   * propagate write rejections to the caller; control-plane messages reuse the
   * persistent control lane and log write failures so one bad peer cannot stall
   * the router.
   */
  send(msg: ClusterMessage): Promise<void> {
    if (isPortMessage(msg)) {
      const pair = canonicalPortPair(msg.fromPort, msg.toPort);
      const lane = this.#getPortLane(pair);
      const meta: ClusterStreamMetadata = {
        v: 1,
        kind: 'port',
        pair,
        a: msg.fromPort,
        b: msg.toPort,
      };
      return lane.queue.send(() => this.#writeOnLane(lane, meta, msg));
    }
    return this.#controlLane.queue
      .send(() => this.#writeOnLane(this.#controlLane, { v: 1, kind: 'control' }, msg))
      .catch((err: unknown) => {
        clusterLog.error(`fino:cluster ${this.#role} control write failed: ${err}`, { error: err });
      });
  }

  /**
   * Open the initial persistent bidirectional control stream, send `msg`, and
   * start reading any peer replies on that stream while keeping the outbound
   * half open for subsequent control messages.
   */
  sendInitialControl(
    msg: ClusterMessage,
    onMessage: (metadata: ClusterStreamMetadata, msg: ClusterMessage) => void,
    onError: (err: unknown) => void,
  ): Promise<void> {
    return this.#controlLane.queue.send(async () => {
      if (this.#closed) throw new Error('cluster WebTransport session is closed');
      const stream = await this.#wt.createBidirectionalStream();
      const writer = stream.writable.getWriter();
      const controlMeta: ClusterStreamMetadata = { v: 1, kind: 'control' };
      this.#controlLane.writer = writer;
      this.#controlLane.lastUsed = ++this.#useSeq;
      try {
        await this.#writeMetadata(writer, controlMeta);
        this.readStream(stream, onMessage, onError, writer, controlMeta);
        await this.#writeMessage(writer, msg);
      } catch (error) {
        this.#discardLaneWriter(this.#controlLane);
        throw error;
      }
    });
  }

  /** Read every incoming bidirectional stream until the session closes. */
  async readIncomingStreams(
    onMessage: (metadata: ClusterStreamMetadata, msg: ClusterMessage) => void,
    onStreamError: (err: unknown) => void,
    onLoopError?: () => void,
  ): Promise<void> {
    const reader = this.#wt.incomingBidirectionalStreams.getReader();
    try {
      while (true) {
        const read = await reader.read();
        if (read.done) break;
        if (read.value !== undefined) {
          this.readStream(read.value, onMessage, onStreamError);
        }
      }
    } catch {
      onLoopError?.();
    } finally {
      try {
        reader.releaseLock();
      } catch {}
    }
  }

  /** Read framed metadata + messages from one bidirectional stream. */
  readStream(
    stream: WebTransportBidirectionalStream,
    onMessage: (metadata: ClusterStreamMetadata, msg: ClusterMessage) => void,
    onError: (err: unknown) => void,
    existingWriter?: StreamWriter,
    initialMetadata: ClusterStreamMetadata | null = null,
  ): void {
    void this.#readStreamLoop(stream, onMessage, existingWriter, initialMetadata).catch(onError);
  }

  /** Close the underlying WebTransport immediately and release all held lane writers. */
  closeTransport(): void {
    this.#closed = true;
    this.#releaseLaneWriter(this.#controlLane);
    for (const lane of this.#portLanes.values()) this.#releaseLaneWriter(lane);
    this.#wt.close();
  }

  /** Drain all outbound lane queues after closing the transport. */
  async closeQueue(): Promise<void> {
    const queues = [this.#controlLane.queue];
    for (const lane of this.#portLanes.values()) queues.push(lane.queue);
    await Promise.all(queues.map((q) => q.close()));
  }

  #getPortLane(pair: string): PersistentLane {
    let lane = this.#portLanes.get(pair);
    if (lane !== undefined) {
      lane.lastUsed = ++this.#useSeq;
      return lane;
    }
    if (this.#portLanes.size >= MAX_PORT_LANES) {
      let oldest: PersistentLane | null = null;
      for (const candidate of this.#portLanes.values()) {
        if (oldest === null || candidate.lastUsed < oldest.lastUsed) oldest = candidate;
      }
      if (oldest !== null) {
        this.#portLanes.delete(oldest.key);
        const evicted = oldest;
        void evicted.queue.send(async () => {
          const w = evicted.writer;
          evicted.writer = null;
          if (w !== null) {
            try {
              await finishWriter(w);
            } catch {}
          }
        });
        void evicted.queue.close();
      }
    }
    lane = {
      key: pair,
      queue: new ClusterSendQueue(),
      writer: null,
      lastUsed: ++this.#useSeq,
    };
    this.#portLanes.set(pair, lane);
    return lane;
  }

  #releaseLaneWriter(lane: PersistentLane): void {
    const writer = lane.writer;
    if (writer !== null) {
      lane.writer = null;
      releaseWriter(writer);
    }
  }

  #discardLaneWriter(lane: PersistentLane): void {
    const writer = lane.writer;
    if (writer !== null) {
      lane.writer = null;
      try {
        void writer.abort().catch(() => {});
      } catch {}
      releaseWriter(writer);
    }
  }

  async #writeMetadata(writer: StreamWriter, value: ClusterStreamMetadata): Promise<void> {
    await writer.write(encodeClusterStreamFrame(encodeClusterStreamMetadata(value)));
  }

  async #writeMessage(writer: StreamWriter, msg: ClusterMessage): Promise<void> {
    await writer.write(encodeClusterStreamFrame(encode(msg)));
  }

  async #writeOnLane(
    lane: PersistentLane,
    metadata: ClusterStreamMetadata,
    msg: ClusterMessage,
  ): Promise<void> {
    lane.lastUsed = ++this.#useSeq;
    if (this.#closed) throw new Error('cluster WebTransport session is closed');
    const frame = encodeClusterStreamFrame(encode(msg));
    if (lane.writer !== null) {
      try {
        await lane.writer.write(frame);
        return;
      } catch (error) {
        this.#discardLaneWriter(lane);
        if (this.#closed || isSessionCloseError(error)) throw error;
      }
    }
    const stream = await this.#wt.createBidirectionalStream();
    const writer = stream.writable.getWriter();
    if (this.#closed) {
      releaseWriter(writer);
      throw new Error('cluster WebTransport session is closed');
    }
    const metaFrame = encodeClusterStreamFrame(encodeClusterStreamMetadata(metadata));
    const initialBytes = concatPair(metaFrame, frame);
    try {
      await writer.write(initialBytes);
      lane.writer = writer;
    } catch (error) {
      try {
        void writer.abort().catch(() => {});
      } catch {}
      releaseWriter(writer);
      throw error;
    }
  }

  async #readStreamLoop(
    stream: WebTransportBidirectionalStream,
    onMessage: (metadata: ClusterStreamMetadata, msg: ClusterMessage) => void,
    existingWriter?: StreamWriter,
    initialMetadata: ClusterStreamMetadata | null = null,
  ): Promise<void> {
    const ownsWriter = existingWriter === undefined;
    const writer = existingWriter ?? stream.writable.getWriter();
    const reader = stream.readable.getReader();
    const frames = new ClusterStreamFrameReader();
    let metadata: ClusterStreamMetadata | null = initialMetadata;
    try {
      while (true) {
        const read = await reader.read();
        if (read.done) break;
        const chunk = read.value;
        if (!(chunk instanceof Uint8Array)) continue;
        for (const value of frames.push(chunk)) {
          if (metadata === null) {
            metadata = decodeClusterStreamMetadata(value);
            continue;
          }
          onMessage(metadata, decode(value));
        }
      }
      frames.assertComplete();
    } finally {
      try {
        reader.releaseLock();
      } catch {}
      try {
        if (ownsWriter) await finishWriter(writer);
      } catch (error) {
        if (!isExpectedCloseError(error)) throw error;
      }
    }
  }
}
/**
 * Seed-side cluster transport: the HTTP/3 hub that workers dial into.
 *
 * Implements `ClusterSeedTransport` — the base `ClusterTransport` contract plus
 * `listen()` and `broadcastExcept()` — so `SeedServer` can host the star
 * topology on it. `listen()` stands up an HTTP/3 server that accepts
 * WebTransport sessions on the configured path; each accepted session is tracked
 * by the worker's node ID once the worker sends its `HELLO`. Messages to a
 * specific worker route directly to that worker's connection, and per-connection
 * sends are serialized so writes land in submission order.
 *
 * When a worker's session closes, the transport synthesizes a `PEER_DOWN`
 * message for that node and delivers it to every registered handler, so
 * membership loss is observed through the same channel as any other message.
 *
 * Construct one per seed node, register a handler, then `listen()`; dispose it
 * (or call `close()`) to tear down every session and the HTTP/3 server.
 *
 * ```ts no_run
 * import { WebTransportSeedTransport } from 'internal:cluster/webtransport-transport';
 *
 * const seed = new WebTransportSeedTransport('__seed__', {
 *   port: 4433,
 *   tls: { cert: '/etc/cluster/cert.pem', key: '/etc/cluster/key.pem' },
 * });
 * seed.on((from, msg) => console.log(`${from} -> seed: ${msg.t}`));
 * await seed.listen();
 * // ... later
 * await seed.close();
 * ```
 */
export class WebTransportSeedTransport implements ClusterTransport {
  /**
   * This seed's node identifier, advertised to workers and used as the `from`
   * value for control-plane messages the seed originates.
   */
  readonly nodeId: string;
  readonly #options: WebTransportSeedOptions;
  readonly #path: string;
  #connections = new Map<string, ClusterSession>();
  #handlers: Handler[] = [];
  #server: ServerHandle | null = null;
  #closePromise: Promise<void> | null = null;
  /**
   * Create a seed transport bound to `nodeId` with the given listener options.
   *
   * Nothing is opened until `listen()` is called; the constructor only records
   * configuration and normalizes the session path.
   */
  constructor(nodeId: string, options: WebTransportSeedOptions) {
    this.nodeId = nodeId;
    this.#options = options;
    this.#path = normalizePath(options.path);
  }
  /** The configured port before `listen()`, then the concrete bound port. */
  get port(): number {
    return this.#server?.port ?? this.#options.port;
  }
  /**
   * Start the HTTP/3 server and begin accepting worker WebTransport sessions.
   *
   * The returned promise resolves once the listener is ready. Incoming requests
   * are accepted only when they are WebTransport upgrades on the configured
   * path and negotiate the `fino-cluster-v1` protocol; everything else is
   * answered with a plain HTTP response (404 for other WebTransport paths, 200
   * otherwise). Rejects if the server cannot bind — for example a port already
   * in use or invalid TLS material. Call once per transport.
   *
   * ```ts no_run
   * import { WebTransportSeedTransport } from 'internal:cluster/webtransport-transport';
   *
   * const seed = new WebTransportSeedTransport('__seed__', {
   *   port: 4433,
   *   tls: { cert: './cert.pem', key: './key.pem' },
   * });
   * await seed.listen();
   * ```
   */
  async listen(): Promise<void> {
    this.#server = serve(
      {
        port: this.#options.port,
        hostname: this.#options.hostname,
        tls: this.#options.tls,
        h3: this.#options.h3 ?? true,
      },
      async (incoming) => {
        const url = new URL(incoming.request.url);
        if (incoming.kind !== 'webtransport' || url.pathname !== this.#path) {
          await incoming.reject(
            new Response('fino cluster seed', {
              status: incoming.kind === 'webtransport' ? 404 : 200,
            }),
          );
          return;
        }
        const wt = await incoming.accept({ protocols: [CLUSTER_PROTOCOL] });
        void this.#handleSession(wt).catch((err: unknown) => {
          clusterLog.error(`fino:cluster seed WebTransport session error: ${err}`, { error: err });
        });
      },
    );
    await this.#server.ready;
  }
  /**
   * Send a message to the connected worker identified by `to`.
   *
   * Resolves once the message has been written on a fresh bidirectional stream.
   * `PORT_MSG` values travel on their own stream tagged with the canonical
   * logical port pair; all other messages go on a control-tagged stream. If no
   * worker with that node ID is currently connected the send is dropped
   * silently and resolves immediately — peer loss is reported separately via a
   * synthetic `PEER_DOWN`. A failed `PORT_MSG` write rejects this call
   * without blocking later writes. Control-write failures are logged rather than
   * surfaced to the caller so a single bad connection cannot reject the router's
   * send loop.
   *
   * ```ts no_run
   * await seed.send('worker-1', { t: 'HEARTBEAT', ts: Date.now() });
   * ```
   */
  send(to: string, msg: ClusterMessage): Promise<void> {
    const session = this.#connections.get(to);
    if (session === undefined) return Promise.resolve();
    return session.send(msg);
  }
  /**
   * Send a message to every connected worker.
   *
   * Iterates the current connections and delegates to `send()` for each, so the
   * same per-connection ordering and drop-on-missing semantics apply. Fire and
   * forget: the individual sends run concurrently and their promises are not
   * awaited.
   *
   * ```ts no_run
   * seed.broadcast({ t: 'TERMINATE' });
   * ```
   */
  broadcast(msg: ClusterMessage): void {
    for (const nodeId of this.#connections.keys()) this.send(nodeId, msg);
  }
  /**
   * Broadcast to every connected worker except `exceptNodeId`.
   *
   * Used by the seed router to gossip membership changes without echoing the
   * event back to the node it concerns. An `exceptNodeId` that matches no
   * connected peer makes this equivalent to `broadcast`.
   *
   * ```ts no_run
   * seed.broadcastExcept('worker-a', {
   *   t: 'PEER_UP',
   *   peer: { nodeId: 'worker-a', load: { cpu: 0, memory: 0 } },
   * });
   * ```
   */
  broadcastExcept(exceptNodeId: string, msg: ClusterMessage): void {
    for (const nodeId of this.#connections.keys()) {
      if (nodeId !== exceptNodeId) this.send(nodeId, msg);
    }
  }
  /**
   * Register a handler invoked for every message received from any worker.
   *
   * Handlers are called in registration order. The first argument is the
   * sending worker's node ID (or `'__unknown__'` for a message that arrives
   * before that worker's `HELLO` has identified it), and the second is the
   * decoded `ClusterMessage`. Synthetic `PEER_DOWN` messages for dropped
   * workers are delivered through the same handlers.
   *
   * ```ts no_run
   * seed.on((from, msg) => {
   *   if (msg.t === 'HELLO') console.log(`worker ${from} joined`);
   * });
   * ```
   */
  on(handler: Handler): void {
    this.#handlers.push(handler);
  }
  /**
   * Close every worker session and shut down the HTTP/3 server.
   *
   * All tracked connections are closed and forgotten immediately. The returned
   * promise settles after queued writes and the underlying HTTP/3 server have
   * released their resources. The transport is unusable afterward; construct a
   * new one to listen again.
   *
   * ```ts no_run
   * await seed.close();
   * ```
   */
  close(): Promise<void> {
    if (this.#closePromise !== null) return this.#closePromise;
    const sessions = [...this.#connections.values()];
    for (const session of sessions) session.closeTransport();
    this.#connections.clear();
    const server = this.#server;
    this.#server = null;
    this.#closePromise = (async () => {
      const results = await Promise.allSettled([
        ...sessions.map((session) => session.closeQueue()),
        ...(server === null ? [] : [server.close()]),
      ]);
      const failure = results.find(
        (result): result is PromiseRejectedResult =>
          result.status === 'rejected' && !isExpectedCloseError(result.reason),
      );
      if (failure !== undefined) throw failure.reason;
    })();
    return this.#closePromise;
  }
  /**
   * Async dispose support: awaits `close()` so the transport can be managed
   * with `await using`.
   *
   * ```ts no_run
   * import { WebTransportSeedTransport } from 'internal:cluster/webtransport-transport';
   *
   * {
   *   await using seed = new WebTransportSeedTransport('__seed__', {
   *     port: 4433,
   *     tls: { cert: './cert.pem', key: './key.pem' },
   *   });
   *   await seed.listen();
   * } // seed.close() completes at scope exit
   * ```
   */
  [Symbol.asyncDispose](): Promise<void> {
    return this.close();
  }
  async #handleSession(wt: WebTransport): Promise<void> {
    await wt.ready;
    const session = new ClusterSession(wt, 'seed');
    let peerNodeId: string | null = null;
    session.onClosed(() => {
      if (peerNodeId !== null) this.#emitPeerDown(peerNodeId);
    });
    await session.readIncomingStreams(
      (metadata, msg) => {
        if (metadata.kind === 'control' && msg.t === 'HELLO') {
          peerNodeId = msg.nodeId;
          this.#connections.set(peerNodeId, session);
        }
        const from = peerNodeId ?? (msg.t === 'HELLO' ? msg.nodeId : '__unknown__');
        for (const handler of this.#handlers) handler(from, msg);
      },
      (err) => {
        if (!isExpectedCloseError(err)) {
          clusterLog.error(`fino:cluster seed received malformed WebTransport stream: ${err}`, {
            error: err,
          });
        }
        if (peerNodeId !== null) this.#emitPeerDown(peerNodeId);
      },
    );
  }
  #emitPeerDown(peerNodeId: string): void {
    const session = this.#connections.get(peerNodeId);
    if (session === undefined) return;
    this.#connections.delete(peerNodeId);
    session.closeTransport();
    const synth: ClusterMessage = {
      t: 'PEER_DOWN',
      nodeId: peerNodeId,
    };
    for (const handler of this.#handlers) handler(peerNodeId, synth);
  }
}
/**
 * Worker-side cluster transport: a single WebTransport session to the seed.
 *
 * Implements the base `ClusterTransport` contract. Unlike the seed, a worker has
 * exactly one upstream connection, so `send()` ignores its destination argument
 * and always writes to the seed, and `broadcast()` throws — fanning out is a
 * seed-only capability. After `connect()` opens the session it announces itself
 * with a `HELLO` carrying the worker's node ID and load, then reads inbound
 * streams for the life of the connection.
 *
 * Messages that arrive before any handler is registered are buffered and
 * flushed to the first handler passed to `on()`, so registering a handler right
 * after `connect()` never loses the seed's early `WELCOME`. When the session
 * closes, a synthetic `PEER_DOWN` for the seed is delivered to all handlers.
 *
 * ```ts no_run
 * import { WebTransportWorkerTransport } from 'internal:cluster/webtransport-transport';
 *
 * const worker = new WebTransportWorkerTransport('worker-1');
 * worker.on((from, msg) => console.log(`${from} -> worker: ${msg.t}`));
 * await worker.connect('https://seed.internal:4433', { cpu: 0, memory: 0 });
 * await worker.send('__seed__', { t: 'HEARTBEAT', ts: Date.now() });
 * ```
 */
export class WebTransportWorkerTransport implements ClusterTransport {
  /**
   * This worker's node identifier, sent to the seed in the `HELLO` frame and
   * used to tag outbound port messages.
   */
  readonly nodeId: string;
  #session: ClusterSession | null = null;
  #handlers: Handler[] = [];
  #pending: Array<{
    from: string;
    msg: ClusterMessage;
  }> = [];
  #client: HttpClient | null = null;
  #closePromise: Promise<void> | null = null;
  #seedNodeId = '__seed__';
  /**
   * Create a worker transport bound to `nodeId`. No connection is opened until
   * `connect()` is called.
   */
  constructor(nodeId: string) {
    this.nodeId = nodeId;
  }
  /**
   * Dial the seed, open the session, and announce this worker with a `HELLO`.
   *
   * `seed` may be an origin (`https://host:port`) or a full URL; a bare `/`
   * pathname is replaced with `DEFAULT_CLUSTER_PATH`. The scheme must be
   * `https:` — a non-https seed URL throws a `TypeError`. Resolves once the
   * session is established and the `HELLO` (carrying `load`) has been sent;
   * after that, inbound streams from the seed drive the registered handlers.
   * Rejects if the HTTP/3 connection or WebTransport handshake fails.
   *
   * ```ts no_run
   * const worker = new WebTransportWorkerTransport('worker-1');
   * await worker.connect('https://seed.internal:4433', { cpu: 0.2, memory: 0.5 }, {
   *   tls: { ca: '/etc/cluster/ca.pem' },
   * });
   * ```
   */
  async connect(
    seed: string | URL,
    load: LoadInfo = {
      cpu: 0,
      memory: 0,
    },
    options: WebTransportWorkerConnectOptions = {},
  ): Promise<void> {
    const url = normalizeSeedUrl(seed);
    const client = new HttpClient({
      baseUrl: url.origin,
      protocols: ['h3'],
      tls: options.tls,
    });
    this.#client = client;
    try {
      const wt = await client.webtransport(url.pathname + url.search, {
        protocols: [CLUSTER_PROTOCOL],
        serverCertificateHashes: options.serverCertificateHashes,
        quic: options.quic as any,
      });
      await wt.ready;
      const session = new ClusterSession(wt, 'worker');
      this.#session = session;
      session.onClosed(() => this.#emitSeedDown());
      void session.readIncomingStreams(
        (metadata, msg) => this.#onInboundMessage(metadata, msg),
        (err) => this.#onStreamError(err),
        () => this.#emitSeedDown(),
      );
      await session.sendInitialControl(
        { t: 'HELLO', nodeId: this.nodeId, load },
        (metadata, msg) => this.#onInboundMessage(metadata, msg),
        (err) => this.#onStreamError(err),
      );
    } catch (error) {
      await this.close();
      throw error;
    }
  }
  /**
   * Send a message to the seed. The `_to` argument is ignored.
   *
   * A worker has a single upstream connection, so every send goes to the seed
   * regardless of the destination passed. `PORT_MSG` values travel on their own
   * port-tagged stream; other messages go on a control stream. Sends are
   * serialized through a per-transport queue so writes complete in order. If the
   * session is not connected the send is dropped and resolves immediately.
   * Control-write failures are logged rather than surfaced to the caller; a
   * failed `PORT_MSG` write rejects this call (and only this call).
   *
   * ```ts no_run
   * await worker.send('__seed__', { t: 'HEARTBEAT', ts: Date.now() });
   * ```
   */
  send(_to: string, msg: ClusterMessage): Promise<void> {
    const session = this.#session;
    if (session === null) return Promise.resolve();
    return session.send(msg);
  }
  /**
   * Always throws: broadcasting is a seed-only capability.
   *
   * A worker has a single upstream connection and no peers to fan out to.
   * `send()` to the seed is the only outbound path.
   *
   * ```ts no_run
   * const worker = new WebTransportWorkerTransport('worker-1');
   * try {
   *   worker.broadcast({ t: 'TERMINATE' });
   * } catch (err) {
   *   // Error: fino:cluster — broadcast is seed-only
   * }
   * ```
   */
  broadcast(_msg: ClusterMessage): void {
    throw new Error('fino:cluster — broadcast is seed-only');
  }
  /**
   * Register a handler for messages received from the seed.
   *
   * Handlers are called in registration order. Messages that arrived before any
   * handler was registered are buffered and flushed to the first handler this
   * method receives, so a handler added immediately after `connect()` still
   * sees the seed's initial `WELCOME`. The `from` value is the originating node
   * ID for port messages and the seed's node ID for control-plane messages.
   *
   * ```ts no_run
   * worker.on((from, msg) => {
   *   if (msg.t === 'WELCOME') console.log(`joined cluster via ${from}`);
   * });
   * ```
   */
  on(handler: Handler): void {
    this.#handlers.push(handler);
    if (this.#pending.length > 0) {
      const pending = this.#pending.splice(0);
      for (const { from, msg } of pending) handler(from, msg);
    }
  }
  /**
   * Close the session to the seed and release the transport's resources.
   *
   * Releases the control writer and closes the WebTransport session
   * immediately. The returned promise settles after the owning HTTP client has
   * closed its HTTP/3 session and QUIC endpoint. The transport is unusable
   * afterward; construct and `connect()` a new one to rejoin.
   *
   * ```ts no_run
   * await worker.close();
   * ```
   */
  close(): Promise<void> {
    if (this.#closePromise !== null) return this.#closePromise;
    const session = this.#session;
    this.#session = null;
    session?.closeTransport();
    const client = this.#client;
    this.#client = null;
    this.#closePromise = (async () => {
      const results = await Promise.allSettled([
        ...(session === null ? [] : [session.closeQueue()]),
        ...(client === null ? [] : [client.close()]),
      ]);
      const failure = results.find(
        (result): result is PromiseRejectedResult => result.status === 'rejected',
      );
      if (failure !== undefined && !isExpectedCloseError(failure.reason)) throw failure.reason;
    })();
    return this.#closePromise;
  }
  /**
   * Async dispose support: awaits `close()` so the transport can be managed
   * with `await using`.
   *
   * ```ts no_run
   * import { WebTransportWorkerTransport } from 'internal:cluster/webtransport-transport';
   *
   * {
   *   await using worker = new WebTransportWorkerTransport('worker-1');
   *   await worker.connect('https://seed.internal:4433', { cpu: 0, memory: 0 });
   * } // worker.close() completes at scope exit
   * ```
   */
  [Symbol.asyncDispose](): Promise<void> {
    return this.close();
  }
  #onInboundMessage(metadata: ClusterStreamMetadata, msg: ClusterMessage): void {
    if (msg.t === 'WELCOME') this.#seedNodeId = msg.nodeId;
    const from =
      metadata.kind === 'port' && isPortMessage(msg)
        ? nodeIdFromId(msg.fromPort)
        : this.#seedNodeId;
    if (this.#handlers.length === 0) {
      this.#pending.push({ from, msg });
    } else {
      for (const handler of this.#handlers) handler(from, msg);
    }
  }
  #onStreamError(err: unknown): void {
    if (!isExpectedCloseError(err)) {
      clusterLog.error(`fino:cluster worker received malformed WebTransport stream: ${err}`, {
        error: err,
      });
    }
  }
  #emitSeedDown(): void {
    const synth: ClusterMessage = {
      t: 'PEER_DOWN',
      nodeId: this.#seedNodeId,
    };
    for (const handler of this.#handlers) handler(this.#seedNodeId, synth);
  }
}
