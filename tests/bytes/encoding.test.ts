/**
 * fino:bytes text encodings and value helpers: RFC 4648 vectors, strict and
 * lenient decoding, hex, compareBytes, and toBytes.
 */
import { describe, it } from 'fino:test/test';
import {
  compareBytes,
  decodeBase64,
  decodeBase64Url,
  decodeHex,
  encodeBase64,
  encodeBase64Url,
  encodeHex,
  toBytes,
} from 'fino:bytes';

const ascii = (text: string) => Uint8Array.from(text, (c) => c.charCodeAt(0));

// RFC 4648 §10 test vectors.
const VECTORS: [string, string, string][] = [
  ['', '', ''],
  ['f', 'Zg==', '66'],
  ['fo', 'Zm8=', '666f'],
  ['foo', 'Zm9v', '666f6f'],
  ['foob', 'Zm9vYg==', '666f6f62'],
  ['fooba', 'Zm9vYmE=', '666f6f6261'],
  ['foobar', 'Zm9vYmFy', '666f6f626172'],
];

describe('fino:bytes base64', () => {
  it('matches the RFC 4648 vectors in both directions', (t) => {
    for (const [plain, b64, hex] of VECTORS) {
      t.equal(encodeBase64(ascii(plain)), b64, `encode ${plain}`);
      t.deepEqual(decodeBase64(b64), ascii(plain), `decode ${b64}`);
      t.deepEqual(decodeBase64(b64, { strict: true }), ascii(plain), `strict decode ${b64}`);
      t.equal(encodeHex(ascii(plain)), hex);
      t.deepEqual(decodeHex(hex), ascii(plain));
    }
  });

  it('round-trips every byte value and many lengths', (t) => {
    const all = Uint8Array.from({ length: 256 }, (_, i) => i);
    for (let length = 0; length <= all.length; length += 7) {
      const bytes = all.subarray(0, length);
      t.deepEqual(decodeBase64(encodeBase64(bytes), { strict: true }), bytes);
      t.deepEqual(decodeBase64Url(encodeBase64Url(bytes), { strict: true }), bytes);
      t.deepEqual(decodeHex(encodeHex(bytes)), bytes);
    }
  });

  it('chooses alphabets and padding per variant', (t) => {
    const bytes = new Uint8Array([0xfb, 0xff, 0xbf]);
    t.equal(encodeBase64(bytes), '+/+/');
    t.equal(encodeBase64Url(bytes), '-_-_');
    t.equal(encodeBase64(new Uint8Array([1])), 'AQ==');
    t.equal(encodeBase64(new Uint8Array([1]), { padding: false }), 'AQ');
    t.equal(encodeBase64Url(new Uint8Array([1])), 'AQ');
    t.equal(encodeBase64Url(new Uint8Array([1]), { padding: true }), 'AQ==');
  });

  it('encodes strings as UTF-8 and accepts every binary view', (t) => {
    t.equal(encodeBase64('é'), 'w6k=');
    t.equal(encodeHex('é'), 'c3a9');
    const buffer = new Uint8Array([0, 0x66, 0x6f, 0x6f, 0]).buffer;
    t.equal(encodeBase64(new DataView(buffer, 1, 3)), 'Zm9v');
    t.equal(encodeBase64Url(new Uint8Array(buffer, 1, 3)), 'Zm9v');
    t.equal(encodeHex(buffer), '00666f6f00');
  });

  it('decodes leniently by default', (t) => {
    t.deepEqual(decodeBase64('Zm9v\nYg'), ascii('foob'), 'whitespace and missing padding');
    t.deepEqual(decodeBase64(' Zg = = '), ascii('f'), 'spaced padding');
    t.deepEqual(decodeBase64('Zh=='), ascii('f'), 'non-zero trailing bits are ignored');
    t.deepEqual(decodeBase64Url('Zm9vYg=='), ascii('foob'), 'padded base64url');
    t.deepEqual(decodeBase64Url('-_-_'), new Uint8Array([0xfb, 0xff, 0xbf]));
  });

  it('rejects malformed input in every mode', (t) => {
    for (const bad of ['Z', 'Zm9vY', 'Zm9v!', 'Zg=', 'Z===', '-_-_', 'Zg==Zg==']) {
      t.throws(() => decodeBase64(bad), SyntaxError, `base64 ${bad}`);
    }
    for (const bad of ['Z', '+/+/', 'Zm9v!']) {
      t.throws(() => decodeBase64Url(bad), SyntaxError, `base64url ${bad}`);
    }
    t.throws(() => decodeBase64(1 as never), TypeError);
    t.throws(() => decodeBase64Url(null as never), TypeError);
  });

  it('accepts only canonical text in strict mode', (t) => {
    t.throws(() => decodeBase64('Zm9vYg', { strict: true }), SyntaxError, 'missing padding');
    t.throws(() => decodeBase64('Zm9v\nYg==', { strict: true }), SyntaxError, 'whitespace');
    t.throws(() => decodeBase64('Zh==', { strict: true }), SyntaxError, 'trailing bits');
    t.throws(() => decodeBase64Url('Zm9vYg==', { strict: true }), SyntaxError, 'padding');
    t.throws(() => decodeBase64Url('Zm9v Yg', { strict: true }), SyntaxError, 'whitespace');
    t.throws(() => decodeBase64Url('Zh', { strict: true }), SyntaxError, 'trailing bits');
    t.throws(() => decodeBase64Url('Zm9vY', { strict: true }), SyntaxError, 'length 1 mod 4');
    t.deepEqual(decodeBase64Url('Zm9vYg', { strict: true }), ascii('foob'));
    t.deepEqual(decodeBase64Url('Zm9vYmE', { strict: true }), ascii('fooba'));
    t.deepEqual(decodeBase64Url('', { strict: true }), new Uint8Array());
  });
});

