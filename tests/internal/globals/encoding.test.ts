/**
 * Tests for encoding globals:
 * TextEncoder, TextDecoder, btoa, atob, structuredClone.
 */
import { describe, it } from 'fino:test/test';
import { getEncoding } from 'internal:encoding/labels';
import { createDecoder } from 'internal:encoding/decoders';
const {
  TextEncoder,
  TextDecoder,
  TextEncoderStream,
  TextDecoderStream,
  atob,
  btoa,
  structuredClone,
} = globalThis;
function isDataCloneError(err: unknown): boolean {
  return err instanceof Error && err.name === 'DataCloneError';
}
// ---------------------------------------------------------------------------
// TextEncoder
// ---------------------------------------------------------------------------
describe('TextEncoder', () => {
  it('encoding property is "utf-8"', (t) => {
    const enc = new TextEncoder();
    t.equal(enc.encoding, 'utf-8');
  });
  it('[Symbol.toStringTag] is "TextEncoder"', (t) => {
    t.equal(
      (new TextEncoder() as unknown as Record<symbol, unknown>)[Symbol.toStringTag],
      'TextEncoder',
    );
  });
  it('encode() with no argument returns empty Uint8Array', (t) => {
    const buf = new TextEncoder().encode();
    t.ok(buf instanceof Uint8Array, 'is Uint8Array');
    t.equal(buf.byteLength, 0, 'empty');
  });
  it('encode() ASCII string', (t) => {
    const buf = new TextEncoder().encode('ABC');
    t.equal(buf[0], 65);
    t.equal(buf[1], 66);
    t.equal(buf[2], 67);
    t.equal(buf.byteLength, 3);
  });
  it('encode() multi-byte UTF-8', (t) => {
    const buf = new TextEncoder().encode('é');
    t.equal(buf.byteLength, 2);
    t.equal(buf[0], 195);
    t.equal(buf[1], 169);
  });
  it('encode() emoji (4-byte)', (t) => {
    const buf = new TextEncoder().encode('🚀');
    t.equal(buf.byteLength, 4);
    t.equal(buf[0], 240);
  });
  it('encodeInto() fills destination buffer', (t) => {
    const enc = new TextEncoder();
    const dest = new Uint8Array(10);
    const result = enc.encodeInto('hello', dest);
    t.equal(result.read, 5, 'read 5 chars');
    t.equal(result.written, 5, 'wrote 5 bytes');
    t.equal(dest[0], 104);
    t.equal(dest[4], 111);
  });
  it('encodeInto() stops when buffer full', (t) => {
    const enc = new TextEncoder();
    const dest = new Uint8Array(3);
    const result = enc.encodeInto('hello', dest);
    t.equal(result.written, 3, 'wrote 3 bytes');
    t.equal(result.read, 3, 'read 3 chars');
  });
  it('encodeInto() handles multi-byte characters', (t) => {
    const enc = new TextEncoder();
    const dest = new Uint8Array(10);
    const result = enc.encodeInto('éàü', dest);
    t.equal(result.written, 6, 'wrote 6 bytes (3 × 2-byte chars)');
    t.equal(result.read, 3, 'read 3 code points');
  });
  it('encodeInto() requires a Uint8Array destination', (t) => {
    const enc = new TextEncoder();
    t.throws(
      () => enc.encodeInto('', new Int8Array(1) as unknown as Uint8Array),
      undefined,
      'Int8Array rejected',
    );
    t.throws(
      () => enc.encodeInto('', new Uint8ClampedArray(1) as unknown as Uint8Array),
      undefined,
      'Uint8ClampedArray rejected',
    );
    t.throws(
      () => enc.encodeInto('', new DataView(new ArrayBuffer(1)) as unknown as Uint8Array),
      undefined,
      'DataView rejected',
    );
    t.throws(
      () => enc.encodeInto('', new ArrayBuffer(1) as unknown as Uint8Array),
      undefined,
      'ArrayBuffer rejected',
    );
  });
});
// ---------------------------------------------------------------------------
// TextDecoder
// ---------------------------------------------------------------------------
describe('TextDecoder', () => {
  it('[Symbol.toStringTag] is "TextDecoder"', (t) => {
    t.equal(
      (new TextDecoder() as unknown as Record<symbol, unknown>)[Symbol.toStringTag],
      'TextDecoder',
    );
  });
  it('encoding property exposes the normalized decoder label', (t) => {
    t.equal(new TextDecoder().encoding, 'utf-8');
    t.equal(new TextDecoder('utf-8').encoding, 'utf-8');
    t.equal(new TextDecoder('UTF-8').encoding, 'utf-8');
    t.equal(new TextDecoder('utf-16').encoding, 'utf-16le');
    t.equal(new TextDecoder('UTF-16LE').encoding, 'utf-16le');
    t.equal(new TextDecoder('UTF-16BE').encoding, 'utf-16be');
  });
  it('fatal property', (t) => {
    t.equal(new TextDecoder().fatal, false, 'default false');
    t.equal(new TextDecoder('utf-8', { fatal: true }).fatal, true);
  });
  it('ignoreBOM property', (t) => {
    t.equal(new TextDecoder().ignoreBOM, false, 'default false');
    t.equal(new TextDecoder('utf-8', { ignoreBOM: true }).ignoreBOM, true);
  });
  it('decode() with no argument returns empty string', (t) => {
    t.equal(new TextDecoder().decode(), '');
    t.equal(new TextDecoder().decode(undefined), '');
  });
  it('decode() ASCII bytes', (t) => {
    const bytes = new Uint8Array([72, 101, 108, 108, 111]);
    t.equal(new TextDecoder().decode(bytes), 'Hello');
  });
  it('decode() multi-byte UTF-8', (t) => {
    // 'é' is 0xC3 0xA9
    const bytes = new Uint8Array([195, 169]);
    t.equal(new TextDecoder().decode(bytes), 'é');
  });
  it('decode() UTF-16 little and big endian samples', (t) => {
    const sample = 'z¢水𝄞􏿽￾';
    const le = new Uint8Array([
      122, 0, 162, 0, 52, 108, 52, 216, 30, 221, 255, 248, 255, 219, 253, 223, 254, 255,
    ]);
    const be = new Uint8Array([
      0, 122, 0, 162, 108, 52, 216, 52, 221, 30, 248, 255, 219, 255, 223, 253, 255, 254,
    ]);
    t.equal(new TextDecoder('utf-16le').decode(le), sample);
    t.equal(new TextDecoder('utf-16be').decode(be), sample);
    t.equal(new TextDecoder('utf-16').decode(le), sample);
  });
  it('decode() from ArrayBuffer', (t) => {
    const buf = new Uint8Array([65, 66, 67]).buffer;
    t.equal(new TextDecoder().decode(buf), 'ABC');
  });
  it('decode() strips UTF-8 BOM by default', (t) => {
    const bom = new Uint8Array([239, 187, 191, 72, 101, 108, 108, 111]);
    t.equal(new TextDecoder().decode(bom), 'Hello', 'BOM stripped');
  });
  it('decode() preserves BOM with ignoreBOM: true', (t) => {
    const bom = new Uint8Array([239, 187, 191, 65]);
    const dec = new TextDecoder('utf-8', { ignoreBOM: true });
    t.equal(dec.decode(bom), '﻿А'.replace('А', 'A'), 'BOM preserved');
    // Use explicit check:
    const result = dec.decode(bom);
    t.equal(result.charCodeAt(0), 65279, 'first char is BOM');
    t.equal(result[1], 'A');
  });
  it('invalid UTF-8 in non-fatal mode uses replacement char', (t) => {
    const invalid = new Uint8Array([255, 254]);
    const result = new TextDecoder().decode(invalid);
    t.ok(result.includes('�'), 'contains replacement char');
  });
  it('invalid UTF-8 in fatal mode throws', (t) => {
    const dec = new TextDecoder('utf-8', { fatal: true });
    const invalid = new Uint8Array([255]);
    t.throws(() => dec.decode(invalid), undefined, 'throws on invalid UTF-8');
  });
  it('decode() with stream: true merges across calls', (t) => {
    const dec = new TextDecoder();
    // 'é' split across two chunks: [0xC3] then [0xA9]
    const part1 = new Uint8Array([195]);
    const part2 = new Uint8Array([169]);
    const s1 = dec.decode(part1, { stream: true });
    const s2 = dec.decode(part2);
    t.equal(s1 + s2, 'é', 'multi-byte char split across chunks');
  });
  it('streaming UTF-8 emits invalid leading bytes immediately', (t) => {
    const dec = new TextDecoder();
    t.equal(dec.decode(new Uint8Array([193]), { stream: true }), '�');
    t.equal(dec.decode(), '');
    t.equal(dec.decode(new Uint8Array([224, 128]), { stream: true }), '��');
    t.equal(dec.decode(new Uint8Array([128])), '�');
    t.equal(dec.decode(new Uint8Array([240, 144, 65]), { stream: true }), '�A');
    t.equal(dec.decode(new Uint8Array([66])), 'B');
    t.equal(dec.decode(new Uint8Array([240, 159, 146]), { stream: true }), '');
    t.equal(dec.decode(new Uint8Array([169])), '💩');
  });
  it('streaming UTF-16 preserves split bytes and surrogate pairs', (t) => {
    const le = new TextDecoder('utf-16le');
    t.equal(le.decode(new Uint8Array([65]), { stream: true }), '');
    t.equal(le.decode(new Uint8Array([0])), 'A');
    t.equal(le.decode(new Uint8Array([0, 216]), { stream: true }), '');
    t.equal(le.decode(new Uint8Array([0, 220])), '𐀀');
    const be = new TextDecoder('utf-16be');
    t.equal(be.decode(new Uint8Array([0]), { stream: true }), '');
    t.equal(be.decode(new Uint8Array([65])), 'A');
    t.equal(be.decode(new Uint8Array([216, 0]), { stream: true }), '');
    t.equal(be.decode(new Uint8Array([220, 0])), '𐀀');
  });
  it('UTF-16 truncation and fatal UTF-8 stream state follow replacement rules', (t) => {
    t.equal(new TextDecoder('utf-16le').decode(new Uint8Array([0, 216, 0])), '�');
    t.equal(new TextDecoder('utf-16be').decode(new Uint8Array([216, 0, 216])), '�');
    const fatal = new TextDecoder('utf-8', { fatal: true });
    t.throws(() => fatal.decode(new Uint8Array([253, 239]), { stream: true }));
    t.equal(fatal.decode(), '');
  });
  it('streaming BOM: only stripped from first non-empty chunk', (t) => {
    // Non-streaming: BOM stripped on each independent call
    const dec = new TextDecoder();
    t.equal(
      dec.decode(new Uint8Array([239, 187, 191, 65])),
      'A',
      'BOM stripped in non-streaming call',
    );
    t.equal(
      dec.decode(new Uint8Array([239, 187, 191, 66])),
      'B',
      'BOM stripped again on next non-streaming call',
    );
    // Streaming: BOM only stripped from first non-empty chunk
    const dec2 = new TextDecoder();
    const r1 = dec2.decode(new Uint8Array([239, 187, 191, 65]), { stream: true });
    t.equal(r1, 'A', 'BOM stripped from first streaming chunk');
    // Second chunk contains BOM — should NOT be stripped
    const r2 = dec2.decode(new Uint8Array([239, 187, 191, 66]));
    t.equal(
      r2.charCodeAt(0),
      65279,
      'BOM preserved in second streaming chunk (not stripped again)',
    );
    t.equal(r2[1], 'B', 'following char decoded correctly');
  });
});
// ---------------------------------------------------------------------------
// btoa / atob
// ---------------------------------------------------------------------------
describe('btoa', () => {
  it('encodes ASCII', (t) => {
    t.equal(btoa('Hello'), 'SGVsbG8=');
    t.equal(btoa(''), '');
    t.equal(btoa('a'), 'YQ==');
    t.equal(btoa('ab'), 'YWI=');
    t.equal(btoa('abc'), 'YWJj');
  });
  it('throws for non-Latin1 input', (t) => {
    t.throws(() => btoa('€'), undefined, 'throws for char > 255');
    t.throws(() => btoa('こ'), undefined, 'throws for char > 255');
  });
  it('handles all byte values', (t) => {
    // Build a string with all 256 byte values
    let all = '';
    for (let i = 0; i < 256; i++) all += String.fromCharCode(i);
    const encoded = btoa(all);
    t.ok(encoded.length > 0, 'produces non-empty output');
  });
});
describe('atob', () => {
  it('decodes standard base64', (t) => {
    t.equal(atob('SGVsbG8='), 'Hello');
    t.equal(atob(''), '');
    t.equal(atob('YQ=='), 'a');
    t.equal(atob('YWI='), 'ab');
    t.equal(atob('YWJj'), 'abc');
  });
  it('decodes unpadded base64 (length % 4 == 2)', (t) => {
    t.equal(atob('YQ'), 'a', 'no padding needed for 2-char group');
  });
  it('decodes unpadded base64 (length % 4 == 3)', (t) => {
    t.equal(atob('YWI'), 'ab', 'no padding needed for 3-char group');
  });
  it('strips ASCII whitespace', (t) => {
    t.equal(atob('SGVs bG8='), 'Hello', 'strips spaces');
    t.equal(atob('SGVs\nbG8='), 'Hello', 'strips newlines');
    t.equal(atob('SGVs	bG8='), 'Hello', 'strips tabs');
  });
  it('throws on invalid chars', (t) => {
    t.throws(() => atob('!!!!'), undefined, 'invalid chars');
  });
  it('throws on length % 4 == 1 (always invalid)', (t) => {
    t.throws(() => atob('a'), undefined, 'single char is invalid');
    t.throws(() => atob('abcda'), undefined, 'length 5 is invalid');
  });
  it('round-trips with btoa', (t) => {
    const s = 'Hello, World! \0ÿ«';
    t.equal(atob(btoa(s)), s);
  });
  it('throws when padding = appears at position 2 followed by non-=', (t) => {
    // 'AA=A' is invalid: = at position 2 must be paired with = at position 3
    t.throws(() => atob('AA=A'), undefined, '"AA=A" is invalid padding');
    t.throws(() => atob('A=AA'), undefined, '"A=AA" is invalid padding');
    // HTML spec: invalid input is a DOMException named InvalidCharacterError.
    const isInvalidChar = (e: unknown) =>
      e instanceof DOMException && e.name === 'InvalidCharacterError' && !(e instanceof TypeError);
    for (const bad of ['!!!!', 'a', 'abcda', 'AA=A', 'Zh=', 'Zg=a']) {
      t.throws(
        () => atob(bad),
        isInvalidChar,
        `atob(${JSON.stringify(bad)}) InvalidCharacterError`,
      );
    }
    t.throws(() => btoa('€'), isInvalidChar, 'btoa non-Latin-1 InvalidCharacterError');
    t.equal(atob(' Zm 9v\n'), 'foo', 'forgiving-base64 skips ASCII whitespace');
  });
});
// ---------------------------------------------------------------------------
// structuredClone
// ---------------------------------------------------------------------------
describe('TextDecoder — label validation and legacy labels', () => {
  it('TextDecoder accepts WHATWG legacy labels and rejects unknown or replacement labels', (t) => {
    t.equal(new TextDecoder('latin1').encoding, 'windows-1252');
    t.equal(new TextDecoder('windows-1252').encoding, 'windows-1252');
    t.equal(new TextDecoder('shift-jis').encoding, 'shift_jis');
    t.equal(new TextDecoder('iso-8859-1').encoding, 'windows-1252');
    t.throws(() => new TextDecoder('not-an-encoding'), RangeError, 'unknown label throws');
    t.throws(() => new TextDecoder('utf-32'), RangeError, 'utf-32 throws RangeError');
    t.throws(() => new TextDecoder('replacement'), RangeError, 'replacement throws RangeError');
    t.throws(
      () => new TextDecoder('csiso2022kr'),
      RangeError,
      'replacement alias throws RangeError',
    );
    t.throws(() => new TextDecoder('utf-8\u212a'), RangeError, 'non-ASCII Kelvin sign rejected');
  });
  it('TextDecoder accepts UTF-8 and UTF-16 aliases', (t) => {
    let threw = false;
    try {
      new TextDecoder('utf-8');
      new TextDecoder('UTF-8');
      new TextDecoder('utf8');
      new TextDecoder('unicode-1-1-utf-8');
      new TextDecoder('utf-16');
      new TextDecoder('utf-16le');
      new TextDecoder('utf-16be');
    } catch (_) {
      threw = true;
    }
    t.equal(threw, false, 'UTF-8 and UTF-16 aliases are accepted');
  });
  it('TextDecoder trims only ASCII whitespace around labels', (t) => {
    t.equal(new TextDecoder('	 utf-8 \r\n').encoding, 'utf-8');
    t.throws(() => new TextDecoder('\vutf-8'), undefined, 'vertical tab is not trimmed');
    t.throws(() => new TextDecoder('\xA0utf-8'), undefined, 'non-breaking space is not trimmed');
    t.throws(() => new TextDecoder('\u2028utf-8'), undefined, 'line separator is not trimmed');
    t.throws(
      () => new TextDecoder('utf-16le\u2029'),
      undefined,
      'paragraph separator is not trimmed',
    );
  });
});
describe('TextEncoder — lone surrogates', () => {
  it('encode() replaces lone high surrogate with U+FFFD replacement bytes', (t) => {
    const enc = new TextEncoder();
    // U+D800 is a lone high surrogate — should produce U+FFFD (EF BF BD)
    const buf = enc.encode('\ud800');
    t.equal(buf.byteLength, 3, 'lone surrogate replaced with 3-byte U+FFFD');
    t.equal(buf[0], 239, 'byte 0 = 0xEF');
    t.equal(buf[1], 191, 'byte 1 = 0xBF');
    t.equal(buf[2], 189, 'byte 2 = 0xBD');
  });
  it('encode() replaces lone low surrogate with U+FFFD', (t) => {
    const enc = new TextEncoder();
    const buf = enc.encode('\udc00');
    t.equal(buf.byteLength, 3, 'lone low surrogate replaced with 3-byte U+FFFD');
  });
});
describe('TextEncoder.encodeInto — small destination for multi-byte char', () => {
  it('encodeInto() does not write partial multi-byte char if dest too small', (t) => {
    const enc = new TextEncoder();
    // 'é' is 2 bytes; destination has only 1 byte
    const dest = new Uint8Array(1);
    const result = enc.encodeInto('é', dest);
    // Spec: should not write a partial sequence
    t.equal(result.written, 0, 'no bytes written when dest too small for first char');
    t.equal(result.read, 0, 'no chars read when dest too small for first char');
  });
});
describe('structuredClone', () => {
  it('clones primitives', (t) => {
    t.equal(structuredClone(42), 42, 'number');
    t.equal(structuredClone('hello'), 'hello', 'string');
    t.equal(structuredClone(true), true, 'boolean');
    t.equal(structuredClone(9007199254740993n), 9007199254740993n, 'bigint');
    t.equal(structuredClone(null), null, 'null');
    t.equal(structuredClone(undefined), undefined, 'undefined');
  });
  it('clones plain objects', (t) => {
    const src = {
      a: 1,
      b: { c: 2 },
    };
    const clone = structuredClone(src);
    t.deepEqual(clone, src, 'deep equal');
    t.ok(clone !== src, 'different reference');
    t.ok(clone.b !== src.b, 'nested object is new reference');
  });
  it('clones arrays', (t) => {
    const src = [1, 'two', { three: 3 }];
    const clone = structuredClone(src);
    t.deepEqual(clone, src);
    t.ok(clone !== src, 'different reference');
    t.ok(clone[2] !== src[2], 'nested object is new reference');
  });
  it('preserves sparse array holes', (t) => {
    const src = new Array(4);
    src[1] = 'one';
    src[3] = undefined;
    const clone = structuredClone(src);
    t.equal(clone.length, 4, 'length preserved');
    t.equal(0 in clone, false, 'hole at index 0 preserved');
    t.equal(1 in clone, true, 'present value preserved');
    t.equal(2 in clone, false, 'hole at index 2 preserved');
    t.equal(3 in clone, true, 'explicit undefined preserved');
  });
  it('clones Date', (t) => {
    const d = new Date(2024, 0, 15);
    const c = structuredClone(d);
    t.ok(c instanceof Date, 'is Date');
    t.equal(c.getTime(), d.getTime(), 'same time');
    t.ok(c !== d, 'different reference');
  });
  it('clones RegExp', (t) => {
    const r = /hello/gi;
    r.lastIndex = 3;
    const c = structuredClone(r);
    t.ok(c instanceof RegExp, 'is RegExp');
    t.equal(c.source, r.source);
    t.equal(c.flags, r.flags);
    t.equal(c.lastIndex, 0, 'RegExp lastIndex resets during clone');
  });
  it('clones Map', (t) => {
    const m = new Map([
      ['a', 1],
      ['b', 2],
    ]);
    const c = structuredClone(m);
    t.ok(c instanceof Map, 'is Map');
    t.equal(c.get('a'), 1);
    t.equal(c.get('b'), 2);
    t.ok(c !== m, 'different reference');
  });
  it('clones Map cycles', (t) => {
    const m = new Map<any, any>();
    m.set('self', m);
    const clone = structuredClone(m);
    t.ok(clone instanceof Map, 'is Map');
    t.equal(clone.get('self'), clone, 'map cycle points at clone');
  });
  it('clones Set', (t) => {
    const s = new Set([1, 2, 3]);
    const c = structuredClone(s);
    t.ok(c instanceof Set, 'is Set');
    t.equal(c.has(1), true);
    t.equal(c.has(3), true);
    t.ok(c !== s, 'different reference');
  });
  it('clones Set cycles', (t) => {
    const s = new Set<any>();
    s.add(s);
    const clone = structuredClone(s);
    t.ok(clone instanceof Set, 'is Set');
    t.ok(clone.has(clone), 'set cycle points at clone');
  });
  it('clones ArrayBuffer', (t) => {
    const buf = new Uint8Array([1, 2, 3]).buffer;
    const c = structuredClone(buf);
    t.ok(c instanceof ArrayBuffer, 'is ArrayBuffer');
    t.equal(c.byteLength, 3);
    t.ok(c !== buf, 'different reference');
  });
  it('clones TypedArrays', (t) => {
    const src = new Uint8Array([10, 20, 30]);
    const c = structuredClone(src);
    t.ok(c instanceof Uint8Array, 'is Uint8Array');
    t.equal(c[0], 10);
    t.equal(c[2], 30);
    t.ok(c !== src, 'different reference');
    t.ok(c.buffer !== src.buffer, 'different backing buffer');
  });
  it('clones typed array views with byte offsets', (t) => {
    const buf = new ArrayBuffer(8);
    const full = new Uint8Array(buf);
    full.set([1, 2, 3, 4, 5, 6, 7, 8]);
    const src = new Uint16Array(buf, 2, 2);
    const clone = structuredClone(src);
    t.ok(clone instanceof Uint16Array, 'is Uint16Array');
    t.equal(clone.byteOffset, src.byteOffset, 'byteOffset preserved');
    t.equal(clone.length, 2, 'length preserved');
    t.equal(clone[0], src[0], 'first offset value preserved');
    t.equal(clone[1], src[1], 'second offset value preserved');
    t.ok(clone.buffer !== src.buffer, 'backing buffer copied');
  });
  it('clones Error (message + name)', (t) => {
    const err = new TypeError('bad input');
    const c = structuredClone(err);
    t.ok(c instanceof Error, 'is Error');
    t.equal(c.message, err.message, 'same message');
    t.equal(c.name, err.name, 'same name');
    t.ok(c !== err, 'different reference');
  });
  it('handles circular references', (t) => {
    const obj: any = { a: 1 };
    obj.self = obj;
    const c = structuredClone(obj);
    t.equal(c.a, 1);
    t.equal(c.self, c, 'circular ref is reproduced');
  });
  it('throws for non-cloneable types (functions)', (t) => {
    t.throws(() => structuredClone(() => {}), undefined, 'function not cloneable');
  });
  it('throws for non-cloneable types (Symbol)', (t) => {
    t.throws(() => structuredClone(Symbol('x')), undefined, 'Symbol not cloneable');
  });
  it('clones Error with .cause', (t) => {
    const cause = new Error('root cause');
    const err = new Error('outer error');
    (err as any).cause = cause;
    const clone = structuredClone(err);
    t.ok(clone instanceof Error, 'is Error');
    t.equal(clone.message, err.message, 'message cloned');
    t.ok((clone as any).cause instanceof Error, 'cause is also cloned as Error');
    t.equal((clone as any).cause.message, 'root cause', 'cause message matches');
    t.ok((clone as any).cause !== cause, 'cause is a new object (not same ref)');
  });
  it('clones Error with custom .name', (t) => {
    const err = new Error('custom error');
    err.name = 'CustomError';
    const clone = structuredClone(err);
    t.equal(clone.name, 'CustomError', 'custom name preserved');
    t.equal(clone.message, 'custom error', 'message preserved');
  });
  it('clones AggregateError errors, message, name, and cause', (t) => {
    const nested = new TypeError('nested failure');
    const cause = new Error('root cause');
    const err = new AggregateError([nested, { detail: 'bad input' }], 'many failures', { cause });
    err.name = 'CustomAggregateError';
    const clone = structuredClone(err);
    t.ok(clone instanceof AggregateError, 'is AggregateError');
    t.equal(clone.message, 'many failures', 'message preserved');
    t.equal(clone.name, 'CustomAggregateError', 'custom name preserved');
    t.ok((clone as any).cause instanceof Error, 'cause is cloned');
    t.equal((clone as any).cause.message, 'root cause', 'cause message preserved');
    t.ok((clone as any).cause !== cause, 'cause is a new object');
    t.equal(clone.errors.length, 2, 'errors length preserved');
    t.ok(clone.errors[0] instanceof TypeError, 'nested error cloned as TypeError');
    t.equal(clone.errors[0].message, 'nested failure', 'nested error message preserved');
    t.ok(clone.errors[0] !== nested, 'nested error is a new object');
    t.deepEqual(clone.errors[1], { detail: 'bad input' }, 'nested object cloned');
  });
  it('throws DataCloneError for URL and URLSearchParams', (t) => {
    t.throws(
      () => structuredClone(new URL('https://example.test/path?q=1#frag')),
      isDataCloneError,
      'URL is not serializable',
    );
    t.throws(
      () => structuredClone(new URLSearchParams('a=1&a=2&b=space+value')),
      isDataCloneError,
      'URLSearchParams is not serializable',
    );
  });
  it('clones DOMException name, message, and code', (t) => {
    const err = new DOMException('clone failed', 'DataCloneError');
    const clone = structuredClone(err);
    t.ok(clone instanceof DOMException, 'clone is DOMException');
    t.equal(clone.name, 'DataCloneError', 'name preserved');
    t.equal(clone.message, 'clone failed', 'message preserved');
    t.equal(clone.code, err.code, 'legacy code preserved');
    t.ok(clone !== err, 'different reference');
  });
  it('clones Blob', (t) => {
    const b = new Blob(['hello'], { type: 'text/plain' });
    const clone = structuredClone(b);
    t.ok(clone instanceof Blob, 'is Blob');
    t.ok(clone !== b, 'different reference');
    t.equal(clone.size, b.size, 'same size');
    t.equal(clone.type, b.type, 'same type');
  });
  it('cloned Blob has independent content', async (t) => {
    const b = new Blob(['world'], { type: 'text/plain' });
    const clone = structuredClone(b);
    t.equal(await clone.text(), 'world', 'content matches');
  });
  it('clones File preserves name and lastModified', (t) => {
    const f = new File(['data'], 'test.txt', {
      type: 'text/plain',
      lastModified: 1234567890,
    });
    const clone = structuredClone(f);
    t.ok(clone instanceof File, 'is File');
    t.ok(clone instanceof Blob, 'File is also Blob');
    t.equal(clone.name, 'test.txt', 'name preserved');
    t.equal(clone.lastModified, 1234567890, 'lastModified preserved');
    t.equal(clone.type, 'text/plain', 'type preserved');
  });
  it('throws for WeakMap (not cloneable)', (t) => {
    t.throws(() => structuredClone(new WeakMap()), undefined, 'WeakMap not cloneable');
  });
  it('throws for WeakSet (not cloneable)', (t) => {
    t.throws(() => structuredClone(new WeakSet()), undefined, 'WeakSet not cloneable');
  });
  it('clones Boolean wrapper object', (t) => {
    const src = new Boolean(true);
    const clone = structuredClone(src);
    t.ok(clone instanceof Boolean, 'is Boolean wrapper');
    t.equal(clone.valueOf(), true, 'same primitive value');
    t.ok(clone !== src, 'different reference');
  });
  it('clones Number wrapper object', (t) => {
    const src = new Number(42);
    const clone = structuredClone(src);
    t.ok(clone instanceof Number, 'is Number wrapper');
    t.equal(clone.valueOf(), 42, 'same primitive value');
    t.ok(clone !== src, 'different reference');
  });
  it('clones String wrapper object', (t) => {
    const src = new String('hello');
    const clone = structuredClone(src);
    t.ok(clone instanceof String, 'is String wrapper');
    t.equal(clone.valueOf(), 'hello', 'same primitive value');
    t.ok(clone !== src, 'different reference');
  });
  it('clones DataView', (t) => {
    const buf = new ArrayBuffer(8);
    const view = new DataView(buf);
    view.setInt32(0, 3735928559);
    const clone = structuredClone(view);
    t.ok(clone instanceof DataView, 'is DataView');
    t.equal(clone.getInt32(0), view.getInt32(0), 'data preserved');
    t.ok(clone.buffer !== buf, 'different backing buffer');
  });
  it('clones DataView offsets', (t) => {
    const buf = new ArrayBuffer(12);
    const full = new DataView(buf);
    full.setUint32(4, 305419896, true);
    const view = new DataView(buf, 4, 4);
    const clone = structuredClone(view);
    t.ok(clone instanceof DataView, 'is DataView');
    t.equal(clone.byteOffset, 4, 'byteOffset preserved');
    t.equal(clone.byteLength, 4, 'byteLength preserved');
    t.equal(clone.getUint32(0, true), 305419896, 'offset data preserved');
  });
  it('clones SharedArrayBuffer through the V8 serializer path', (t) => {
    const shared = new SharedArrayBuffer(4);
    const src = new Uint8Array(shared);
    src[0] = 7;
    const clone = structuredClone(shared);
    t.ok(clone instanceof SharedArrayBuffer, 'clone is SharedArrayBuffer');
    t.ok(clone !== shared, 'clone is a distinct wrapper');
    const cloned = new Uint8Array(clone);
    t.equal(cloned[0], 7, 'clone sees original data');
    cloned[1] = 9;
    t.equal(src[1], 9, 'clone shares backing memory');
  });
  it('transfer option copies ArrayBuffer and detaches fixed source', (t) => {
    const buf = new ArrayBuffer(4);
    new Uint8Array(buf).set([1, 2, 3, 4]);
    const clone = structuredClone({ buf }, { transfer: [buf] });
    t.deepEqual(Array.from(new Uint8Array(clone.buf)), [1, 2, 3, 4], 'clone has original data');
    t.equal(buf.byteLength, 0, 'source buffer is detached');
    t.throws(() => new Uint8Array(buf), undefined, 'detached source cannot be viewed');
  });
  it('transfer option rejects duplicate ArrayBuffer entries', (t) => {
    const buf = new ArrayBuffer(4);
    t.throws(
      () => structuredClone({ buf }, { transfer: [buf, buf] }),
      /DataCloneError|duplicate/i,
      'duplicate transfer entry throws',
    );
  });
  it('transfer option throws for non-ArrayBuffer', (t) => {
    t.throws(
      () => structuredClone({}, { transfer: ['not a buffer' as any] }),
      isDataCloneError,
      'non-ArrayBuffer in transfer list throws',
    );
  });
  it('transfer detaches source buffer (byteLength → 0 for resizable)', (t) => {
    const buf = new ArrayBuffer(4, { maxByteLength: 4 });
    new Uint8Array(buf).set([1, 2, 3, 4]);
    const clone = structuredClone(buf, { transfer: [buf] });
    t.deepEqual(Array.from(new Uint8Array(clone)), [1, 2, 3, 4], 'clone has the data');
    t.equal(buf.byteLength, 0, 'resizable source buffer is detached (byteLength = 0)');
  });
  it('clones an instance of a custom class as a plain object (HTML §2.7.3)', (t) => {
    class Foo {
      x = 1;
      nested = { y: 2 };
      method() {
        return this.x;
      }
    }
    const inst = new Foo();
    Object.defineProperty(inst, 'hidden', { value: 99, enumerable: false });
    const clone = structuredClone(inst) as unknown as Record<string, unknown>;
    t.equal(Object.getPrototypeOf(clone), Object.prototype, 'prototype becomes Object.prototype');
    t.equal(clone.x, 1, 'own enumerable field cloned');
    t.deepEqual(clone.nested, { y: 2 }, 'nested object cloned');
    t.ok(clone.nested !== inst.nested, 'nested object is a fresh copy');
    t.equal('method' in clone, false, 'prototype methods are not copied');
    t.equal('hidden' in clone, false, 'non-enumerable properties are not copied');
  });
  it('cloning a plain object with null prototype works', (t) => {
    const obj = Object.create(null) as any;
    obj.a = 1;
    const clone = structuredClone(obj);
    t.equal(clone.a, 1, 'null-prototype object is cloned');
    t.equal(Object.getPrototypeOf(clone), null, 'clone has null prototype');
  });
  it('BigInt64Array cloning', (t) => {
    const orig = new BigInt64Array([1n, -2n, 9007199254740993n]);
    const clone = structuredClone(orig);
    t.equal(clone[0], 1n, 'first element');
    t.equal(clone[1], -2n, 'second element');
    t.equal(clone[2], 9007199254740993n, 'large BigInt');
    t.ok(clone.buffer !== orig.buffer, 'different buffer');
  });
  it('BigUint64Array cloning', (t) => {
    const orig = new BigUint64Array([0n, 18446744073709551615n]);
    const clone = structuredClone(orig);
    t.equal(clone[0], 0n, 'first element');
    t.equal(clone[1], 18446744073709551615n, 'max u64');
  });
  it('Function is not cloneable', (t) => {
    t.throws(() => structuredClone(() => {}), /cannot be cloned/, 'function throws');
  });
  it('ReadableStream is not cloneable', (t) => {
    t.throws(
      () => structuredClone(new ReadableStream()),
      /DataCloneError|cannot be cloned/,
      'ReadableStream throws',
    );
  });
  it('ReadableStream transfer locks source and forwards chunks (Streams §4.2.5)', async (t) => {
    const src = new ReadableStream({
      start(controller) {
        controller.enqueue('alpha');
        controller.enqueue('beta');
        controller.close();
      },
    });
    const moved = structuredClone(src, { transfer: [src as unknown as Transferable] });
    t.equal(src.locked, true, 'source stream is locked after transfer');
    t.equal(
      Object.getPrototypeOf(moved),
      ReadableStream.prototype,
      'transferred is ReadableStream',
    );
    t.equal(moved.locked, false, 'transferred stream is unlocked');
    const chunks: unknown[] = [];
    for await (const chunk of moved) chunks.push(chunk);
    t.deepEqual(chunks, ['alpha', 'beta'], 'chunks forwarded through transferred stream');
  });
  it('MessagePort direct clone throws while transfer re-entangles globally', async (t) => {
    const { port1, port2 } = new MessageChannel();
    try {
      t.throws(
        () => structuredClone(port1),
        isDataCloneError,
        'direct non-transferred MessagePort value throws DataCloneError',
      );
      const { port: moved } = structuredClone(
        { port: port1 },
        { transfer: [port1 as unknown as Transferable] },
      );
      t.ok(moved instanceof MessagePort, 'transferred port is a MessagePort');
      t.ok(moved !== port1, 'transferred port is a distinct instance');
      const received = new Promise<unknown>((resolve) => {
        port2.onmessage = (ev) => resolve(ev.data);
      });
      moved.postMessage('hello-port');
      t.equal(await received, 'hello-port', 'message reaches entangled partner');
      moved.close();
    } finally {
      port1.close();
      port2.close();
    }
  });
});

