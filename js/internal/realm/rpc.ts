/**
 * internal:realm/rpc — port-bound RPC client and server primitives for Realm
 * Facades and handles.
 *
 * Breaks the former circular dependency between `internal:realm/transport-port`
 * and `internal:parent-rpc`: `RpcClient` binds to any controllable port via
 * `addControlHandler()` rather than `BaseTransportPort` hardcoding imports of
 * `internal:parent-rpc`. `RpcServer` and `FacadeRpcServer` encapsulate the
 * parent-side handler registry and write-stream channel table in cohesive
 * per-port instances.
 *
 * Security: control-frame sending still goes exclusively through the
 * `WeakMap`-backed `postControl` free function in
 * `internal:realm/transport-port`, keeping control-channel capability off
 * `globalThis.realmPort`.
 *
 * @internal
 */
import { nativeSend } from 'internal:thread-port';
import { encodeEnvelope, EnvelopeKind, type Envelope } from 'internal:realm/envelope';
import { addControlHandler, hasControlChannel, postControl } from 'internal:realm/transport-port';
import { serialize } from 'internal:serializer';
import { UnboundedChannel } from 'internal:stream';
import { runtimeTracingTopic, sanitizeTraceCarrier } from 'internal:diagnostics';
import type { TraceCarriers } from 'fino:context/topic';
import { WeakMapCtor, WeakMapPrototypeGet, WeakMapPrototypeSet } from 'internal:primordials';

/** Controllable port surface accepted by `RpcClient` and `RpcServer`. @internal */
export interface ControllablePort {
  start?(): void;
}

/** Function used by `RpcClient` and `WriteSink` to emit a control frame. @internal */
export type RpcControlSender = (
  kind: Envelope['kind'],
  correlation: number,
  payload: unknown,
) => void;

/** Handler maps registered under one specifier or handle id on an `RpcServer`. @internal */
export interface RpcHandlers {
  scalar: Map<string, (...args: unknown[]) => unknown>;
  streams: Map<string, (...args: unknown[]) => AsyncIterable<unknown>>;
  sinks: Map<string, (args: unknown[], source: AsyncIterable<unknown>) => Promise<unknown>>;
}

interface FacadeCallMessage extends TraceCarriers {
  specifier: string;
  method: string;
  mode: 'call' | 'stream' | 'sink';
}

interface FacadeServeMessage extends TraceCarriers {
  specifier: string;
  method: string;
  mode: 'call' | 'stream' | 'sink';
}

const _facadeCallOp = runtimeTracingTopic<FacadeCallMessage>('facade', 'call');
const _facadeServeOp = runtimeTracingTopic<FacadeServeMessage>('facade', 'serve');

function isAsyncIterable(v: unknown): v is AsyncIterable<unknown> {
  return v != null && typeof v === 'object' && Symbol.asyncIterator in (v as object);
}

function isControllablePort(port: unknown): port is ControllablePort {
  return hasControlChannel(port);
}

function requestPayload(
  specifier: string,
  method: string,
  args: unknown[],
  message: FacadeCallMessage | null,
): Record<string, unknown> {
  const carrier = message?.carrier;
  return carrier !== undefined && Object.keys(carrier).length > 0
    ? { specifier, method, args, trace: carrier }
    : { specifier, method, args };
}

function callMessage(
  specifier: string,
  method: string,
  mode: FacadeCallMessage['mode'],
): FacadeCallMessage | null {
  return _facadeCallOp.hasSubscribers ? { specifier, method, mode, carrier: {} } : null;
}

function tracedCall<R>(
  specifier: string,
  method: string,
  mode: FacadeCallMessage['mode'],
  send: (message: FacadeCallMessage | null) => R,
): R {
  const message = callMessage(specifier, method, mode);
  if (message === null) return send(null);
  return _facadeCallOp.trace(message, () => send(message));
}

