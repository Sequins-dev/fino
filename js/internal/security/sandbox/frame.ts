/**
 * internal:security/sandbox/frame — length-prefixed JSON frames between the
 * sandbox launcher and its parent.
 *
 * The parent and launcher exchange policy, report, and error frames across the
 * inherited socketpair. Each frame is a 4-byte little-endian length followed by
 * that many bytes of UTF-8 JSON. The launcher runs before any event loop, so
 * its side uses the blocking libc loops `readFrame()` and `writeFrame()`. The
 * parent must never block its Realm's reactor thread while the launcher starts
 * up, so it writes an `encodeFrame()` buffer through the runtime loop and
 * decodes replies with `FrameDecoder` as bytes arrive.
 *
 * This wire format is the handshake channel between the two ends of a sandbox
 * spawn. The parent sends the resolved policy as one frame; the freshly-forked
 * launcher reads it, applies each restriction, and reports back with a `report`
 * frame on success or an `error` frame if a stage failed. A clean EOF (the peer
 * closing its socket) is a first-class signal, not an error: it means the
 * launcher reached `execve` and the inherited fd was closed by exec, so
 * `readFrame` returns `null` and `FrameDecoder.finish()` accepts it rather
 * than throwing.
 *
 * Use this module only from the sandbox launcher/parent pair; it is not a
 * general-purpose IPC layer. There is no framing for partial JSON, no
 * backpressure, and no support for concurrent readers on one fd. Frame
 * payloads are limited to 1 MiB on both encode and decode; an oversized peer
 * length is rejected immediately after the header, before payload allocation.
 *
 * ```ts no_run
 *   import { writeFrame, readFrame } from 'internal:security/sandbox/frame';
 *
 *   // Launcher side: read the parent's policy, install it, then report.
 *   const policy = readFrame(launcherSock);
 *   if (policy === null) throw new Error('parent closed before sending a policy');
 *   writeFrame(launcherSock, { type: 'report', installed: [] });
 * ```
 *
 * @internal
 */
import { libc, errno } from './ffi.ts';
const EINTR = 4;
const EAGAIN = 11;
/** Maximum UTF-8 JSON payload carried by one sandbox handshake frame. */
export const MAX_SANDBOX_FRAME_BYTES = 1024 * 1024;
/** Write exactly `buf.length` bytes to `fd`, retrying short writes. */
function writeAll(fd: number, buf: Uint8Array): void {
  let offset = 0;
  while (offset < buf.length) {
    // The common one-write path must not allocate a view: the launcher uses it
    // after lowering RLIMIT_AS. Only a rare short write needs a new subarray.
    const chunk = offset === 0 ? buf : buf.subarray(offset);
    const n = Number(libc.symbols.write(fd, chunk, chunk.length));
    if (n < 0) {
      const e = errno();
      if (e === EINTR || e === EAGAIN) continue;
      throw new Error(`sandbox frame write failed: errno ${e}`);
    }
    if (n === 0) throw new Error('sandbox frame write returned 0');
    offset += n;
  }
}
/**
 * Read exactly `length` bytes from `fd`, retrying short reads.
 *
 * Returns `null` on a clean EOF before any byte of the requested run is read —
 * the caller uses this to distinguish "peer closed" (execve succeeded) from a
 * truncated frame.
 */
function readExactly(fd: number, length: number): Uint8Array | null {
  const out = new Uint8Array(length);
  let offset = 0;
  while (offset < length) {
    const chunk = out.subarray(offset);
    const n = Number(libc.symbols.read(fd, chunk, chunk.length));
    if (n < 0) {
      const e = errno();
      if (e === EINTR || e === EAGAIN) continue;
      throw new Error(`sandbox frame read failed: errno ${e}`);
    }
    if (n === 0) {
      if (offset === 0) return null;
      throw new Error('sandbox frame truncated by peer');
    }
    offset += n;
  }
  return out;
}
/**
 * Serialize `value` into one length-prefixed JSON frame without writing it.
 *
 * The returned buffer contains both the four-byte little-endian length and the
 * UTF-8 JSON payload. Preparing a frame separately lets the sandbox launcher do
 * all allocation before installing a restrictive `RLIMIT_AS`, then pass the
 * existing bytes to {@link writeEncodedFrame}.
 *
 * `value` follows `JSON.stringify` semantics and may throw for unsupported
 * values such as `BigInt`. A UTF-8 payload larger than
 * {@link MAX_SANDBOX_FRAME_BYTES} throws `RangeError` before the combined frame
 * is allocated.
 *
 * ```ts no_run
 * import { encodeFrame, writeEncodedFrame } from 'internal:security/sandbox/frame';
 *
 * const frame = encodeFrame({ type: 'ready' });
 * // Install allocation-sensitive policy here.
 * writeEncodedFrame(fd, frame);
 * ```
 *
 * @internal
 */
export function encodeFrame(value: unknown): Uint8Array {
  const payload = new TextEncoder().encode(JSON.stringify(value));
  if (payload.byteLength > MAX_SANDBOX_FRAME_BYTES) {
    throw new RangeError(`Sandbox frame payload exceeds ${MAX_SANDBOX_FRAME_BYTES} bytes`);
  }
  const frame = new Uint8Array(4 + payload.length);
  new DataView(frame.buffer).setUint32(0, payload.length, true);
  frame.set(payload, 4);
  return frame;
}
/**
 * Write a frame previously returned by {@link encodeFrame} to `fd`.
 *
 * No serialization or payload allocation occurs here. Short writes are retried,
 * as are `EINTR` and `EAGAIN`; other write failures throw.
 *
 * ```ts no_run
 * import { encodeFrame, writeEncodedFrame } from 'internal:security/sandbox/frame';
 *
 * writeEncodedFrame(fd, encodeFrame({ type: 'report', installed: [] }));
 * ```
 *
 * @internal
 */
