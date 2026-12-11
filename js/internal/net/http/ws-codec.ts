/**
 * internal:net/http/ws-codec — RFC 6455 WebSocket wire framing, masking,
 * permessage-deflate negotiation, close-code validation, URL parsing, and
 * HTTP/1.1 upgrade handshake helpers.
 *
 * Shared by `fino:net/http/websocket` (`WebSocketConnection`) and
 * `internal:globals/websocket` (WHATWG `WebSocket`).
 *
 * Learn more:
 * - RFC 6455 (The WebSocket Protocol): https://www.rfc-editor.org/rfc/rfc6455
 * - RFC 7692 (permessage-deflate): https://www.rfc-editor.org/rfc/rfc7692
 * - WHATWG WebSockets Standard: https://websockets.spec.whatwg.org/
 *
 * @internal
 */
import { encodeBase64 } from 'fino:bytes';
import { encodeUtf8 } from 'internal:encoding';
import { fillPooledRandomBytes } from 'internal:security/random-pool';
import { digest } from '../../openssl.ts';
import { _parseHeaders, _parseResponseLine } from '../../../net/http/index.ts';
import { DOMException } from '../../../globals/encoding.ts';
import { URL } from '../../../globals/url.ts';
import type { BufferedBytesReader } from '../../stream.ts';

/** Ready state before the handshake completes. */
export const WS_CONNECTING = 0;
/** Ready state while messages can be sent. */
export const WS_OPEN = 1;
/** Ready state after close has started. */
export const WS_CLOSING = 2;
/** Ready state after the connection is closed. */
export const WS_CLOSED = 3;

/** Continuation frame opcode (RFC 6455 §5.2). */
export const OP_CONTINUATION = 0;
/** UTF-8 text frame opcode (RFC 6455 §5.2). */
export const OP_TEXT = 1;
/** Binary frame opcode (RFC 6455 §5.2). */
export const OP_BINARY = 2;
/** Connection close control frame opcode (RFC 6455 §5.5.1). */
export const OP_CLOSE = 8;
/** Ping control frame opcode (RFC 6455 §5.5.2). */
export const OP_PING = 9;
/** Pong control frame opcode (RFC 6455 §5.5.3). */
export const OP_PONG = 10;

/** RFC 6455 §1.3 opening handshake magic GUID. */
export const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
/** Default maximum WebSocket message payload size (16 MiB). */
export const DEFAULT_MAX_PAYLOAD = 16 * 1024 * 1024;
/** Default close handshake wait timeout in milliseconds. */
export const CLOSE_TIMEOUT_MS = 5e3;
/** HTTP/1.1 header terminator sequence (`\r\n\r\n`). */
export const UPGRADE_HEADER_END = new Uint8Array([13, 10, 13, 10]);
/** Maximum allowed HTTP/1.1 upgrade response header section size (1 MiB). */
export const MAX_UPGRADE_HEADER_BYTES = 1 << 20;

/** Whether `code` is a valid close status code received on the wire (RFC 6455 §7.4). */
export function validReceivedCloseCode(code: number): boolean {
  if (code < 1e3 || code > 4999) return false;
  if (code === 1004 || code === 1005 || code === 1006 || code === 1015) return false;
  if (code >= 1016 && code <= 2999) return false;
  return true;
}

/** Whether `code` is permitted as an application-initiated close code (1000 or 3000–4999). */
export function validApplicationCloseCode(code: number): boolean {
  return code === 1e3 || (code >= 3e3 && code <= 4999);
}

function webSocketBaseUrl(): string | undefined {
  const location = (globalThis as { location?: unknown }).location;
  if (location === undefined || location === null) return undefined;
  return String(location);
}

/** Create a WHATWG `SyntaxError` `DOMException` for WebSocket API validation failures. */
export function webSocketSyntaxError(message: string): DOMException {
  return new DOMException(message, 'SyntaxError');
}