// ---------------------------------------------------------------------------
// FacadeHandle — stateful object handle returned from Facade handlers
// ---------------------------------------------------------------------------
/**
 * A stateful object handle returned from a Facade handler.
 *
 * When a scalar handler returns a `FacadeHandle`, the parent registers its
 * methods under a unique ID and sends `{ __handle: id, streams?, sinks? }` to
 * the child. The child receives a Proxy that routes subsequent method calls
 * back through `internal:parent-rpc` using the handle ID as the specifier.
 *
 * ```ts no_run
 * facade.handle('open', async (path) => {
 *   const fh = await realFs.open(path, 'r');
 *   return new FacadeHandle(
 *     { stat: () => fh.stat(), close: () => fh.close() },
 *     { read: (_size) => fh.reader() },
 *   );
 * });
 * ```
 */
export class FacadeHandle {
  readonly #scalar: Map<string, (...args: unknown[]) => unknown>;
  readonly #streams: Map<string, (...args: unknown[]) => AsyncIterable<unknown>>;
  readonly #sinks: Map<
    string,
    (args: unknown[], source: AsyncIterable<unknown>) => Promise<unknown>
  >;

  /**
   * Create a stateful handle with scalar, read-stream, and write-stream methods.
   */
  constructor(
    scalar: Record<string, (...args: unknown[]) => unknown> = {},
    streams: Record<string, (...args: unknown[]) => AsyncIterable<unknown>> = {},
    sinks: Record<
      string,
      (args: unknown[], source: AsyncIterable<unknown>) => Promise<unknown>
    > = {},
  ) {
    this.#scalar = new Map(Object.entries(scalar));
    this.#streams = new Map(Object.entries(streams));
    this.#sinks = new Map(Object.entries(sinks));
  }

  /** Return scalar handle methods for parent-side RPC dispatch. @internal */
  _scalar() {
    return this.#scalar;
  }

  /** Return read-stream handle methods for parent-side RPC dispatch. @internal */
  _streams() {
    return this.#streams;
  }

  /** Return write-stream handle methods for parent-side RPC dispatch. @internal */
  _sinks() {
    return this.#sinks;
  }

