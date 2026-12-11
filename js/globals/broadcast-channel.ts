/**
 * BroadcastChannel global for one-to-many pub/sub across Realms.
 *
 * Channels are addressed purely by name: every `BroadcastChannel` constructed
 * with the same name — in this Realm, in a sibling Realm on the same thread,
 * or in a thread/process Realm with its own Isolate — receives every message
 * posted to that name, except that a sender never receives its own message.
 *
 * Delivery is always asynchronous and takes one of two paths. Peers in the
 * same Realm are handed the serialized bytes through an in-realm task queue
 * flushed on a subsequent event-loop turn. Peers in other Realms receive them
 * through the Rust-side global registry (`internal:broadcast`), which fans the
 * bytes out to every subscriber on the channel name and signals each one over
 * a wake pipe registered with `loop.readable`. Registry echoes of a Realm's
 * own messages carry the sending Realm's id and are silently dropped on
 * receipt, so each peer sees each message exactly once.
 *
 * BroadcastChannel does not accept a transfer list. Messages are serialized
 * through the runtime serializer, so functions, symbols, weak collections, and
 * other unsupported structured-clone values fail synchronously in
 * `postMessage()` with a `DataCloneError`. Deserialization failures from a
 * peer are reported as `messageerror` events with `data === null`.
 *
 * `BroadcastChannel` is installed as a global — no import is needed. Each
 * instance holds a live registry subscription until `close()` is called (or a
 * `using` declaration disposes it), so long-lived programs should close
 * channels they no longer need.
 *
 * ## Example
 *
 * ```typescript no_run
 *
 * const channel = new BroadcastChannel('cache-invalidations');
 * channel.onmessage = (event) => {
 *   console.log('invalidate', event.data.key);
 * };
 *
 * channel.postMessage({ key: 'users:42' });
 * channel.close();
 * ```
 *
 * HTML BroadcastChannel API:
 * https://html.spec.whatwg.org/multipage/web-messaging.html#broadcasting-to-other-browsing-contexts
 */
import { patchWebIdlInterface } from '../internal/globals/webidl.ts';
import { Event, EventTarget, _markEventTrusted } from './eventtarget.ts';
import { DOMException, structuredClone } from './encoding.ts';
import { Blob, File, _getBlobBytes } from './blob.ts';
import { serialize, deserialize } from 'internal:serializer';
import { subscribe, publish, receive, unsubscribe, wakeSubscriber } from 'internal:broadcast';
import { readable, removeRead } from 'internal:runtime/loop';
import { MessageEvent } from './messaging.ts';
// ---------------------------------------------------------------------------
// BroadcastChannel
// ---------------------------------------------------------------------------
function broadcastDataCloneError(message: string): DOMException {
  return new DOMException(message, 'DataCloneError');
}
function currentOrigin(): string {
  const location = (
    globalThis as {
      location?: {
        origin?: unknown;
      };
    }
  ).location;
  return location?.origin === undefined ? '' : String(location.origin);
}
const BROADCAST_ENVELOPE = '__finoBroadcastChannel';
const BROADCAST_HOST_TAG = '__finoBroadcastHost';
const REALM_ID = `${Date.now()}-${Math.random()}`;
const localChannels = new Map<string, Set<BroadcastChannel>>();
const pendingLocalTasks: Array<{
  target: BroadcastChannel;
  snapshot: unknown;
}> = [];
let localFlushScheduled = false;