describe('TextDecoder — large inputs', () => {
  // Decoding one character at a time into a rope exhausted the 1 GiB heap,
  // which ends the process, at about 100 MB, the largest safetensors header.
  it('decodes 100 MB of ASCII, fatal or not', (t) => {
    const bytes = new Uint8Array(100 * 1024 * 1024).fill(0x7b);
    for (const options of [{ fatal: true }, { ignoreBOM: true }]) {
      const text = new TextDecoder('utf-8', options).decode(bytes);
      t.equal(text.length, bytes.length, JSON.stringify(options));
      t.equal(text.charCodeAt(text.length - 1), 0x7b);
    }
  });

  it('decodes 100 MB of multi-byte text in fatal mode', (t) => {
    const unit = new TextEncoder().encode('é\u{1F600}a');
    const count = Math.floor((100 * 1024 * 1024) / unit.length);
    const bytes = new Uint8Array(unit.length * count);
    for (let i = 0; i < count; i++) bytes.set(unit, i * unit.length);
    const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    t.equal(text.length, count * 4);
    t.equal(text.slice(-8), 'é\u{1F600}aé\u{1F600}a');
  });

  it('keeps surrogate pairs, replacements, and the BOM right across chunk boundaries', (t) => {
    // Shift a pair across each position near the 32768-unit chunk edge.
    for (let pad = 32760; pad < 32772; pad++) {
      const bytes = new Uint8Array([
        0xef,
        0xbb,
        0xbf,
        ...new Uint8Array(pad).fill(0x61),
        0xf0,
        0x9f,
        0x98,
        0x80,
        0xff,
        0x62,
      ]);
      const text = new TextDecoder().decode(bytes);
      t.equal(text, 'a'.repeat(pad) + '\u{1F600}�b', `pad ${pad}`);
      t.equal(new TextDecoder('utf-8', { ignoreBOM: true }).decode(bytes).charCodeAt(0), 0xfeff);
    }
  });
});