  /** Return the names of read-stream methods exposed to the child proxy. @internal */
  _streamNames(): string[] {
    return [...this.#streams.keys()];
  }

  /** Return the names of write-stream methods exposed to the child proxy. @internal */
  _sinkNames(): string[] {
    return [...this.#sinks.keys()];
  }
}

// ---------------------------------------------------------------------------
// WriteSink — child-to-parent write-stream handle
// ---------------------------------------------------------------------------
/**
 * A write-stream handle returned by `RpcClient.callSink()`.
 *
 * `write()`, `close()`, and `abort()` enqueue control frames without waiting
 * for per-chunk acknowledgement. `result` settles once the server's terminal
 * `RpcResponse` arrives. Implements `Symbol.dispose` to close on scope exit.
 *
 * @internal
 */
export class WriteSink {
  /** Result returned by the server sink handler. */
  readonly result: Promise<unknown>;
  readonly #reqId: number;
  readonly #send: RpcControlSender;
  readonly #settle = Promise.withResolvers<unknown>();

  constructor(reqId: number, send: RpcControlSender) {
    this.#reqId = reqId;
    this.#send = send;
    this.result = this.#settle.promise;
  }

  /** Push a chunk to the parent sink handler. */
  write(chunk: unknown): void {
    this.#send(EnvelopeKind.SinkChunk, this.#reqId, chunk);
  }

  /** Signal end-of-stream; `result` still settles with the parent's reply. */
  close(): void {
    this.#send(EnvelopeKind.SinkEnd, this.#reqId, null);
  }

  /** Alias for `close()` for `using` resource management. */
  [Symbol.dispose](): void {
    this.close();
  }

  /** Abort the stream with an `Error`. */
  abort(error: Error): void {
    if (!(error instanceof Error)) throw new TypeError('sink abort requires an Error');
    this.#send(EnvelopeKind.SinkError, this.#reqId, { error });
  }

  /** Settle `result` with a value. @internal */
  _resolve(v: unknown): void {
    this.#settle.resolve(v);
  }

  /** Settle `result` with an `Error` built from `e`. @internal */
  _reject(e: string): void {
    this.#settle.reject(new Error(e));
  }
}

// ---------------------------------------------------------------------------
// RpcClient — child-side RPC client bound via addControlHandler
// ---------------------------------------------------------------------------
/**
 * Options for constructing an `RpcClient`.
 *
 * @internal
 */
export interface RpcClientOptions {
  /** Optional custom port to bind and send on; defaults to `globalThis.realmPort`. */
  port?: ControllablePort;
  /** Optional low-level control sender override for deterministic testing. */
  sendControl?: RpcControlSender;
}

/**
 * Child-side RPC client supporting scalar calls, read streams (`AsyncIterable`),
 * write streams (`WriteSink`), opaque `FacadeHandle` proxies, and deterministic
 * response-latency scheduling.
 *
 * Binds to its transport port via `addControlHandler()` so
 * `internal:realm/transport-port` has no dependency on RPC logic.
 *
 * @internal
 */
export class RpcClient {
  #nextId = 0;
  readonly #pending = new Map<
    number,
    { resolve: (v: unknown) => void; reject: (e: unknown) => void }
  >();
  readonly #pendingStreams = new Map<number, UnboundedChannel<unknown>>();
  readonly #pendingSinks = new Map<number, WriteSink>();
  readonly #streamDelays = new Map<number, Promise<void>>();
  readonly #attachedPorts = new WeakSet<object>();
  readonly #explicitPort: ControllablePort | undefined;
  #primaryPort: ControllablePort | undefined;
  readonly #customSender: RpcControlSender | undefined;
  #responseDelay: (() => Promise<void>) | null = null;

  constructor(options: RpcClientOptions = {}) {
    this.#explicitPort = options.port;
    this.#customSender = options.sendControl;
    if (options.port !== undefined) {
      this.attach(options.port);
    }
  }

  /**
   * Attach this client's response dispatcher to `port` via `addControlHandler`.
   *
   * Returns a detach callback. Calling `attach()` repeatedly on the same port
   * while still attached is idempotent.
   */
  attach(port: ControllablePort): () => void {
    if (this.#attachedPorts.has(port)) return () => {};
    this.#attachedPorts.add(port);
    this.#primaryPort ??= port;
    const remove = addControlHandler(port, (envelope, value) =>
      this.handleControl(envelope, value),
    );
    return () => {
      this.#attachedPorts.delete(port);
      if (this.#primaryPort === port) this.#primaryPort = undefined;
      remove();
    };
  }

  /**
   * Route one incoming control frame if it is an RPC response or stream frame.
   * Returns `true` when claimed.
   */
  handleControl(envelope: Envelope, value: unknown): boolean {
    switch (envelope.kind) {
      case EnvelopeKind.RpcResponse: {
        const response = value as { result?: unknown; error?: string };
        if (response?.error !== undefined) {
          if (!this.rejectRpc(envelope.correlation, response.error)) {
            this.errStream(envelope.correlation, response.error);
          }
        } else {
          this.resolveRpc(envelope.correlation, response?.result);
        }
        return true;
      }
      case EnvelopeKind.RpcChunk:
        this.pushChunk(envelope.correlation, value);
        return true;
      case EnvelopeKind.RpcEnd:
        this.endStream(envelope.correlation);
        return true;
      case EnvelopeKind.RpcError:
        this.errStream(
          envelope.correlation,
          String((value as { error?: unknown })?.error ?? value),
        );
        return true;
      default:
        return false;
    }
  }

  /** Install child-side scheduling for settled RPC responses. */
  installResponseDelay(delay: (() => Promise<void>) | null): void {
    this.#responseDelay = delay;
  }

  /** Number of scalar and sink calls still awaiting a response. */
  outstandingCalls(): number {
    return this.#pending.size + this.#pendingSinks.size;
  }

  #afterResponseDelay(settle: () => void): void {
    if (this.#responseDelay === null) {
      settle();
      return;
    }
    void this.#responseDelay().then(settle, settle);
  }

  #afterStreamDelay(reqId: number, drawDelay: boolean, deliver: () => void): void {
    if (this.#responseDelay === null) {
      deliver();
      return;
    }
    const responseDelay = this.#responseDelay;
    const previous = this.#streamDelays.get(reqId) ?? Promise.resolve();
    const next = previous
      .then(() => (drawDelay ? responseDelay() : undefined))
      .then(deliver, deliver);
    this.#streamDelays.set(reqId, next);
  }

  #sendControl: RpcControlSender = (kind, reqId, payload) => {
    if (this.#customSender !== undefined) {
      this.#customSender(kind, reqId, payload);
      return;
    }
    const port =
      this.#explicitPort ?? this.#primaryPort ?? (globalThis as Record<string, unknown>).realmPort;
    if (hasControlChannel(port)) {
      this.attach(port);
      postControl(port, kind, reqId, payload);
      return;
    }
    // Fallback: direct native send for realms whose port is not installed yet.
    const sabs: SharedArrayBuffer[] = [];
    const bytes = (
      serialize as (v: unknown, t?: ArrayBuffer[], s?: SharedArrayBuffer[]) => Uint8Array[]
    )(payload, undefined, sabs)[0]!;
    (
      nativeSend as (
        h: Uint8Array,
        b: Uint8Array,
        s: Uint8Array[],
        p: unknown[],
        sabs?: SharedArrayBuffer[],
      ) => void
    )(
      encodeEnvelope({ kind, correlation: reqId }),
      bytes,
      [],
      [],
      sabs.length > 0 ? sabs : undefined,
    );
  };

  /** Make a scalar RPC call. */
  call(specifier: string, method: string, args: unknown[]): Promise<unknown> {
    return tracedCall(specifier, method, 'call', (message) => {
      const reqId = this.#nextId++;
      return new Promise<unknown>((resolve, reject) => {
        this.#pending.set(reqId, { resolve, reject });
        this.#sendControl(
          EnvelopeKind.RpcRequest,
          reqId,
          requestPayload(specifier, method, args, message),
        );
      });
    });
  }

