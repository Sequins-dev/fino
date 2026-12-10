/**
 * internal:store/codec — binary tagged JSON + `Uint8Array` value codec for
 * database-backed `fino:store` implementations.
 *
 * Tag byte `0` stores raw `Uint8Array` values directly with zero base64
 * overhead. Tag byte `1` stores UTF-8 JSON with tagged tuples for nested
 * `Uint8Array`, arrays, and plain objects.
 *
 * @internal
 */
import { decodeBase64, encodeBase64 } from 'fino:bytes';
import type { StoreCodec } from 'fino:store';

type EncodedNode =
  | null
  | boolean
  | number
  | string
  | ['bytes', string]
  | ['array', EncodedNode[]]
  | ['object', Array<[string, EncodedNode]>];

function encodeNode(value: unknown, seen: Set<object>): EncodedNode {
  if (value === null || typeof value === 'boolean' || typeof value === 'string') return value;
  if (typeof value === 'number') {
    if (!Number.isFinite(value))
      throw new TypeError('Database store values require finite numbers');
    return value;
  }
  if (value instanceof Uint8Array) return ['bytes', encodeBase64(value)];
  if (typeof value !== 'object')
    throw new TypeError(`Database store cannot encode ${typeof value} values`);
  if (seen.has(value)) throw new TypeError('Database store cannot encode cyclic values');
  seen.add(value);
  try {
    if (Array.isArray(value)) return ['array', value.map((item) => encodeNode(item, seen))];
    const prototype = Object.getPrototypeOf(value);
    if (prototype !== Object.prototype && prototype !== null)
      throw new TypeError('Database store default codec accepts only plain objects and arrays');
    return ['object', Object.entries(value).map(([key, item]) => [key, encodeNode(item, seen)])];
  } finally {
    seen.delete(value);
  }
}

function decodeNode(value: EncodedNode): unknown {
  if (!Array.isArray(value)) return value;
  if (value[0] === 'bytes') return decodeBase64(value[1]);
  if (value[0] === 'array') return value[1].map(decodeNode);
  return Object.fromEntries(value[1].map(([key, item]) => [key, decodeNode(item)]));
}

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

/** Built-in binary codec supporting JSON-like values plus raw and nested `Uint8Array`. */
export const defaultStoreCodec: StoreCodec = {
  encode(value: unknown): Uint8Array {
    if (value instanceof Uint8Array) {
      const encoded = new Uint8Array(value.byteLength + 1);
      encoded[0] = 0;
      encoded.set(value, 1);
      return encoded;
    }
    const body = textEncoder.encode(JSON.stringify(encodeNode(value, new Set())));
    const encoded = new Uint8Array(body.byteLength + 1);
    encoded[0] = 1;
    encoded.set(body, 1);
    return encoded;
  },
  decode(bytes: Uint8Array): unknown {
    if (bytes.byteLength === 0)
      throw new TypeError('Database store value is missing its codec tag');
    if (bytes[0] === 0) return bytes.slice(1);
    if (bytes[0] !== 1) throw new TypeError(`Unknown database store codec tag ${bytes[0]}`);
    return decodeNode(JSON.parse(textDecoder.decode(bytes.slice(1))) as EncodedNode);
  },
};
