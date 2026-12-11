/**
 * Benchmarks for fino:format/ndjson
 *
 * Covers 5K-line synchronous `parse` (string & Uint8Array), streaming
 * `parseStream` across chunk boundaries, `stringify`, and `stringifyStream`.
 *
 * Run with: ./target/release/fino bench benchmarks/format/ndjson.bench.ts
 */
import { parse, parseStream, stringify, stringifyStream } from 'fino:format/ndjson';
import { bench } from 'fino:bench';

const encoder = new TextEncoder();

interface LogRow {
  ts: number;
  level: string;
  service: string;
  latencyMs: number;
  ok: boolean;
}

const RECORDS_2K: LogRow[] = Array.from({ length: 2000 }, (_, i) => ({
  ts: 1_700_000_000_000 + i * 10,
  level: i % 10 === 0 ? 'warn' : 'info',
  service: 'api-gateway',
  latencyMs: (i % 250) / 10,
  ok: i % 50 !== 0,
}));

const NDJSON_TEXT = stringify(RECORDS_2K);
const NDJSON_BYTES = encoder.encode(NDJSON_TEXT);

function chunkedBytes(bytes: Uint8Array, chunkSize: number): Uint8Array[] {
  const chunks: Uint8Array[] = [];
  for (let off = 0; off < bytes.byteLength; off += chunkSize) {
    chunks.push(bytes.subarray(off, Math.min(off + chunkSize, bytes.byteLength)));
  }
  return chunks;
}

const CHUNKS_4K = chunkedBytes(NDJSON_BYTES, 4096);

bench('format/ndjson (2K records)', (b) => {
  b.measure('parse(string) 2K lines', () => parse<LogRow>(NDJSON_TEXT));
  b.measure('parse(Uint8Array) 2K lines', () => parse<LogRow>(NDJSON_BYTES));
  b.measure('parseStream(4KiB chunks) 2K lines', async () => {
    let count = 0;
    for await (const _item of parseStream<LogRow>(CHUNKS_4K)) count++;
    if (count !== RECORDS_2K.length) throw new Error(`unexpected NDJSON count: ${count}`);
  });
  b.measure('stringify(2K records)', () => stringify(RECORDS_2K));
  b.measure('stringifyStream(2K records)', async () => {
    let total = 0;
    for await (const line of stringifyStream(RECORDS_2K)) total += line.length;
    return total;
  });
});