// ---------------------------------------------------------------------------
// PR SPEC-3 regression tests: Encoding Streams, spec fixes, legacy tables,
// WebIDL descriptors, and structuredClone HTML §§2.7.3–2.7.4
// ---------------------------------------------------------------------------
describe('TextEncoder & TextDecoder — WHATWG spec conformance fixes', () => {
  it('TextEncoder.encodeInto coerces source to USVString via String(input)', (t) => {
    const enc = new TextEncoder();
    const dest = new Uint8Array(16);
    const numRes = enc.encodeInto(12345 as unknown as string, dest);
    t.equal(numRes.read, 5);
    t.equal(numRes.written, 5);
    t.equal(new TextDecoder().decode(dest.subarray(0, 5)), '12345');

    const objRes = enc.encodeInto({ toString: () => 'ok' } as unknown as string, dest);
    t.equal(objRes.read, 2);
    t.equal(objRes.written, 2);
    t.equal(new TextDecoder().decode(dest.subarray(0, 2)), 'ok');

    const boom = new Error('boom');
    t.throws(
      () =>
        enc.encodeInto(
          {
            toString() {
              throw boom;
            },
          } as unknown as string,
          dest,
        ),
      (err: unknown) => err === boom,
      'propagates toString error before checking destination',
    );
    t.throws(
      () => enc.encodeInto(Symbol('x') as unknown as string, dest),
      TypeError,
      'Symbol coercion throws TypeError',
    );
  });

  it('TextDecoder.decode rejects null with TypeError and accepts SharedArrayBuffer', (t) => {
    const dec = new TextDecoder();
    t.throws(
      () => dec.decode(null as unknown as BufferSource),
      TypeError,
      'decode(null) throws TypeError',
    );
    t.equal(dec.decode(undefined), '', 'decode(undefined) returns empty string');

    const sab = new SharedArrayBuffer(5);
    new Uint8Array(sab).set([0x68, 0x65, 0x6c, 0x6c, 0x6f]);
    t.equal(dec.decode(sab), 'hello', 'decode(SharedArrayBuffer) succeeds');
    t.equal(
      dec.decode(new Uint8Array(sab, 1, 3)),
      'ell',
      'decode(Uint8Array backed by SharedArrayBuffer) succeeds',
    );
    t.equal(
      dec.decode(new DataView(sab, 2, 2)),
      'll',
      'decode(DataView backed by SharedArrayBuffer) succeeds',
    );
  });

  it('TextDecoder resets BOM tracking when fatal: true throws during streaming decode', (t) => {
    const dec = new TextDecoder('utf-8', { fatal: true });
    // First streaming chunk starts with UTF-8 BOM then hits an invalid byte 0xFF.
    t.throws(
      () => dec.decode(new Uint8Array([0xef, 0xbb, 0xbf, 0xff]), { stream: true }),
      TypeError,
      'fatal streaming error throws TypeError',
    );
    // Subsequent decode must still strip a leading BOM (BOM flag did not leak).
    t.equal(
      dec.decode(new Uint8Array([0xef, 0xbb, 0xbf, 0x41])),
      'A',
      'BOM is stripped on subsequent decode after fatal streaming throw',
    );
  });

  it('TextDecoder handles UTF-8 overlong lead bytes 0xC0/0xC1 and BOM after error per Encoding §8.1.1', (t) => {
    const dec = new TextDecoder();
    t.equal(dec.decode(new Uint8Array([0xc0, 0x80])), '\ufffd\ufffd', '0xC0 0x80 -> two U+FFFD');
    t.equal(
      dec.decode(new Uint8Array([0xf5, 0x80, 0x80, 0x80])),
      '\ufffd\ufffd\ufffd\ufffd',
      '0xF5 lead byte produces four U+FFFD',
    );
    t.equal(
      dec.decode(new Uint8Array([0xff, 0xef, 0xbb, 0xbf, 0x41])),
      '\ufffd\ufeffA',
      'BOM after leading invalid byte is preserved',
    );
  });
});

