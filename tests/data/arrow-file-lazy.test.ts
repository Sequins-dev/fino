/**
 * ArrowFile: lazy IPC file reads over a RandomAccessSource must decode what
 * RecordBatchFileReader decodes, fetching only the footer and requested batches.
 */
import { describe, it } from 'fino:test/test';
import * as arrow from 'fino:data/arrow';
import { zstdAvailable } from 'fino:compress';
import { bytesSource, trackReads, type RandomAccessSource } from 'fino:bytes/random-access';

function colorBatch(offset: number, rows: number): arrow.RecordBatch {
  const dictType = arrow.dictionary(0, arrow.int32(), arrow.utf8());
  const indices = Int32Array.from({ length: rows }, (_, i) => (offset + i) % 3);
  const color = arrow.makeVector({
    type: dictType,
    length: rows,
    values: new Uint8Array(indices.buffer),
    dictionary: arrow.vectorFromArray(['red', 'green', 'blue'], arrow.utf8()),
  });
  const id = arrow.vectorFromArray(
    Array.from({ length: rows }, (_, i) => offset + i),
    arrow.int32(),
  );
  const label = arrow.vectorFromArray(
    Array.from({ length: rows }, (_, i) => `row ${offset + i} ${'z'.repeat(40)}`),
    arrow.utf8(),
  );
  return new arrow.RecordBatch(
    arrow.Schema.from({ id: arrow.int32(), color: dictType, label: arrow.utf8() }),
    [id, color, label],
  );
}

function fileBytes(batches: number, rows: number, compression?: 'zstd'): Uint8Array {
  const table = arrow.Table.from(
    Array.from({ length: batches }, (_, i) => colorBatch(i * rows, rows)),
  );
  return arrow.tableToIPC(table, { format: 'file', ...(compression ? { compression } : {}) });
}

// Locate the one record-batch Block struct (int64 offset, int32 metaDataLength,
// 4 pad bytes, int64 bodyLength) inside the footer of a single-batch file.
function findBlock(bytes: Uint8Array): number {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const footerLength = view.getInt32(bytes.byteLength - 10, true);
  const footerStart = bytes.byteLength - 10 - footerLength;
  for (let p = footerStart; p + 24 <= bytes.byteLength - 10; p += 4) {
    const offset = Number(view.getBigInt64(p, true));
    const meta = view.getInt32(p + 8, true);
    const body = Number(view.getBigInt64(p + 16, true));
    if (offset < 8 || meta < 8 || meta % 8 !== 0 || body <= 0) continue;
    if (offset + meta + body === footerStart && view.getUint32(offset, true) === 0xffffffff)
      return p;
  }
  throw new Error('block not found');
}