  /** Make a streaming (server-to-client) RPC call. */
  callStream(specifier: string, method: string, args: unknown[]): AsyncIterable<unknown> {
    const message = callMessage(specifier, method, 'stream');
    const open = (): AsyncIterable<unknown> => {
      const reqId = this.#nextId++;
      const channel = new UnboundedChannel<unknown>();
      this.#pendingStreams.set(reqId, channel);
      this.#sendControl(
        EnvelopeKind.RpcStreamRequest,
        reqId,
        requestPayload(specifier, method, args, message),
      );
      return channel.reader;
    };
    if (message === null) return open();
    let reader: AsyncIterable<unknown> | undefined;
    const traced = _facadeCallOp.traceIterable(message, {
      [Symbol.asyncIterator]: () => reader![Symbol.asyncIterator](),
    });
    reader = open();
    return traced;
  }

  /** Open a write-stream (client-to-server) RPC call. */
  callSink(specifier: string, method: string, args: unknown[]): WriteSink {
    const message = callMessage(specifier, method, 'sink');
    const scope = message === null ? null : _facadeCallOp.open(message);
    const reqId = this.#nextId++;
    const sink = new WriteSink(reqId, this.#sendControl);
    this.#pendingSinks.set(reqId, sink);
    this.#sendControl(
      EnvelopeKind.SinkStart,
      reqId,
      requestPayload(specifier, method, args, message),
    );
    if (scope !== null) {
      sink.result.then(
        () => scope.end(),
        (error: unknown) => scope.fail(error),
      );
    }
    return sink;
  }

  /** Create a Proxy wrapping a `{ __handle }` returned by a Facade handler. */
  #makeHandleProxy(handleId: string, streams: string[], sinks: string[]): object {
    const streamSet = new Set(streams);
    const sinkSet = new Set(sinks);
    return new Proxy(Object.create(null) as object, {
      get: (_target, prop: string | symbol) => {
        if (typeof prop !== 'string') return undefined;
        if (prop === 'then' || prop === 'catch' || prop === 'finally') return undefined;
        if (streamSet.has(prop))
          return (...args: unknown[]) => this.callStream(handleId, prop, args);
        if (sinkSet.has(prop)) return (...args: unknown[]) => this.callSink(handleId, prop, args);
        return (...args: unknown[]) => this.call(handleId, prop, args);
      },
    });
  }

  /** Settle a pending scalar call (or fall through to a pending sink). */
  resolveRpc(reqId: number, result: unknown): boolean {
    const entry = this.#pending.get(reqId);
    if (entry) {
      this.#pending.delete(reqId);
      this.#afterResponseDelay(() => {
        if (
          result !== null &&
          typeof result === 'object' &&
          typeof (result as { __handle?: unknown }).__handle === 'string'
        ) {
          const h = result as { __handle: string; streams?: string[]; sinks?: string[] };
          entry.resolve(this.#makeHandleProxy(h.__handle, h.streams ?? [], h.sinks ?? []));
        } else {
          entry.resolve(result);
        }
      });
      return true;
    }
    return this.resolveSink(reqId, result);
  }

  /** Reject a pending scalar call (or fall through to a pending sink). */
  rejectRpc(reqId: number, error: string): boolean {
    const entry = this.#pending.get(reqId);
    if (entry) {
      this.#pending.delete(reqId);
      this.#afterResponseDelay(() => entry.reject(new Error(error)));
      return true;
    }
    return this.rejectSink(reqId, error);
  }

  /** Deliver a chunk to a pending read stream. */
  pushChunk(reqId: number, chunk: unknown): void {
    const channel = this.#pendingStreams.get(reqId);
    if (channel !== undefined) {
      this.#afterStreamDelay(reqId, true, () => void channel.writer.write(chunk));
    }
  }

  /** Signal normal end-of-stream for a pending read stream. */
  endStream(reqId: number): void {
    const q = this.#pendingStreams.get(reqId);
    if (!q) return;
    this.#pendingStreams.delete(reqId);
    this.#afterStreamDelay(reqId, false, () => {
      this.#streamDelays.delete(reqId);
      void q.writer.close();
    });
  }

  /** Signal an error on a pending read stream. */
  errStream(reqId: number, error: string): void {
    const q = this.#pendingStreams.get(reqId);
    if (!q) return;
    this.#pendingStreams.delete(reqId);
    this.#afterStreamDelay(reqId, false, () => {
      this.#streamDelays.delete(reqId);
      void q.writer.close(new Error(error));
    });
  }

  /** Settle a pending write sink with a value. */
  resolveSink(reqId: number, result: unknown): boolean {
    const sink = this.#pendingSinks.get(reqId);
    if (!sink) return false;
    this.#pendingSinks.delete(reqId);
    this.#afterResponseDelay(() => sink._resolve(result));
    return true;
  }

  /** Reject a pending write sink with an error string. */
  rejectSink(reqId: number, error: string): boolean {
    const sink = this.#pendingSinks.get(reqId);
    if (!sink) return false;
    this.#pendingSinks.delete(reqId);
    this.#afterResponseDelay(() => sink._reject(error));
    return true;
  }
}