function containsCrossRealmHostObject(value: unknown, seen = new WeakSet<object>()): boolean {
  if (value === null || typeof value !== 'object') return false;
  if (seen.has(value)) return false;
  seen.add(value);
  if (value instanceof Blob || value instanceof DOMException) return true;
  if (
    value instanceof Date ||
    value instanceof RegExp ||
    value instanceof Boolean ||
    value instanceof Number ||
    value instanceof String ||
    value instanceof ArrayBuffer ||
    (typeof SharedArrayBuffer !== 'undefined' && value instanceof SharedArrayBuffer) ||
    ArrayBuffer.isView(value)
  ) {
    return false;
  }
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      if (
        Object.prototype.hasOwnProperty.call(value, i) &&
        containsCrossRealmHostObject(value[i], seen)
      ) {
        return true;
      }
    }
    return false;
  }
  if (value instanceof Map) {
    for (const [k, v] of value) {
      if (containsCrossRealmHostObject(k, seen) || containsCrossRealmHostObject(v, seen)) {
        return true;
      }
    }
    return false;
  }
  if (value instanceof Set) {
    for (const v of value) {
      if (containsCrossRealmHostObject(v, seen)) return true;
    }
    return false;
  }
  const keys = Object.keys(value);
  for (let i = 0; i < keys.length; i++) {
    if (containsCrossRealmHostObject((value as Record<string, unknown>)[keys[i]!], seen)) {
      return true;
    }
  }
  return false;
}

function encodeCrossRealmHostObjects(
  value: unknown,
  seen = new WeakMap<object, unknown>(),
): unknown {
  if (value === null || typeof value !== 'object') return value;
  if (seen.has(value)) return seen.get(value);
  if (value instanceof File) {
    const encoded = {
      [BROADCAST_HOST_TAG]: 'File',
      name: value.name,
      type: value.type,
      lastModified: value.lastModified,
      bytes: _getBlobBytes(value),
    };
    seen.set(value, encoded);
    return encoded;
  }
  if (value instanceof Blob) {
    const encoded = {
      [BROADCAST_HOST_TAG]: 'Blob',
      type: value.type,
      bytes: _getBlobBytes(value),
    };
    seen.set(value, encoded);
    return encoded;
  }
  if (value instanceof DOMException) {
    const encoded = {
      [BROADCAST_HOST_TAG]: 'DOMException',
      message: value.message,
      name: value.name,
      stack: value.stack,
    };
    seen.set(value, encoded);
    return encoded;
  }
  if (
    value instanceof Date ||
    value instanceof RegExp ||
    value instanceof Boolean ||
    value instanceof Number ||
    value instanceof String ||
    value instanceof ArrayBuffer ||
    (typeof SharedArrayBuffer !== 'undefined' && value instanceof SharedArrayBuffer) ||
    ArrayBuffer.isView(value) ||
    value instanceof Error
  ) {
    return value;
  }
  if (Array.isArray(value)) {
    const out = new Array(value.length);
    seen.set(value, out);
    for (let i = 0; i < value.length; i++) {
      if (Object.prototype.hasOwnProperty.call(value, i)) {
        out[i] = encodeCrossRealmHostObjects(value[i], seen);
      }
    }
    return out;
  }
  if (value instanceof Map) {
    const out = new Map();
    seen.set(value, out);
    for (const [k, v] of value) {
      out.set(encodeCrossRealmHostObjects(k, seen), encodeCrossRealmHostObjects(v, seen));
    }
    return out;
  }
  if (value instanceof Set) {
    const out = new Set();
    seen.set(value, out);
    for (const v of value) {
      out.add(encodeCrossRealmHostObjects(v, seen));
    }
    return out;
  }
  const proto = Object.getPrototypeOf(value);
  const out = Object.create(proto === null ? null : Object.prototype) as Record<string, unknown>;
  seen.set(value, out);
  for (const key of Object.keys(value)) {
    out[key] = encodeCrossRealmHostObjects((value as Record<string, unknown>)[key], seen);
  }
  return out;
}