describe('TextEncoderStream & TextDecoderStream', () => {
  const streamFrom = <T>(items: readonly T[]): ReadableStream<T> =>
    new ReadableStream<T>({
      start(controller) {
        for (const item of items) controller.enqueue(item);
        controller.close();
      },
    });

  it('TextEncoderStream encodes UTF-8 and reassembles split surrogate pairs across chunks', async (t) => {
    const astral = '\u{1F499}';
    const high = astral[0]!;
    const low = astral[1]!;

    const encStream = new TextEncoderStream();
    t.equal(encStream.encoding, 'utf-8');
    const readable = streamFrom([high, '', low, '!', high]);
    const chunks: Uint8Array[] = [];
    for await (const chunk of readable.pipeThrough(encStream)) {
      chunks.push(chunk);
    }
    const merged = new Uint8Array(chunks.reduce((sum, c) => sum + c.byteLength, 0));
    let offset = 0;
    for (const c of chunks) {
      merged.set(c, offset);
      offset += c.byteLength;
    }
    t.equal(new TextDecoder().decode(merged), `${astral}!\ufffd`);
  });

  it('TextEncoderStream errors both sides when chunk stringification throws', async (t) => {
    const boom = new Error('cannot stringify');
    const ts = new TextEncoderStream();
    const writer = ts.writable.getWriter();
    const reader = ts.readable.getReader();
    const wp = writer.write({
      toString() {
        throw boom;
      },
    } as unknown as string);
    const rp = reader.read();
    await t.rejects(
      () => wp,
      (e: unknown) => e === boom,
    );
    await t.rejects(
      () => rp,
      (e: unknown) => e === boom,
    );
  });

  it('TextDecoderStream decodes UTF-8, UTF-16, and legacy encodings across chunk boundaries', async (t) => {
    const tds = new TextDecoderStream('utf-8');
    t.equal(tds.encoding, 'utf-8');
    t.equal(tds.fatal, false);
    t.equal(tds.ignoreBOM, false);

    // BOM + 4-byte emoji split across 1-byte chunks
    const raw = new Uint8Array([0xef, 0xbb, 0xbf, 0xf0, 0x9f, 0x92, 0x99, 0x6f, 0x6b]);
    const input = streamFrom(Array.from(raw, (b) => new Uint8Array([b])));
    let out = '';
    for await (const chunk of input.pipeThrough(tds)) out += chunk;
    t.equal(out, '\u{1F499}ok');

    // Legacy Shift_JIS stream split mid-character
    const sjis = new TextDecoderStream('shift_jis');
    t.equal(sjis.encoding, 'shift_jis');
    const sjisIn = streamFrom([new Uint8Array([0x90]), new Uint8Array([0x85])]);
    let sjisOut = '';
    for await (const chunk of sjisIn.pipeThrough(sjis)) sjisOut += chunk;
    t.equal(sjisOut, '\u6c34', 'Shift_JIS 水 split across chunks');
  });

  it('TextDecoderStream rejects bad chunks, invalid labels, replacement labels, and fatal errors', async (t) => {
    t.throws(() => new TextDecoderStream('invalid-label'), RangeError);
    t.throws(() => new TextDecoderStream('replacement'), RangeError);

    const badChunkStream = new TextDecoderStream();
    const writer = badChunkStream.writable.getWriter();
    const reader = badChunkStream.readable.getReader();
    const wp = writer.write('not-bytes' as unknown as BufferSource);
    const rp = reader.read();
    await t.rejects(() => wp, TypeError);
    await t.rejects(() => rp, TypeError);

    const fatalStream = new TextDecoderStream('utf-8', { fatal: true });
    const fw = fatalStream.writable.getWriter();
    const fr = fatalStream.readable.getReader();
    const fwp = fw.write(new Uint8Array([0xff]));
    const frp = fr.read();
    await t.rejects(() => fwp, TypeError);
    await t.rejects(() => frp, TypeError);
  });
});