// ---------------------------------------------------------------------------
// RpcServer & FacadeRpcServer — parent-side port-bound RPC dispatcher
// ---------------------------------------------------------------------------
/**
 * Generic port-bound RPC server.
 *
 * Registers one control handler on its port and owns both the handler registry
 * (keyed by specifier) and the active write-stream channel table (keyed by
 * request id). Subclasses such as `FacadeRpcServer` extend result encoding
 * (for `FacadeHandle`) and telemetry tracing without duplicating transport
 * dispatch.
 *
 * @internal
 */
export class RpcServer {
  readonly #port: object;
  readonly #registry = new Map<string, RpcHandlers>();
  readonly #writeSources = new Map<number, UnboundedChannel<unknown>>();
  readonly #send: RpcControlSender;
  #detach: (() => void) | null = null;

  constructor(port: object, sendControl?: RpcControlSender) {
    this.#port = port;
    this.#send =
      sendControl ??
      ((kind, correlation, message) => {
        if (hasControlChannel(port)) postControl(port, kind, correlation, message);
      });
    if (isControllablePort(port)) {
      this.#detach = addControlHandler(port, (envelope, value) =>
        this.handleControl(envelope, value),
      );
    }
  }

  /** Register scalar, stream, and sink handlers for `specifier`. */
  register(specifier: string, handlers: RpcHandlers): void {
    this.#registry.set(specifier, handlers);
  }

  /** Remove handlers registered for `specifier`. */
  unregister(specifier: string): boolean {
    return this.#registry.delete(specifier);
  }

  /** Whether `specifier` has registered handlers on this server. */
  has(specifier: string): boolean {
    return this.#registry.has(specifier);
  }

  /** Detach this server's control handler from its port. */
  detach(): void {
    this.#detach?.();
    this.#detach = null;
  }

  /** Start the underlying port when supported. */
  protected startPort(): void {
    if (isControllablePort(this.#port)) this.#port.start?.();
  }

  /** Transform a handler's return value before wrapping it in `{ result }`. */
  protected encodeResult(result: unknown): unknown {
    return result;
  }

  /** Optional telemetry hook for incoming RPC requests. */
  protected createServeMessage(
    _specifier: string,
    _method: string,
    _mode: FacadeServeMessage['mode'],
    _trace: unknown,
  ): FacadeServeMessage | null {
    return null;
  }

  #reply(kind: Envelope['kind'], correlation: number, message: unknown): void {
    this.#send(kind, correlation, message);
  }

  #fail(correlation: number, error: unknown): void {
    this.#reply(EnvelopeKind.RpcResponse, correlation, { error: String(error) });
  }

  #sendResult(correlation: number, result: unknown): void {
    this.#reply(EnvelopeKind.RpcResponse, correlation, { result: this.encodeResult(result) });
  }

  async #streamOut(correlation: number, iterable: AsyncIterable<unknown>): Promise<void> {
    try {
      for await (const chunk of iterable) {
        this.#reply(EnvelopeKind.RpcChunk, correlation, chunk);
      }
      this.#reply(EnvelopeKind.RpcEnd, correlation, null);
    } catch (err: unknown) {
      this.#reply(EnvelopeKind.RpcError, correlation, { error: String(err) });
    }
  }

  /** Dispatch one incoming control envelope. Returns `true` when claimed. */
  handleControl(envelope: Envelope, value: unknown): boolean {
    const reqId = envelope.correlation;
    switch (envelope.kind) {
      case EnvelopeKind.SinkChunk: {
        const source = this.#writeSources.get(reqId);
        if (!source) return false;
        void source.writer.write(value);
        return true;
      }
      case EnvelopeKind.SinkEnd: {
        const source = this.#writeSources.get(reqId);
        if (!source) return false;
        this.#writeSources.delete(reqId);
        void source.writer.close();
        return true;
      }
      case EnvelopeKind.SinkError: {
        const source = this.#writeSources.get(reqId);
        if (!source) return false;
        this.#writeSources.delete(reqId);
        void source.writer.close((value as { error: Error }).error);
        return true;
      }
      default:
        break;
    }

    const isRequest =
      envelope.kind === EnvelopeKind.RpcRequest ||
      envelope.kind === EnvelopeKind.RpcStreamRequest ||
      envelope.kind === EnvelopeKind.SinkStart;
    if (!isRequest) return false;

    const body = (value ?? {}) as {
      specifier?: string;
      method?: string;
      args?: unknown[];
      trace?: unknown;
    };
    const specifier = body.specifier ?? '';
    const entry = this.#registry.get(specifier);
    if (!entry) return false;

    const method = body.method ?? '';
    const args = body.args ?? [];

    if (envelope.kind === EnvelopeKind.SinkStart) {
      const sinkFn = entry.sinks.get(method);
      if (!sinkFn) {
        this.#fail(reqId, `No sendStream handler for ${specifier}#${method}`);
        return true;
      }
      const source = new UnboundedChannel<unknown>();
      this.#writeSources.set(reqId, source);
      const message = this.createServeMessage(specifier, method, 'sink', body.trace);
      new Promise<unknown>((resolve) =>
        resolve(
          message === null
            ? sinkFn(args, source.reader)
            : _facadeServeOp.trace(message, () => sinkFn(args, source.reader)),
        ),
      ).then(
        (result) => {
          this.#writeSources.delete(reqId);
          this.#sendResult(reqId, result);
        },
        (err: unknown) => {
          this.#writeSources.delete(reqId);
          this.#fail(reqId, err);
        },
      );
      return true;
    }

    const streamFn = entry.streams.get(method);
    if (streamFn) {
      const message = this.createServeMessage(specifier, method, 'stream', body.trace);
      const scope = message === null ? null : _facadeServeOp.open(message);
      let iterable: AsyncIterable<unknown>;
      try {
        iterable = scope ? scope.run(() => streamFn(...args)) : streamFn(...args);
      } catch (err: unknown) {
        scope?.fail(err);
        this.#fail(reqId, err);
        return true;
      }
      void this.#streamOut(reqId, scope ? scope.iterate(iterable) : iterable).catch(() => {});
      return true;
    }

    const scalarFn = entry.scalar.get(method);
    if (!scalarFn) {
      this.#fail(reqId, `No handler for ${specifier}#${method}`);
      return true;
    }
    const message = this.createServeMessage(specifier, method, 'call', body.trace);
    const scope = message === null ? null : _facadeServeOp.open(message);
    let raw: unknown;
    let thenFn: unknown;
    try {
      raw = scope ? scope.run(() => scalarFn(...args)) : scalarFn(...args);
      if (raw !== null && (typeof raw === 'object' || typeof raw === 'function')) {
        thenFn = (raw as { then?: unknown }).then;
      }
    } catch (err: unknown) {
      scope?.fail(err);
      this.#fail(reqId, err);
      return true;
    }
    if (typeof thenFn !== 'function') {
      if (isAsyncIterable(raw)) {
        const stream = raw as AsyncIterable<unknown>;
        void this.#streamOut(reqId, scope ? scope.iterate(stream) : stream).catch(() => {});
      } else {
        scope?.end();
        this.#sendResult(reqId, raw);
      }
      return true;
    }
    Promise.resolve(raw).then(
      (result) => {
        if (isAsyncIterable(result)) {
          const stream = result as AsyncIterable<unknown>;
          void this.#streamOut(reqId, scope ? scope.iterate(stream) : stream).catch(() => {});
        } else {
          scope?.end();
          this.#sendResult(reqId, result);
        }
      },
      (err: unknown) => {
        scope?.fail(err);
        this.#fail(reqId, err);
      },
    );
    return true;
  }
}

