/**
 * Internal transport-backed realm ports.
 *
 * Thread, process, and cluster realms expose MessagePort-compatible endpoints,
 * but their implementations are runtime transports rather than web messaging
 * globals. This module owns the shared transport lifecycle and the thread-realm
 * port used by realm bootstrap. Observers can tee the ordered frame stream at
 * its serialized boundary without changing primary delivery.
 *
 * @internal
 */
import { Event as PortEvent, EventTarget, _markEventTrusted } from '../../globals/eventtarget.ts';
import { MessageEvent, MessagePort } from '../../globals/messaging.ts';
import { serialize, deserialize } from 'internal:serializer';
import {
  decodeEnvelope,
  encodeEnvelope,
  EnvelopeKind,
  messageEnvelope,
  type Envelope,
} from 'internal:realm/envelope';
import { nativeSend, nativeSendDirect, nativeRecv, nativeRecvDecoded } from 'internal:thread-port';
import {
  sandboxPortRecv,
  sandboxPortRecvDecoded,
  sandboxPortSend,
  sandboxPortSendDirect,
} from 'internal:realm-native';
import {
  closeScheduledRealm,
  scheduledRealmRecv,
  scheduledRealmRecvDecoded,
  scheduledRealmSend,
  scheduledRealmSendDirect,
  recordRealmState,
} from 'internal:scheduler-native';
import { env } from 'internal:process';
import { createTransitChannel } from 'internal:transit-port';
import { ignoreWithdrawn, readable, refReads, removeRead, unrefReads } from 'internal:runtime/loop';
import {
  WeakMapCtor,
  WeakMapPrototypeGet,
  WeakMapPrototypeHas,
  WeakMapPrototypeSet,
} from 'internal:primordials';

type RawSendFn = (
  header: Uint8Array,
  data: Uint8Array,
  stores: Uint8Array[],
  ports: [number, number][],
  sabs?: SharedArrayBuffer[],
) => void;

type DirectSendFn = (
  header: Uint8Array,
  value: unknown,
  transferABs?: ArrayBuffer[],
  ports?: [number, number][],
) => void;

interface ControlChannel {
  post(
    kind: Envelope['kind'],
    correlation: number,
    message: unknown,
    transfer?: Transferable[],
    deliverWhenClosed?: boolean,
  ): void;
  postSerialized(
    kind: Envelope['kind'],
    correlation: number,
    sourceParts: readonly Uint8Array[],
  ): void;
  addHandler(
    handler: (envelope: Envelope, value: unknown) => boolean,
    options?: { first?: boolean },
  ): () => void;
  observe(observer: TransportObserver): () => void;
}

// Keep runtime control-frame sending, handling, and observation off the public
// port object so untrusted code inside a child Realm (which can access
// `globalThis.realmPort`) cannot forge, intercept, or observe control envelopes
// such as `Stdio`, `Coverage`, `Terminate`, `Call`, `ReplEval`, or
// `RpcResponse`.
const controlChannels = new WeakMapCtor<object, ControlChannel>();

/** Whether `port` has a private runtime control channel registered. @internal */
export function hasControlChannel(port: unknown): port is BaseTransportPort {
  return typeof port === 'object' && port !== null && WeakMapPrototypeHas(controlChannels, port);
}

/**
 * Register a runtime control-frame handler on `port` through its private
 * control channel.
 *
 * The handler returns `true` once it claims the frame. Keeping handler
 * registration off the port object prevents untrusted child code from
 * intercepting or swallowing control frames such as `Terminate` or `Call`.
 *
 * @internal
 */
export function addControlHandler(
  port: unknown,
  handler: (envelope: Envelope, value: unknown) => boolean,
  options: { first?: boolean } = {},
): () => void {
  if (typeof port !== 'object' || port === null) {
    throw new TypeError('addControlHandler: target is not a controllable Realm transport port');
  }
  const channel = WeakMapPrototypeGet(controlChannels, port);
  if (channel === undefined) {
    throw new TypeError('addControlHandler: target is not a controllable Realm transport port');
  }
  return channel.addHandler(handler, options);
}

/**
 * Observe a transport port's ordered frame stream at the serialized boundary
 * through its private control channel.
 *
 * @internal
 */
export function observePort(port: unknown, observer: TransportObserver): () => void {
  if (typeof port !== 'object' || port === null) {
    throw new TypeError('observePort: target is not an observable Realm transport port');
  }
  const channel = WeakMapPrototypeGet(controlChannels, port);
  if (channel === undefined) {
    throw new TypeError('observePort: target is not an observable Realm transport port');
  }
  return channel.observe(observer);
}

/**
 * Send runtime control traffic — a call, a result, a termination request, or
 * an RPC frame — over `port`'s private control channel.
 *
 * @internal
 */
