/**
 * internal:cluster/client - worker node cluster client.
 *
 * A `ClusterClient` is the worker-side half of the cluster protocol. It sits
 * on top of a `ClusterTransport` — the transport owns the connection and the
 * HELLO handshake — and:
 *
 * - Tracks peer membership from the seed's WELCOME / PEER_UP / PEER_DOWN
 *   messages.
 * - Accepts SPAWN messages and creates reactor-pooled Realm isolates for them.
 * - Bridges each spawned realm's scheduled port <-> cluster PORT_MSG transport
 *   (the relay pattern - the relay is transparent to all message content,
 *   so __rpc_req / __rpc_res travel as opaque PORT_MSG payloads).
 * - Sends HEARTBEAT to the seed every 2.5 s.
 * - Exposes spawnRemote() so the cluster public API can spawn realms onto
 *   remote nodes by sending SPAWN through the seed.
 * - Exposes registerPort() so ClusterPort instances can receive PORT_MSG.
 *
 * `ClusterPort` is the parent-side handle for a remotely spawned realm: a
 * `RealmPort` whose messages travel as PORT_MSG cluster frames
 * instead of an in-process channel. Ports register themselves with the
 * client on construction, queue outbound messages until SPAWN_ACK assigns
 * the child port ID, and preserve transferred ArrayBuffers end-to-end as raw
 * protobuf byte fields.
 *
 * ## Example
 *
 * ```ts no_run
 * import { ClusterClient, ClusterPort } from 'internal:cluster/client';
 *
 * const transport = {
 *   nodeId: 'worker-a',
 *   send(to, msg) { void to; void msg; },
 *   broadcast(msg) { void msg; },
 *   on(handler) { void handler; },
 *   close() {},
 * };
 *
 * const client = new ClusterClient(transport, 'worker-a');
 * client.start();
 *
 * // Spawn a realm on another node and talk to it through a port.
 * const port = new ClusterPort('worker-a/p-1', client);
 * const childPortId = await client.spawnRemote(port.portId, {
 *   entry: '/app/child.ts',
 *   root: '/app',
 *   rules: [],
 * });
 * port._setChildPortId(childPortId);
 * port.postMessage({ hello: 'child' });
 * ```
 *
 * @internal
 */
import type { ClusterTransport } from './transport.ts';
import {
  type ClusterMessage,
  type SerializedSpawnConfig,
  type PeerInfo,
  encode,
  decode,
  nodeIdFromId,
} from './protocol.ts';
import { serialize, deserialize } from 'internal:serializer';
import { authorizeRealm, releaseRealmGrant } from 'internal:realm-native';
import { ReorderBuffer } from '../reorder-buffer.ts';
import {
  decodeEnvelope,
  encodeEnvelope,
  EnvelopeKind,
  messageEnvelope,
} from 'internal:realm/envelope';
import { PayloadFormat } from './protocol.ts';

/**
 * V8 structured-clone wire version produced by this build.
 *
 * The serializer stamps its format version into every payload it produces, so
 * one probe gives the value to compare incoming frames against. Computed on
 * first use rather than at module load: this module is imported during realm
 * bootstrap, and reaching into the serializer while the module graph is still
 * being evaluated is a side effect worth not having.
 */
let _localPayloadVersion: number | undefined;
function localPayloadVersion(): number {
  if (_localPayloadVersion === undefined) {
    const probe = (serialize as (value: unknown) => Uint8Array[])(null)[0]!;
    _localPayloadVersion = probe.length >= 2 && probe[0] === 0xff ? probe[1]! : -1;
  }
  return _localPayloadVersion;
}

/**
 * Wire version stamped into a structured-clone payload, or `null` when the
 * bytes do not carry one.
 */
function payloadVersion(part: Uint8Array | undefined): number | null {
  if (part === undefined || part.length < 2 || part[0] !== 0xff) return null;
  return part[1]!;
}

/**
 * Reject a frame this node cannot decode.
 *
 * The cluster frame is protobuf and version-tolerant, but the realm payload it
 * carries is V8's structured-clone format, which is tied to the V8 build that
 * produced it. Without this check a peer built against a different V8 hands
 * over bytes that deserialize into corruption rather than failing cleanly.
 */
function assertDecodablePayload(message: {
  payload: Uint8Array[];
  payloadFormat?: number;
  fromPort: string;
}): void {
  const format = message.payloadFormat ?? PayloadFormat.Unspecified;
  if (format !== PayloadFormat.Unspecified && format !== PayloadFormat.V8StructuredClone) {
    throw new Error(
      `fino:cluster — port payload from ${message.fromPort} uses unsupported encoding ${format}`,
    );
  }
  // payload[0] is the envelope header, which is our own fixed layout; the realm
  // payload is the part after it.
  const version = payloadVersion(message.payload[1]);
  const local = localPayloadVersion();
  if (version !== null && local !== -1 && version !== local) {
    throw new Error(
      `fino:cluster — port payload from ${message.fromPort} was serialized by structured-clone ` +
        `version ${version}, but this node reads version ${local}`,
    );
  }
}
import {
  closeScheduledRealm,
  createScheduledRealm,
  registerReactorWake,
  scheduledRealmRecv,
  scheduledRealmSend,
  takeScheduledRealmStatus,
} from 'internal:scheduler-native';
import { ReadinessWithdrawnError, readable, removeRead } from 'internal:runtime/loop';
import { RealmPort, type RealmLink } from 'internal:realm/transport-port';
import { env } from 'internal:process';
import { runtimeTopic, runtimeTracingTopic, sanitizeTraceCarrier } from 'internal:diagnostics';
import type { TraceCarriers } from 'fino:context/topic';
import { runtimeLogger } from 'internal:runtime-log';