const _portServers = new WeakMapCtor<object, FacadeRpcServer>();
let _nextHandleSeq = 0;

/**
 * Facade-aware `RpcServer` supporting stateful `FacadeHandle` registration and
 * `facade.serve` telemetry tracing.
 *
 * One `FacadeRpcServer` instance is lazily associated with each Realm port via
 * `FacadeRpcServer.forPort(port)` so multiple `Facade` overrides share a single
 * control handler and handle namespace.
 *
 * @internal
 */
export class FacadeRpcServer extends RpcServer {
  /** Return (or create and attach) the shared `FacadeRpcServer` for `port`. */
  static forPort(port: object): FacadeRpcServer {
    let server = WeakMapPrototypeGet(_portServers, port);
    if (server === undefined) {
      server = new FacadeRpcServer(port);
      WeakMapPrototypeSet(_portServers, port, server);
    }
    return server;
  }

  /** Register a Facade's handlers on this server and start the port. */
  bindFacade(specifier: string, handlers: RpcHandlers): void {
    this.register(specifier, handlers);
    this.startPort();
  }

  protected override encodeResult(result: unknown): unknown {
    if (!(result instanceof FacadeHandle)) return result;
    const id = `__h${_nextHandleSeq++}`;
    this.register(id, {
      scalar: result._scalar(),
      streams: result._streams(),
      sinks: result._sinks(),
    });
    const streams = result._streamNames();
    const sinks = result._sinkNames();
    return {
      __handle: id,
      ...(streams.length > 0 ? { streams } : {}),
      ...(sinks.length > 0 ? { sinks } : {}),
    };
  }

  protected override createServeMessage(
    specifier: string,
    method: string,
    mode: FacadeServeMessage['mode'],
    trace: unknown,
  ): FacadeServeMessage | null {
    if (!_facadeServeOp.hasSubscribers) return null;
    const parent = sanitizeTraceCarrier(trace);
    return { specifier, method, mode, ...(parent ? { parent } : {}) };
  }
}
