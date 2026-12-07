/**
 * internal:value/canonical — one text per plain-data value.
 *
 * `canonicalText(a) === canonicalText(b)` exactly when `a` and `b` are the same
 * plain data, whatever order their object keys were written in. That makes the
 * text usable as an identity: a cache key derived from a value rather than
 * hand-assembled from whichever of its fields someone remembered to list.
 *
 * `JSON.stringify` is not enough for that. It folds `NaN` and the infinities to
 * `null` and `-0` to `0`, so values that compute differently would share an
 * identity, and its key order is insertion order. Here every number keeps its
 * identity, keys are sorted, and anything that is not plain data throws rather
 * than being silently dropped or coerced.
 *
 * Accepted: `null`, booleans, numbers, bigints, strings, arrays, and objects
 * whose prototype is `Object.prototype` or `null`. A property whose value is
 * `undefined` is omitted, so an absent optional field and an explicitly
 * undefined one are the same value. An array hole or `undefined` element throws,
 * since arrays have no such equivalence. Cycles throw.
 *
 * @internal
 */

/** Render `value` as its canonical text. */
export function canonicalText(value: unknown): string {
  return encode(value, new Set(), '$');
}

function encode(value: unknown, active: Set<object>, path: string): string {
  switch (typeof value) {
    case 'string':
      return JSON.stringify(value);
    case 'boolean':
      return value ? 'true' : 'false';
    case 'number':
      return encodeNumber(value);
    case 'bigint':
      return `${value}n`;
    case 'object':
      if (value === null) return 'null';
      return encodeObject(value, active, path);
    default:
      throw new TypeError(
        `${path} is ${value === undefined ? 'undefined' : `a ${typeof value}`}, which has no canonical text`,
      );
  }
}

function encodeNumber(value: number): string {
  if (Number.isNaN(value)) return 'NaN';
  if (Object.is(value, -0)) return '-0';
  // String(Infinity) is already distinct from every finite rendering.
  return String(value);
}

function encodeObject(value: object, active: Set<object>, path: string): string {
  if (active.has(value)) throw new TypeError(`${path} refers back to an enclosing value`);
  active.add(value);
  try {
    if (Array.isArray(value)) return encodeArray(value, active, path);
    const proto = Object.getPrototypeOf(value);
    if (proto !== Object.prototype && proto !== null) {
      const name = (value as { constructor?: { name?: string } }).constructor?.name ?? 'object';
      throw new TypeError(`${path} is a ${name}, which is not plain data`);
    }
    if (Object.getOwnPropertySymbols(value).length > 0) {
      throw new TypeError(`${path} has symbol-keyed properties, which are not plain data`);
    }
    const record = value as Record<string, unknown>;
    const fields: string[] = [];
    for (const key of Object.keys(record).sort()) {
      const field = record[key];
      if (field === undefined) continue;
      fields.push(`${JSON.stringify(key)}:${encode(field, active, `${path}.${key}`)}`);
    }
    return `{${fields.join(',')}}`;
  } finally {
    active.delete(value);
  }
}

function encodeArray(value: readonly unknown[], active: Set<object>, path: string): string {
  const items: string[] = [];
  for (let index = 0; index < value.length; index++) {
    if (!(index in value) || value[index] === undefined) {
      throw new TypeError(`${path}[${index}] is undefined, which has no canonical text`);
    }
    items.push(encode(value[index], active, `${path}[${index}]`));
  }
  return `[${items.join(',')}]`;
}
