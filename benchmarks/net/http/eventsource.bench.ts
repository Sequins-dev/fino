/**
 * Benchmarks for fino:net/http/eventstream (SSE parsing and formatting).
 *
 * Covers parsing 1,000 single-line and multi-line SSE events across chunk
 * splits via `EventSourceReader` / `parseEventStream`, and formatting/writing
 * 1,000 events via `formatSseEvent` / `EventSourceWriter`.
 *
 * Run with: ./target/release/fino bench benchmarks/net/http/eventsource.bench.ts
 */
import {
  EventSourceReader,
  EventSourceWriter,
  formatSseEvent,
  parseEventStream,
} from 'fino:net/http/eventstream';
import { BytesWriter } from 'fino:stream';
import { bench } from 'fino:bench';

class CountingWriter extends BytesWriter {
  bytes = 0;
  protected async doWrite(buf: Uint8Array): Promise<void> {
    this.bytes += buf.byteLength;
  }
}

const encoder = new TextEncoder();

const SINGLE_LINE_STREAM = encoder.encode(
  Array.from(
    { length: 1000 },
    (_, i) => `event: token\nid: ${i}\ndata: {"delta":"word-${i}","index":${i}}\n\n`,
  ).join(''),
);

const MULTILINE_STREAM = encoder.encode(
  Array.from(
    { length: 250 },
    (_, i) =>
      `event: chunk\nid: m-${i}\ndata: line-1-${i}\ndata: line-2-${i}\ndata: line-3-${i}\n\n`,
  ).join(''),
);

function chunkedSource(bytes: Uint8Array, chunkSize: number): AsyncIterable<Uint8Array> {
  return {
    async *[Symbol.asyncIterator]() {
      for (let off = 0; off < bytes.byteLength; off += chunkSize) {
        yield bytes.subarray(off, Math.min(off + chunkSize, bytes.byteLength));
      }
    },
  };
}

const SAMPLE_EVENTS = Array.from({ length: 1000 }, (_, i) => ({
  event: 'token',
  id: String(i),
  data: `{"delta":"word-${i}","index":${i}}`,
}));

bench('net/http eventsource parse', (b) => {
  b.measure('EventSourceReader 1000 single-line events (4KiB chunks)', async () => {
    const reader = new EventSourceReader(chunkedSource(SINGLE_LINE_STREAM, 4096));
    let count = 0;
    for await (const _ev of reader) count++;
    if (count !== 1000) throw new Error(`expected 1000 SSE events, got ${count}`);
  });

  b.measure('EventSourceReader 1000 events (127B unaligned chunks)', async () => {
    const reader = new EventSourceReader(chunkedSource(SINGLE_LINE_STREAM, 127));
    let count = 0;
    for await (const _ev of reader) count++;
    if (count !== 1000) throw new Error(`expected 1000 SSE events, got ${count}`);
  });

  b.measure('parseEventStream 250 multi-line events (512B chunks)', async () => {
    let count = 0;
    for await (const _ev of parseEventStream(chunkedSource(MULTILINE_STREAM, 512))) count++;
    if (count !== 250) throw new Error(`expected 250 multi-line SSE events, got ${count}`);
  });
});

bench('net/http eventsource format & write', (b) => {
  b.measure('formatSseEvent x1000', () => {
    let totalLen = 0;
    for (let i = 0; i < SAMPLE_EVENTS.length; i++) {
      totalLen += formatSseEvent(SAMPLE_EVENTS[i]!).length;
    }
    return totalLen;
  });

  b.measure('EventSourceWriter write x1000', async () => {
    const sink = new CountingWriter();
    const writer = new EventSourceWriter(sink);
    for (let i = 0; i < SAMPLE_EVENTS.length; i++) {
      await writer.write(SAMPLE_EVENTS[i]!);
    }
    await writer.close();
    return sink.bytes;
  });
});