describe('WHATWG legacy encodings, replacement, and x-user-defined', () => {
  it('supports internal replacement decoder and x-user-defined', (t) => {
    t.equal(getEncoding('csiso2022kr'), 'replacement');
    const rep = createDecoder('replacement');
    t.equal(rep.decode(new Uint8Array(0), true, false, false), '', 'empty input -> empty string');
    t.equal(
      rep.decode(new Uint8Array([0x41, 0x42]), true, false, false),
      '\ufffd',
      'non-empty input emits single U+FFFD',
    );
    t.throws(
      () => rep.decode(new Uint8Array([0x41]), true, true, false),
      TypeError,
      'fatal replacement throws TypeError',
    );

    const xud = new TextDecoder('x-user-defined');
    t.equal(xud.encoding, 'x-user-defined');
    t.equal(xud.decode(new Uint8Array([0x41, 0x7f, 0x80, 0xff])), 'A\x7f\uf780\uf7ff');
  });

  it('decodes all 28 WHATWG single-byte legacy encodings and fatal unmapped bytes', (t) => {
    const samples: Array<[string, number[], string]> = [
      ['ibm866', [0x80, 0xf0], '\u0410\u0401'],
      ['iso-8859-2', [0xa1, 0xbc], '\u0104\u017a'],
      ['iso-8859-3', [0xa1, 0xa5], '\u0126\ufffd'],
      ['iso-8859-4', [0xa1, 0xfe], '\u0104\u016b'],
      ['iso-8859-5', [0xa1, 0xb0], '\u0401\u0410'],
      ['iso-8859-6', [0xc1, 0xa1], '\u0621\ufffd'],
      ['iso-8859-7', [0xc1, 0xae], '\u0391\ufffd'],
      ['iso-8859-8', [0xe0, 0xa1], '\u05d0\ufffd'],
      ['iso-8859-8-i', [0xe0, 0xa1], '\u05d0\ufffd'],
      ['iso-8859-10', [0xa1, 0xfe], '\u0104\u00fe'],
      ['iso-8859-13', [0xc0, 0xff], '\u0104\u2019'],
      ['iso-8859-14', [0x64, 0xf0, 0x72], 'd\u0175r'],
      ['iso-8859-15', [0xa4, 0xbd], '\u20ac\u0153'],
      ['iso-8859-16', [0xa4, 0xf0], '\u20ac\u0111'],
      ['koi8-r', [0xe1, 0xb3], '\u0410\u0401'],
      ['koi8-u', [0xa4, 0xb4], '\u0454\u0404'],
      ['macintosh', [0x80, 0xdb], '\u00c4\u20ac'],
      ['windows-874', [0x80, 0xa1, 0xdb], '\u20ac\u0e01\ufffd'],
      ['windows-1250', [0x80, 0x8a], '\u20ac\u0160'],
      ['windows-1251', [0x80, 0xc0], '\u0402\u0410'],
      ['windows-1252', [0x80, 0xe9], '\u20ac\u00e9'],
      ['windows-1253', [0x80, 0xc1, 0xaa], '\u20ac\u0391\ufffd'],
      ['windows-1254', [0x80, 0xd0], '\u20ac\u011e'],
      ['windows-1255', [0x80, 0xe0, 0xd9], '\u20ac\u05d0\ufffd'],
      ['windows-1256', [0x80, 0xc1], '\u20ac\u0621'],
      ['windows-1257', [0x80, 0xc0, 0xa1], '\u20ac\u0104\ufffd'],
      ['windows-1258', [0x80, 0xc3], '\u20ac\u0102'],
      ['x-mac-cyrillic', [0x80, 0xdd], '\u0410\u0401'],
    ];
    for (const [name, bytes, expected] of samples) {
      const dec = new TextDecoder(name);
      t.equal(dec.encoding, name, `encoding name ${name}`);
      t.equal(dec.decode(new Uint8Array(bytes)), expected, `decode sample ${name}`);
    }
    t.throws(
      () => new TextDecoder('iso-8859-3', { fatal: true }).decode(new Uint8Array([0xa5])),
      TypeError,
      'unmapped single-byte throws in fatal mode',
    );
  });

  it('decodes all CJK legacy encodings (GBK, GB18030, Big5, EUC-JP, ISO-2022-JP, Shift_JIS, EUC-KR)', (t) => {
    // GBK & GB18030 (2-byte + 4-byte range + GB18030-2022 + euro)
    for (const enc of ['gbk', 'gb18030']) {
      const d = new TextDecoder(enc);
      t.equal(d.decode(new Uint8Array([0x80])), '\u20ac', `${enc} euro`);
      t.equal(d.decode(new Uint8Array([0x81, 0x40])), '\u4e02', `${enc} 2-byte`);
      t.equal(d.decode(new Uint8Array([0xa6, 0xd9])), '\ufe10', `${enc} GB18030-2022`);
      t.equal(d.decode(new Uint8Array([0x90, 0x30, 0x81, 0x30])), '\u{10000}', `${enc} 4-byte SIP`);
      t.equal(
        d.decode(new Uint8Array([0x81, 0x30]), { stream: true }) +
          d.decode(new Uint8Array([0x81, 0x30])),
        '\u0080',
        `${enc} streaming 4-byte`,
      );
    }

    // Big5 (regular + 2-code-point pointers 1133/1135/1164/1166)
    const big5 = new TextDecoder('big5');
    t.equal(big5.decode(new Uint8Array([0xa4, 0xa4])), '\u4e2d', 'Big5 中');
    t.equal(big5.decode(new Uint8Array([0x88, 0x62])), '\u00ca\u0304', 'Big5 ptr 1133');
    t.equal(big5.decode(new Uint8Array([0x88, 0x64])), '\u00ca\u030c', 'Big5 ptr 1135');
    t.equal(big5.decode(new Uint8Array([0x88, 0xa3])), '\u00ea\u0304', 'Big5 ptr 1164');
    t.equal(big5.decode(new Uint8Array([0x88, 0xa5])), '\u00ea\u030c', 'Big5 ptr 1166');

    // EUC-JP (ASCII, half-width katakana, JIS0208, JIS0212)
    const eucjp = new TextDecoder('euc-jp');
    t.equal(eucjp.decode(new Uint8Array([0x8e, 0xb1])), '\uff71', 'EUC-JP katakana');
    t.equal(eucjp.decode(new Uint8Array([0xb0, 0xa1])), '\u4e9c', 'EUC-JP JIS0208');
    t.equal(eucjp.decode(new Uint8Array([0x8f, 0xb0, 0xa1])), '\u4e02', 'EUC-JP JIS0212');

    // ISO-2022-JP (ASCII, Roman, Katakana, JIS0208, error recovery)
    const iso2022 = new TextDecoder('iso-2022-jp');
    t.equal(
      iso2022.decode(
        new Uint8Array([
          0x1b, 0x28, 0x4a, 0x5c, 0x7e, 0x1b, 0x24, 0x42, 0x50, 0x50, 0x1b, 0x28, 0x42, 0x41,
        ]),
      ),
      '\u00a5\u203e\u4f69A',
      'ISO-2022-JP Roman + JIS0208 + ASCII',
    );
    t.equal(
      iso2022.decode(new Uint8Array([0x1b, 0x24])),
      '\ufffd$',
      'ISO-2022-JP truncated escape',
    );

    // Shift_JIS (0x80, katakana, JIS0208, PUA)
    const sjis = new TextDecoder('shift_jis');
    t.equal(sjis.decode(new Uint8Array([0x80, 0xb1, 0x90, 0x85])), '\x80\uff71\u6c34', 'Shift_JIS');

    // EUC-KR
    const euckr = new TextDecoder('euc-kr');
    t.equal(euckr.decode(new Uint8Array([0xc7, 0xd1, 0xb1, 0xdb])), '\ud55c\uae00', 'EUC-KR 한글');
  });
});

