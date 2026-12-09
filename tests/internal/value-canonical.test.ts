/** Canonical text identifies plain data exactly. */
import { describe, it } from 'fino:test/test';
import { OMIT, canonicalJson, canonicalKey, canonicalText } from 'internal:value/canonical';

describe('internal:value/canonical', () => {
  it('renders primitives', (t) => {
    t.equal(canonicalText(null), 'null');
    t.equal(canonicalText(true), 'true');
    t.equal(canonicalText(false), 'false');
    t.equal(canonicalText(1.5), '1.5');
    t.equal(canonicalText(1e21), '1e+21');
    t.equal(canonicalText('a"b\n'), '"a\\"b\\n"');
    t.equal(canonicalText(12n), '12n');
  });

  it('keeps every number distinct that JSON would merge', (t) => {
    const values = [0, -0, NaN, Infinity, -Infinity, null, 1, 1n, '1'];
    const texts = values.map((value) => canonicalText(value));
    t.equal(new Set(texts).size, values.length, texts.join(' '));
  });

  it('sorts object keys and omits undefined properties', (t) => {
    t.equal(canonicalText({ b: 1, a: { d: 2, c: 3 } }), '{"a":{"c":3,"d":2},"b":1}');
    t.equal(canonicalText({ a: 1, b: undefined }), canonicalText({ a: 1 }));
    t.equal(canonicalText({ 'x"y': 1 }), '{"x\\"y":1}');
    t.equal(canonicalText(Object.assign(Object.create(null), { a: 1 })), '{"a":1}');
  });

  it('keeps array order and refuses holes and undefined elements', (t) => {
    t.equal(canonicalText([2, 1, [3]]), '[2,1,[3]]');
    t.notEqual(canonicalText([1, 2]), canonicalText([2, 1]));
    t.throws(() => canonicalText([1, undefined]), /\$\[1\] is undefined/);
    const holey: number[] = [];
    holey[0] = 1;
    holey[2] = 3;
    t.throws(() => canonicalText(holey), /\$\[1\] is undefined/);
  });

  it('accepts a value shared without a cycle and refuses a cycle', (t) => {
    const shared = { n: 1 };
    t.equal(canonicalText({ a: shared, b: [shared] }), '{"a":{"n":1},"b":[{"n":1}]}');
    const cycle: Record<string, unknown> = {};
    cycle.self = { back: cycle };
    t.throws(() => canonicalText(cycle), /\$\.self\.back refers back to an enclosing value/);
  });

  it('refuses values that are not plain data, naming where they are', (t) => {
    t.throws(() => canonicalText({ when: new Date(0) }), /\$\.when is a Date/);
    t.throws(() => canonicalText([new Uint8Array(1)]), /\$\[0\] is a Uint8Array/);
    t.throws(() => canonicalText({ f() {} }), /\$\.f is a function/);
    t.throws(() => canonicalText(Symbol('s')), /\$ is a symbol/);
    t.throws(() => canonicalText(undefined), /\$ is undefined/);
    t.throws(() => canonicalText({ [Symbol('k')]: 1 }), /symbol-keyed properties/);
    class Point {
      x = 1;
    }
    t.throws(() => canonicalText(new Point()), /\$ is a Point/);
  });
});

describe('internal:value/canonical canonicalJson', () => {
  it('emits valid JSON with sorted keys', (t) => {
    const text = canonicalJson({ b: [1, { d: 'x', c: null }], a: true, u: undefined });
    t.equal(text, '{"a":true,"b":[1,{"c":null,"d":"x"}]}');
    t.deepEqual(JSON.parse(text), { a: true, b: [1, { c: null, d: 'x' }] });
    t.equal(canonicalJson(-0), '0');
  });

  it('refuses values JSON cannot carry losslessly', (t) => {
    t.throws(() => canonicalJson(NaN), TypeError);
    t.throws(() => canonicalJson({ a: Infinity }), TypeError);
    t.throws(() => canonicalJson(1n), TypeError);
    t.throws(() => canonicalJson(new Date(0)), TypeError);
    t.throws(() => canonicalJson({ f() {} }), TypeError);
    t.throws(() => canonicalJson([undefined]), TypeError);
    const cycle: Record<string, unknown> = {};
    cycle.self = cycle;
    t.throws(() => canonicalJson(cycle), TypeError);
  });

  it('projects every value through replace, including omission', (t) => {
    const seen: string[] = [];
    const text = canonicalJson(
      { keep: 1, drop: 2, nested: { drop: 3, n: 4 }, list: [5] },
      {
        replace(value, key, path) {
          seen.push(path);
          if (key === 'drop') return OMIT;
          return typeof value === 'number' ? value * 10 : value;
        },
      },
    );
    t.equal(text, '{"keep":10,"list":[50],"nested":{"n":40}}');
    t.deepEqual(seen, [
      '$',
      '$.drop',
      '$.keep',
      '$.list',
      '$.list[0]',
      '$.nested',
      '$.nested.drop',
      '$.nested.n',
    ]);
    t.throws(
      () => canonicalJson(1, { replace: () => OMIT }),
      TypeError,
      'the root cannot be omitted',
    );
    t.throws(() => canonicalJson([1], { replace: (v, k) => (k === '0' ? OMIT : v) }), TypeError);
    t.equal(
      canonicalJson({ '': 1 }, { replace: (v) => v }),
      '{"":1}',
      'an empty key is not the root',
    );
  });
});

describe('internal:value/canonical canonicalKey', () => {
  it('omits live handles, honors toJSON, and encodes bytes by content', (t) => {
    const key = canonicalKey({
      signal: new AbortController().signal,
      run() {},
      at: new Date(0),
      bytes: new Uint8Array([1, 2, 3]).subarray(1),
      buffer: new Uint8Array([4]).buffer,
      named: { signal: 'SIGTERM' },
    });
    t.equal(
      key,
      '{"at":"1970-01-01T00:00:00.000Z","buffer":{"$bytes":"BA=="},"bytes":{"$bytes":"AgM="},"named":{"signal":"SIGTERM"}}',
    );
    t.deepEqual(JSON.parse(key).named, { signal: 'SIGTERM' });
  });

  it('distinguishes byte views of different element types', (t) => {
    const bytes = new Uint8Array([0, 0, 128, 63]);
    const floats = new Float32Array([1]);
    t.notEqual(canonicalKey({ v: bytes }), canonicalKey({ v: floats }));
    t.equal(canonicalKey({ v: floats }), '{"v":{"$bytes":"AACAPw==","$type":"Float32Array"}}');
    t.equal(
      canonicalKey({ v: new DataView(bytes.buffer) }),
      '{"v":{"$bytes":"AACAPw==","$type":"DataView"}}',
    );
    t.equal(
      canonicalKey({ v: bytes }),
      canonicalKey({ v: bytes.buffer }),
      'raw bytes stay untyped',
    );
  });

  it('still refuses non-plain values without a JSON form', (t) => {
    t.throws(() => canonicalKey({ m: new Map() }), TypeError);
    t.throws(() => canonicalKey({ s: new Set([1]) }), TypeError);
    t.throws(() => canonicalKey({ n: NaN }), TypeError);
  });
});