const clusterLog = runtimeLogger('fino:cluster');

/** Message shared by the `cluster.spawn` phases (requesting node). */
interface ClusterSpawnMessage extends TraceCarriers {
  nodeId: string;
  spawnReqId: string;
  entry: string;
  childPortId?: string;
}
/** Message shared by the `cluster.accept` phases (node hosting the realm). */
interface ClusterAcceptMessage extends TraceCarriers {
  nodeId: string;
  spawnReqId: string;
  entry: string;
  childPortId?: string;
}
/** Message published on cluster membership and realm-exit events. */
interface ClusterEventMessage {
  nodeId: string;
  peerId?: string;
  realmId?: string;
  error?: string;
}
const _spawnOp = runtimeTracingTopic<ClusterSpawnMessage>('cluster', 'spawn');
const _acceptOp = runtimeTracingTopic<ClusterAcceptMessage>('cluster', 'accept');
const _peerUpTopic = runtimeTopic<ClusterEventMessage>('cluster', 'peer', 'up');
const _peerDownTopic = runtimeTopic<ClusterEventMessage>('cluster', 'peer', 'down');
const _realmExitTopic = runtimeTopic<ClusterEventMessage>('cluster', 'realm', 'exit');
const HEARTBEAT_MS = 2500;
function heartbeatIntervalMs(): number {
  const configured = Number(env.FINO_CLUSTER_HEARTBEAT_INTERVAL_MS);
  return Number.isFinite(configured) && configured > 0 ? configured : HEARTBEAT_MS;
}
// ---------------------------------------------------------------------------
// Local relay - bridges a scheduled Realm port to cluster PORT_MSG
// ---------------------------------------------------------------------------
interface RealmRelay {
  childPortId: string;
  parentPortId: string;
  realmHandle: number;
  wakeReadFd: number;
  completionFd: number;
  closed: boolean;
  finalized: boolean;
  cancel?: () => void;
  pendingSends: Promise<void>[];
  lastPortSeq: number;
  lastCallError?: string;
}
type PortMessage = Extract<ClusterMessage, { t: 'PORT_MSG' }>;
type RealmExitMessage = Extract<ClusterMessage, { t: 'REALM_EXIT' }>;
// ---------------------------------------------------------------------------
// ClusterClient
// ---------------------------------------------------------------------------
/**
 * Worker-side cluster coordinator.
 *
 * `ClusterClient` tracks peer membership, sends heartbeats, forwards local
 * `ClusterPort` messages, and starts reactor-pooled child realms when the seed
 * routes a `SPAWN` message to this node.
 *
 * ```ts no_run
 * import { ClusterClient } from 'internal:cluster/client';
 * import { WebTransportWorkerTransport } from 'internal:cluster/webtransport-transport';
 * const transport = new WebTransportWorkerTransport('worker-1');
 * const client = new ClusterClient(transport, 'worker-1');
 * client.start();
 * ```
 *
 * @internal
 */