describe('Encoding globals — WebIDL descriptors and brand checks', () => {
  it('applies patchWebIdlInterface to TextEncoder, TextDecoder, TextEncoderStream, TextDecoderStream', (t) => {
    const specs: Array<{
      ctor: Function;
      tag: string;
      ctorLength: number;
      members: string[];
      methodLengths?: Record<string, number>;
    }> = [
      {
        ctor: TextEncoder,
        tag: 'TextEncoder',
        ctorLength: 0,
        members: ['encoding', 'encode', 'encodeInto'],
        methodLengths: { encode: 0, encodeInto: 2 },
      },
      {
        ctor: TextDecoder,
        tag: 'TextDecoder',
        ctorLength: 0,
        members: ['encoding', 'fatal', 'ignoreBOM', 'decode'],
        methodLengths: { decode: 0 },
      },
      {
        ctor: TextEncoderStream,
        tag: 'TextEncoderStream',
        ctorLength: 0,
        members: ['encoding', 'readable', 'writable'],
      },
      {
        ctor: TextDecoderStream,
        tag: 'TextDecoderStream',
        ctorLength: 0,
        members: ['encoding', 'fatal', 'ignoreBOM', 'readable', 'writable'],
      },
    ];
    for (const s of specs) {
      t.equal(s.ctor.length, s.ctorLength, `${s.tag}.length`);
      const tagDesc = Object.getOwnPropertyDescriptor(s.ctor.prototype, Symbol.toStringTag)!;
      t.equal(tagDesc.value, s.tag, `${s.tag} [Symbol.toStringTag] data value`);
      t.equal(tagDesc.get, undefined, `${s.tag} [Symbol.toStringTag] is data property, not getter`);
      t.equal(tagDesc.writable, false, `${s.tag} [Symbol.toStringTag] non-writable`);
      t.equal(tagDesc.enumerable, false, `${s.tag} [Symbol.toStringTag] non-enumerable`);
      t.equal(tagDesc.configurable, true, `${s.tag} [Symbol.toStringTag] configurable`);
      for (const m of s.members) {
        const desc = Object.getOwnPropertyDescriptor(s.ctor.prototype, m)!;
        t.equal(desc.enumerable, true, `${s.tag}.prototype.${m} is enumerable`);
      }
      for (const [m, len] of Object.entries(s.methodLengths ?? {})) {
        t.equal(
          (s.ctor.prototype as Record<string, Function>)[m]!.length,
          len,
          `${s.tag}.${m}.length`,
        );
      }
    }
    // Brand checks on incompatible receivers
    t.throws(
      () => Object.getOwnPropertyDescriptor(TextEncoder.prototype, 'encoding')!.get!.call({}),
      TypeError,
    );
    t.throws(() => TextEncoder.prototype.encode.call({}), TypeError);
    t.throws(() => TextDecoder.prototype.decode.call({}), TypeError);
    t.throws(
      () => Object.getOwnPropertyDescriptor(TextEncoderStream.prototype, 'readable')!.get!.call({}),
      TypeError,
    );
    t.throws(
      () => Object.getOwnPropertyDescriptor(TextDecoderStream.prototype, 'encoding')!.get!.call({}),
      TypeError,
    );
  });
});