export function postControl(
  port: unknown,
  kind: Envelope['kind'],
  correlation: number,
  message: unknown,
  transfer?: Transferable[],
): void {
  if (typeof port !== 'object' || port === null) return;
  const channel = WeakMapPrototypeGet(controlChannels, port);
  if (channel === undefined) {
    throw new TypeError('postControl: target is not a controllable Realm transport port');
  }
  channel.post(kind, correlation, message, transfer, false);
}

/**
 * Send a control frame even when application code has closed `port`.
 *
 * @internal
 */
export function postControlEvenIfClosed(
  port: unknown,
  kind: Envelope['kind'],
  correlation: number,
  message: unknown,
): void {
  if (typeof port !== 'object' || port === null) return;
  const channel = WeakMapPrototypeGet(controlChannels, port);
  if (channel === undefined) {
    throw new TypeError(
      'postControlEvenIfClosed: target is not a controllable Realm transport port',
    );
  }
  channel.post(kind, correlation, message, undefined, true);
}

/**
 * Send an already-serialized control payload over `port`'s private control
 * channel.
 *
 * @internal
 */
export function postSerializedControl(
  port: unknown,
  kind: Envelope['kind'],
  correlation: number,
  sourceParts: readonly Uint8Array[],
): void {
  if (typeof port !== 'object' || port === null) return;
  const channel = WeakMapPrototypeGet(controlChannels, port);
  if (channel === undefined) {
    throw new TypeError('postSerializedControl: target is not a controllable Realm transport port');
  }
  channel.postSerialized(kind, correlation, sourceParts);
}

// Retain control metadata only: payloads can contain secrets or application data.
const traceControl = env['FINO_TRACE_READINESS'] === '1';
let nextDiagnosticPort = 0;
const controlHistory: [number, number, string, number, number][] = [];

/** Direction relative to the observed transport endpoint. @internal */
export type TransportFrameDirection = 'outbound' | 'inbound';

/** Frame data available for filtering before copying its payload. @internal */
export interface TransportFrameMetadata extends Envelope {
  /** Order among frames seen by this port. */
  sequence: number;
  /** Whether the frame is leaving or entering this endpoint. */
  direction: TransportFrameDirection;
  /** Serialized payload and transfer-store bytes. */
  payloadBytes: number;
  /** Transferred `ArrayBuffer` backing stores. */
  arrayBufferTransfers: number;
  /** Transferred `MessagePort` channels. */
  portTransfers: number;
}

/** An observed frame with an independently owned copy of its serialized data. @internal */
export interface TransportFrame extends TransportFrameMetadata {
  parts: readonly Uint8Array[];
}

/** One lazy observer of a Realm port's frame stream. @internal */
export interface TransportObserver {
  /** Match inexpensive metadata before serialized data is copied. */
  filter?(metadata: TransportFrameMetadata): boolean;
  /** Consume each matching frame. */
  next(frame: TransportFrame): void;
  /** Receive observer failures without affecting live channel delivery. */
  error?(error: unknown): void;
}

interface TransportObservationInput {
  direction: TransportFrameDirection;
  envelope: Envelope;
  payloadBytes: number;
  arrayBufferTransfers: number;
  portTransfers: number;
  parts: readonly Uint8Array[];
}

function cloneObservedPart(part: Uint8Array): Uint8Array {
  const buf = part.buffer;
  if (buf instanceof ArrayBuffer && buf.resizable) {
    const copy = new Uint8Array(
      new ArrayBuffer(part.byteLength, { maxByteLength: buf.maxByteLength }),
    );
    copy.set(part);
    return copy;
  }
  return part.slice();
}

/**
 * Shared lifecycle and dispatch logic for transport-backed realm ports.
 *
 * This is an internal base for thread, process, and cluster realm ports.
 * Subclasses implement `postMessage()`, override `_onStart()` and `_onClose()`,
 * and call `_dispatchMessage()` from their drain logic.
 *
 * @internal
 */
export abstract class BaseTransportPort extends EventTarget {
  #observers = new Set<TransportObserver>();
  #sequence = 0;
  #diagnosticPort = traceControl ? ++nextDiagnosticPort : 0;
  #send: RawSendFn;
  #sendDirect?: DirectSendFn;

  constructor(send: RawSendFn, sendDirect?: DirectSendFn) {
    super();
    this.#send = send;
    this.#sendDirect = sendDirect;
    WeakMapPrototypeSet(controlChannels, this, {
      post: (kind, correlation, message, transfer, deliverWhenClosed) => {
        this.#postEnvelope({ kind, correlation }, message, transfer, deliverWhenClosed);
      },
      postSerialized: (kind, correlation, sourceParts) => {
        this.#postSerializedControl(kind, correlation, sourceParts);
      },
      addHandler: (handler, options) => this.#addControlHandler(handler, options),
      observe: (observer) => this.#addObserver(observer),
    });
  }

