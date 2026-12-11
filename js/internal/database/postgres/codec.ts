/**
 * internal:database/postgres/codec — wire framing, parameter encoding, result
 * value decoding, string literal quoting, and COPY chunk marshaling for the
 * PostgreSQL v3 protocol client.
 *
 * @internal
 */
import { decodeUtf8 } from 'internal:encoding';
import { decodeByteaText, type RowField } from 'internal:database/postgres/protocol';
import type { DbValue } from 'fino:database';
import type { BufferedBytesReader } from 'internal:stream';

const enc = new TextEncoder();
const EMPTY_PAYLOAD = new Uint8Array(0);

/**
 * Error created when the PostgreSQL server closes the socket before completing
 * a message exchange (after a FATAL error, admin shutdown, or network drop).
 */
export function connectionClosed(): Error {
  return new Error('postgres: the server closed the connection');
}

/** Maximum PostgreSQL wire message frame length (256 MiB). */
export const MAX_POSTGRES_FRAME_LENGTH = 256 * 1024 * 1024;

/**
 * Read one PostgreSQL backend message as `(tag, payload)` without copying
 * the header and body into a combined buffer.
 */
export async function readFrameParts(
  reader: BufferedBytesReader,
): Promise<{ tag: number; payload: Uint8Array }> {
  const first = await reader.readExactly(5);
  if (!first) throw connectionClosed();
  const tag = first[0]!;
  const length = (first[1]! << 24) | (first[2]! << 16) | (first[3]! << 8) | first[4]! | 0;
  if (length < 4 || length > MAX_POSTGRES_FRAME_LENGTH) {
    throw new Error(`postgres: invalid protocol frame length ${length}`);
  }
  const payload = length > 4 ? await reader.readExactly(length - 4) : EMPTY_PAYLOAD;
  if (!payload) throw connectionClosed();
  return { tag, payload };
}

/**
 * Read one length-prefixed PostgreSQL backend message frame from `reader`.
 */
export async function readFrame(reader: BufferedBytesReader): Promise<Uint8Array> {
  const first = await reader.readExactly(5);
  if (!first) throw connectionClosed();
  const length = (first[1]! << 24) | (first[2]! << 16) | (first[3]! << 8) | first[4]! | 0;
  if (length < 4 || length > MAX_POSTGRES_FRAME_LENGTH) {
    throw new Error(`postgres: invalid protocol frame length ${length}`);
  }
  const rest = length > 4 ? await reader.readExactly(length - 4) : EMPTY_PAYLOAD;
  if (!rest) throw connectionClosed();
  const out = new Uint8Array(1 + length);
  out.set(first);
  out.set(rest, 5);
  return out;
}

/**
 * Wire format code per parameter: binary (`1`) for `Uint8Array` so `bytea`
 * receives raw bytes, text (`0`) for everything else.
 */
export function paramFormat(value: DbValue): number {
  return value instanceof Uint8Array ? 1 : 0;
}

/**
 * Build the Bind parameter format code list, returning `[]` (all text) when no
 * binary `Uint8Array` parameters are present.
 */
export function bindFormats(params: DbValue[]): number[] {
  return params.some((value) => value instanceof Uint8Array) ? params.map(paramFormat) : [];
}

/**
 * Marshal a portable `DbValue` to its PostgreSQL Bind wire payload.
 */
export function paramValue(value: DbValue): string | Uint8Array | null {
  if (value === null || value === undefined) return null;
  if (value instanceof Uint8Array) return value;
  if (value instanceof Date) return value.toISOString();
  return String(value);
}

function parseAsciiInt(bytes: Uint8Array): number {
  const len = bytes.byteLength;
  if (len === 0) return NaN;
  let i = 0;
  let neg = false;
  if (bytes[0] === 0x2d) {
    neg = true;
    i = 1;
    if (len === 1) return NaN;
  }
  let acc = 0;
  for (; i < len; i++) {
    const d = bytes[i]! - 48;
    if (d < 0 || d > 9) return NaN;
    acc = acc * 10 + d;
  }
  return neg ? -acc : acc;
}

/**
 * Decode a single PostgreSQL text-protocol `DataRow` column value using the
 * column's `pg_type` OID.
 */
export function decodeValue(field: RowField, value: Uint8Array | null): DbValue {
  if (value === null) return null;
  switch (field.typeOid) {
    case 17:
      return decodeByteaText(value);
    case 16:
      return value.byteLength === 1 && value[0] === 0x74;
    case 21:
    case 23: {
      const n = parseAsciiInt(value);
      return Number.isNaN(n) ? Number(decodeUtf8(value, false, false)) : n;
    }
    case 20: {
      if (value.byteLength <= 15) {
        const n = parseAsciiInt(value);
        if (!Number.isNaN(n)) return BigInt(n);
      }
      return BigInt(decodeUtf8(value, false, false));
    }
    case 700:
    case 701:
      return Number(decodeUtf8(value, false, false));
    default:
      return decodeUtf8(value, false, false);
  }
}

/**
 * Quote a PostgreSQL single-quoted string literal, rejecting NUL bytes.
 */
export function quoteLiteral(value: string): string {
  if (value.includes('\0')) throw new Error('postgres: invalid string literal');
  return `'${value.replaceAll("'", "''")}'`;
}

/**
 * Normalize a sync or async iterable of byte chunks or UTF-8 strings into an
 * async generator of `Uint8Array` chunks for `COPY ... FROM STDIN`.
 */
export async function* toAsyncChunks(
  source: Iterable<Uint8Array | string> | AsyncIterable<Uint8Array | string>,
): AsyncGenerator<Uint8Array> {
  for await (const chunk of source as AsyncIterable<Uint8Array | string>) {
    yield typeof chunk === 'string' ? enc.encode(chunk) : chunk;
  }
}

/**
 * Parse the trailing affected-row count from a PostgreSQL command completion
 * tag (for example `'INSERT 0 1'` -> `1`, `'CREATE TABLE'` -> `0`).
 */
export function parseCommandChanges(command: string | undefined): number {
  return command ? Number(command.match(/(\d+)$/)?.[1] ?? 0) : 0;
}