export function writeEncodedFrame(fd: number, frame: Uint8Array): void {
  writeAll(fd, frame);
}
/**
 * Serialize `value` as a length-prefixed JSON frame and write it to `fd`.
 *
 * This is the ordinary convenience path combining {@link encodeFrame} and
 * {@link writeEncodedFrame}. `value` follows `JSON.stringify` semantics.
 * Writes retry short runs, `EINTR`, and `EAGAIN`, and throw on other failures.
 *
 * ```ts no_run
 * import { writeFrame } from 'internal:security/sandbox/frame';
 *
 * writeFrame(fd, { type: 'report', installed: [] });
 * ```
 *
 * @internal
 */
export function writeFrame(fd: number, value: unknown): void {
  writeEncodedFrame(fd, encodeFrame(value));
}
/**
 * Read one length-prefixed JSON frame from `fd`.
 *
 * Reads the 4-byte little-endian length header, then exactly that many bytes of
 * UTF-8 JSON, and returns the parsed value. A zero-length payload is returned as
 * an empty object `{}` rather than `undefined`, so callers can always branch on
 * the parsed frame's shape.
 *
 * Returns `null` when the peer closed the connection before sending another
 * frame (a clean EOF), which the parent reads as "the launcher execve'd". This
 * is the normal success path for a spawn: once the child image replaces the
 * launcher, the inherited socket is closed by exec and the next `readFrame`
 * observes EOF.
 *
 * Throws if the peer declares more than {@link MAX_SANDBOX_FRAME_BYTES}, before
 * allocating or reading the payload. It also throws if the peer closes
 * mid-frame — a header with no body, or a body truncated before the declared
 * length — and propagates any unrecoverable `read` errno. Malformed JSON in a
 * complete frame surfaces as a `JSON.parse` error.
 *
 * ```ts no_run
 *   import { readFrame } from 'internal:security/sandbox/frame';
 *
 *   const frame = readFrame(fd);
 *   if (frame === null) {
 *     // Peer execve'd — no report is coming; the child is running.
 *   } else {
 *     const msg = frame as { type: string };
 *     if (msg.type === 'error') throw new Error('launcher failed a setup stage');
 *   }
 * ```
 */
export function readFrame(fd: number): unknown | null {
  const header = readExactly(fd, 4);
  if (header === null) return null;
  const length = payloadLength(header, 0);
  if (length === 0) return {};
  const payload = readExactly(fd, length);
  if (payload === null) throw new Error('sandbox frame header without body');
  return JSON.parse(new TextDecoder().decode(payload));
}
/** The payload length a frame header at `offset` declares, refusing oversized frames. */
function payloadLength(bytes: Uint8Array, offset: number): number {
  const length = new DataView(bytes.buffer, bytes.byteOffset + offset, 4).getUint32(0, true);
  if (length > MAX_SANDBOX_FRAME_BYTES) {
    throw new RangeError(`Sandbox frame payload exceeds ${MAX_SANDBOX_FRAME_BYTES} bytes`);
  }
  return length;
}
/**
 * Incremental decoder for the frames {@link readFrame} reads, for a parent
 * that receives the launcher's bytes from the event loop in arbitrary chunks
 * instead of blocking on the socket.
 *
 * `push()` appends received bytes and `next()` returns the next complete
 * frame, parsed exactly as {@link readFrame} would, or `undefined` until one
 * has fully arrived. An oversized declared length throws as soon as its header
 * is complete. At end of input, `finish()` distinguishes a clean EOF between
 * frames from one that cut a frame short.
 *
 * ```ts no_run
 * import { FrameDecoder } from 'internal:security/sandbox/frame';
 *
 * const decoder = new FrameDecoder();
 * decoder.push(chunk);
 * const frame = decoder.next();
 * ```
 *
 * @internal
 */
export class FrameDecoder {
  #buffer = new Uint8Array(0);
  /** Append received bytes. */
  push(chunk: Uint8Array): void {
    if (chunk.byteLength === 0) return;
    if (this.#buffer.byteLength === 0) {
      this.#buffer = chunk.slice();
      return;
    }
    const joined = new Uint8Array(this.#buffer.byteLength + chunk.byteLength);
    joined.set(this.#buffer);
    joined.set(chunk, this.#buffer.byteLength);
    this.#buffer = joined;
  }
  /** The next complete frame, or `undefined` while one is still arriving. */
  next(): unknown | undefined {
    if (this.#buffer.byteLength < 4) return undefined;
    const length = payloadLength(this.#buffer, 0);
    if (this.#buffer.byteLength < 4 + length) return undefined;
    const payload = this.#buffer.subarray(4, 4 + length);
    this.#buffer = this.#buffer.slice(4 + length);
    return length === 0 ? {} : JSON.parse(new TextDecoder().decode(payload));
  }
  /** Account for end of input: throws when it cut a frame short. */
  finish(): void {
    if (this.#buffer.byteLength === 0) return;
    throw new Error(
      this.#buffer.byteLength < 4
        ? 'sandbox frame truncated by peer'
        : 'sandbox frame header without body',
    );
  }
}