export class ClusterClient {
  /**
   * Local node ID used to generate spawn request and port IDs.
   *
   * The value should match `transport.nodeId`. The client does not validate or
   * normalize it, so callers must pass a bare cluster node ID.
   *
   * ```ts no_run
   * import { ClusterClient } from 'internal:cluster/client';
   * const client = new ClusterClient({ nodeId: 'n', send() {}, broadcast() {}, on() {}, close() {} }, 'n');
   * client.nodeId;
   * ```
   */
  readonly nodeId: string;
  /**
   * Transport used to reach the seed and peers. The client assumes it is
   * already connected where the implementation requires it, and closes it in
   * `stop()`.
   *
   * @internal
   */
  #transport: ClusterTransport;
  /**
   * Peer membership keyed by node ID, populated from the seed's WELCOME
   * message and kept current by PEER_UP / PEER_DOWN.
   *
   * @internal
   */
  #peers = new Map<string, PeerInfo>();
  /**
   * Active child-realm relays keyed by childPortId. Each relay bridges a
   * locally scheduled Realm port to cluster PORT_MSG traffic; entries are
   * removed when the realm exits or `stop()` runs.
   *
   * @internal
   */
  #relays = new Map<string, RealmRelay>();
  /**
   * Parent-side `ClusterPort` instances keyed by portId, consulted first when
   * routing an inbound PORT_MSG.
   *
   * @internal
   */
  #portHandlers = new Map<string, ClusterPort>();
  /**
   * One-shot realm-exit callbacks keyed by childPortId, registered through
   * `onRealmExit()` and consumed on REALM_EXIT, TERMINATE, PEER_DOWN, or
   * `stop()`.
   *
   * @internal
   */
  #exitHandlers = new Map<string, (error?: string) => void>();
  /**
   * Exit results (error string or undefined for clean exit) for realms that
   * exited before any `onRealmExit()` handler was registered, replayed once a
   * handler arrives.
   */
  #exitedRealms = new Map<string, string | undefined>();
  /** Inbound frames buffered until each source port's next sequence arrives. */
  #inboundPortSequences = new Map<string, ReorderBuffer<PortMessage>>();
  /** Exit frames waiting for every preceding port message to be delivered. */
  #pendingRealmExits = new Map<string, RealmExitMessage>();
  /** Next sequence number for each local source port. */
  #outboundPortSequences = new Map<string, number>();
  /**
   * In-flight `spawnRemote()` requests keyed by spawnReqId, settled by the
   * matching SPAWN_ACK or rejected en masse by `stop()`.
   *
   * @internal
   */
  #pendingSpawns = new Map<
    string,
    {
      resolve: (childPortId: string) => void;
      reject: (err: Error) => void;
    }
  >();
  /**
   * Monotonic counter used to mint node-unique spawn-request IDs and child
   * port IDs.
   *
   * @internal
   */
  #localHandle = 0;
  /**
   * Interval handle for the 2.5 s HEARTBEAT to the seed; null before `start()`
   * and after `stop()`.
   *
   * @internal
   */
  #heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  /** The single stop, shared by repeated stop() and disposal calls. */
  #stopped: Promise<void> | null = null;
  /**
   * Create a worker-side cluster client.
   *
   * Construction only stores references and initializes maps. Call `start()` to
   * register transport handlers and heartbeat timers; call `stop()` to release
   * relays and reject pending work.
   *
   * ```ts no_run
   * import { ClusterClient } from 'internal:cluster/client';
   * const transport = { nodeId: 'worker-1', send() {}, broadcast() {}, on() {}, close() {} };
   * const client = new ClusterClient(transport, 'worker-1');
   * ```
   */
  constructor(transport: ClusterTransport, nodeId: string) {
    this.nodeId = nodeId;
    this.#transport = transport;
  }
  /**
   * Snapshot of peers currently known to this client.
   *
   * The returned array is copied from the internal map, so mutating it does not
   * affect membership state. Before a `WELCOME` message arrives the array is
   * empty.
   *
   * ```ts no_run
   * import { ClusterClient } from 'internal:cluster/client';
   * const client = new ClusterClient({ nodeId: 'n', send() {}, broadcast() {}, on() {}, close() {} }, 'n');
   * client.peers.length;
   * ```
   */
  get peers(): PeerInfo[] {
    return [...this.#peers.values()];
  }
  /**
   * Register a parent-side port for inbound `PORT_MSG` delivery.
   *
   * Later registrations for the same `portId` replace earlier entries. The
   * client does not validate the ID; malformed IDs may fail when the seed or
   * transport attempts to route a message.
   *
   * ```ts no_run
   * import { ClusterClient, ClusterPort } from 'internal:cluster/client';
   * const client = new ClusterClient({ nodeId: 'n', send() {}, broadcast() {}, on() {}, close() {} }, 'n');
   * const port = new ClusterPort('n/p-1', client);
   * client.registerPort('n/p-1', port);
   * ```
   */
  registerPort(portId: string, port: ClusterPort): void {
    this.#portHandlers.set(portId, port);
  }
  /**
   * Remove a parent-side port registration.
   *
   * Unknown IDs are ignored. This is called automatically by `ClusterPort` when
   * it closes so subsequent `PORT_MSG` deliveries for the ID are dropped.
   *
   * ```ts no_run
   * import { ClusterClient } from 'internal:cluster/client';
   * const client = new ClusterClient({ nodeId: 'n', send() {}, broadcast() {}, on() {}, close() {} }, 'n');
   * client.unregisterPort('n/p-1');
   * ```
   */
  unregisterPort(portId: string): void {
    this.#portHandlers.delete(portId);
    this.#outboundPortSequences.delete(portId);
  }
  /**
   * Register a one-shot callback for when the realm identified by childPortId exits.
   * Used by Realm.run() and Realm.call() to await remote realm completion.
   *
   * A later handler for the same `childPortId` replaces the previous one. The
   * handler receives an optional error string from the remote realm; missing
   * error means normal completion. If the realm already exited before the
   * handler was registered, the buffered exit result is replayed and the
   * handler fires asynchronously on the microtask queue.
   *
   * ```ts no_run
   * import { ClusterClient } from 'internal:cluster/client';
   * const client = new ClusterClient({ nodeId: 'n', send() {}, broadcast() {}, on() {}, close() {} }, 'n');
   * client.onRealmExit('remote/p-2', (error) => { void error; });
   * ```
   */
  onRealmExit(childPortId: string, handler: (error?: string) => void): void {
    if (this.#exitedRealms.has(childPortId)) {
      const error = this.#exitedRealms.get(childPortId);
      this.#exitedRealms.delete(childPortId);
      Promise.resolve().then(() => handler(error));
      return;
    }
    this.#exitHandlers.set(childPortId, handler);
  }
  /**
   * Send serialized port payload parts to a remote port.
   *
   * Payload parts remain binary protobuf `bytes` fields so ArrayBuffer transfer
   * stores survive the cluster hop without base64 expansion.
   *
   * ```ts no_run
   * import { ClusterClient } from 'internal:cluster/client';
   * const client = new ClusterClient({ nodeId: 'n', send() {}, broadcast() {}, on() {}, close() {} }, 'n');
   * client.sendPortMsg('n/p-1', 'remote/p-2', [new Uint8Array([1, 2])]);
   * ```
   *
   * @internal
   */
  sendPortMsg(fromPort: string, toPort: string, parts: Uint8Array[]): void {
    const targetNodeId = nodeIdFromId(toPort);
    const seq = (this.#outboundPortSequences.get(fromPort) ?? 0) + 1;
    this.#outboundPortSequences.set(fromPort, seq);
    this.#transport.send(targetNodeId, {
      t: 'PORT_MSG',
      fromPort,
      toPort,
      payload: parts,
      seq,
      payloadFormat: PayloadFormat.V8StructuredClone,
    });
  }
  /**
   * Spawn a realm on a remote node by sending SPAWN through the seed.
   * Returns the assigned childPortId on success.
   *
   * The returned promise rejects if the seed reports failure, if `stop()` closes
   * the client while the spawn is pending, or if the target fails to create the
   * child realm. No timeout is applied by this layer.
   *
   * ```ts no_run
   * import { ClusterClient } from 'internal:cluster/client';
   * const client = new ClusterClient({ nodeId: 'n', send() {}, broadcast() {}, on() {}, close() {} }, 'n');
   * await client.spawnRemote('n/p-parent', { entry: 'main.ts', root: '.', rules: [] });
   * ```
   */
  spawnRemote(parentPortId: string, config: SerializedSpawnConfig): Promise<string> {
    const spawnReqId = `${this.nodeId}-${this.#localHandle++}`;
    const send = (message: ClusterSpawnMessage | null) =>
      new Promise<string>((resolve, reject) => {
        this.#pendingSpawns.set(spawnReqId, {
          resolve,
          reject,
        });
        const trace = message?.carrier;
        this.#transport.send('__seed__', {
          t: 'SPAWN',
          spawnReqId,
          parentPortId,
          config,
          ...(trace !== undefined && Object.keys(trace).length > 0 ? { trace } : {}),
        });
      });
    if (!_spawnOp.hasSubscribers) return send(null);
    // The spawn span's context rides on SPAWN so the hosting node's accept
    // span (and the realm's work) joins this trace.
    const message: ClusterSpawnMessage = {
      nodeId: this.nodeId,
      spawnReqId,
      entry: config.entry,
      carrier: {},
    };
    return _spawnOp.trace(message, async () => {
      message.childPortId = await send(message);
      return message.childPortId;
    });
  }
  /**
   * Register the transport message handler and start periodic heartbeats.
   *
   * Heartbeats are sent to `__seed__` every 2500 ms by default. The
   * `FINO_CLUSTER_HEARTBEAT_INTERVAL_MS` override also controls this sender so
   * short seed timeouts cannot expire otherwise healthy clients. Calling
   * `start()` more than once adds another handler and timer.
   *
   * ```ts no_run
   * import { ClusterClient } from 'internal:cluster/client';
   * const client = new ClusterClient({ nodeId: 'n', send() {}, broadcast() {}, on() {}, close() {} }, 'n');
   * client.start();
   * ```
   */
  start(): void {
    this.#transport.on((from, msg) => this.#handle(from, msg));
    this.#heartbeatTimer = setInterval(() => {
      this.#transport.send('__seed__', {
        t: 'HEARTBEAT',
        ts: Date.now(),
      });
    }, heartbeatIntervalMs());
  }
  /**
   * Stop heartbeats, close relays, reject pending spawns, and close transport.
   *
   * Realm-exit waiters are invoked with an error message so `Realm.run()` and
   * `Realm.call()` settle instead of hanging. Repeated calls share the first
   * stop, so the transport is closed once; it cannot be reused afterwards.
   *
   * ```ts no_run
   * import { ClusterClient } from 'internal:cluster/client';
   * const client = new ClusterClient({ nodeId: 'n', send() {}, broadcast() {}, on() {}, close() {} }, 'n');
   * await client.stop();
   * ```
   */
  stop(): Promise<void> {
    this.#stopped ??= this.#stop();
    return this.#stopped;
  }
  async #stop(): Promise<void> {
    if (this.#heartbeatTimer !== null) {
      clearInterval(this.#heartbeatTimer);
      this.#heartbeatTimer = null;
    }
    for (const relay of this.#relays.values()) {
      if (!relay.closed) this.#sendToRealm(relay.realmHandle, EnvelopeKind.Terminate, null);
      relay.cancel?.();
    }
    this.#relays.clear();
    // Reject all pending realm-exit waiters so Realm.run() / Realm.call() settle.
    const err = new Error('fino:cluster — cluster connection closed');
    for (const handler of this.#exitHandlers.values()) {
      try {
        handler(err.message);
      } catch {}
    }
    this.#exitHandlers.clear();
    this.#inboundPortSequences.clear();
    this.#pendingRealmExits.clear();
    this.#outboundPortSequences.clear();
    for (const pending of this.#pendingSpawns.values()) {
      pending.reject(err);
    }
    this.#pendingSpawns.clear();
    await this.#transport.close();
  }
  /**
   * Dispose asynchronously: equivalent to `stop()`, so the value works with
   * `await using`. Repeated disposal is harmless.
   */
  [Symbol.asyncDispose](): Promise<void> {
    return this.stop();
  }
  /**
   * Dispatch one inbound cluster message.
   *
   * Membership messages update `#peers` (PEER_DOWN also fails exit waiters
   * for realms on the lost node), SPAWN_ACK settles the matching pending
   * spawn, SPAWN creates a local child realm (failures are reported back as a
   * failed SPAWN_ACK), TERMINATE forwards `__terminate` into a live relay or
   * settles/buffers the exit waiter, REALM_EXIT notifies or buffers the
   * parent-side waiter, and PORT_MSG routes to a registered `ClusterPort`
   * first, then to a child-realm relay. Unknown message types are ignored.
   *
   * @internal
   */
  #handle(from: string, msg: ClusterMessage): void {
    switch (msg.t) {
      case 'WELCOME': {
        for (const p of msg.peers) this.#peers.set(p.nodeId, p);
        break;
      }
      case 'PEER_UP': {
        this.#peers.set(msg.peer.nodeId, msg.peer);
        if (_peerUpTopic.hasSubscribers) {
          _peerUpTopic.publish({ nodeId: this.nodeId, peerId: msg.peer.nodeId });
        }
        break;
      }
      case 'PEER_DOWN': {
        this.#peers.delete(msg.nodeId);
        if (_peerDownTopic.hasSubscribers) {
          _peerDownTopic.publish({ nodeId: this.nodeId, peerId: msg.nodeId });
        }
        const error = `fino:cluster — peer ${msg.nodeId} disconnected`;
        for (const [realmId, handler] of [...this.#exitHandlers.entries()]) {
          if (nodeIdFromId(realmId) !== msg.nodeId) continue;
          this.#exitHandlers.delete(realmId);
          try {
            handler(error);
          } catch {}
        }
        for (const portId of [...this.#inboundPortSequences.keys()]) {
          if (nodeIdFromId(portId) === msg.nodeId) this.#inboundPortSequences.delete(portId);
        }
        for (const realmId of [...this.#pendingRealmExits.keys()]) {
          if (nodeIdFromId(realmId) === msg.nodeId) this.#pendingRealmExits.delete(realmId);
        }
        break;
      }
      case 'SPAWN_ACK': {
        const pending = this.#pendingSpawns.get(msg.spawnReqId);
        this.#pendingSpawns.delete(msg.spawnReqId);
        if (!pending) break;
        if (msg.ok) {
          pending.resolve(msg.childPortId);
        } else {
          pending.reject(new Error(msg.error ?? 'Spawn failed'));
        }
        break;
      }
      case 'SPAWN': {
        const accept = () => this.#handleSpawn(msg);
        (_acceptOp.hasSubscribers
          ? _acceptOp.trace(
              {
                nodeId: this.nodeId,
                spawnReqId: msg.spawnReqId,
                entry: msg.config.entry,
                // A peer node is a less-trusted source: adopt only a
                // validated traceparent/tracestate, never baggage.
                ...(sanitizeTraceCarrier(msg.trace)
                  ? { parent: sanitizeTraceCarrier(msg.trace)! }
                  : {}),
              },
              accept,
            )
          : accept()
        ).catch((err: unknown) => {
          this.#transport.send('__seed__', {
            t: 'SPAWN_ACK',
            spawnReqId: msg.spawnReqId,
            childPortId: '',
            ok: false,
            error: String(err),
          });
        });
        break;
      }
      case 'TERMINATE': {
        const relay = this.#relays.get(msg.realmId);
        if (relay && !relay.closed) {
          this.#sendToRealm(relay.realmHandle, EnvelopeKind.Terminate, null);
          break;
        }
        const handler = this.#exitHandlers.get(msg.realmId);
        if (handler) {
          this.#exitHandlers.delete(msg.realmId);
          handler(`fino:cluster — peer ${nodeIdFromId(msg.realmId)} disconnected`);
        } else {
          this.#exitedRealms.set(
            msg.realmId,
            `fino:cluster — peer ${nodeIdFromId(msg.realmId)} disconnected`,
          );
        }
        this.#pendingRealmExits.delete(msg.realmId);
        this.#inboundPortSequences.delete(msg.realmId);
        break;
      }
      case 'REALM_EXIT': {
        if (this.#deliveredPortSequence(msg.realmId) < msg.lastPortSeq) {
          this.#pendingRealmExits.set(msg.realmId, msg);
        } else {
          this.#deliverRealmExit(msg);
        }
        break;
      }
      case 'PORT_MSG': {
        for (const ready of this.#takeOrderedPortMessages(msg)) {
          this.#deliverPortMessage(ready);
        }
        const pendingExit = this.#pendingRealmExits.get(msg.fromPort);
        if (pendingExit && this.#deliveredPortSequence(msg.fromPort) >= pendingExit.lastPortSeq) {
          this.#pendingRealmExits.delete(msg.fromPort);
          this.#deliverRealmExit(pendingExit);
        }
        break;
      }
      default:
        break;
    }
  }
  /** Buffer out-of-order streams and return the newly contiguous frames. */
  #takeOrderedPortMessages(msg: PortMessage): PortMessage[] {
    let buffer = this.#inboundPortSequences.get(msg.fromPort);
    if (!buffer) {
      buffer = new ReorderBuffer<PortMessage>(1);
      this.#inboundPortSequences.set(msg.fromPort, buffer);
    }
    return buffer.accept(msg.seq, msg);
  }
  #deliveredPortSequence(fromPort: string): number {
    return this.#inboundPortSequences.get(fromPort)?.released ?? 0;
  }
  /** Deliver one ordered port frame to its local parent port or child relay. */
  #deliverPortMessage(msg: PortMessage): void {
    try {
      assertDecodablePayload(msg);
    } catch (err: unknown) {
      // Refuse the frame rather than handing mismatched bytes to a
      // deserializer; a decode failure here is a peer compatibility problem,
      // not a malformed message from a healthy peer.
      clusterLog.error(String(err), { error: err });
      return;
    }
    const localPort = this.#portHandlers.get(msg.toPort);
    if (localPort) {
      try {
        localPort._deliver(msg.payload);
      } catch (err: unknown) {
        clusterLog.error(`fino:cluster PORT_MSG decode error (parent port): ${err}`, {
          error: err,
        });
      }
      return;
    }
    const relay = this.#relays.get(msg.toPort);
    if (!relay || relay.closed) return;
    try {
      const [header, mainBuf, ...stores] = msg.payload;
      if (mainBuf) {
        scheduledRealmSend(relay.realmHandle, header ?? new Uint8Array(), mainBuf, stores, []);
      }
    } catch (err: unknown) {
      clusterLog.error(`fino:cluster PORT_MSG decode error (relay): ${err}`, { error: err });
    }
  }
  /** Notify or buffer the parent-side waiter after its final message arrived. */
  #deliverRealmExit(msg: RealmExitMessage): void {
    if (_realmExitTopic.hasSubscribers) {
      _realmExitTopic.publish({
        nodeId: this.nodeId,
        realmId: msg.realmId,
        ...(msg.error ? { error: msg.error } : {}),
      });
    }
    const handler = this.#exitHandlers.get(msg.realmId);
    if (handler) {
      this.#exitHandlers.delete(msg.realmId);
      handler(msg.error);
    } else {
      this.#exitedRealms.set(msg.realmId, msg.error);
    }
    this.#pendingRealmExits.delete(msg.realmId);
    this.#inboundPortSequences.delete(msg.realmId);
  }
  /**
   * Create a reactor-pooled child Realm for an inbound SPAWN.
   *
   * Mints a childPortId, submits the isolate to the process reactor pool,
   * registers a relay, acknowledges with a successful SPAWN_ACK, and starts
   * the relay loop.
   *
   * @internal
   */
  async #handleSpawn(
    msg: Extract<
      ClusterMessage,
      {
        t: 'SPAWN';
      }
    >,
  ): Promise<void> {
    const childPortId = `${this.nodeId}/${this.#localHandle++}`;
    // The worker authorizes the remote rules against its own Realm; the
    // spawning node is not trusted to widen them.
    const grant = authorizeRealm(msg.config.entry, msg.config.rules as readonly object[]);
    let scheduled: ReturnType<typeof createScheduledRealm>;
    try {
      scheduled = createScheduledRealm(
        msg.config.root ?? '',
        msg.config.entry,
        grant,
        false,
        undefined,
        msg.config.bootstrapData,
        false,
      );
    } catch (error) {
      releaseRealmGrant(grant);
      throw error;
    }
    registerReactorWake(scheduled.owner, scheduled.wakeFd);
    const relay: RealmRelay = {
      childPortId,
      parentPortId: msg.parentPortId,
      realmHandle: scheduled.handle,
      wakeReadFd: scheduled.portWakeFd,
      completionFd: scheduled.completionFd,
      closed: false,
      finalized: false,
      pendingSends: [],
      lastPortSeq: 0,
    };
    this.#relays.set(childPortId, relay);
    // Send SPAWN_ACK so the parent's ClusterPort gets the childPortId
    this.#transport.send('__seed__', {
      t: 'SPAWN_ACK',
      spawnReqId: msg.spawnReqId,
      childPortId,
      ok: true,
    });
    // Forward scheduled-port messages to the parent via PORT_MSG.
    this.#runRelayLoop(relay);
  }
  /**
   * Drive a child realm's relay until the realm finishes.
   *
   * The process reactor drives the child isolate. This relay waits only for
   * outbound port traffic and the scalar completion signal, then sends
   * REALM_EXIT after any in-flight PORT_MSG sends settle.
   *
   * @internal
   */
  async #runRelayLoop(relay: RealmRelay): Promise<void> {
    const { wakeReadFd, completionFd, realmHandle } = relay;
    let stepError: string | undefined;
    const finalize = (notify = true) => {
      if (relay.finalized) return;
      relay.finalized = true;
      this.#drainInbound(relay, () => {});
      relay.closed = true;
      relay.cancel = undefined;
      removeRead(wakeReadFd);
      removeRead(completionFd);
      this.#relays.delete(relay.childPortId);
      this.#inboundPortSequences.delete(relay.parentPortId);
      const status = takeScheduledRealmStatus(realmHandle);
      if (status.kind === 'error') stepError = status.error ?? 'remote Realm failed';
      closeScheduledRealm(realmHandle);
      const msg: ClusterMessage =
        stepError !== undefined
          ? {
              t: 'REALM_EXIT',
              realmId: relay.childPortId,
              lastPortSeq: relay.lastPortSeq,
              error: stepError,
            }
          : relay.lastCallError !== undefined
            ? {
                t: 'REALM_EXIT',
                realmId: relay.childPortId,
                lastPortSeq: relay.lastPortSeq,
                error: relay.lastCallError,
              }
            : {
                t: 'REALM_EXIT',
                realmId: relay.childPortId,
                lastPortSeq: relay.lastPortSeq,
              };
      const pending = relay.pendingSends.splice(0);
      if (!notify) return;
      Promise.allSettled(pending)
        .then(() => {
          this.#transport.send('__seed__', msg);
        })
        .catch(() => {
          this.#transport.send('__seed__', msg);
        });
    };
    relay.cancel = () => finalize(false);
    try {
      while (!relay.closed) {
        const source = await Promise.race([
          readable(wakeReadFd).then(() => 'message' as const),
          readable(completionFd).then(() => 'complete' as const),
        ]);
        if (relay.closed) break;
        if (source === 'complete') break;
        this.#drainInbound(relay, finalize);
      }
    } catch (err: unknown) {
      // cancel() withdrawing the relay's watches is not a Realm failure.
      if (!(relay.closed && err instanceof ReadinessWithdrawnError)) stepError = String(err);
    } finally {
      finalize();
    }
  }
  /**
   * Drain messages the child realm has written to its thread port and forward
   * them to the parent as PORT_MSG frames.
   *
   * Raw serialized bytes are forwarded unmodified so ArrayBuffer transfer
   * stores survive the hop. Each message is peeked (deserialized without
   * stores) to detect the `__terminate` sentinel, which triggers `finalize`
   * instead of forwarding, and to record `__call_error` messages for the
   * eventual REALM_EXIT. Per-message errors are logged and skipped so one bad
   * frame cannot stall the relay.
   *
   * @internal
   */
  #drainInbound(relay: RealmRelay, finalize: () => void): void {
    const messages = scheduledRealmRecv(relay.realmHandle);
    for (const [byteArr, , header] of messages) {
      try {
        const parts = byteArr as Uint8Array[];
        const mainBuf = parts[0];
        if (!mainBuf) continue;
        // The envelope is readable on its own, so classifying a frame no longer
        // costs a deserialize of the payload it describes.
        const envelope = decodeEnvelope(header);
        if (envelope.kind === EnvelopeKind.Terminate) {
          finalize();
          return;
        }
        if (envelope.kind === EnvelopeKind.CallError) {
          try {
            const failure = (deserialize as (b: Uint8Array) => unknown)(mainBuf) as {
              message?: unknown;
            };
            relay.lastCallError = String(failure?.message ?? 'Realm call failed');
          } catch {}
        }
        // Forward the raw serialized bytes (preserving stores for ArrayBuffer
        // transfers) behind the envelope header, so the receiving node can
        // classify the frame without decoding the payload either.
        const seq = ++relay.lastPortSeq;
        const sent = this.#transport.send('__seed__', {
          t: 'PORT_MSG',
          fromPort: relay.childPortId,
          toPort: relay.parentPortId,
          payload: [header ?? encodeEnvelope(messageEnvelope()), ...parts],
          seq,
        });
        if (sent instanceof Promise) relay.pendingSends.push(sent);
      } catch (err: unknown) {
        clusterLog.error(`fino:cluster relay drain error: ${err}`, { error: err });
      }
    }
  }
  /**
   * Serialize a value and push it into a child Realm's scheduled port. Used for
   * control messages like `__terminate` and for delivering
   * inbound PORT_MSG payloads after transferred buffers have been
   * reconstructed; the value is re-serialized as a single part with no
   * separate transfer stores.
   *
   * @internal
   */
  #sendToRealm(handle: number, kind: number, value: unknown): void {
    const bytes = (serialize as (v: unknown) => Uint8Array[])(value)[0]!;
    scheduledRealmSend(handle, encodeEnvelope({ kind: kind as 0, correlation: 0 }), bytes, [], []);
  }
}
// ---------------------------------------------------------------------------
// ClusterPort - parent-side port for communicating with a remote child realm
// ---------------------------------------------------------------------------
/**
 * Parent-side port for communicating with a remote clustered child realm.
 *
 * Outbound messages are serialized and sent as `PORT_MSG` cluster messages;
 * inbound payloads are deserialized and dispatched through the shared
 * shared realm-port machinery. Messages posted before the child port ID is
 * assigned are queued and flushed once `SPAWN_ACK` delivers the ID.
 *
 * ```ts no_run
 * import { ClusterClient, ClusterPort } from 'internal:cluster/client';
 * const client = new ClusterClient({ nodeId: 'n', send() {}, broadcast() {}, on() {}, close() {} }, 'n');
 * const port = new ClusterPort('n/p-parent', client);
 * port.postMessage({ ready: true });
 * ```
 *
 * @internal
 */
