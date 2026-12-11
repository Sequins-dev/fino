/**
 * internal:net/http/h1-wire — HTTP/1.x wire parsing, serialization, and
 * bump-allocated `Arena` scratch buffers.
 *
 * Implements incremental HTTP/1.1 request/response parsing (`parseRequest`,
 * `parseResponse`, `connectionParser`) and serialization (`serializeRequest`,
 * `serializeResponse`) over async byte iterables, keeping `Arena` local to
 * the HTTP/1.x wire layer.
 *
 * Learn more:
 * - RFC 9112 (HTTP/1.1): https://www.rfc-editor.org/rfc/rfc9112
 * - RFC 9110 (HTTP Semantics): https://www.rfc-editor.org/rfc/rfc9110
 *
 * @internal
 */
import { asByteView, concatBytes } from 'fino:bytes';
import { isBodylessStatus, responseHasBody } from './semantics.ts';
import { decodeUtf8, encodeUtf8 } from 'internal:encoding';
import { Headers, _headerTokenList, _parseHeaderLine, _parseHeaders } from './headers.ts';
import {
  HTTP_INTERNAL as INTERNAL,
  Request,
  Response,
  _emptyBody,
  registerWireParsers,
  type AsyncByteIterable,
  type AsyncByteSource,
} from './message.ts';

type BodyFraming =
  | { type: 'fixed'; length: number }
  | { type: 'chunked' }
  | { type: 'eof' }
  | { type: 'none' };

const CR = 13;
const LF = 10;
const SPACE = 32;
const LAST_CHUNK_BYTES = new Uint8Array([48, CR, LF, CR, LF]);
const MAX_HEADER_SIZE = 64 * 1024;
const MAX_CHUNK_LINE_SIZE = 8 * 1024;
const MAX_TRAILER_COUNT = 100;
const MAX_TRAILER_SIZE = 64 * 1024;
const MAX_CHUNK_SLICE = 64 * 1024;
const KNOWN_TRANSFER_CODINGS = new Set([
  'chunked',
  'compress',
  'deflate',
  'gzip',
  'x-compress',
  'x-gzip',
]);

/**
 * Error thrown when an HTTP/1.x wire message violates RFC 9112 syntax or
 * framing rules (distinct from clean connection EOF).
 *
 * @internal
 */
export class HttpParseError extends Error {
  readonly status: number;
  constructor(message: string, status: number = 400) {
    super(message);
    this.name = 'HttpParseError';
    this.status = status;
  }
}

function _makeTrailersDeferred(): {
  resolve: (h: Headers) => void;
  reject: (e: Error) => void;
  promise: Promise<Headers>;
} {
  const deferred = Promise.withResolvers<Headers>();
  // Prevent unhandled rejections when callers consume the body without awaiting `msg.trailers`.
  deferred.promise.catch(() => {});
  return deferred;
}
// ---------------------------------------------------------------------------
// Arena: per-connection bump allocator
// ---------------------------------------------------------------------------
/**
 * Bump allocator backed by a single ArrayBuffer.
 *
 * Each `alloc(n)` returns a `Uint8Array` view at the current cursor, advances
 * the cursor by `n`, and never allocates a new backing store. `reset()` sets
 * the cursor back to zero, logically freeing all previous allocations in O(1).
 *
 * Used to eliminate per-message allocations for HTTP/1.1 request and response
 * encoding. All bytes written into arena views are consumed by `write(2)`
 * before `reset()` is called, so there is no aliasing hazard. If the arena is
 * full, `alloc()` falls back to a regular `new Uint8Array(n)` — no failure
 * mode.
 *
 * The FFI layer correctly handles the non-zero `byteOffset` of arena views
 * when they are passed to `write(2)` as `buffer` arguments.
 *
 * ```ts no_run
 * const arena = new Arena(4096);
 * const bytes = arena.alloc(128);
 * arena.reset();
 * ```
 */