describe('structuredClone — HTML §§2.7.3–2.7.4 conformance', () => {
  it('clones BigInt wrapper objects on both native and fallback paths (HTML §2.7.3 step 14)', (t) => {
    const wrapped = Object(-9007199254740994n);
    const nativeCopy = structuredClone(wrapped);
    t.equal(typeof nativeCopy, 'object', 'cloned wrapper is object');
    t.ok(nativeCopy instanceof BigInt, 'cloned wrapper is instanceof BigInt');
    t.equal(nativeCopy.valueOf(), -9007199254740994n, 'cloned value matches');
    t.ok(nativeCopy !== wrapped, 'cloned wrapper is distinct object');

    // Force JS fallback path by pairing with a Blob
    const fallbackCopy = structuredClone({ big: wrapped, blob: new Blob(['x']) });
    t.ok(fallbackCopy.big instanceof BigInt, 'fallback BigInt wrapper preserved');
    t.equal(fallbackCopy.big.valueOf(), -9007199254740994n, 'fallback value matches');
    t.ok(fallbackCopy.big !== wrapped, 'fallback wrapper is distinct object');
  });

  it('clones custom-prototype objects cleanly on fallback path too', (t) => {
    const proto = { inherited: 42 };
    const obj = Object.create(proto) as { own: string; inherited?: number };
    obj.own = 'yes';
    const copy = structuredClone({ obj, blob: new Blob(['b']) });
    t.equal(Object.getPrototypeOf(copy.obj), Object.prototype);
    t.equal(copy.obj.own, 'yes');
    t.equal('inherited' in copy.obj, false);
  });

  it('does not invoke Error subclass constructors during preflight or cloning', (t) => {
    let ctorCalls = 0;
    class SideEffectError extends TypeError {
      constructor(msg: string) {
        super(msg);
        ctorCalls++;
      }
    }
    const err = new SideEffectError('boom');
    t.equal(ctorCalls, 1, 'constructor called once on creation');
    const copy = structuredClone(err);
    t.equal(ctorCalls, 1, 'structuredClone did NOT invoke subclass constructor');
    t.ok(copy instanceof TypeError, 'clones as built-in TypeError');
    t.equal(copy.message, 'boom');
  });

  it('transfers WritableStream and TransformStream and rejects invalid stream transfers', async (t) => {
    // WritableStream transfer
    const written: unknown[] = [];
    const ws = new WritableStream({
      write(chunk) {
        written.push(chunk);
      },
    });
    const movedWs = structuredClone(ws, { transfer: [ws as unknown as Transferable] });
    t.equal(ws.locked, true, 'source WritableStream is locked');
    t.equal(Object.getPrototypeOf(movedWs), WritableStream.prototype);
    const writer = movedWs.getWriter();
    await writer.write('one');
    await writer.write('two');
    await writer.close();
    t.deepEqual(written, ['one', 'two'], 'writes forwarded to original sink');

    // TransformStream transfer
    const ts = new TransformStream<string, string>({
      transform(chunk, controller) {
        controller.enqueue(chunk.toUpperCase());
      },
    });
    const movedTs = structuredClone(ts, { transfer: [ts as unknown as Transferable] });
    t.equal(ts.readable.locked, true, 'source TransformStream readable locked');
    t.equal(ts.writable.locked, true, 'source TransformStream writable locked');
    t.ok(movedTs instanceof TransformStream);
    const tw = movedTs.writable.getWriter();
    const tr = movedTs.readable.getReader();
    const read1 = tr.read();
    await tw.write('hello');
    t.deepEqual(await read1, { value: 'HELLO', done: false });
    await tw.close();
    t.deepEqual(await tr.read(), { value: undefined, done: true });

    // Reject locked stream & TransformStream + its own readable/writable
    const lockedWs = new WritableStream();
    const lockWriter = lockedWs.getWriter();
    t.throws(
      () => structuredClone(lockedWs, { transfer: [lockedWs as unknown as Transferable] }),
      isDataCloneError,
      'locked WritableStream throws DataCloneError',
    );
    lockWriter.releaseLock();
    const ts2 = new TransformStream();
    t.throws(
      () =>
        structuredClone([ts2, ts2.readable], {
          transfer: [ts2 as unknown as Transferable, ts2.readable as unknown as Transferable],
        }),
      isDataCloneError,
      'TransformStream + its readable throws DataCloneError',
    );
    t.throws(
      () =>
        structuredClone([ts2.writable, ts2], {
          transfer: [ts2.writable as unknown as Transferable, ts2 as unknown as Transferable],
        }),
      isDataCloneError,
      'writable + its TransformStream throws DataCloneError',
    );
  });

  it('keeps transferables untouched when cloning fails atomically', (t) => {
    const ab = new ArrayBuffer(8);
    const rs = new ReadableStream();
    const { port1, port2 } = new MessageChannel();
    try {
      t.throws(
        () =>
          structuredClone(
            { fn: () => {}, ab, rs, port1 },
            {
              transfer: [ab, rs as unknown as Transferable, port1 as unknown as Transferable],
            },
          ),
        isDataCloneError,
      );
      t.equal(ab.byteLength, 8, 'ArrayBuffer remains attached after failed clone');
      t.equal(rs.locked, false, 'ReadableStream remains unlocked after failed clone');
      // port1 must still be transferable (not neutered)
      const moved = structuredClone(port1, { transfer: [port1 as unknown as Transferable] });
      t.ok(moved instanceof MessagePort);
      moved.close();
    } finally {
      port1.close();
      port2.close();
    }
  });
});