describe('fino:bytes hex', () => {
  it('emits lowercase and accepts either case', (t) => {
    t.equal(encodeHex(new Uint8Array([0x0a, 0xbc, 0xff])), '0abcff');
    t.deepEqual(decodeHex('0ABcfF'), new Uint8Array([0x0a, 0xbc, 0xff]));
    t.deepEqual(decodeHex(''), new Uint8Array());
  });

  it('rejects odd lengths, separators, and foreign characters', (t) => {
    for (const bad of ['0', 'abc', 'zz', '0a 0b', '0x0a', 'ab\n']) {
      t.throws(() => decodeHex(bad), SyntaxError, bad);
    }
    t.throws(() => decodeHex(7 as never), TypeError);
  });
});

describe('fino:bytes compareBytes and toBytes', () => {
  it('orders spans by unsigned bytes, then by length', (t) => {
    t.equal(compareBytes(new Uint8Array([1, 2]), new Uint8Array([1, 2])), 0);
    t.ok(compareBytes(new Uint8Array([1, 2]), new Uint8Array([1, 3])) < 0);
    t.ok(compareBytes(new Uint8Array([0xff]), new Uint8Array([0x01, 0])) > 0, 'unsigned');
    t.ok(compareBytes(new Uint8Array([1]), new Uint8Array([1, 0])) < 0, 'prefix first');
    t.ok(compareBytes(new Uint8Array(), new Uint8Array()) === 0);
    const sorted = [[2], [1, 5], [1], []].map((b) => new Uint8Array(b)).sort(compareBytes);
    t.deepEqual(
      sorted.map((b) => [...b]),
      [[], [1], [1, 5], [2]],
    );
  });

  it('aliases binary input and UTF-8 encodes strings', (t) => {
    const bytes = new Uint8Array([1, 2, 3]);
    t.equal(toBytes(bytes), bytes);
    const view = toBytes(new Uint16Array(bytes.buffer, 0, 1));
    t.equal(view.buffer, bytes.buffer);
    t.deepEqual(toBytes('a€'), new Uint8Array([0x61, 0xe2, 0x82, 0xac]));
    t.throws(() => toBytes(5 as never), TypeError);
  });
});