function decodeCrossRealmHostObjects(
  value: unknown,
  seen = new WeakMap<object, unknown>(),
): unknown {
  if (value === null || typeof value !== 'object') return value;
  if (seen.has(value)) return seen.get(value);
  const rec = value as Record<string, unknown>;
  const tag = rec[BROADCAST_HOST_TAG];
  if (tag === 'File') {
    const file = new File([rec.bytes as Uint8Array], String(rec.name ?? ''), {
      type: String(rec.type ?? ''),
      ...(typeof rec.lastModified === 'number' ? { lastModified: rec.lastModified } : {}),
    });
    seen.set(value, file);
    return file;
  }
  if (tag === 'Blob') {
    const blob = new Blob([rec.bytes as Uint8Array], { type: String(rec.type ?? '') });
    seen.set(value, blob);
    return blob;
  }
  if (tag === 'DOMException') {
    const err = new DOMException(String(rec.message ?? ''), String(rec.name ?? 'Error'));
    if (typeof rec.stack === 'string') err.stack = rec.stack;
    seen.set(value, err);
    return err;
  }
  if (
    value instanceof Date ||
    value instanceof RegExp ||
    value instanceof Boolean ||
    value instanceof Number ||
    value instanceof String ||
    value instanceof ArrayBuffer ||
    (typeof SharedArrayBuffer !== 'undefined' && value instanceof SharedArrayBuffer) ||
    ArrayBuffer.isView(value) ||
    value instanceof Error
  ) {
    return value;
  }
  if (Array.isArray(value)) {
    seen.set(value, value);
    for (let i = 0; i < value.length; i++) {
      if (Object.prototype.hasOwnProperty.call(value, i)) {
        value[i] = decodeCrossRealmHostObjects(value[i], seen);
      }
    }
    return value;
  }
  if (value instanceof Map) {
    const entries = Array.from(value.entries());
    value.clear();
    seen.set(value, value);
    for (const [k, v] of entries) {
      value.set(decodeCrossRealmHostObjects(k, seen), decodeCrossRealmHostObjects(v, seen));
    }
    return value;
  }
  if (value instanceof Set) {
    const items = Array.from(value.values());
    value.clear();
    seen.set(value, value);
    for (const v of items) {
      value.add(decodeCrossRealmHostObjects(v, seen));
    }
    return value;
  }
  seen.set(value, value);
  for (const key of Object.keys(rec)) {
    rec[key] = decodeCrossRealmHostObjects(rec[key], seen);
  }
  return value;
}

function enqueueLocalBroadcast(target: BroadcastChannel, snapshot: unknown): void {
  pendingLocalTasks.push({
    target,
    snapshot,
  });
  if (localFlushScheduled) return;
  localFlushScheduled = true;
  setTimeout(flushLocalBroadcasts, 0);
}
function flushLocalBroadcasts(): void {
  localFlushScheduled = false;
  const tasks = pendingLocalTasks.splice(0);
  for (const task of tasks) {
    task.target._deliverLocal(task.snapshot);
  }
  if (pendingLocalTasks.length > 0) {
    localFlushScheduled = true;
    setTimeout(flushLocalBroadcasts, 0);
  }
}
/**
 * One-to-many channel scoped by name across Fino Realms and Isolates.
 *
 * Constructing an instance subscribes it to the named channel; every other
 * live, unclosed subscriber with the same name receives messages posted to it,
 * delivered asynchronously as `message` events. The sender never receives its
 * own message. Payloads that a peer fails to deserialize surface as
 * `messageerror` events with `data === null` instead.
 *
 * Instances are `EventTarget`s, so `addEventListener('message', ...)` works
 * alongside the `onmessage` / `onmessageerror` handler properties. Each
 * instance owns a registry subscription and a wake-pipe watcher until
 * `close()` runs; the class also implements `Symbol.dispose`, so a `using`
 * declaration closes it automatically at end of scope.
 *
 * ```typescript no_run
 * const channel = new BroadcastChannel('updates');
 * channel.onmessage = (event) => console.log(event.data);
 * channel.postMessage({ ok: true });
 * channel.close();
 * ```
 */