describe('internal:encoding-native and DOMException WebIDL', () => {
  it('encodes and decodes ASCII, BMP, astral surrogates, lone surrogates, BOM, and fatal errors', async (t) => {
    const native = await import('internal:encoding-native');

    // Empty & ASCII + nullTerminate
    t.deepEqual([...native.encodeUtf8('')], []);
    t.deepEqual([...native.encodeUtf8('', true)], [0]);
    t.deepEqual([...native.encodeUtf8('abc', true)], [97, 98, 99, 0]);

    // BMP, astral emoji, and lone surrogates -> U+FFFD
    const sample = 'Hello café 日本語 🚀';
    const encoded = native.encodeUtf8(sample);
    t.equal(native.decodeUtf8(encoded, true, true), sample);
    t.deepEqual([...native.encodeUtf8('\uD800')], [0xef, 0xbf, 0xbd]);
    t.deepEqual([...native.encodeUtf8('\uDC00')], [0xef, 0xbf, 0xbd]);
    t.deepEqual([...native.encodeUtf8('\uD800a')], [0xef, 0xbf, 0xbd, 0x61]);

    // BOM stripping (only first BOM stripped when skipBom=true)
    const doubleBom = new Uint8Array([0xef, 0xbb, 0xbf, 0xef, 0xbb, 0xbf, 0x41]);
    t.equal(native.decodeUtf8(doubleBom, true, true), '\uFEFFA');
    t.equal(native.decodeUtf8(doubleBom, true, false), '\uFEFF\uFEFFA');

    // Fatal vs replacement mode on invalid UTF-8
    const invalid = new Uint8Array([0x61, 0xc0, 0xaf, 0x62]);
    t.throws(() => native.decodeUtf8(invalid, true, true), TypeError);
    t.equal(native.decodeUtf8(invalid, false, true), 'a\uFFFD\uFFFDb');

    // Accepts SharedArrayBuffer and ArrayBuffer directly
    const sab = new SharedArrayBuffer(3);
    new Uint8Array(sab).set([104, 105, 33]);
    t.equal(native.decodeUtf8(sab, true, true), 'hi!');

    // encodeInto surrogate-pair boundary (3 remaining bytes must not split pair)
    const out = new Uint32Array(2);
    const dest3 = new Uint8Array(3);
    native.encodeUtf8Into('🚀', dest3, out);
    t.deepEqual([...out], [0, 0], '4-byte astral emoji does not fit in 3-byte buffer');
    const dest4 = new Uint8Array(4);
    native.encodeUtf8Into('🚀', dest4, out);
    t.deepEqual([...out], [2, 4], '4-byte astral emoji consumes 2 UTF-16 units and writes 4 bytes');
  });

  it('exposes WebIDL interface descriptors on DOMException', (t) => {
    t.equal(DOMException.length, 0);
    const tagDesc = Object.getOwnPropertyDescriptor(DOMException.prototype, Symbol.toStringTag);
    t.deepEqual(tagDesc, {
      value: 'DOMException',
      writable: false,
      enumerable: false,
      configurable: true,
    });
    const nameDesc = Object.getOwnPropertyDescriptor(DOMException.prototype, 'name');
    const codeDesc = Object.getOwnPropertyDescriptor(DOMException.prototype, 'code');
    t.equal(nameDesc?.enumerable, true, 'DOMException.prototype.name is enumerable');
    t.equal(codeDesc?.enumerable, true, 'DOMException.prototype.code is enumerable');
    t.equal(
      Object.prototype.toString.call(new DOMException('msg', 'AbortError')),
      '[object DOMException]',
    );
  });
});
