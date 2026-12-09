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
 * ## Canonical JSON
 *
 * `canonicalJson()` is the same encoder constrained to valid JSON, for
 * identities that must also be parseable or stored as JSON (request cache
 * keys, for example). It sorts keys and throws on anything that would lose
 * identity, with two JSON-compatible differences from `canonicalText()`:
 * numbers must be finite (`-0` is written as `0`, as JSON numbers are), and
 * bigints throw. Its `replace` hook runs on every value before it is
 * encoded, so a caller can project values that are not plain data — omit a
 * function or an `AbortSignal`, call `toJSON()`, encode bytes — while
 * everything the hook leaves alone is still held to the strict rules.
 *
 * `canonicalKey()` is `canonicalJson()` with the one projection request
 * identities share: it omits live handles and encodes bytes, so cache keys
 * across subsystems agree.
 *
 * @internal
 */
import { encodeBase64 } from 'fino:bytes';

/** Marker a `canonicalJson()` `replace` hook returns to omit a property. */
export const OMIT: unique symbol = Symbol('internal:value/canonical.omit') as any;

/**
 * Projection hook for `canonicalJson()`.
 *
 * Called for every value, including the root, with the property `key` (array
 * indices as strings, `''` for the root) and a `$`-rooted `path`. Return the
 * value to encode instead, or `OMIT` to drop an object property. Omitting an
 * array element or the root throws, because neither has an absent form.
 */
export type CanonicalReplace = (value: unknown, key: string, path: string) => unknown;

/** Options for `canonicalJson()`. */
export interface CanonicalJsonOptions {
  /** Projection applied before each value is encoded. */
  replace?: CanonicalReplace | undefined;
}

interface Mode {
  json: boolean;
  replace: CanonicalReplace | undefined;
}

const TEXT: Mode = { json: false, replace: undefined };

/** Render `value` as its canonical text. */
export function canonicalText(value: unknown): string {
  return encode(value, new Set(), '$', TEXT);
}

/**
 * Render `value` as canonical JSON: sorted keys, valid `JSON.parse` input, and
 * a `TypeError` for anything that has no lossless JSON form.
 */
export function canonicalJson(value: unknown, options: CanonicalJsonOptions = {}): string {
  const mode: Mode = { json: true, replace: options.replace };
  const root = project(value, '', '$', mode);
  if (root === OMIT) throw new TypeError('$ cannot be omitted');
  return encode(root, new Set(), '$', mode);
}

function project(value: unknown, key: string, path: string, mode: Mode): unknown {
  if (mode.replace === undefined) return value;
  return mode.replace(value, key, path);
}

// Values reaching encode() are already projected — the root by
// canonicalJson(), children by their container — so a property can be
// omitted before it is visited.
function encode(value: unknown, active: Set<object>, path: string, mode: Mode): string {
  switch (typeof value) {
    case 'string':
      return JSON.stringify(value);
    case 'boolean':
      return value ? 'true' : 'false';
    case 'number':
      return encodeNumber(value, path, mode);
    case 'bigint':
      if (mode.json) throw new TypeError(`${path} is a bigint, which has no JSON form`);
      return `${value}n`;
    case 'object':
      if (value === null) return 'null';
      return encodeObject(value, active, path, mode);
    default:
      throw new TypeError(
        `${path} is ${value === undefined ? 'undefined' : `a ${typeof value}`}, which has no canonical text`,
      );
  }
}

function encodeNumber(value: number, path: string, mode: Mode): string {
  if (mode.json) {
    if (!Number.isFinite(value)) throw new TypeError(`${path} is ${value}, which has no JSON form`);
    return JSON.stringify(value);
  }
  if (Number.isNaN(value)) return 'NaN';
  if (Object.is(value, -0)) return '-0';
  // String(Infinity) is already distinct from every finite rendering.
  return String(value);
}

function encodeObject(value: object, active: Set<object>, path: string, mode: Mode): string {
  if (active.has(value)) throw new TypeError(`${path} refers back to an enclosing value`);
  active.add(value);
  try {
    if (Array.isArray(value)) return encodeArray(value, active, path, mode);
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
      const fieldPath = `${path}.${key}`;
      const field = project(record[key], key, fieldPath, mode);
      if (field === undefined || field === OMIT) continue;
      fields.push(`${JSON.stringify(key)}:${encode(field, active, fieldPath, mode)}`);
    }
    return `{${fields.join(',')}}`;
  } finally {
    active.delete(value);
  }
}

function encodeArray(
  value: readonly unknown[],
  active: Set<object>,
  path: string,
  mode: Mode,
): string {
  const items: string[] = [];
  for (let index = 0; index < value.length; index++) {
    const itemPath = `${path}[${index}]`;
    const item = project(index in value ? value[index] : undefined, String(index), itemPath, mode);
    if (item === OMIT) throw new TypeError(`${itemPath} cannot be omitted from an array`);
    if (item === undefined) {
      throw new TypeError(`${itemPath} is undefined, which has no canonical text`);
    }
    items.push(encode(item, active, itemPath, mode));
  }
  return `[${items.join(',')}]`;
}

/**
 * Render a request-like value as a canonical JSON identity, tolerating the
 * live handles requests routinely carry.
 *
 * This is `canonicalJson()` with one shared projection, so every subsystem
 * that keys work by "the same request" agrees on what that means:
 *
 * - functions, symbols, and `AbortSignal`s are omitted from objects — they
 *   control how a request runs, not what it asks for;
 * - a value with a `toJSON()` method (a `Date`, a compiled schema) is keyed by
 *   what that method returns, as `JSON.stringify` would encode it;
 * - `Uint8Array`s and `ArrayBuffer`s become `{ "$bytes": "<base64>" }`; any
 *   other byte view adds its type, `{ "$bytes": "<base64>", "$type":
 *   "Float32Array" }`, so equal bytes in different element types never share
 *   an identity.
 *
 * Anything else that is not plain data — a `Map`, a class instance, a
 * bigint, a non-finite number, a cycle — still throws `TypeError`, so a
 * caller can treat the value as having no stable identity (an uncacheable
 * request) instead of colliding with another.
 */
export function canonicalKey(value: unknown): string {
  return canonicalJson(value, { replace: projectKeyValue });
}

function projectKeyValue(value: unknown): unknown {
  if (typeof value === 'function' || typeof value === 'symbol') return OMIT;
  if (value === null || typeof value !== 'object') return value;
  if (typeof AbortSignal !== 'undefined' && value instanceof AbortSignal) return OMIT;
  if (ArrayBuffer.isView(value)) {
    const $bytes = encodeBase64(new Uint8Array(value.buffer, value.byteOffset, value.byteLength));
    const $type = Object.prototype.toString.call(value).slice(8, -1);
    return $type === 'Uint8Array' ? { $bytes } : { $bytes, $type };
  }
  if (value instanceof ArrayBuffer) return { $bytes: encodeBase64(new Uint8Array(value)) };
  const toJSON = (value as { toJSON?: unknown }).toJSON;
  if (typeof toJSON === 'function') return toJSON.call(value);
  return value;
}