  #trace(stage: string, envelope?: Envelope): void {
    if (!traceControl) return;
    controlHistory.push([
      Date.now(),
      this.#diagnosticPort,
      stage,
      envelope?.kind ?? -1,
      envelope?.correlation ?? -1,
    ]);
    if (controlHistory.length > 64) controlHistory.shift();
    recordRealmState('transport', JSON.stringify(controlHistory));
  }

  /**
   * True once start() has run; _dispatchMessage drops messages while the port
   * is unstarted.
   *
   * @internal
   */
  protected _started = false;
  /**
   * True once the owner asked for runtime control frames before start(). Such
   * a port reads its transport early: control frames go to their handlers,
   * and application messages wait in {@link #early} until start().
   *
   * @internal
   */
  protected _controlBeforeStart = false;
  /** Application frames that arrived before start(), in arrival order. */
  #early: Parameters<BaseTransportPort['_dispatchMessage']>[] = [];
  /**
   * True after close(); subclass postMessage implementations check this to
   * silently ignore sends, and drain loops use it as their exit condition.
   *
   * @internal
   */
  protected _closed = false;
  /**
   * True once the transport behind this port is gone for good: its peer has
   * exited and the native handle it addressed has been released. Unlike
   * {@link close}, which only ends application messaging, release also drops
   * control frames that would otherwise be delivered after close, so no send
   * can reach a retired handle.
   *
   * @internal
   */
  protected _released = false;
  /**
   * Current onmessage handler, kept so reassignment can remove the previously
   * registered listener.
   *
   * @internal
   */
  #onmessage: ((ev: Event) => void) | null = null;
  /**
   * Handlers for runtime protocol frames.
   *
   * @internal
   */
  #controlHandlers = new Set<(envelope: Envelope, value: unknown) => boolean>();
  /**
   * Start delivery for this transport-backed port.
   *
   * Repeated calls and calls after close() are ignored. Subclasses are notified
   * through _onStart().
   */
  start(): void {
    if (this._started || this._closed) return;
    this._started = true;
    this.#trace('started');
    this._onStart();
    if (this.#early.length === 0) return;
    // Deliver what arrived early before anything read later, but after the
    // caller that started the port has finished attaching listeners.
    const early = this.#early.splice(0);
    queueMicrotask(() => {
      for (const frame of early) this._dispatchMessage(...frame);
    });
  }
  /**
   * Route runtime control frames to their handlers before start().
   *
   * A Realm's owner uses this for traffic that must not depend on whether the
   * application ever starts the port, such as a child's forwarded standard
   * output. Application messages still wait for start(), as before.
   *
   * @internal
   */
  _acceptControlBeforeStart(): void {
    if (this._controlBeforeStart || this._closed) return;
    this._controlBeforeStart = true;
    this._onControlBeforeStart();
  }
  /**
   * Subclass hook invoked when control frames are first accepted before start().
   *
   * @internal
   */
  protected _onControlBeforeStart(): void {}
  /**
   * Close this port and stop delivery.
   *
   * The first call dispatches a `close` event; later calls do not.
   */
  close(): void {
    const wasClosed = this._closed;
    this.#trace('closed');
    this._closed = true;
    this._started = false;
    this.#early.length = 0;
    this._onClose();
    // Tell listeners once that the channel is gone. The owning Realm closes its
    // port when the child exits or is terminated, so this is how users of the
    // port (such as a JSON-RPC peer) learn the other side is unreachable.
    if (!wasClosed) this.dispatchEvent(new PortEvent('close'));
  }
  /**
   * Retire the transport after its peer has exited.
   *
   * The port is marked released before it closes, so a send made from a
   * `close` listener, or from any later task or microtask, is dropped rather
   * than addressed to the released handle. Subclasses free the handle in
   * {@link _onRelease}. Repeated calls are ignored.
   *
   * @internal
   */
  _release(): void {
    if (this._released) return;
    this._released = true;
    this.close();
    this._onRelease();
  }
  /**
   * Subclass hook run once by {@link _release} after the port has closed.
   *
   * @internal
   */
  protected _onRelease(): void {}
  /**
   * Close the port when it leaves a `using` declaration's scope.
   */
  [Symbol.dispose](): void {
    this.close();
  }
  /**
   * Dispose asynchronously: equivalent to `close()` (through
   * `[Symbol.dispose]()`), so the value also works with `await using`.
   * Repeated disposal is harmless.
   */
  async [Symbol.asyncDispose](): Promise<void> {
    this[Symbol.dispose]();
  }
  /** Attach one frame-stream observer; exposed only via `observePort()`. */
  #addObserver(observer: TransportObserver): () => void {
    this.#observers.add(observer);
    return () => this.#observers.delete(observer);
  }

  /** Whether any `TransportObserver` is currently attached. @internal */
  protected _hasObservers(): boolean {
    return this.#observers.size > 0;
  }

  /** Offer one live frame to matching observers. */
  #observe(input: TransportObservationInput): void {
    const metadata: TransportFrameMetadata = {
      sequence: this.#sequence++,
      direction: input.direction,
      kind: input.envelope.kind,
      correlation: input.envelope.correlation,
      payloadBytes: input.payloadBytes,
      arrayBufferTransfers: input.arrayBufferTransfers,
      portTransfers: input.portTransfers,
    };
    for (const observer of this.#observers) {
      let matched = true;
      try {
        matched = observer.filter?.({ ...metadata }) ?? true;
      } catch (error) {
        this.#reportObserverError(observer, error);
        matched = false;
      }
      if (!matched) continue;
      try {
        observer.next({
          ...metadata,
          parts: input.parts.map(cloneObservedPart),
        });
      } catch (error) {
        this.#reportObserverError(observer, error);
      }
    }
  }

  #reportObserverError(observer: TransportObserver, error: unknown): void {
    try {
      observer.error?.(error);
    } catch {
      // An observer cannot break primary channel delivery.
    }
  }
  /**
   * Subclass hook invoked when start() transitions the port to started.
   *
   * @internal
   */
  protected _onStart(): void {}
  /**
   * Subclass hook invoked when close() runs.
   *
   * @internal
   */
  protected _onClose(): void {}
  /**
   * Whether this transport can move a live `MessagePort` to the far side.
   *
   * A transit channel is a pair of descriptors in one process, so only
   * transports that stay inside it can carry one. Declaring this up front means
   * the port is rejected before a channel is created for it, rather than after.
   *
   * @internal
   */
  protected _supportsPortTransfer(): boolean {
    return true;
  }
  /**
   * Whether this transport stays within the same OS process and may carry
   * per-message `SharedArrayBuffer` backing stores.
   *
   * @internal
   */
  protected _supportsSharedArrayBuffer(): boolean {
    return this._supportsPortTransfer();
  }
  /**
   * Serialize `message` and send it under `envelope`.
   *
   * Every transport shares this: the structured clone, the transfer-list rules,
   * and the envelope header are identical regardless of which channel carries
   * the bytes, so only `_send` differs between port types.
   *
   * @internal
   */
  #postEnvelope(
    envelope: Envelope,
    message: unknown,
    transferOrOpts?: Transferable[] | StructuredSerializeOptions,
    deliverWhenClosed = false,
  ): void {
    if (this._released || (this._closed && !deliverWhenClosed)) {
      this.#trace('send-closed', envelope);
      return;
    }
    this.#trace('sending', envelope);
    const rawTransfer: Transferable[] | undefined = Array.isArray(transferOrOpts)
      ? (transferOrOpts as Transferable[])
      : (transferOrOpts as StructuredSerializeOptions | undefined)?.transfer;
    let transferABs: ArrayBuffer[] | undefined;
    let portInfos: [number, number][] | undefined;
    if (rawTransfer !== undefined && rawTransfer.length > 0) {
      transferABs = [];
      portInfos = [];
      for (const item of rawTransfer) {
        if (item instanceof ArrayBuffer) {
          transferABs.push(item);
        } else if (item instanceof MessagePort) {
          if (!this._supportsPortTransfer()) {
            throw new TypeError(
              `${this.constructor.name} transfer list only supports ArrayBuffer values`,
            );
          }
          const { p2Handle, p2WakeReadFd, qHandle, qWakeReadFd } = (
            createTransitChannel as () => {
              p2Handle: number;
              p2WakeReadFd: number;
              qHandle: number;
              qWakeReadFd: number;
            }
          )();
          item._transferCrossThread(p2Handle, p2WakeReadFd);
          portInfos.push([qHandle, qWakeReadFd]);
        } else {
          throw new TypeError(
            `${this.constructor.name} transfer list only supports ArrayBuffer and MessagePort values`,
          );
        }
      }
    }
    if (this.#observers.size === 0 && this.#sendDirect !== undefined) {
      this.#sendDirect(
        encodeEnvelope(envelope),
        message,
        transferABs && transferABs.length > 0 ? transferABs : undefined,
        portInfos && portInfos.length > 0 ? portInfos : undefined,
      );
      this.#trace('sent', envelope);
      return;
    }
    const sabs: SharedArrayBuffer[] | undefined = this._supportsSharedArrayBuffer()
      ? []
      : undefined;
    const parts = (
      serialize as (v: unknown, t?: ArrayBuffer[], s?: SharedArrayBuffer[]) => Uint8Array[]
    )(message, transferABs && transferABs.length > 0 ? transferABs : undefined, sabs);
    const [data, ...stores] = parts;
    const ports = portInfos ?? [];
    this.#send(
      encodeEnvelope(envelope),
      data!,
      stores,
      ports,
      sabs && sabs.length > 0 ? sabs : undefined,
    );
    this.#trace('sent', envelope);
    if (this.#observers.size > 0) {
      this.#observe({
        direction: 'outbound',
        envelope,
        payloadBytes: parts.reduce((total, part) => total + part.byteLength, 0),
        arrayBufferTransfers: stores.length,
        portTransfers: ports.length,
        parts,
      });
    }
  }
  #postSerializedControl(
    kind: Envelope['kind'],
    correlation: number,
    sourceParts: readonly Uint8Array[],
  ): void {
    const envelope = { kind, correlation };
    if (this._closed) {
      this.#trace('send-closed', envelope);
      return;
    }
    this.#trace('sending', envelope);
    const parts = sourceParts.map((part) => part.slice());
    const [data, ...stores] = parts;
    if (data === undefined) throw new TypeError('Serialized control payload requires data');
    this.#send(encodeEnvelope(envelope), data, stores, []);
    this.#trace('sent', envelope);
    if (this.#observers.size > 0) {
      this.#observe({
        direction: 'outbound',
        envelope,
        payloadBytes: parts.reduce((total, part) => total + part.byteLength, 0),
        arrayBufferTransfers: stores.length,
        portTransfers: 0,
        parts,
      });
    }
  }
  /**
   * Send an application message.
   */
  postMessage(message: any, transferOrOpts?: Transferable[] | StructuredSerializeOptions): void {
    this.#postEnvelope(messageEnvelope(), message, transferOrOpts);
  }
  /**
   * Decode one incoming message and route it by envelope kind.
   *
   * RPC frames are settled against the pending-request registry and never
   * surface as events; everything else is dispatched to listeners. Subclasses
   * call this from their per-message drain loop.
   *
   * @internal
   */
  protected _dispatchMessage(
    buf: Uint8Array,
    stores?: Uint8Array[],
    ports: MessagePort[] = [],
    header?: Uint8Array,
    sabs?: SharedArrayBuffer[],
  ): void {
    const envelope = decodeEnvelope(header);
    if (!this._started) {
      if (this._closed || !this._controlBeforeStart) {
        this.#trace('receive-unstarted');
        return;
      }
      if (envelope.kind === EnvelopeKind.Message) {
        this.#early.push([buf, stores, ports, header, sabs]);
        return;
      }
    }
    this.#trace('received', envelope);
    if (this.#observers.size > 0) {
      const parts = stores === undefined ? [buf] : [buf, ...stores];
      this.#observe({
        direction: 'inbound',
        envelope,
        payloadBytes: parts.reduce((total, part) => total + part.byteLength, 0),
        arrayBufferTransfers: stores?.length ?? 0,
        portTransfers: ports.length,
        parts,
      });
    }
    let value: unknown;
    try {
      value = (
        deserialize as (b: Uint8Array, s?: Uint8Array[], sabs?: SharedArrayBuffer[]) => unknown
      )(
        buf,
        stores && stores.length > 0 ? stores : undefined,
        sabs && sabs.length > 0 ? sabs : undefined,
      );
    } catch (err) {
      this.#trace('decode-error', envelope);
      const event = new MessageEvent('messageerror', { data: err });
      _markEventTrusted(event);
      this.dispatchEvent(event);
      return;
    }
    if (envelope.kind !== EnvelopeKind.Message) {
      for (const handler of this.#controlHandlers) {
        if (handler(envelope, value)) {
          this.#trace('handled', envelope);
          return;
        }
      }
      this.#trace('unclaimed', envelope);
      // Unclaimed runtime protocol is dropped rather than surfaced. Delivering
      // it as a message would let application listeners see frames they have no
      // business seeing, and would resurrect the payload sniffing this replaced.
      return;
    }
    const event = new MessageEvent('message', {
      data: value,
      ports,
    });
    _markEventTrusted(event);
    this.dispatchEvent(event);
  }
  /**
   * Route an already-deserialized incoming message from the zero-copy fast path.
   *
   * Only called when started and no `TransportObserver` is attached.
   *
   * @internal
   */
  protected _dispatchDecodedMessage(
    ok: boolean,
    payload: unknown,
    ports: MessagePort[] = [],
    header?: Uint8Array,
  ): void {
    const envelope = decodeEnvelope(header);
    this.#trace('received', envelope);
    if (!ok) {
      this.#trace('decode-error', envelope);
      const event = new MessageEvent('messageerror', { data: payload });
      _markEventTrusted(event);
      this.dispatchEvent(event);
      return;
    }
    if (envelope.kind !== EnvelopeKind.Message) {
      for (const handler of this.#controlHandlers) {
        if (handler(envelope, payload)) {
          this.#trace('handled', envelope);
          return;
        }
      }
      this.#trace('unclaimed', envelope);
      return;
    }
    const event = new MessageEvent('message', {
      data: payload,
      ports,
    });
    _markEventTrusted(event);
    this.dispatchEvent(event);
  }
  /** Register a runtime protocol handler; exposed only via `addControlHandler()`. */
  #addControlHandler(
    handler: (envelope: Envelope, value: unknown) => boolean,
    options: { first?: boolean } = {},
  ): () => void {
    if (options.first === true) {
      this.#controlHandlers = new Set([handler, ...this.#controlHandlers]);
    } else {
      this.#controlHandlers.add(handler);
    }
    return () => {
      this.#controlHandlers.delete(handler);
    };
  }
  /**
   * Message handler property for transport-backed ports.
   *
   * Assigning a function registers it and starts the port.
   */
  get onmessage() {
    return this.#onmessage;
  }
  /**
   * Set or clear the message handler property.
   */
  set onmessage(fn: ((ev: Event) => void) | null) {
    if (this.#onmessage !== null) this.removeEventListener('message', this.#onmessage);
    this.#onmessage = typeof fn === 'function' ? fn : null;
    if (this.#onmessage !== null) {
      this.addEventListener('message', this.#onmessage);
      this.start();
    }
  }
}

/**
 * One frame as it arrives from a link: payload bytes, transferred port
 * descriptors, and the envelope header when the transport carries one.
 *
 * @internal
 */
export type RealmFrame = [
  bytes: Uint8Array[],
  ports: [number, number][],
  header?: Uint8Array,
  sabs?: SharedArrayBuffer[],
];

/**
 * One frame deserialized directly in native code on the unobserved fast path.
 *
 * @internal
 */
export type DecodedRealmFrame = [
  ok: boolean,
  payload: unknown,
  ports: [number, number][],
  header?: Uint8Array,
];

/**
 * One end of a realm message channel.
 *
 * A link owns nothing but the movement of bytes. Serialization, transfer-list
 * rules, envelope handling and event dispatch all live in the port, so adding a
 * transport means describing how its bytes travel — not reimplementing a port.
 *
 * @internal
 */
export interface RealmLink {
  /**
   * Which transport moves this link's bytes. Reported by `RealmPort.transport`
   * so a port's channel stays identifiable now that every transport shares one
   * port class.
   */
  readonly transport: 'parent' | 'scheduled' | 'sandbox' | 'process' | 'cluster';
  /**
   * Descriptor that becomes readable when frames arrive, or `-1` for links that
   * are pushed to from elsewhere rather than polled.
   */
  readonly wakeFd: number;
  /** Whether a live `MessagePort` can cross this link. */
  readonly supportsPortTransfer: boolean;
  send(
    header: Uint8Array,
    data: Uint8Array,
    stores: Uint8Array[],
    ports: [number, number][],
    sabs?: SharedArrayBuffer[],
  ): void;
  /** Optional zero-copy direct send when no `TransportObserver` is attached. */
  sendDirect?: DirectSendFn;
  /** Take every frame currently queued. */
  drain(): RealmFrame[];
  /** Optional direct-decoded drain when started and unobserved. */
  drainDecoded?(): DecodedRealmFrame[];
  /** Release transport-owned resources when the port closes. */
  close?(): void;
  /**
   * Free the handle this link addresses once its peer has exited. After this,
   * {@link send} must never be called; {@link RealmPort} guarantees that.
   */
  release?(): void;
}

/**
 * MessagePort-compatible endpoint over a {@link RealmLink}.
 *
 * Every realm transport — reactor-pooled, process, cluster — is this one class
 * with a different link. It is not a web global; application code should treat
 * `Realm.port` as a port-like object and use `MessagePort`/`MessageChannel` for
 * web-compatible channel messaging.
 *
 * @internal
 */
export class RealmPort extends BaseTransportPort {
  #link: RealmLink;
  #onmessageerror: ((ev: Event) => void) | null = null;

  constructor(link: RealmLink) {
    super(
      (header, data, stores, ports, sabs) => link.send(header, data, stores, ports, sabs),
      link.sendDirect
        ? (header, value, transferABs, ports) => link.sendDirect!(header, value, transferABs, ports)
        : undefined,
    );
    this.#link = link;
  }

  /** Which transport carries this port's messages. */
  get transport(): RealmLink['transport'] {
    return this.#link.transport;
  }

  /** @internal */
  protected override _supportsPortTransfer(): boolean {
    return this.#link.supportsPortTransfer;
  }

  /** Whether {@link #watchLoop} is running. */
  #watching = false;

  /** @internal */
  protected override _onStart(): void {
    if (this.#link.wakeFd < 0) return;
    // A started port holds its Realm open, as it always has.
    if (this.#watching) refReads(this.#link.wakeFd);
    else void this.#watchLoop();
  }

  /** @internal */
  protected override _onControlBeforeStart(): void {
    if (this.#link.wakeFd < 0 || this.#watching) return;
    // Reading early for control frames alone must not keep the Realm alive.
    unrefReads(this.#link.wakeFd);
    void this.#watchLoop();
  }

  /** @internal */
  protected override _onClose(): void {
    if (this.#link.wakeFd >= 0) {
      // Clear an early reader's unref so a reused descriptor number starts clean.
      refReads(this.#link.wakeFd);
      removeRead(this.#link.wakeFd);
    }
    this.#link.close?.();
  }

  /** @internal */
  protected override _onRelease(): void {
    this.#link.release?.();
  }

  /** Message error handler property. */
  get onmessageerror() {
    return this.#onmessageerror;
  }

  /** Set or clear the messageerror handler property. */
  set onmessageerror(fn: ((ev: Event) => void) | null) {
    if (this.#onmessageerror !== null)
      this.removeEventListener('messageerror', this.#onmessageerror);
    this.#onmessageerror = typeof fn === 'function' ? fn : null;
    if (this.#onmessageerror !== null) this.addEventListener('messageerror', this.#onmessageerror);
  }

  /**
   * Await readable() on the link's descriptor and drain on each signal.
   *
   * @internal
   */
  async #watchLoop(): Promise<void> {
    this.#watching = true;
    try {
      while (!this._closed) {
        // _onClose() withdraws the watch; the check below then ends the loop.
        await readable(this.#link.wakeFd).catch(ignoreWithdrawn);
        if (this._closed) break;
        this._drain();
      }
    } finally {
      this.#watching = false;
    }
  }

  /**
   * Dispatch every frame currently queued on the link.
   *
   * Realm completion drains synchronously before closing the port, so a final
   * response cannot lose a race with the separate completion signal.
   *
   * @internal
   */
  _drain(): void {
    if (this._started && !this._hasObservers() && this.#link.drainDecoded !== undefined) {
      for (const [ok, payload, portArr, header] of this.#link.drainDecoded()) {
        const ports =
          portArr.length > 0
            ? portArr.map(([handle, wakeFd]) => MessagePort._fromTransit(handle, wakeFd))
            : [];
        this._dispatchDecodedMessage(ok, payload, ports, header);
      }
      return;
    }
    for (const [byteArr, portArr, header, sabArr] of this.#link.drain()) {
      const [buf, ...stores] = byteArr;
      if (!buf) continue;
      const ports = portArr.map(([handle, wakeFd]) => MessagePort._fromTransit(handle, wakeFd));
      this._dispatchMessage(
        buf,
        stores.length > 0 ? stores : undefined,
        ports,
        header,
        sabArr && sabArr.length > 0 ? sabArr : undefined,
      );
    }
  }
}

/**
 * Link from a child realm back to whichever realm created it.
 *
 * @internal
 */
export function parentRealmLink(wakeFd: number): RealmLink {
  return {
    transport: 'parent',
    wakeFd,
    supportsPortTransfer: true,
    send: (header, data, stores, ports, sabs) =>
      (
        nativeSend as (
          h: Uint8Array,
          b: Uint8Array,
          s: Uint8Array[],
          p: [number, number][],
          sabs?: SharedArrayBuffer[],
        ) => void
      )(header, data, stores, ports, sabs),
    sendDirect: (header, value, transferABs, ports) =>
      (
        nativeSendDirect as (
          h: Uint8Array,
          v: unknown,
          t?: ArrayBuffer[],
          p?: [number, number][],
        ) => void
      )(header, value, transferABs, ports),
    drain: () => (nativeRecv as () => RealmFrame[])(),
    drainDecoded: () => (nativeRecvDecoded as () => DecodedRealmFrame[])(),
  };
}

/**
 * Link from a parent realm to one of its reactor-pooled children.
 *
 * @internal
 */
export function scheduledRealmLink(handle: number, wakeFd: number): RealmLink {
  return {
    transport: 'scheduled',
    wakeFd,
    supportsPortTransfer: true,
    send: (header, data, stores, ports, sabs) =>
      scheduledRealmSend(handle, header, data, stores, ports, sabs),
    sendDirect: (header, value, transferABs, ports) =>
      scheduledRealmSendDirect(handle, header, value, transferABs, ports),
    drain: () => scheduledRealmRecv(handle) as RealmFrame[],
    drainDecoded: () => scheduledRealmRecvDecoded(handle) as DecodedRealmFrame[],
    release: () => closeScheduledRealm(handle),
  };
}

/**
 * Link from a parent realm to a Linux sandbox realm.
 *
 * A sandbox realm owns a dedicated OS thread so its thread-scoped Landlock,
 * seccomp and cgroup controls never touch the reactor pool, but it is still in
 * this process — so a transit channel can cross it like any other same-process
 * transport.
 *
 * @internal
 */
export function sandboxRealmLink(handle: number, wakeFd: number): RealmLink {
  return {
    transport: 'sandbox',
    wakeFd,
    supportsPortTransfer: true,
    send: (header, data, stores, ports, sabs) =>
      (
        sandboxPortSend as (
          handle: number,
          h: Uint8Array,
          b: Uint8Array,
          s: Uint8Array[],
          p: [number, number][],
          sabs?: SharedArrayBuffer[],
        ) => void
      )(handle, header, data, stores, ports, sabs),
    sendDirect: (header, value, transferABs, ports) =>
      (
        sandboxPortSendDirect as (
          handle: number,
          h: Uint8Array,
          v: unknown,
          t?: ArrayBuffer[],
          p?: [number, number][],
        ) => void
      )(handle, header, value, transferABs, ports),
    drain: () => (sandboxPortRecv as (handle: number) => RealmFrame[])(handle),
    drainDecoded: () => (sandboxPortRecvDecoded as (handle: number) => DecodedRealmFrame[])(handle),
  };
}

/**
 * Port for a parent realm talking to a Linux sandbox realm.
 *
 * @internal
 */
export function createSandboxPort(wakeFd: number, handle: number): RealmPort {
  return new RealmPort(sandboxRealmLink(handle, wakeFd));
}

/**
 * Port for a child realm talking back to its creator.
 *
 * @internal
 */
export function createParentPort(wakeFd: number): RealmPort {
  return new RealmPort(parentRealmLink(wakeFd));
}

/**
 * Restricted application-facing facade over a child Realm's `RealmPort`.
 *
 * Exposes only application messaging (`postMessage`, `start`, `close`,
 * `onmessage`, `onmessageerror`, `EventTarget`, and `transport`) and never
 * exposes internal transport hooks (`_dispatchMessage`, `_drain`, `_release`)
 * or lets child code close or intercept the underlying runtime control channel.
 *
 * @internal
 */
export class PublicRealmPort extends EventTarget {
  readonly #port: RealmPort;
  #closed = false;
  #onmessage: ((ev: PortEvent) => void) | null = null;
  #onmessageerror: ((ev: PortEvent) => void) | null = null;

  constructor(port: RealmPort) {
    super();
    this.#port = port;
    const channel = WeakMapPrototypeGet(controlChannels, port);
    if (channel !== undefined) {
      WeakMapPrototypeSet(controlChannels, this, channel);
    }
    // Re-dispatch application events on this facade so `event.target` and
    // `event.currentTarget` never expose the underlying `RealmPort`.
    port.addEventListener('message', (ev) => {
      if (this.#closed) return;
      const incoming = ev as MessageEvent;
      const forwarded = new MessageEvent('message', {
        data: incoming.data,
        ports: incoming.ports as MessagePort[],
      });
      _markEventTrusted(forwarded);
      this.dispatchEvent(forwarded);
    });
    port.addEventListener('messageerror', (ev) => {
      if (this.#closed) return;
      const incoming = ev as MessageEvent;
      const forwarded = new MessageEvent('messageerror', { data: incoming.data });
      _markEventTrusted(forwarded);
      this.dispatchEvent(forwarded);
    });
    port.addEventListener('close', () => {
      if (this.#closed) return;
      this.#closed = true;
      this.dispatchEvent(new PortEvent('close'));
    });
  }

  /** Which transport carries this port's messages. */
  get transport(): RealmLink['transport'] {
    return this.#port.transport;
  }

  /** Send an application message to the owning Realm. */
  postMessage(message: any, transferOrOpts?: Transferable[] | StructuredSerializeOptions): void {
    if (this.#closed) return;
    this.#port.postMessage(message, transferOrOpts);
  }

  /** Start delivering queued application messages. */
  start(): void {
    if (this.#closed) return;
    this.#port.start();
  }

  /**
   * Close application messaging on this facade without tearing down the
   * runtime's own control-plane channel (such as `Terminate` delivery).
   */
  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    this.dispatchEvent(new PortEvent('close'));
  }

  /** Message handler property; assigning a function registers it and starts the port. */
  get onmessage(): ((ev: PortEvent) => void) | null {
    return this.#onmessage;
  }

  set onmessage(fn: ((ev: PortEvent) => void) | null) {
    if (this.#onmessage !== null) this.removeEventListener('message', this.#onmessage);
    this.#onmessage = typeof fn === 'function' ? fn : null;
    if (this.#onmessage !== null) {
      this.addEventListener('message', this.#onmessage);
      this.start();
    }
  }

  /** Message error handler property. */
  get onmessageerror(): ((ev: PortEvent) => void) | null {
    return this.#onmessageerror;
  }

  set onmessageerror(fn: ((ev: PortEvent) => void) | null) {
    if (this.#onmessageerror !== null) {
      this.removeEventListener('messageerror', this.#onmessageerror);
    }
    this.#onmessageerror = typeof fn === 'function' ? fn : null;
    if (this.#onmessageerror !== null) this.addEventListener('messageerror', this.#onmessageerror);
  }

  [Symbol.dispose](): void {
    this.close();
  }

  async [Symbol.asyncDispose](): Promise<void> {
    this[Symbol.dispose]();
  }
}

/**
 * Create a restricted public facade over `port` suitable for exposing on
 * `globalThis.realmPort` inside untrusted child Realms.
 *
 * @internal
 */
export function createPublicPortFacade(port: RealmPort): PublicRealmPort {
  return new PublicRealmPort(port);
}

/**
 * Port for a parent realm talking to a reactor-pooled child.
 *
 * @internal
 */
export function createScheduledPort(wakeFd: number, handle: number): RealmPort {
  return new RealmPort(scheduledRealmLink(handle, wakeFd));
}
