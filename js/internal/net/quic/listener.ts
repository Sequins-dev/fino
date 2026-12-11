/**
 * internal:net/quic/listener — QUIC listener class and internal symbols.
 *
 * @internal
 */

import * as loop from '../../runtime/loop.ts';
import { NGTCP2_MAX_UDP_PAYLOAD_SIZE } from './ngtcp2/bindings.ts';
import type { QuicTlsContext } from './ngtcp2/crypto.ts';
import * as core from './core.ts';
const {
  quicEndpointInternals,
  quicListenerInternals,
  MAX_READ_PACKETS_PER_TURN,
  MAX_BATCH_READ_PACKETS_PER_TURN,
  runtimeDelay,
  randomBytes,
  createServerTlsContext,
  QuicErrorEvent,
  QuicEndpoint,
  registerQuicListenerClass,
} = core;
/**
 * A bound server listener created by `QuicEndpoint.listen()`.
 *
 * Each listener owns the UDP socket(s) bound for one `listen()` call — the
 * listen address plus any advertised preferred addresses — and the TLS server
 * context (including per-SNI contexts). It runs the receive loop that feeds
 * incoming packets into the endpoint's connection routing; accepted connections
 * surface on the endpoint, not the listener. Construct one only through
 * `endpoint.listen()`.
 *
 * `close()` releases the listener's sockets and TLS contexts and unregisters it
 * from the endpoint. The listener also implements `Symbol.asyncDispose`.
 * SNI contexts can be swapped at runtime with `setSNIContexts()`.
 *
 * ```ts no_run
 * const listener = await endpoint.listen({
 *   address: { family: 'ipv4', ip: '0.0.0.0', port: 4433 },
 *   certificateFile: '/etc/tls/cert.pem',
 *   privateKeyFile: '/etc/tls/key.pem',
 * });
 * console.log('listening on', listener.address.port);
 * // ...later
 * await listener.close();
 * ```
 */
