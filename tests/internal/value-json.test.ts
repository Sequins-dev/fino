/**
 * Strict JSON parsing: duplicate member names are found at any depth and
 * compared after escapes are decoded, structural characters inside strings
 * are ignored, and syntax errors are reported as `StrictJsonError`.
 */
import { describe, it } from 'fino:test/test';
import { StrictJsonError, findDuplicateName, parseStrictJson } from 'internal:value/json';

function refusal(text: string): StrictJsonError {
  try {
    parseStrictJson(text);
  } catch (error) {
    if (error instanceof StrictJsonError) return error;
    throw error;
  }
  throw new Error(`accepted ${text}`);
}

describe('parseStrictJson', () => {
  it('parses documents without repeated names as JSON.parse does', (t) => {
    for (const text of [
      '{}',
      '[]',
      '{"a":1,"b":{"a":2},"c":[{"a":3},{"a":4}]}',
      '[{"x":1},{"x":2}]',
      '"plain"',
      '  {"a" : [1, 2, {"b": null}] }  ',
    ]) {
      t.deepEqual(parseStrictJson(text), JSON.parse(text), text);
    }
  });

  it('refuses a name repeated in one object, at any depth', (t) => {
    t.equal(refusal('{"a":1,"a":2}').duplicate, 'a');
    t.equal(refusal('{"x":{"b":1,"c":2,"b":3}}').duplicate, 'b');
    t.equal(refusal('[1,{"k":[{"z":0,"z":0}]}]').duplicate, 'z');
    t.equal(refusal('{"a":{},"a":[]}').duplicate, 'a');
  });

  it('compares names after decoding escapes', (t) => {
    t.equal(refusal('{"a":1,"\\u0061":2}').duplicate, 'a');
    t.equal(refusal('{"\\"":1,"\\u0022":2}').duplicate, '"');
    t.deepEqual(parseStrictJson('{"a":1,"A":2}'), { a: 1, A: 2 });
  });

  it('ignores structure inside strings and treats string values as values', (t) => {
    t.deepEqual(parseStrictJson('{"a":"a","b":"a"}'), { a: 'a', b: 'a' });
    t.deepEqual(parseStrictJson('{"a":"{\\"a\\":1,","b":"]}"}'), { a: '{"a":1,', b: ']}' });
    t.deepEqual(parseStrictJson('{"a\\\\":1,"a":2}'), { 'a\\': 1, a: 2 });
    t.equal(findDuplicateName('{"k":["k","k"],"j":{"k":1}}'), null);
  });

  it('keeps __proto__ as an ordinary name', (t) => {
    t.equal(refusal('{"__proto__":1,"__proto__":2}').duplicate, '__proto__');
    const value = parseStrictJson('{"__proto__":{"polluted":true}}') as Record<string, unknown>;
    t.equal(Object.getPrototypeOf(value), Object.prototype);
    t.ok(Object.hasOwn(value, '__proto__'));
  });

  it('reports syntax errors as StrictJsonError without a duplicate', (t) => {
    for (const text of ['', '{', '{"a":}', '{"a":1,}', "{'a':1}", '{"a":1} x']) {
      const error = refusal(text);
      t.equal(error.name, 'StrictJsonError', text);
      t.equal(error.duplicate, null, text);
    }
  });

  it('handles deep nesting without recursion', (t) => {
    const depth = 50_000;
    const text = '['.repeat(depth) + '{"a":1,"a":2}' + ']'.repeat(depth);
    t.equal(findDuplicateName(text), 'a');
  });
});