/** Parse and validate a WebSocket URL (`ws:`, `wss:`, or `http:`/`https:` normalized to `ws:`/`wss:`). */
export function parseWebSocketUrl(input: string | URL): URL {
  const raw = String(input);
  if (/^[A-Za-z][A-Za-z0-9+.-]*:\/\/[^/?#]*[\u0000-\u0020]/.test(raw)) {
    throw webSocketSyntaxError('The WebSocket URL is invalid');
  }
  if (raw.includes('#')) {
    throw webSocketSyntaxError('The URL contains a fragment identifier');
  }
  let parsed: URL;
  try {
    parsed = new URL(raw, webSocketBaseUrl());
  } catch {
    throw webSocketSyntaxError('The WebSocket URL is invalid');
  }
  if (parsed.protocol === 'http:') parsed = new URL(parsed.href.replace(/^http:/, 'ws:'));
  else if (parsed.protocol === 'https:') parsed = new URL(parsed.href.replace(/^https:/, 'wss:'));
  if (parsed.protocol !== 'ws:' && parsed.protocol !== 'wss:') {
    throw webSocketSyntaxError("The URL's scheme must be either 'ws' or 'wss'");
  }
  return parsed;
}

const IS_LITTLE_ENDIAN = new Uint8Array(new Uint32Array([1]).buffer)[0] === 1;
const _maskScratch = new Uint8Array(4);

/** XOR-mask `data` in-place using a 4-byte RFC 6455 masking key. */
export function maskInPlace(data: Uint8Array, key: Uint8Array): void {
  const len = data.byteLength;
  if (len === 0) return;
  const k0 = key[0]!;
  const k1 = key[1]!;
  const k2 = key[2]!;
  const k3 = key[3]!;
  if (len < 16) {
    for (let i = 0; i < len; i++) {
      data[i]! ^= key[i & 3]!;
    }
    return;
  }
  let i = 0;
  const misalign = (4 - (data.byteOffset & 3)) & 3;
  while (i < misalign) {
    data[i]! ^= key[i & 3]!;
    i++;
  }
  let m0: number;
  let m1: number;
  let m2: number;
  let m3: number;
  switch (i & 3) {
    case 0:
      m0 = k0;
      m1 = k1;
      m2 = k2;
      m3 = k3;
      break;
    case 1:
      m0 = k1;
      m1 = k2;
      m2 = k3;
      m3 = k0;
      break;
    case 2:
      m0 = k2;
      m1 = k3;
      m2 = k0;
      m3 = k1;
      break;
    default:
      m0 = k3;
      m1 = k0;
      m2 = k1;
      m3 = k2;
      break;
  }
  const word = IS_LITTLE_ENDIAN
    ? (m0 | (m1 << 8) | (m2 << 16) | (m3 << 24)) >>> 0
    : ((m0 << 24) | (m1 << 16) | (m2 << 8) | m3) >>> 0;
  const u32Count = (len - i) >>> 2;
  const u32 = new Uint32Array(data.buffer, data.byteOffset + i, u32Count);
  for (let w = 0; w < u32Count; w++) {
    u32[w]! ^= word;
  }
  i += u32Count << 2;
  for (; i < len; i++) {
    data[i]! ^= key[i & 3]!;
  }
}

/**
 * Encode a single RFC 6455 WebSocket frame from an opcode and raw payload bytes.
 *
 * `mask` selects the wire form: `true` for client-to-server frames (masked with
 * `maskKey` or a fresh random 4-byte key), `false` for server-to-client frames.
 * `fin` defaults to `true` for single-frame messages; pass `false` for
 * fragmented continuations. `rsv` carries extension bits (e.g. `0x40` for
 * permessage-deflate RSV1).
 */
export function encodeFrame(
  opcode: number,
  payload: Uint8Array,
  mask: boolean,
  fin: boolean = true,
  rsv: number = 0,
  maskKey?: Uint8Array,
): Uint8Array {
  const len = payload.byteLength;
  let headerLen = 2;
  if (len > 65535) headerLen += 8;
  else if (len > 125) headerLen += 2;
  if (mask) headerLen += 4;
  const frame = new Uint8Array(headerLen + len);
  frame[0] = (fin ? 128 : 0) | (rsv & 112) | (opcode & 15);
  let pos = 2;
  if (len <= 125) {
    frame[1] = (mask ? 128 : 0) | len;
    pos = 2;
  } else if (len <= 65535) {
    frame[1] = (mask ? 128 : 0) | 126;
    frame[2] = (len >>> 8) & 255;
    frame[3] = len & 255;
    pos = 4;
  } else {
    frame[1] = (mask ? 128 : 0) | 127;
    // 64-bit big-endian length (JS numbers are safe up to 2^53)
    const hi = Math.floor(len / 4294967296);
    const lo = len >>> 0;
    frame[2] = (hi >>> 24) & 255;
    frame[3] = (hi >>> 16) & 255;
    frame[4] = (hi >>> 8) & 255;
    frame[5] = hi & 255;
    frame[6] = (lo >>> 24) & 255;
    frame[7] = (lo >>> 16) & 255;
    frame[8] = (lo >>> 8) & 255;
    frame[9] = lo & 255;
    pos = 10;
  }
  if (mask) {
    let key: Uint8Array;
    if (maskKey !== undefined && maskKey.byteLength >= 4) {
      key = maskKey;
    } else {
      fillPooledRandomBytes(_maskScratch);
      key = _maskScratch;
    }
    frame[pos] = key[0]!;
    frame[pos + 1] = key[1]!;
    frame[pos + 2] = key[2]!;
    frame[pos + 3] = key[3]!;
    pos += 4;
    if (len > 0) {
      frame.set(payload, pos);
      maskInPlace(frame.subarray(pos), key);
    }
  } else if (len > 0) {
    frame.set(payload, pos);
  }
  return frame;
}

/** Generate a random 16-byte base64-encoded `Sec-WebSocket-Key` value. */
export function handshakeKey(): string {
  const bytes = new Uint8Array(16);
  fillPooledRandomBytes(bytes);
  return encodeBase64(bytes);
}

/** Compute the RFC 6455 `Sec-WebSocket-Accept` hash for a `Sec-WebSocket-Key`. */
export function acceptHash(key: string): string {
  const combined = encodeUtf8(key + WS_GUID);
  return encodeBase64(digest('sha-1', combined));
}

/** Whether a `Sec-WebSocket-Extensions` header contains a `permessage-deflate` offer. */
export function hasPerMessageDeflateOffer(header: string | null): boolean {
  if (!header) return false;
  for (const offer of header.split(',')) {
    const name = offer.split(';', 1)[0]!.trim().toLowerCase();
    if (name === 'permessage-deflate') return true;
  }
  return false;
}

/** Build the server `Sec-WebSocket-Extensions` response value for a client offer. */
export function perMessageDeflateResponse(header: string | null): string {
  if (!hasPerMessageDeflateOffer(header)) return '';
  return 'permessage-deflate; server_no_context_takeover; client_no_context_takeover';
}

/**
 * Read HTTP/1.1 upgrade response headers from `reader` through `\r\n\r\n`.
 *
 * Uses `BufferedBytesReader.readUntil()` so any WebSocket frames received in
 * the same TCP segment remain buffered in `reader` for the frame loop.
 */
export async function readUpgradeResponse(reader: BufferedBytesReader): Promise<{
  status: number;
  headers: Map<string, string>;
}> {
  const rawHeaders = await reader.readUntil(UPGRADE_HEADER_END, MAX_UPGRADE_HEADER_BYTES);
  if (rawHeaders === null) throw new Error('Connection closed during WebSocket handshake');
  const parsed = _parseHeaders(rawHeaders);
  const { status } = _parseResponseLine(parsed.firstLine);
  const headers = new Map<string, string>();
  for (const [name, value] of parsed.headers) {
    if (name !== undefined && value !== undefined) headers.set(name, value);
  }
  return { status, headers };
}