export class QuicListener {
  /** The endpoint that owns this listener. */
  readonly endpoint: QuicEndpoint;
  /** The bound local address, with any ephemeral port resolved. */
  readonly address: QuicAddress;
  /** ALPN protocols this listener accepts. */
  readonly alpnProtocols: string[];
  /** Resolved options this listener was created with. */
  readonly options: ResolvedQuicOptions;
  #closed = false;
  #transports: QuicDatagramTransport[];
  #retryTokenSecret: Uint8Array;
  #sniContexts: Map<string, QuicTlsContext>;
  [quicListenerInternals.ctx]: QuicTlsContext;
  /** Constructed internally by `QuicEndpoint.listen()`; not a public entry point. */
  constructor(
    endpoint: QuicEndpoint,
    address: QuicAddress,
    alpnProtocols: string[],
    transports: QuicDatagramTransport[],
    ctx: QuicTlsContext,
    options: ResolvedQuicOptions,
    sniContexts: Map<string, QuicTlsContext> = new Map(),
  ) {
    this.endpoint = endpoint;
    this.address = address;
    this.alpnProtocols = alpnProtocols;
    this.options = options;
    this.#transports = transports.slice();
    this.#sniContexts = new Map(sniContexts);
    this[quicListenerInternals.ctx] = ctx;
    this.#retryTokenSecret =
      options.retry.enabled && options.retry.tokenSecret !== undefined
        ? options.retry.tokenSecret.slice()
        : randomBytes(32);
  }
  /** Whether this listener has been closed. */
  get closed(): boolean {
    return this.#closed;
  }
  /** Secret used to mint and verify this listener's Retry tokens. */
  get retryTokenSecret(): Uint8Array {
    return this.#retryTokenSecret;
  }
  /** Secret used to derive this listener's stateless-reset tokens. */
  get resetTokenSecret(): Uint8Array {
    return this.#retryTokenSecret;
  }
  /**
   * Close the listener, releasing its sockets and TLS contexts.
   *
   * Unregisters the listener from its endpoint, frees the main and per-SNI TLS
   * contexts, and closes every socket bound for it. Idempotent; also invoked by
   * `Symbol.asyncDispose`. Existing connections accepted through this listener
   * are unaffected.
   */
  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    this.endpoint[quicEndpointInternals.removeListener](this);
    this[quicListenerInternals.ctx].dispose();
    for (const ctx of this.#sniContexts.values()) ctx.dispose();
    this.#sniContexts.clear();
    for (const transport of this.#transports) {
      this.endpoint[quicEndpointInternals.unregisterTransport](transport);
      transport.close();
    }
    this.#transports = [];
  }
  [Symbol.asyncDispose](): Promise<void> {
    return this.close();
  }
  /**
   * Return the server names that currently have a dedicated SNI context.
   *
   * The values are placeholder objects — the certificate and key paths are not
   * echoed back — so this is a listing of configured names, not a way to read
   * secrets.
   */
  getSNIContexts(): Record<string, QuicSNIContextOptions> {
    const out: Record<string, QuicSNIContextOptions> = {};
    for (const [name] of this.#sniContexts) out[name] = {} as QuicSNIContextOptions;
    return out;
  }
  /**
   * Replace this listener's per-server-name TLS contexts.
   *
   * Builds fresh TLS contexts for the given entries and swaps them in
   * atomically, freeing the previous contexts. If building any entry fails, no
   * change is made and the error propagates. Throws if the listener is closed.
   *
   * ```ts no_run
   * listener.setSNIContexts({
   *   'api.example.com': {
   *     certificateFile: '/etc/tls/api-cert.pem',
   *     privateKeyFile: '/etc/tls/api-key.pem',
   *   },
   * });
   * ```
   */
  setSNIContexts(entries: Record<string, QuicSNIContextOptions>): void {
    if (this.#closed) throw new Error('QUIC listener is closed');
    const newContexts = new Map<string, QuicTlsContext>();
    try {
      for (const [servername, sni] of Object.entries(entries)) {
        newContexts.set(
          servername,
          createServerTlsContext(
            sni.certificateFile,
            sni.privateKeyFile,
            sni.alpnProtocols?.slice() ?? this.alpnProtocols,
            this.options,
            {
              clientAuth: sni.clientAuth,
              verifyClient: sni.verifyClient,
              rejectUnauthorized: sni.rejectUnauthorized,
              ca: sni.ca,
              groups: sni.tlsGroups ?? this.options.tlsGroups,
            },
          ),
        );
      }
      this[quicListenerInternals.ctx].setSNIContexts(newContexts);
    } catch (error) {
      for (const ctx of newContexts.values()) ctx.dispose();
      throw error;
    }
    for (const ctx of this.#sniContexts.values()) ctx.dispose();
    this.#sniContexts = newContexts;
  }
  async [quicListenerInternals.start](): Promise<void> {
    await Promise.all(this.#transports.map((transport) => this.#runTransportLoop(transport)));
  }
  async #runTransportLoop(transport: QuicDatagramTransport): Promise<void> {
    while (!this.#closed && !transport.closed) {
      try {
        let batchCount: number | undefined;
        if (transport.recvBatchEach !== undefined) {
          this.endpoint[quicEndpointInternals.beginReceiveBatch]();
          try {
            batchCount = transport.recvBatchEach(
              MAX_BATCH_READ_PACKETS_PER_TURN,
              NGTCP2_MAX_UDP_PAYLOAD_SIZE,
              (data, addr, ecn, path) => {
                this.endpoint[quicEndpointInternals.handleDatagram](
                  this,
                  transport,
                  transport.address,
                  data,
                  addr,
                  ecn,
                  path,
                );
              },
            );
          } finally {
            this.endpoint[quicEndpointInternals.endReceiveBatch]();
          }
        }
        if (batchCount !== undefined) {
          if (batchCount >= MAX_BATCH_READ_PACKETS_PER_TURN) {
            await runtimeDelay(this.endpoint[quicEndpointInternals.runtime](), 0);
            continue;
          }
        } else {
          const batch = transport.recvBatch?.(
            MAX_BATCH_READ_PACKETS_PER_TURN,
            NGTCP2_MAX_UDP_PAYLOAD_SIZE,
          );
          if (batch !== undefined) {
            for (const received of batch) {
              this.endpoint[quicEndpointInternals.handleDatagram](
                this,
                transport,
                transport.address,
                received.data,
                received.addr,
                received.ecn,
                received.path,
              );
            }
            if (batch.length >= MAX_BATCH_READ_PACKETS_PER_TURN) {
              await runtimeDelay(this.endpoint[quicEndpointInternals.runtime](), 0);
              continue;
            }
          } else {
            let packets = 0;
            for (; packets < MAX_READ_PACKETS_PER_TURN; packets++) {
              const received = transport.recvNow(NGTCP2_MAX_UDP_PAYLOAD_SIZE);
              if (received === null) break;
              this.endpoint[quicEndpointInternals.handleDatagram](
                this,
                transport,
                transport.address,
                received.data,
                received.addr,
                received.ecn,
                received.path,
              );
            }
            if (packets >= MAX_READ_PACKETS_PER_TURN) {
              await runtimeDelay(this.endpoint[quicEndpointInternals.runtime](), 0);
              continue;
            }
          }
        }
        // A packet callback may have closed the listener and its transports.
        if (this.#closed) break;
        await transport.waitReadable();
      } catch (error) {
        // Closing the transport withdraws its pending wait; that is not a
        // listener error.
        if (!this.#closed && !transport.closed) {
          this.endpoint.dispatchEvent(
            new QuicErrorEvent('error', {
              error: error instanceof Error ? error : new Error(String(error)),
            }),
          );
          await runtimeDelay(this.endpoint[quicEndpointInternals.runtime](), 5);
        }
      }
    }
  }
}

core.registerQuicListenerClass(QuicListener);
export { quicListenerInternals } from './core.ts';
export type { QuicListenOptions, QuicSNIContextOptions } from './core.ts';