export class ClusterPort extends RealmPort {
  /**
   * Parent-side port ID used for seed routing and inbound lookup.
   *
   * The value is assigned by the caller and is not parsed by the constructor.
   * It should include a node prefix, for example `node-a/p-1`.
   *
   * ```ts no_run
   * import { ClusterClient, ClusterPort } from 'internal:cluster/client';
   * const client = new ClusterClient({ nodeId: 'n', send() {}, broadcast() {}, on() {}, close() {} }, 'n');
   * new ClusterPort('n/p-parent', client).portId;
   * ```
   */
  readonly portId: string;
  /**
   * Owning `ClusterClient`, used for registration and outbound `sendPortMsg()`
   * calls.
   *
   * @internal
   */
  #client: ClusterClient;
  /**
   * Remote child port ID assigned by SPAWN_ACK via `_setChildPortId()`; null
   * until then, during which outbound messages accumulate in the pre-spawn
   * queue.
   *
   * @internal
   */
  #childPortId: string | null = null;
  /**
   * Outbound messages serialized before `_setChildPortId()` ran, flushed in
   * order once the child port ID arrives. Spawn is asynchronous (SPAWN_ACK),
   * so early sends — including a prompt `terminate()` — must not be lost.
   *
   * @internal
   */
  #preSpawnQueue: Uint8Array[][] = [];
  /**
   * Create and register a cluster port with its owning client.
   *
   * The constructor immediately calls `client.registerPort()`. Close the port
   * to unregister it; until `_setChildPortId()` runs, outbound `postMessage()`
   * calls are queued and flushed on assignment.
   *
   * ```ts no_run
   * import { ClusterClient, ClusterPort } from 'internal:cluster/client';
   * const client = new ClusterClient({ nodeId: 'n', send() {}, broadcast() {}, on() {}, close() {} }, 'n');
   * const port = new ClusterPort('n/p-parent', client);
   * ```
   */
  constructor(portId: string, client: ClusterClient) {
    // A cluster hop leaves the process, so no transit channel can follow it and
    // there is no descriptor to poll — inbound frames are pushed in by the
    // transport through `_deliver`.
    const link: RealmLink = {
      transport: 'cluster',
      wakeFd: -1,
      supportsPortTransfer: false,
      send: (header, data, stores) => this.#route([header, data, ...stores]),
      drain: () => [],
      close: () => this.#client.unregisterPort(this.portId),
    };
    super(link);
    this.portId = portId;
    this.#client = client;
    client.registerPort(portId, this);
  }
  /**
   * Send a framed message to the child, or queue it until the child port ID
   * arrives.
   *
   * Spawn is asynchronous, so early sends — including a prompt `terminate()` —
   * must not be lost.
   *
   * @internal
   */
  #route(parts: Uint8Array[]): void {
    if (this.#childPortId === null) {
      this.#preSpawnQueue.push(parts);
      return;
    }
    this.#client.sendPortMsg(this.portId, this.#childPortId, parts);
  }
  /**
   * Set the remote child port ID after a successful `SPAWN_ACK`.
   *
   * This internal method enables future `postMessage()` calls to route to the
   * child realm. It may be called again to retarget the port, though normal
   * spawn flow calls it exactly once.
   *
   * ```ts no_run
   * import { ClusterClient, ClusterPort } from 'internal:cluster/client';
   * const client = new ClusterClient({ nodeId: 'n', send() {}, broadcast() {}, on() {}, close() {} }, 'n');
   * const port = new ClusterPort('n/p-parent', client);
   * port._setChildPortId('remote/p-child');
   * ```
   *
   * @internal
   */
  _setChildPortId(childPortId: string): void {
    this.#childPortId = childPortId;
    for (const parts of this.#preSpawnQueue.splice(0)) {
      this.#client.sendPortMsg(this.portId, childPortId, parts);
    }
  }
  /**
   * Serialize and send a message to the remote child realm.
   *
   * If the port is closed the call is a no-op. If the child port ID has not
   * arrived yet, the serialized message is queued and flushed in order once
   * `_setChildPortId()` runs. Transferable `ArrayBuffer`s are preserved as
   * serialized store parts and forwarded through the cluster payload.
   * MessagePort transfer is not supported by the cluster relay and
   * non-ArrayBuffer transfer entries throw.
   *
   * ```ts no_run
   * import { ClusterClient, ClusterPort } from 'internal:cluster/client';
   * const client = new ClusterClient({ nodeId: 'n', send() {}, broadcast() {}, on() {}, close() {} }, 'n');
   * const port = new ClusterPort('n/p-parent', client);
   * port._setChildPortId('remote/p-child');
   * port.postMessage({ ok: true });
   * ```
   */
  /**
   * Deliver raw serialized payload parts from an incoming `PORT_MSG`.
   *
   * Empty payload arrays are ignored. When store parts are present they are
   * passed to `_dispatchMessage()` so transferred buffers are reconstructed.
   *
   * ```ts no_run
   * import { ClusterClient, ClusterPort } from 'internal:cluster/client';
   * const client = new ClusterClient({ nodeId: 'n', send() {}, broadcast() {}, on() {}, close() {} }, 'n');
   * const port = new ClusterPort('n/p-parent', client);
   * port._deliver([new Uint8Array()]);
   * ```
   *
   * @internal
   */
  _deliver(parts: Uint8Array[]): void {
    const [header, mainBuf, ...stores] = parts;
    if (!mainBuf) return;
    this._dispatchMessage(mainBuf, stores.length > 0 ? stores : undefined, [], header);
  }
}