export class Arena {
  #buf: ArrayBuffer;
  #cursor: number;
  /**
   * Create an arena with the requested backing-buffer size.
   *
   * ```ts no_run
   * const arena = new Arena(65536);
   * ```
   */
  constructor(size: number = 8192) {
    this.#buf = new ArrayBuffer(size);
    this.#cursor = 0;
  }
  /**
   * Allocate a `Uint8Array` view of `n` bytes.
   *
   * If the arena has insufficient remaining space, this returns a standalone
   * `Uint8Array` instead of throwing. Previously returned arena views are
   * invalidated logically by `reset()` but not zeroed.
   *
   * ```ts no_run
   * const header = arena.alloc(64);
   * ```
   */
  alloc(n: number): Uint8Array {
    if (this.#cursor + n > this.#buf.byteLength) {
      return new Uint8Array(n);
    }
    const view = new Uint8Array(this.#buf, this.#cursor, n);
    this.#cursor += n;
    return view;
  }
  /**
   * Reset the allocation cursor to the beginning of the backing buffer.
   *
   * Call this only after all views allocated from the arena have been consumed.
   *
   * ```ts no_run
   * arena.reset();
   * ```
   */
  reset(): void {
    this.#cursor = 0;
  }
}
// ---------------------------------------------------------------------------
// Internal: buffered reader over an async iterable of chunks
// ---------------------------------------------------------------------------
/**
 * Wraps an async iterable of ArrayBuffer / Uint8Array chunks into a stateful
 * reader that supports:
 *   - readUntilDoubleCRLF()  — consumes bytes until "\r\n\r\n"
 *   - bodyIterator(contentLength | null)  — returns an async iterable
 *     that yields remaining body data (either fixed-length or until EOF).
 */
function _createReader(source: AsyncByteSource) {
  const iter = source[Symbol.asyncIterator]();
  let buf: Uint8Array | null = null;
  let offset = 0;
  let done = false;
  function _findDoubleCRLF(bytes: Uint8Array, start: number = 0): number {
    const limit = bytes.byteLength - 3;
    let i = start;
    while (i < limit) {
      const cr = bytes.indexOf(CR, i);
      if (cr < 0 || cr >= limit) return -1;
      if (bytes[cr + 1] === LF && bytes[cr + 2] === CR && bytes[cr + 3] === LF) {
        return cr + 4;
      }
      i = cr + 1;
    }
    return -1;
  }
  /** Pull the next chunk from the upstream iterator. */
  async function pull(): Promise<boolean> {
    if (done) return false;
    const result = await iter.next();
    if (result.done) {
      done = true;
      return false;
    }
    const v = result.value;
    buf = asByteView(v);
    offset = 0;
    return true;
  }
  /** Return currently buffered but un-consumed bytes (may be empty). */
  function remaining(): Uint8Array | null {
    if (buf === null || offset >= buf.byteLength) return null;
    return buf.subarray(offset);
  }
  /**
   * Read bytes until the header terminator "\r\n\r\n" is found.
   * Returns a single Uint8Array containing everything up to and including the
   * terminator.  Any bytes after the terminator are kept in the internal buffer
   * for subsequent body reads.
   */
  async function readUntilDoubleCRLF(): Promise<Uint8Array> {
    // Fast path: CRLFCRLF is entirely within the current chunk — no allocation.
    const rem = remaining();
    if (rem !== null && rem.byteLength > 3) {
      const headerEnd = _findDoubleCRLF(rem, 0);
      if (headerEnd >= 0) {
        offset += headerEnd;
        return rem.subarray(0, headerEnd);
      }
    }
    // Slow path: headers span chunk boundaries (rare for typical HTTP traffic).
    const parts: Uint8Array[] = [];
    let totalLen = 0;
    while (true) {
      const r = remaining();
      if (r !== null && r.byteLength > 0) {
        const prefixLen = totalLen;
        parts.push(r);
        totalLen += r.byteLength;
        buf = null;
        offset = 0;
        const joined = parts.length === 1 ? r : _concat(parts, totalLen);
        const searchEnd = Math.min(joined.byteLength, MAX_HEADER_SIZE);
        const headerEnd = _findDoubleCRLF(
          joined.subarray(0, searchEnd),
          Math.max(0, prefixLen - 3),
        );
        if (headerEnd >= 0) {
          const consumedFromCurrent = headerEnd - prefixLen;
          buf = r;
          offset = consumedFromCurrent;
          return joined.subarray(0, headerEnd);
        }
        if (totalLen > MAX_HEADER_SIZE) {
          throw new HttpParseError(
            'HTTP header section exceeds ' + MAX_HEADER_SIZE + ' bytes',
            431,
          );
        }
      }
      if (!(await pull())) {
        throw new Error('Unexpected end of stream before header terminator');
      }
    }
  }
  function readUntilDoubleCRLFBuffered(): Uint8Array | null {
    const rem = remaining();
    if (rem === null) return null;
    const headerEnd = _findDoubleCRLF(rem);
    if (headerEnd < 0) return null;
    const start = offset;
    offset += headerEnd;
    return rem.subarray(0, headerEnd);
  }
  /**
   * Return an async iterable that yields body data chunks.
   *
   * @param {number|null} contentLength  Known length, or null for read-until-EOF.
   */
  function bodyIterator(contentLength: number | null): AsyncByteIterable {
    let bytesLeft = contentLength;
    const iterator: AsyncIterator<Uint8Array> & AsyncByteIterable = {
      [Symbol.asyncIterator]() {
        return iterator;
      },
      async next(): Promise<IteratorResult<Uint8Array>> {
        // Fixed-length body — stop when we've emitted enough bytes.
        if (bytesLeft !== null && bytesLeft <= 0) {
          return {
            done: true,
            value: undefined,
          };
        }
        // Drain any leftover bytes from the header read first.
        const rem = remaining();
        if (rem !== null && rem.byteLength > 0) {
          if (bytesLeft !== null) {
            const take = Math.min(rem.byteLength, bytesLeft);
            const slice = rem.subarray(0, take);
            bytesLeft -= take;
            if (take === rem.byteLength) {
              buf = null;
              offset = 0;
            } else {
              buf = rem;
              offset = take;
            }
            return {
              done: false,
              value: slice,
            };
          }
          buf = null;
          offset = 0;
          return {
            done: false,
            value: rem,
          };
        }
        // Pull from upstream. A fixed-length body cut short by EOF is
        // incomplete (RFC 9112 section 8), never a clean end.
        if (!(await pull())) {
          if (bytesLeft !== null)
            throw new Error(`Unexpected end of stream with ${bytesLeft} body bytes left`);
          return {
            done: true,
            value: undefined,
          };
        }
        const current = buf;
        if (current === null) {
          if (bytesLeft !== null)
            throw new Error(`Unexpected end of stream with ${bytesLeft} body bytes left`);
          return {
            done: true,
            value: undefined,
          };
        }
        const chunk = current.subarray(offset);
        if (bytesLeft !== null) {
          const take = Math.min(chunk.byteLength, bytesLeft);
          const slice = chunk.subarray(0, take);
          bytesLeft -= take;
          if (take === chunk.byteLength) {
            buf = null;
            offset = 0;
          } else {
            // More data than needed — keep the rest in buffer for the next
            // consumer (e.g. the next request header on keep-alive).
            offset += take;
          }
          return {
            done: false,
            value: slice,
          };
        }
        buf = null;
        offset = 0;
        return {
          done: false,
          value: chunk,
        };
      },
    };
    return iterator;
  }
  /**
   * Return an async iterable that decodes chunked transfer-encoding.
   *
   * Each HTTP chunk is: <hex-size>\r\n<data>\r\n
   * Terminated by a zero-length chunk: 0\r\n[trailer-headers]\r\n
   *
   * Optional callbacks: onTrailers is called with any parsed trailer headers
   * when the terminal chunk is reached. onError is called if iteration fails
   * before trailers are resolved, so callers can reject a trailer deferred.
   */
  function chunkedBodyIterator(
    onTrailers?: (h: Headers) => void,
    onError?: (e: Error) => void,
  ): AsyncByteIterable {
    let finished = false;
    let chunkRemaining = 0;
    // Internal byte-level helpers.
    async function ensureData(): Promise<void> {
      while (buf === null || offset >= buf.byteLength) {
        if (!(await pull())) throw new Error('Unexpected end of chunked stream');
      }
    }
    async function readByte(): Promise<number> {
      await ensureData();
      const current = buf;
      if (current === null) throw new Error('Unexpected end of chunked stream');
      return current[offset++] ?? 0;
    }
    // Read bytes until CRLF and return them as a Uint8Array (excluding CRLF),
    // rejecting lines longer than `maxBytes` without buffering unbounded data.
    async function readLine(maxBytes: number): Promise<Uint8Array> {
      // Synchronous single-chunk fast path: CRLF is already in `buf`.
      if (buf !== null && offset < buf.byteLength) {
        const start = offset;
        const limit = Math.min(buf.byteLength, start + maxBytes + 1);
        const cr = buf.indexOf(CR, start);
        if (cr >= 0 && cr < limit) {
          if (cr - start > maxBytes) {
            throw new Error(`HTTP chunk line exceeds ${maxBytes} bytes`);
          }
          if (cr + 1 < buf.byteLength) {
            if (buf[cr + 1] !== LF) {
              throw new Error('Expected LF after CR in chunk size line');
            }
            offset = cr + 2;
            return buf.subarray(start, cr);
          }
        }
      }
      const parts: Uint8Array[] = [];
      let total = 0;
      while (true) {
        await ensureData();
        const current = buf;
        if (current === null) throw new Error('Unexpected end of chunked stream');
        const start = offset;
        const limit = Math.min(current.byteLength, start + (maxBytes - total) + 1);
        const cr = current.indexOf(CR, start);
        if (cr >= 0 && cr < limit) {
          const len = cr - start;
          if (total + len > maxBytes) {
            throw new Error(`HTTP chunk line exceeds ${maxBytes} bytes`);
          }
          offset = cr + 1;
          let lf: number;
          if (offset < current.byteLength) {
            lf = current[offset++]!;
          } else {
            lf = await readByte();
          }
          if (lf !== LF) throw new Error('Expected LF after CR in chunk size line');
          if (parts.length === 0) return current.subarray(start, cr);
          parts.push(current.subarray(start, cr));
          total += len;
          return _concat(parts, total);
        }
        offset = limit;
        const len = offset - start;
        if (total + len > maxBytes) {
          throw new Error(`HTTP chunk line exceeds ${maxBytes} bytes`);
        }
        parts.push(current.subarray(start, offset));
        total += len;
      }
    }
    async function doNext(): Promise<IteratorResult<Uint8Array>> {
      if (finished)
        return {
          done: true,
          value: undefined,
        };
      if (chunkRemaining === 0) {
        // Read the chunk-size line.
        const sizeLine = await readLine(MAX_CHUNK_LINE_SIZE);
        const chunkSize = _parseChunkSizeLine(sizeLine);
        if (chunkSize === 0) {
          // Terminal chunk — parse optional trailer headers, then consume the
          // final CRLF. Trailers look like headers: "Name: value\r\n" lines
          // terminated by an empty "\r\n" line. Per RFC 9112 §7.1, the trailer
          // section must be consumed to keep the keep-alive pipeline in sync.
          const trailerHeaders = onTrailers ? new Headers() : null;
          let trailerCount = 0;
          let trailerBytes = 0;
          while (true) {
            const remainingTrailerBytes = MAX_TRAILER_SIZE - trailerBytes;
            if (remainingTrailerBytes < 0) {
              throw new Error(`HTTP trailer section exceeds ${MAX_TRAILER_SIZE} bytes`);
            }
            const trailerLine = await readLine(
              Math.min(MAX_CHUNK_LINE_SIZE, remainingTrailerBytes),
            );
            if (trailerLine.byteLength === 0) break;
            trailerCount++;
            if (trailerCount > MAX_TRAILER_COUNT) {
              throw new Error(`HTTP trailer header count exceeds ${MAX_TRAILER_COUNT}`);
            }
            trailerBytes += trailerLine.byteLength + 2;
            if (trailerBytes > MAX_TRAILER_SIZE) {
              throw new Error(`HTTP trailer section exceeds ${MAX_TRAILER_SIZE} bytes`);
            }
            if (trailerHeaders !== null) {
              const { name, value } = _parseHeaderLine(decodeUtf8(trailerLine));
              trailerHeaders.append(name, value);
            }
          }
          finished = true;
          onTrailers?.(trailerHeaders ?? new Headers());
          return {
            done: true,
            value: undefined,
          };
        }
        chunkRemaining = chunkSize;
      }
      // Stream the chunk in bounded slices rather than buffering the entire declared size.
      await ensureData();
      const current = buf;
      if (current === null) throw new Error('Unexpected end of chunked stream');
      const avail = current.byteLength - offset;
      const take = Math.min(avail, chunkRemaining, MAX_CHUNK_SLICE);
      const data = current.subarray(offset, offset + take);
      offset += take;
      chunkRemaining -= take;
      if (chunkRemaining === 0) {
        if (buf !== null && offset + 2 <= buf.byteLength) {
          const cr = buf[offset]!;
          const lf = buf[offset + 1]!;
          offset += 2;
          if (cr !== CR || lf !== LF) {
            throw new Error('Expected CRLF after chunk data');
          }
        } else {
          const cr = await readByte();
          const lf = await readByte();
          if (cr !== CR || lf !== LF) {
            throw new Error('Expected CRLF after chunk data');
          }
        }
      }
      return {
        done: false,
        value: data,
      };
    }
    const iterator: AsyncIterator<Uint8Array> & AsyncByteIterable = {
      [Symbol.asyncIterator]() {
        return iterator;
      },
      async next(): Promise<IteratorResult<Uint8Array>> {
        try {
          return await doNext();
        } catch (e) {
          onError?.(e instanceof Error ? e : new Error(String(e)));
          throw e;
        }
      },
    };
    return iterator;
  }
  return {
    readUntilDoubleCRLF,
    readUntilDoubleCRLFBuffered,
    bodyIterator,
    chunkedBodyIterator,
  };
}
function _isProtocolToken(str: string, start: number, end: number): boolean {
  if (start >= end) return false;
  for (let i = start; i < end; i++) {
    const c = str.charCodeAt(i);
    if (c <= 32 || c >= 127 || c === 44 || c === 58 || c === 59) return false;
  }
  return true;
}

function _parseRequestLine(firstLine: string): {
  method: string;
  path: string;
  version: string;
} {
  const sp1 = firstLine.indexOf(' ');
  if (sp1 <= 0 || !_isProtocolToken(firstLine, 0, sp1)) {
    throw new Error('Malformed request line: expected method');
  }
  const sp2 = firstLine.indexOf(' ', sp1 + 1);
  if (sp2 < 0) {
    if (sp1 + 1 >= firstLine.length) {
      throw new Error('Malformed request line: missing request target');
    }
    throw new Error('Malformed request line: expected space after request target');
  }
  if (sp2 === sp1 + 1) {
    throw new Error('Malformed request line: missing request target');
  }
  const versionStart = sp2 + 1;
  const len = firstLine.length;
  if (!_isProtocolToken(firstLine, versionStart, len)) {
    throw new Error('Malformed request line: unexpected data after HTTP version');
  }
  const rawMethod = firstLine.slice(0, sp1);
  let hasLower = false;
  for (let i = 0; i < rawMethod.length; i++) {
    const c = rawMethod.charCodeAt(i);
    if (c >= 97 && c <= 122) {
      hasLower = true;
      break;
    }
  }
  return {
    method: hasLower ? rawMethod.toUpperCase() : rawMethod,
    path: firstLine.slice(sp1 + 1, sp2),
    version: firstLine.slice(versionStart),
  };
}
function _trustedPathFromTarget(target: string): string | undefined {
  if (!target.startsWith('/')) return undefined;
  const q = target.indexOf('?');
  const pathname = q < 0 ? target : target.slice(0, q);
  for (let i = 0; i < pathname.length; i++) {
    const c = pathname.charCodeAt(i);
    // Defer to URL parsing for dot-segments, backslashes, fragments, or control/non-ASCII chars.
    if (c <= 32 || c >= 127 || c === 92 || c === 35) return undefined;
    if (c === 46 && i > 0 && pathname.charCodeAt(i - 1) === 47) return undefined;
  }
  return pathname;
}
function _urlFromRequestTarget(path: string, headers: Headers): string {
  const host = headers.get('host');
  // RFC 7230 §5.3.4: asterisk-form ('*') is used by OPTIONS and must not be
  // combined with a host to form a URL. Use a synthetic absolute URL so the
  // Request object is always parseable, but expose the raw target via pathname.
  if (path === '*') return host ? 'http://' + host + '/*' : 'http://unknown/*';
  return host ? 'http://' + host + path : path;
}
/** @internal Parse an HTTP response status line into version, status, and text.
 *
 * Throws when the line is missing required spaces or when the status is outside
 * the parser's accepted 100-999 range.
 *
 * ```ts no_run
 * const line = _parseResponseLine('HTTP/1.1 200 OK');
 * ```
 */
export function _parseResponseLine(firstLine: string): {
  version: string;
  status: number;
  statusText: string;
} {
  const sp1 = firstLine.indexOf(' ');
  if (sp1 <= 0 || !_isProtocolToken(firstLine, 0, sp1)) {
    throw new Error('Malformed response line: expected HTTP version');
  }
  const version = firstLine.slice(0, sp1);
  const statusStart = sp1 + 1;
  const len = firstLine.length;
  const sp2 = firstLine.indexOf(' ', statusStart);
  const statusEnd = sp2 < 0 ? len : sp2;
  if (statusEnd - statusStart !== 3) {
    throw new Error('Malformed response line: invalid status');
  }
  const d0 = firstLine.charCodeAt(statusStart) - 48;
  const d1 = firstLine.charCodeAt(statusStart + 1) - 48;
  const d2 = firstLine.charCodeAt(statusStart + 2) - 48;
  if (d0 < 1 || d0 > 9 || d1 < 0 || d1 > 9 || d2 < 0 || d2 > 9) {
    throw new Error('Malformed response line: invalid status');
  }
  const status = d0 * 100 + d1 * 10 + d2;
  const statusText = sp2 < 0 ? '' : firstLine.slice(sp2 + 1);
  return {
    version,
    status,
    statusText,
  };
}
/**
 * Determine the body framing from the parsed headers.
 *
 * Returns:
 *   { type: 'fixed', length: <number> }  — Content-Length present
 *   { type: 'chunked' }                  — Transfer-Encoding: chunked
 *   { type: 'eof' }                      — read until connection closes
 *   { type: 'none' }                     — no body expected
 */
function _bodyFraming(headers: Headers, isRequest: boolean, statusCode: number): BodyFraming {
  // Responses to HEAD, 1xx, 204, 205, 304 have no body.
  if (!isRequest && isBodylessStatus(statusCode)) {
    return { type: 'none' };
  }
  const te = headers.get('transfer-encoding');
  if (te !== null) {
    if (isRequest && headers.has('content-length')) {
      // RFC 9112 §6.3: rejecting requests carrying both Transfer-Encoding and
      // Content-Length prevents CL.TE / TE.CL request smuggling.
      throw new HttpParseError(
        'Invalid request: both Transfer-Encoding and Content-Length headers are present',
        400,
      );
    }
    const tokens = _headerTokenList(te).map((t) => t.toLowerCase());
    if (tokens.length === 0) {
      throw new HttpParseError(`Invalid Transfer-Encoding: "${te}"`, 400);
    }
    let chunkedCount = 0;
    for (const token of tokens) {
      if (!KNOWN_TRANSFER_CODINGS.has(token)) {
        if (isRequest) {
          throw new HttpParseError(`Invalid Transfer-Encoding for request: "${te}"`, 400);
        }
      }
      if (token === 'chunked') chunkedCount++;
    }
    const last = tokens[tokens.length - 1] ?? '';
    if (chunkedCount > 1 || (chunkedCount === 1 && last !== 'chunked')) {
      throw new HttpParseError(`Invalid Transfer-Encoding: "${te}"`, 400);
    }
    if (last === 'chunked') {
      // RFC 9112 §6.3.3: for responses where chunked is present, remove
      // Content-Length so framing is unambiguous.
      headers.delete('content-length');
      return { type: 'chunked' };
    }
    if (isRequest) {
      throw new HttpParseError(`Invalid Transfer-Encoding for request: "${te}"`, 400);
    }
    // RFC 9112 §6.3.3: response with non-chunked TE overrides Content-Length
    // and terminates at EOF.
    headers.delete('content-length');
    return { type: 'eof' };
  }
  const cl = headers.get('content-length');
  if (cl !== null) {
    // headers.get() joins multiple values with ", " when duplicates exist.
    // RFC 7230 §3.3.2: conflicting Content-Length values are a framing error.
    const values = _headerTokenList(cl);
    if (values.length === 0) throw new Error('Invalid Content-Length: empty');
    let first: number | null = null;
    for (const value of values) {
      if (value.length === 0) throw new Error(`Invalid Content-Length: "${value}"`);
      let length = 0;
      for (let i = 0; i < value.length; i++) {
        const d = value.charCodeAt(i) - 48;
        if (d < 0 || d > 9) throw new Error(`Invalid Content-Length: "${value}"`);
        length = length * 10 + d;
        if (!Number.isSafeInteger(length)) throw new Error(`Invalid Content-Length: "${value}"`);
      }
      if (first === null) first = length;
      else if (length !== first) {
        throw new Error(`Conflicting Content-Length values: "${cl}"`);
      }
    }
    return {
      type: 'fixed',
      length: first ?? 0,
    };
  }
  // Requests with no Content-Length and no Transfer-Encoding have no body.
  if (isRequest) return { type: 'none' };
  // Responses without either header: read until EOF.
  return { type: 'eof' };
}
function _parseChunkSizeLine(lineBytes: Uint8Array): number {
  const len = lineBytes.byteLength;
  let i = 0;
  let size = 0;
  while (i < len) {
    const b = lineBytes[i]!;
    let digit: number;
    if (b >= 48 && b <= 57) digit = b - 48;
    else if (b >= 97 && b <= 102) digit = b - 87;
    else if (b >= 65 && b <= 70) digit = b - 55;
    else break;
    size = size * 16 + digit;
    if (!Number.isSafeInteger(size)) {
      throw new Error('Invalid chunk size: ' + decodeUtf8(lineBytes));
    }
    i++;
  }
  if (i === 0) throw new Error('Invalid chunk size: ' + decodeUtf8(lineBytes));
  while (i < len && (lineBytes[i] === SPACE || lineBytes[i] === 9)) i++;
  if (i < len && lineBytes[i] !== 59) {
    throw new Error('Invalid chunk size: ' + decodeUtf8(lineBytes));
  }
  // Chunk extensions are intentionally ignored, but the size itself must be a
  // complete hexadecimal token rather than parseInt's permissive prefix parse.
  return size;
}
// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------
/**
 * Parse an HTTP/1.x request from an async iterable of byte chunks.
 *
 * The returned Request's `url` is constructed from the Host header and the
 * request path: "http://<host><path>".  If no Host header is present, `url`
 * contains only the path.
 *
 * Throws on malformed request lines, malformed headers, conflicting
 * `Content-Length`, invalid chunked framing, or premature EOF.
 *
 * ```ts no_run
 * const req = await parseRequest(reader);
 * ```
 */
export async function parseRequest(
  source: AsyncIterable<Uint8Array | ArrayBuffer>,
): Promise<Request> {
  const reader = _createReader(source);
  const raw = await reader.readUntilDoubleCRLF();
  const { firstLine, headers } = _parseHeaders(raw);
  const { method, path, version } = _parseRequestLine(firstLine);
  const url = _urlFromRequestTarget(path, headers);
  const framing = _bodyFraming(headers, true, 0);
  let body;
  let inTrailers: Promise<Headers> | null = null;
  if (framing.type === 'fixed') {
    body = reader.bodyIterator(framing.length);
  } else if (framing.type === 'chunked') {
    const deferred = _makeTrailersDeferred();
    inTrailers = deferred.promise;
    body = reader.chunkedBodyIterator(deferred.resolve, deferred.reject);
  } else {
    body = _emptyBody;
  }
  return new Request(INTERNAL, {
    method,
    url,
    path: _trustedPathFromTarget(path),
    version,
    headers,
    body,
    inTrailers,
  });
}
/**
 * Parse an HTTP response from a byte stream.
 *
 * `method` is the original request method; pass `'HEAD'` so the parser knows
 * the response must not expose a body even if framing headers are present.
 * Throws on malformed status lines, headers, or body framing.
 *
 * ```ts no_run
 * const res = await parseResponse(reader, request.method);
 * ```
 */
export async function parseResponse(
  source: AsyncIterable<Uint8Array | ArrayBuffer>,
  method?: string,
): Promise<Response> {
  const reader = _createReader(source);
  const raw = await reader.readUntilDoubleCRLF();
  const { firstLine, headers } = _parseHeaders(raw);
  const { version, status, statusText } = _parseResponseLine(firstLine);
  // RFC 9112 §6.3: HEAD responses and bodyless statuses MUST NOT include a body
  // even when Content-Length or Transfer-Encoding is present.
  const framing = !responseHasBody(status, method)
    ? { type: 'none' as const }
    : _bodyFraming(headers, false, status);
  let body;
  let inTrailers: Promise<Headers> | null = null;
  if (framing.type === 'fixed') {
    body = reader.bodyIterator(framing.length);
  } else if (framing.type === 'chunked') {
    const deferred = _makeTrailersDeferred();
    inTrailers = deferred.promise;
    body = reader.chunkedBodyIterator(deferred.resolve, deferred.reject);
  } else if (framing.type === 'eof') {
    body = reader.bodyIterator(null);
  } else {
    body = _emptyBody;
  }
  headers._setGuard('immutable');
  return new Response(INTERNAL, {
    version,
    status,
    statusText,
    headers,
    body,
    inTrailers,
  });
}
// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------
/** Concatenate an array of Uint8Array slices into a single Uint8Array.
 *
 * When an arena is supplied, the returned bytes may be a view into arena
 * storage. Callers must consume it before resetting the arena.
 *
 * ```ts no_run
 * const joined = _concat([a, b], a.byteLength + b.byteLength);
 * ```
 */
export function _concat(parts: Uint8Array[], totalLen: number, arena?: Arena): Uint8Array {
  if (!arena) return concatBytes(parts);
  const first = parts[0];
  if (parts.length === 1 && first) return first;
  const result = arena.alloc(totalLen);
  let pos = 0;
  for (const p of parts) {
    result.set(p, pos);
    pos += p.byteLength;
  }
  return result;
}
/**
 * Encode an ASCII-only string into the given arena (or a fresh Uint8Array).
 * HTTP headers are always ASCII, so this avoids the 4x overalloc in encodeUtf8.
 */
function _encodeAscii(str: string, arena: Arena): Uint8Array {
  const buf = arena.alloc(str.length);
  for (let i = 0; i < str.length; i++) buf[i] = str.charCodeAt(i);
  return buf;
}
// ---------------------------------------------------------------------------
// Serialization helpers
// ---------------------------------------------------------------------------
function _authorityEnd(url: string, hostStart: number): number {
  let end = url.length;
  const slashIdx = url.indexOf('/', hostStart);
  if (slashIdx >= 0 && slashIdx < end) end = slashIdx;
  const queryIdx = url.indexOf('?', hostStart);
  if (queryIdx >= 0 && queryIdx < end) end = queryIdx;
  const hashIdx = url.indexOf('#', hostStart);
  if (hashIdx >= 0 && hashIdx < end) end = hashIdx;
  return end;
}
/** Extract the path+query from a URL string (may be absolute or path-only), stripping `#fragment`. */
function _pathFromUrl(url: string): string {
  const schemeEnd = url.indexOf('://');
  let target: string;
  if (schemeEnd !== -1) {
    const hostStart = schemeEnd + 3;
    const authEnd = _authorityEnd(url, hostStart);
    const hashIdx = url.indexOf('#', authEnd);
    target = hashIdx >= 0 ? url.substring(authEnd, hashIdx) : url.substring(authEnd);
  } else {
    const hashIdx = url.indexOf('#');
    target = hashIdx >= 0 ? url.substring(0, hashIdx) : url;
  }
  if (target === '') return '/';
  if (target.startsWith('?')) return '/' + target;
  return target;
}
/** Extract the host (with optional port) from an absolute URL, or null. */
function _hostFromUrl(url: string): string | null {
  const schemeEnd = url.indexOf('://');
  if (schemeEnd === -1) return null;
  const hostStart = schemeEnd + 3;
  const authEnd = _authorityEnd(url, hostStart);
  const authority = url.substring(hostStart, authEnd);
  const atIdx = authority.lastIndexOf('@');
  return atIdx >= 0 ? authority.substring(atIdx + 1) : authority;
}
function _validateWireStatusText(statusText: string): void {
  if (statusText.includes('\r') || statusText.includes('\n')) {
    throw new TypeError('HTTP response statusText must not contain CR or LF');
  }
}
/**
 * Optional wire-level header overrides for `_buildResponseHead` so drivers can
 * emit `Content-Length` / `Connection` without cloning `res.headers`.
 *
 * @internal
 */
export interface ResponseHeadOverrides {
  version?: string;
  contentLength?: string | null;
  connection?: string | null;
  omitContentLength?: boolean;
}

/** Serialize HTTP response headers to a string (status-line + headers + CRLF).
 *
 * Body bytes are not included. The version defaults to HTTP/1.1 when unset.
 *
 * ```ts no_run
 * const head = _buildResponseHead(new Response('ok'));
 * ```
 */
export function _buildResponseHead(res: Response, overrides?: ResponseHeadOverrides): string {
  const version = overrides?.version || res.version || 'HTTP/1.1';
  const status = res.status != null ? res.status : 200;
  const statusText = res.statusText != null ? res.statusText : '';
  _validateWireStatusText(statusText);
  let head = version + ' ' + status + (statusText ? ' ' + statusText : '') + '\r\n';
  const clOverride = overrides?.contentLength ?? null;
  const connOverride = overrides?.connection ?? null;
  const omitCl = overrides?.omitContentLength === true || clOverride !== null;
  const omitConn = connOverride !== null;
  if (typeof (res.headers as { _forEachRaw?: unknown })._forEachRaw === 'function') {
    res.headers._forEachRaw((name, value) => {
      if ((omitCl && name === 'content-length') || (omitConn && name === 'connection')) return;
      head += name + ': ' + value + '\r\n';
    });
  } else {
    for (const [name, value] of res.headers) {
      if ((omitCl && name === 'content-length') || (omitConn && name === 'connection')) continue;
      head += name + ': ' + value + '\r\n';
    }
  }
  if (clOverride !== null) head += 'content-length: ' + clOverride + '\r\n';
  if (connOverride !== null) head += 'connection: ' + connOverride + '\r\n';
  head += '\r\n';
  return head;
}
/**
 * Serialize HTTP request headers to a string (request-line + headers + CRLF).
 * @param {Request} req
 * @param {boolean} chunked  When true, injects Transfer-Encoding: chunked.
 */
function _buildRequestHead(req: Request, chunked: boolean): string {
  const method = req.method || 'GET';
  const path = _pathFromUrl(req.url);
  let head = method + ' ' + path + ' HTTP/1.1\r\n';
  // Auto-inject Host header if derivable from URL and not already present.
  const host = _hostFromUrl(req.url);
  if (host && !req.headers.has('host')) {
    head += 'host: ' + host + '\r\n';
  }
  if (!req.headers.has('connection')) {
    head += 'connection: close\r\n';
  }
  if (!req.headers.has('accept-encoding')) {
    head += 'accept-encoding: gzip, deflate\r\n';
  }
  if (chunked) {
    head += 'transfer-encoding: chunked\r\n';
  }
  for (const [name, value] of req.headers) {
    head += name + ': ' + value + '\r\n';
  }
  head += '\r\n';
  return head;
}
/**
 * Encode a single non-empty data chunk in HTTP chunked transfer-encoding
 * format. Callers skip empty chunks: a zero-length frame is the terminator.
 */
function _chunkedFrame(bytes: Uint8Array, arena?: Arena): Uint8Array {
  const hex = bytes.byteLength.toString(16);
  const totalLen = hex.length + 2 + bytes.byteLength + 2;
  const out = arena ? arena.alloc(totalLen) : new Uint8Array(totalLen);
  let pos = 0;
  for (let i = 0; i < hex.length; i++) out[pos++] = hex.charCodeAt(i);
  out[pos++] = CR;
  out[pos++] = LF;
  out.set(bytes, pos);
  pos += bytes.byteLength;
  out[pos++] = CR;
  out[pos++] = LF;
  return out;
}
/**
 * Serialize a Response to an async iterable of Uint8Array chunks suitable for
 * piping to a TCP connection: status-line + headers first, then body chunks.
 *
 * If outbound trailers are present, chunked transfer encoding is emitted and
 * `content-length` is removed from the wire headers. Reading from the returned
 * iterable consumes the response body.
 *
 * ```ts no_run
 * for await (const chunk of serializeResponse(res, new Arena())) {
 *   await writer.write(chunk);
 * }
 * ```
 */
export async function* serializeResponse(res: Response, arena?: Arena): AsyncGenerator<Uint8Array> {
  const hasOutTrailers = res._hasOutTrailers();
  const te = (res.headers.get('transfer-encoding') || '').toLowerCase();
  const alreadyChunked = _headerTokenList(te)
    .map((t) => t.toLowerCase())
    .includes('chunked');
  const isChunked = alreadyChunked || hasOutTrailers;
  // When out-trailers force chunked but TE header isn't set, emit a modified head.
  let headStr: string;
  if (hasOutTrailers && !alreadyChunked) {
    const wireHeaders = new Headers(res.headers);
    wireHeaders.delete('content-length');
    wireHeaders.set('transfer-encoding', 'chunked');
    const version = res.version || 'HTTP/1.1';
    const status = res.status != null ? res.status : 200;
    const statusText = res.statusText != null ? res.statusText : '';
    _validateWireStatusText(statusText);
    let head = version + ' ' + status + (statusText ? ' ' + statusText : '') + '\r\n';
    for (const [name, value] of wireHeaders) head += name + ': ' + value + '\r\n';
    headStr = head + '\r\n';
  } else {
    headStr = _buildResponseHead(res);
  }
  yield arena ? _encodeAscii(headStr, arena) : encodeUtf8(headStr);
  const body = res.body;
  if (body !== null) {
    for await (const chunk of body) {
      // A zero-length chunk frame is the last-chunk marker; emitting one
      // mid-body would end the message early and let the rest be parsed as
      // a new message on the same connection.
      if (chunk.byteLength === 0) continue;
      yield isChunked ? _chunkedFrame(chunk, arena) : chunk;
    }
  }
  if (isChunked) {
    if (hasOutTrailers) {
      const trailers = await res._getOutTrailers();
      let trailerBlock = '0\r\n';
      for (const [name, value] of trailers) trailerBlock += name + ': ' + value + '\r\n';
      trailerBlock += '\r\n';
      yield encodeUtf8(trailerBlock);
    } else {
      yield LAST_CHUNK_BYTES;
    }
  }
}
/**
 * Serialize a Request to an async iterable of Uint8Array chunks suitable for
 * piping to a TCP connection: request-line + headers first, then body chunks.
 *
 * Body framing:
 *   - No body → no framing headers added.
 *   - `content-length` already present → body emitted verbatim.
 *   - Body without content-length → `transfer-encoding: chunked` injected.
 *
 * Reading from the returned iterable consumes the request body. Passing an
 * `Arena` reuses its backing buffer for generated head and chunk framing bytes.
 *
 * ```ts no_run
 * for await (const chunk of serializeRequest(req, new Arena())) {
 *   await writer.write(chunk);
 * }
 * ```
 */
export async function* serializeRequest(req: Request, arena?: Arena): AsyncGenerator<Uint8Array> {
  const hasOutTrailers = req._hasOutTrailers();
  const chunked = hasOutTrailers || (req.hasBody && !req.headers.has('content-length'));
  const headStr = _buildRequestHead(req, chunked);
  yield arena ? _encodeAscii(headStr, arena) : encodeUtf8(headStr);
  const body = req.body;
  if (body !== null) {
    for await (const chunk of body) {
      // An empty chunk would frame as the `0\r\n\r\n` terminator and end the
      // request early, smuggling what follows as a second request.
      if (chunk.byteLength === 0) continue;
      yield chunked ? _chunkedFrame(chunk, arena) : chunk;
    }
  }
  if (chunked) {
    if (hasOutTrailers) {
      const rawTrailers = req._getRawOutTrailers();
      let trailers: Headers;
      if (rawTrailers instanceof Headers) {
        trailers = rawTrailers;
      } else if (typeof rawTrailers === 'function') {
        trailers = await (rawTrailers as () => Headers | Promise<Headers>)();
      } else {
        trailers = new Headers();
      }
      let trailerBlock = '0\r\n';
      for (const [name, value] of trailers) trailerBlock += name + ': ' + value + '\r\n';
      trailerBlock += '\r\n';
      yield arena ? _encodeAscii(trailerBlock, arena) : encodeUtf8(trailerBlock);
    } else {
      yield LAST_CHUNK_BYTES;
    }
  }
}
// ---------------------------------------------------------------------------
// Internal helpers for fino:serve
// ---------------------------------------------------------------------------
/**
 * Create a persistent HTTP/1.x request parser for a single connection.
 * Returns an object with a `parseNext()` method that parses one request at a
 * time from a shared buffered reader, preserving leftover bytes between
 * requests — required for correct keep-alive (pipelined) behavior.
 *
 * Used by `fino:serve` so that multiple requests on the same TCP connection
 * share a single `_createReader` instance. Calling `parseRequest()` directly
 * would create a fresh reader each time and lose bytes between requests.
 *
 * `parseBufferedNext()` returns `null` when a complete next request header is
 * not already buffered.
 *
 * ```ts no_run
 * const parser = connectionParser(reader);
 * const req = await parser.parseNext();
 * ```
 */
export function connectionParser(source: AsyncIterable<Uint8Array>): {
  parseNext(): Promise<Request>;
  parseBufferedNext(): Request | null;
} {
  const reader = _createReader(source);
  function _requestFromRaw(raw: Uint8Array): Request {
    let method: string;
    let url: string;
    let trustedPath: string | undefined;
    let version: string;
    let headers: Headers;
    let framing: BodyFraming;
    try {
      const parsed = _parseHeaders(raw);
      headers = parsed.headers;
      const line = _parseRequestLine(parsed.firstLine);
      method = line.method;
      version = line.version;
      trustedPath = _trustedPathFromTarget(line.path);
      url = _urlFromRequestTarget(line.path, headers);
      framing = _bodyFraming(headers, true, 0);
    } catch (e) {
      if (e instanceof HttpParseError) throw e;
      throw new HttpParseError(e instanceof Error ? e.message : String(e), 400);
    }
    let body;
    let inTrailers: Promise<Headers> | null = null;
    if (framing.type === 'fixed') {
      body = reader.bodyIterator(framing.length);
    } else if (framing.type === 'chunked') {
      const deferred = _makeTrailersDeferred();
      inTrailers = deferred.promise;
      body = reader.chunkedBodyIterator(deferred.resolve, deferred.reject);
    } else {
      body = _emptyBody;
    }
    return new Request(INTERNAL, {
      method,
      url,
      path: trustedPath,
      version,
      headers,
      body,
      inTrailers,
    });
  }
  return {
    async parseNext() {
      return _requestFromRaw(await reader.readUntilDoubleCRLF());
    },
    parseBufferedNext() {
      const raw = reader.readUntilDoubleCRLFBuffered();
      return raw === null ? null : _requestFromRaw(raw);
    },
  };
}

registerWireParsers(parseRequest, parseResponse);
