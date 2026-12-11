/** Focused tests for `internal:net/http/ws-codec`. */
import { describe, it } from 'fino:test/test';
import { BufferedBytesReader } from 'internal:stream';
import {
  OP_BINARY,
  OP_TEXT,
  acceptHash,
  encodeFrame,
  handshakeKey,
  hasPerMessageDeflateOffer,
  maskInPlace,
  parseWebSocketUrl,
  perMessageDeflateResponse,
  readUpgradeResponse,
  validApplicationCloseCode,
  validReceivedCloseCode,
} from 'internal:net/http/ws-codec';

describe('internal:net/http/ws-codec', () => {
  it('computes RFC 6455 §1.3 Sec-WebSocket-Accept and generates 16-byte base64 keys', (t) => {
    // Official RFC 6455 §1.3 example vector.
    t.equal(acceptHash('dGhlIHNhbXBsZSBub25jZQ=='), 's3pPLMBiTxaQ9kYGzzhZRbK+xOo=');
    const key = handshakeKey();
    t.equal(key.length, 24, '16 random bytes base64-encode to 24 chars');
  });

  it('encodes unmasked and masked frames across 7-bit, 16-bit, and 64-bit length classes', (t) => {
    // Small unmasked text frame (<= 125 bytes) with RSV1 bit set.
    const smallPayload = new TextEncoder().encode('hello');
    const small = encodeFrame(OP_TEXT, smallPayload, false, true, 0x40);
    t.equal(small[0], 0x80 | 0x40 | OP_TEXT);
    t.equal(small[1], 5);
    t.equal(new TextDecoder().decode(small.subarray(2)), 'hello');

    // Masked frame with deterministic 4-byte key.
    const key = new Uint8Array([0x37, 0xfa, 0x21, 0x3d]);
    const masked = encodeFrame(OP_TEXT, smallPayload, true, true, 0, key);
    t.equal(masked[0], 0x81);
    t.equal(masked[1], 0x80 | 5);
    t.deepEqual([...masked.subarray(2, 6)], [...key]);
    const unmasked = masked.slice(6);
    maskInPlace(unmasked, key);
    t.equal(new TextDecoder().decode(unmasked), 'hello');

    // 16-bit extended length (126..65535).
    const mediumPayload = new Uint8Array(300).fill(0xab);
    const medium = encodeFrame(OP_BINARY, mediumPayload, false, false);
    t.equal(medium[0], OP_BINARY, 'FIN=0 for fragmented frame');
    t.equal(medium[1], 126);
    t.equal((medium[2]! << 8) | medium[3]!, 300);
    t.equal(medium.byteLength, 4 + 300);

    // 64-bit extended length (> 65535).
    const largePayload = new Uint8Array(70000);
    const large = encodeFrame(OP_BINARY, largePayload, false);
    t.equal(large[1], 127);
    const view = new DataView(large.buffer, large.byteOffset, large.byteLength);
    t.equal(Number(view.getBigUint64(2, false)), 70000);
    t.equal(large.byteLength, 10 + 70000);
  });

  it('negotiates permessage-deflate offers', (t) => {
    t.equal(hasPerMessageDeflateOffer(null), false);
    t.equal(hasPerMessageDeflateOffer('x-custom'), false);
    t.equal(hasPerMessageDeflateOffer('x-foo, permessage-deflate; client_max_window_bits'), true);
    t.equal(perMessageDeflateResponse('x-custom'), '');
    t.equal(
      perMessageDeflateResponse('permessage-deflate'),
      'permessage-deflate; server_no_context_takeover; client_no_context_takeover',
    );
  });

  it('validates close codes and WebSocket URLs', (t) => {
    t.equal(validReceivedCloseCode(1000), true);
    t.equal(validReceivedCloseCode(1005), false);
    t.equal(validReceivedCloseCode(1006), false);
    t.equal(validReceivedCloseCode(2999), false);
    t.equal(validReceivedCloseCode(3000), true);
    t.equal(validApplicationCloseCode(1000), true);
    t.equal(validApplicationCloseCode(1001), false);
    t.equal(validApplicationCloseCode(4000), true);

    t.equal(parseWebSocketUrl('http://example.test/ws').href, 'ws://example.test/ws');
    t.equal(parseWebSocketUrl('https://example.test/ws').href, 'wss://example.test/ws');
    t.throws(() => parseWebSocketUrl('ws://example.test/ws#frag'), /fragment/i);
    t.throws(() => parseWebSocketUrl('ftp://example.test/ws'), /scheme/i);
  });

  it('reads HTTP/1.1 upgrade responses while leaving trailing WS frame bytes buffered', async (t) => {
    const head = new TextEncoder().encode(
      'HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: s3pPLMBiTxaQ9kYGzzhZRbK+xOo=\r\n\r\n',
    );
    const trailingFrame = encodeFrame(OP_TEXT, new TextEncoder().encode('hi'), false);
    const combined = new Uint8Array(head.byteLength + trailingFrame.byteLength);
    combined.set(head, 0);
    combined.set(trailingFrame, head.byteLength);

    const reader = BufferedBytesReader.fromBytes(combined);
    const res = await readUpgradeResponse(reader);
    t.equal(res.status, 101);
    t.equal(res.headers.get('upgrade'), 'websocket');
    t.equal(res.headers.get('sec-websocket-accept'), 's3pPLMBiTxaQ9kYGzzhZRbK+xOo=');

    const rest = await reader.readExactly(trailingFrame.byteLength);
    t.deepEqual([...rest!], [...trailingFrame]);
  });

  it('32-bit word maskInPlace matches byte-wise XOR across all alignments and lengths', (t) => {
    const mask = new Uint8Array([0x37, 0xfa, 0x21, 0x3d]);
    const lengths = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 15, 16, 17, 31, 32, 33, 63, 64, 65, 4099];
    for (const align of [0, 1, 2, 3]) {
      for (const len of lengths) {
        const backing = new Uint8Array(align + len + 4).fill(0xaa);
        const view = backing.subarray(align, align + len);
        const expected = new Uint8Array(len);
        for (let i = 0; i < len; i++) {
          const b = (i * 31 + align * 7 + 13) & 0xff;
          view[i] = b;
          expected[i] = b ^ mask[i & 3]!;
        }
        maskInPlace(view, mask);
        t.deepEqual(view, expected, `align=${align} len=${len} matches reference XOR`);
        for (let i = 0; i < align; i++) {
          t.equal(backing[i], 0xaa, `prefix guard byte untouched align=${align} len=${len}`);
        }
        for (let i = align + len; i < backing.byteLength; i++) {
          t.equal(backing[i], 0xaa, `suffix guard byte untouched align=${align} len=${len}`);
        }
        // Masking twice restores original bytes.
        maskInPlace(view, mask);
        for (let i = 0; i < len; i++) {
          t.equal(view[i], (i * 31 + align * 7 + 13) & 0xff);
        }
      }
    }
  });
});