describe('ArrowFile lazy reads', () => {
  it('matches RecordBatchFileReader batch by batch, with dictionaries', async (t) => {
    const codecs: Array<'zstd' | undefined> = [undefined];
    if (zstdAvailable) codecs.push('zstd');
    for (const codec of codecs) {
      const bytes = fileBytes(4, 50, codec);
      const eager = arrow.RecordBatchFileReader.from(bytes);
      await using file = await arrow.ArrowFile.open(bytesSource(bytes));
      t.equal(file.numBatches, 4);
      t.deepEqual(
        file.schema.fields.map((f) => f.name),
        ['id', 'color', 'label'],
      );
      for (let i = 0; i < 4; i++)
        t.deepEqual(
          (await file.readBatch(i)).toArray(),
          eager.batch(i).toArray(),
          `${codec ?? 'none'}: batch ${i}`,
        );
      const table = await file.read();
      t.deepEqual(table.toArray(), eager.toTable().toArray(), `${codec ?? 'none'}: whole file`);
    }
  });

  it('fetches only the footer on open and one block per batch', async (t) => {
    const bytes = fileBytes(32, 2000);
    const source = trackReads(bytesSource(bytes));
    await using file = await arrow.ArrowFile.open(source);
    const afterOpen = source.stats.bytes;
    t.ok(afterOpen < bytes.byteLength / 8, `open read ${afterOpen} of ${bytes.byteLength} bytes`);
    source.stats.reads = 0;
    source.stats.bytes = 0;
    const last = await file.readBatch(31);
    t.equal(last.getChild('id')!.get(0), 31 * 2000);
    t.equal(source.stats.reads, 2, 'dictionary blocks once, then the batch block');
    t.ok(source.stats.bytes < bytes.byteLength / 16, 'one batch is a small share of the file');
    source.stats.reads = 0;
    await file.readBatch(0);
    t.equal(source.stats.reads, 1, 'dictionaries are cached across batches');
  });

  it('shares the dictionary load without sharing a caller signal', async (t) => {
    const inner = bytesSource(fileBytes(2, 10));
    let armed = false;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const signals: Array<AbortSignal | undefined> = [];
    const source: RandomAccessSource = {
      size: (options) => inner.size(options),
      close: () => inner.close(),
      [Symbol.asyncDispose]: () => inner.close(),
      async read(offset, length, options = {}) {
        if (armed) {
          signals.push(options.signal);
          await gate;
        }
        return inner.read(offset, length, options);
      },
    };
    await using file = await arrow.ArrowFile.open(source);
    armed = true;
    const caller = new AbortController();
    const first = file.readBatch(0, { signal: caller.signal });
    const second = file.readBatch(1);
    await new Promise((resolve) => setTimeout(resolve, 1));
    caller.abort(new Error('first caller left'));
    await t.rejects(() => first, /first caller left/);
    release();
    const batch = await second;
    t.deepEqual(batch.getChild('color')!.toArray(), [
      'green',
      'blue',
      'red',
      'green',
      'blue',
      'red',
      'green',
      'blue',
      'red',
      'green',
    ]);
    t.equal(signals[0]!.aborted, false, 'the shared dictionary read was not aborted');
  });

  it('batches() stops fetching when the consumer stops', async (t) => {
    const source = trackReads(bytesSource(fileBytes(8, 10)));
    await using file = await arrow.ArrowFile.open(source);
    source.stats.reads = 0;
    for await (const batch of file.batches()) {
      t.equal(batch.numRows, 10);
      break;
    }
    t.equal(source.stats.reads, 2, 'dictionaries plus the first batch only');
  });

  it('reads footers larger than the initial probe', async (t) => {
    const columns: Record<string, number[]> = {};
    for (let i = 0; i < 2000; i++) columns[`a_reasonably_long_column_name_${i}`] = [i];
    const bytes = arrow.tableToIPC(arrow.RecordBatch.from(columns), { format: 'file' });
    await using file = await arrow.ArrowFile.open(bytes);
    t.equal(file.schema.fields.length, 2000);
    t.deepEqual(
      (await file.read()).toArray(),
      arrow.RecordBatchFileReader.from(bytes).toTable().toArray(),
    );
  });

  it('rejects stream-format and corrupt input, closing the owned source', async (t) => {
    const stream = arrow.tableToIPC(colorBatch(0, 3));
    const source = bytesSource(stream);
    await t.rejects(() => arrow.ArrowFile.open(source), /ARROW1 magic/);
    await t.rejects(() => source.read(0, 1), /closed/, 'owned source closed on failure');
    await t.rejects(() => arrow.ArrowFile.open(new Uint8Array(8)), /too short/);
    const bad = fileBytes(1, 3).slice();
    new DataView(bad.buffer).setInt32(bad.byteLength - 10, bad.byteLength * 2, true);
    await t.rejects(() => arrow.ArrowFile.open(bad), /footer length/);
    await using file = await arrow.ArrowFile.open(fileBytes(2, 3));
    await t.rejects(() => file.readBatch(2), /out of range/);
    await t.rejects(() => file.readBatch(-1), /out of range/);
  });

  it('rejects footer blocks that overrun the file or their message body', async (t) => {
    const bytes = fileBytes(1, 3);
    const block = findBlock(bytes);
    const huge = bytes.slice();
    new DataView(huge.buffer).setBigInt64(block + 16, 2n ** 40n, true);
    await using file = await arrow.ArrowFile.open(huge);
    await t.rejects(() => file.readBatch(0), /corrupt Arrow IPC footer block/);

    const short = bytes.slice();
    const view = new DataView(short.buffer);
    view.setBigInt64(block + 16, view.getBigInt64(block + 16, true) - 8n, true);
    await using truncated = await arrow.ArrowFile.open(short);
    await t.rejects(() => truncated.readBatch(0), /body overruns/);
  });

  it('leaves a borrowed source open', async (t) => {
    const source = bytesSource(fileBytes(1, 3));
    await (await arrow.ArrowFile.open(source, { closeSource: false })).close();
    t.equal((await source.read(0, 6)).byteLength, 6);
  });
});
