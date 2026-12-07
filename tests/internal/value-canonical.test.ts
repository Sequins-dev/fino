/** Canonical text identifies plain data exactly. */
import { describe, it } from 'fino:test/test';
import { canonicalText } from 'internal:value/canonical';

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
