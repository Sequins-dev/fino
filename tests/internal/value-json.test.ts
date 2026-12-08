/**
 * Strict JSON parsing: duplicate member names are found at any depth and
 * compared after escapes are decoded, structural characters inside strings
 * are ignored, and syntax errors are reported as `StrictJsonError`.
 */
import { describe, it } from 'fino:test/test';
import {
  StrictJsonError,
  findDuplicateName,
  parseStrictJson,
  type JsonLimits,
} from 'internal:value/json';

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

describe('parseStrictJson limits', () => {
  function reason(text: string, limits: JsonLimits): string {
    try {
      parseStrictJson(text, limits);
    } catch (error) {
      if (error instanceof StrictJsonError) return error.reason;
      throw error;
    }
    return 'accepted';
  }

  it('bounds nesting depth, counting the root as 1', (t) => {
    t.equal(reason('[[1]]', { maxDepth: 2 }), 'accepted');
    t.equal(reason('[[[1]]]', { maxDepth: 2 }), 'depth');
    t.equal(reason('{"a":{"b":{}}}', { maxDepth: 2 }), 'depth');
  });

  it('refuses containers inside arrays when arrays must be scalar', (t) => {
    t.equal(reason('{"a":[1,"x",true,null],"b":{"c":[]}}', { scalarArrays: true }), 'accepted');
    t.equal(reason('[{}]', { scalarArrays: true }), 'nested');
    t.equal(reason('[1,[]]', { scalarArrays: true }), 'nested');
  });

  it('bounds the values in one array', (t) => {
    t.equal(reason('[1,"2",true]', { maxArrayLength: 3 }), 'accepted');
    t.equal(reason('[1,"2",true,null]', { maxArrayLength: 3 }), 'length');
    t.equal(reason('[[1,2],[3,4]]', { maxArrayLength: 2 }), 'accepted', 'per array, not in total');
  });

  it('bounds the members of one object', (t) => {
    t.equal(reason('{"a":1,"b":{"c":1,"d":2}}', { maxMembers: 2 }), 'accepted');
    t.equal(reason('{"a":1,"b":2,"c":3}', { maxMembers: 2 }), 'members');
  });

  it('bounds the containers in the whole document', (t) => {
    t.equal(reason('{"a":[],"b":{}}', { maxContainers: 3 }), 'accepted');
    t.equal(reason('{"a":[],"b":{},"c":[]}', { maxContainers: 3 }), 'containers');
  });

  it('refuses numbers that are not integer literals when integers are required', (t) => {
    t.equal(reason('[0,-1,12345678901234567890]', { integerNumbers: true }), 'accepted');
    for (const number of ['1.0', '1e0', '1E2', '-0.5', '1e-3']) {
      t.equal(reason(`[${number}]`, { integerNumbers: true }), 'number', number);
      t.equal(reason(`[${number}]`, {}), 'accepted', `${number} without the limit`);
    }
    t.equal(reason('["1.5e3"]', { integerNumbers: true }), 'accepted', 'strings are not numbers');
  });

  it('stops at the first violation without building the document', (t) => {
    const huge = '[' + '[],'.repeat(2_000_000) + '[]]';
    t.equal(reason(huge, { scalarArrays: true }), 'nested');
    t.equal(reason('{"a":' + '['.repeat(1_000_000), { maxDepth: 2 }), 'depth');
  });
});