export class BroadcastChannel extends EventTarget {
  /**
   * String-coerced channel name captured at construction; the subscription key
   * for both the local channel map and the Rust-side registry.
   *
   * @internal
   */
  readonly #name: string;
  /**
   * Subscriber handle returned by `internal:broadcast`'s `subscribe()`. Passed
   * to `publish` (so the registry can skip echoing to the sender), `receive`,
   * `wakeSubscriber`, and finally `unsubscribe` on close.
   *
   * @internal
   */
  readonly #handle: number;
  /**
   * Read end of this subscriber's wake pipe. The receive loop awaits
   * `readable(#wakeReadFd)` between deliveries; the registry writes to the
   * pipe when message bytes arrive, and `close()` writes to it (via
   * `wakeSubscriber`) so the loop can observe `#closed` and exit.
   *
   * @internal
   */
  readonly #wakeReadFd: number;
  /**
   * Set once by `close()` and never reset. Gates `postMessage()` (which throws
   * `InvalidStateError` when true), suppresses delivery of any bytes still in
   * flight, and tells the receive loop to exit and unsubscribe.
   *
   * @internal
   */
  #closed = false;
  #onmessage: ((ev: MessageEvent) => void) | null = null;
  #onmessageerror: ((ev: MessageEvent) => void) | null = null;
  /**
   * Handler invoked for successfully deserialized message events.
   *
   * Assigning a function registers it as an ordinary `message` listener, so it
   * runs in registration order relative to `addEventListener('message', ...)`
   * listeners and is skipped if an earlier listener calls
   * `stopImmediatePropagation()`. Assigning `null` (or any non-function)
   * clears it; reassigning replaces the previous handler.
   *
   * ```typescript no_run
   * const bc = new BroadcastChannel('events');
   * bc.onmessage = (event) => console.log(event.data);
   * ```
   */
  get onmessage() {
    return this.#onmessage;
  }
  set onmessage(fn: ((ev: MessageEvent) => void) | null) {
    if (this.#onmessage !== null) this.removeEventListener('message', this.#onmessage as any);
    this.#onmessage = typeof fn === 'function' ? fn : null;
    if (this.#onmessage !== null) this.addEventListener('message', this.#onmessage as any);
  }
  /**
   * Handler invoked when received bytes cannot be deserialized.
   *
   * The `MessageEvent` dispatched for these failures has `data === null` — the
   * original payload is unrecoverable. This is most likely when serializer
   * versions disagree across Isolates or a raw publisher sends malformed
   * bytes. Assignment semantics match `onmessage`: the handler is a regular
   * `messageerror` listener, and `null` clears it.
   *
   * ```typescript no_run
   * const bc = new BroadcastChannel('events');
   * bc.onmessageerror = () => console.warn('dropped an undecodable message');
   * ```
   */
  get onmessageerror() {
    return this.#onmessageerror;
  }
  set onmessageerror(fn: ((ev: MessageEvent) => void) | null) {
    if (this.#onmessageerror !== null)
      this.removeEventListener('messageerror', this.#onmessageerror as any);
    this.#onmessageerror = typeof fn === 'function' ? fn : null;
    if (this.#onmessageerror !== null)
      this.addEventListener('messageerror', this.#onmessageerror as any);
  }
  /**
   * Subscribe to a named broadcast channel.
   *
   * The name is string-coerced and matched exactly against peer channel names.
   * Construction registers a Rust-side subscriber and starts an asynchronous
   * receive loop on the next microtask, so messages published by peers can
   * arrive as soon as the current turn yields to the event loop; the loop and
   * the subscription are cleaned up by `close()`.
   *
   * Throws a `TypeError` if called with no arguments.
   *
   * ```typescript no_run
   * const bc = new BroadcastChannel('cache-invalidations');
   * bc.name; // "cache-invalidations"
   * ```
   */
  constructor(name: string) {
    if (arguments.length < 1) {
      throw new TypeError(
        "Failed to construct 'BroadcastChannel': 1 argument required, but only 0 present.",
      );
    }
    super();
    this.#name = String(name);
    const info = subscribe(this.#name) as {
      handle: number;
      wakeReadFd: number;
    };
    this.#handle = info.handle;
    this.#wakeReadFd = info.wakeReadFd;
    let channels = localChannels.get(this.#name);
    if (channels === undefined) {
      channels = new Set();
      localChannels.set(this.#name, channels);
    }
    channels.add(this);
    this.#startListening();
  }
  /**
   * Channel name used for subscription and publishing.
   *
   * Read-only; this is the string-coerced constructor argument and remains
   * available after `close()`.
   *
   * ```typescript no_run
   * new BroadcastChannel(123 as any).name; // "123"
   * ```
   */
  get name(): string {
    return this.#name;
  }
  /**
   * Publish a structured-clone-serializable message to peer subscribers.
   *
   * The message is serialized once, synchronously, then fanned out to every
   * other unclosed channel with the same name — same-Realm peers via the local
   * task queue, cross-Realm peers via the Rust registry. Delivery is always
   * asynchronous, and this channel never receives its own message. Mutating
   * the original value after `postMessage()` returns cannot affect what peers
   * observe.
   *
   * Transfer lists are not supported by BroadcastChannel. Throws
   * `InvalidStateError` if the channel is closed, `TypeError` if called with
   * no arguments, and `DataCloneError` if the value cannot be serialized
   * (functions, symbols, weak collections, and other unsupported
   * structured-clone values).
   *
   * ```typescript no_run
   * const bc = new BroadcastChannel('jobs');
   * bc.postMessage({ id: 1, state: 'ready' });
   * ```
   */
  postMessage(message: unknown): void {
    if (arguments.length < 1) {
      throw new TypeError(
        "Failed to execute 'postMessage' on 'BroadcastChannel': 1 argument required, but only 0 present.",
      );
    }
    if (this.#closed) throw new DOMException('BroadcastChannel is closed', 'InvalidStateError');
    // Validate and snapshot synchronously through structuredClone so host
    // objects (Blob, File, CryptoKey, DOMException) clone cleanly and
    // uncloneable values throw DataCloneError before any delivery is scheduled.
    let snapshot: unknown;
    try {
      snapshot = structuredClone(message);
    } catch (err) {
      throw err instanceof DOMException && err.name === 'DataCloneError'
        ? err
        : broadcastDataCloneError(err instanceof Error ? err.message : String(err));
    }
    const wireData = containsCrossRealmHostObject(snapshot)
      ? encodeCrossRealmHostObjects(snapshot)
      : snapshot;
    // serialize() returns [mainBytes, ...transferStores]; BroadcastChannel
    // does not support transfer, so we only need the main bytes.
    let serResult: Uint8Array[];
    try {
      serResult = (serialize as (v: unknown) => Uint8Array[])({
        [BROADCAST_ENVELOPE]: true,
        senderRealmId: REALM_ID,
        data: wireData,
      });
    } catch (err) {
      throw broadcastDataCloneError(err instanceof Error ? err.message : String(err));
    }
    const bytes = serResult[0]!;
    const channels = localChannels.get(this.#name);
    if (channels !== undefined) {
      for (const channel of channels) {
        if (channel !== this) enqueueLocalBroadcast(channel, snapshot);
      }
    }
    publish(this.#name, bytes, this.#handle);
  }
  /**
   * Close the channel and unregister the subscriber.
   *
   * After close the channel stops receiving: messages already in flight are
   * discarded on arrival, no further `message` or `messageerror` events fire,
   * and any subsequent `postMessage()` throws `InvalidStateError`. The receive
   * loop is woken so it can remove its read watcher and unsubscribe from the
   * Rust registry. The operation is idempotent — extra calls are no-ops.
   *
   * ```typescript no_run
   * const bc = new BroadcastChannel('jobs');
   * bc.close();
   * bc.close(); // no-op
   * ```
   */
  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    const channels = localChannels.get(this.#name);
    if (channels !== undefined) {
      channels.delete(this);
      if (channels.size === 0) localChannels.delete(this.#name);
    }
    // Write a byte to our own wake pipe so that any pending readable() call
    // in #receiveLoop resolves immediately.  The loop checks #closed after
    // waking and exits, then calls unsubscribe() to clean up the Rust side.
    wakeSubscriber(this.#handle);
  }
  /**
   * Disposes the channel by calling `close()`.
   *
   * This makes a channel usable with `using` declarations: the subscription is
   * released automatically when the block exits, even on early return or
   * throw. Behavior is identical to calling `close()` directly.
   *
   * ```typescript no_run
   * {
   *   using bc = new BroadcastChannel('scoped');
   *   bc.postMessage('hello');
   * } // closed here
   * ```
   */
  [Symbol.dispose](): void {
    this.close();
  }
  // ---------------------------------------------------------------------------
  // Internal loop
  // ---------------------------------------------------------------------------
  /**
   * Starts `#receiveLoop` from a resolved-promise microtask.
   *
   * Called once by the constructor. Deferring to a microtask guarantees the
   * constructor returns a fully initialized instance before the loop's first
   * `readable()` await can run, while still arming the subscription before the
   * current turn yields to the event loop.
   *
   * @internal
   */
  #startListening(): void {
    // Kick off the async receive loop in a microtask so the constructor returns
    // before any delivery attempt.
    Promise.resolve().then(() => this.#receiveLoop());
  }
  /**
   * Receive loop for messages arriving through the Rust registry.
   *
   * Each iteration awaits the wake pipe via `readable(#wakeReadFd)`, drains
   * every pending payload with `receive(#handle)`, and dispatches each one —
   * dropping registry echoes of this Realm's own messages by sender-id. The
   * loop exits when `close()` sets `#closed` and writes the wake byte, at
   * which point it removes the read watcher and unsubscribes the Rust-side
   * handle. Same-Realm deliveries bypass this loop entirely via the local
   * task queue.
   *
   * @internal
   */
  async #receiveLoop(): Promise<void> {
    while (!this.#closed) {
      // Wait until the wake pipe signals that a message has arrived (or that
      // close() was called — it writes a byte to unblock us).
      await readable(this.#wakeReadFd);
      if (this.#closed) break;
      const blobs = receive(this.#handle) as Uint8Array[];
      for (const bytes of blobs) {
        this.#deliverSerializedFromNative(bytes);
      }
    }
    // Loop exited — clean up the Rust subscription and any residual watcher.
    removeRead(this.#wakeReadFd);
    unsubscribe(this.#handle);
  }
  /**
   * Deliver a structuredClone snapshot queued by a same-Realm peer's
   * `postMessage()`.
   *
   * Each receiver gets an independent clone so sibling receivers cannot mutate
   * each other's payloads, and host objects (Blob, File, CryptoKey,
   * DOMException) preserve their runtime identity.
   *
   * @internal
   */
  _deliverLocal(snapshot: unknown): void {
    if (this.#closed) return;
    let data: unknown;
    try {
      data = structuredClone(snapshot);
    } catch {
      const ev = new MessageEvent('messageerror', {
        data: null,
        origin: currentOrigin(),
      });
      _markEventTrusted(ev);
      this.dispatchEvent(ev);
      return;
    }
    const ev = new MessageEvent('message', {
      data,
      origin: currentOrigin(),
    });
    _markEventTrusted(ev);
    this.dispatchEvent(ev);
  }
  #deliverSerializedFromNative(bytes: Uint8Array): void {
    if (this.#closed) return;
    const result = this.#deserializeEnvelope(bytes);
    if (!result.deliver) return;
    const ev = new MessageEvent('message', {
      data: result.data,
      origin: currentOrigin(),
    });
    _markEventTrusted(ev);
    this.dispatchEvent(ev);
  }
  #deserializeEnvelope(bytes: Uint8Array): { deliver: boolean; data?: unknown } {
    let value: unknown;
    try {
      value = deserialize(bytes);
    } catch {
      const ev = new MessageEvent('messageerror', {
        data: null,
        origin: currentOrigin(),
      });
      _markEventTrusted(ev);
      this.dispatchEvent(ev);
      return { deliver: false };
    }
    if (value !== null && typeof value === 'object') {
      const envelope = value as Record<string, unknown>;
      if (envelope[BROADCAST_ENVELOPE] === true) {
        if (envelope.senderRealmId === REALM_ID) return { deliver: false };
        return { deliver: true, data: decodeCrossRealmHostObjects(envelope.data) };
      }
    }
    return { deliver: true, data: decodeCrossRealmHostObjects(value) };
  }
}

patchWebIdlInterface(BroadcastChannel, {
  tag: 'BroadcastChannel',
  constructorLength: 1,
  enumerablePrototypeMembers: ['name', 'postMessage', 'close', 'onmessage', 'onmessageerror'],
  memberLengths: {
    postMessage: 1,
    close: 0,
  },
});
