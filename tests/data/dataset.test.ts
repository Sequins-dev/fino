import { describe, it } from 'fino:test/test';
import { Database } from 'fino:database/sqlite';
import { RecordBatch, Table, tableToIPC } from 'fino:data/arrow';
import { readParquet, writeParquet } from 'fino:data/parquet';
import { DiskFileSystem } from 'fino:file';
import { join } from 'fino:file/path';
import { bytesSource, trackReads } from 'fino:bytes/random-access';
import { HubClient, IntegrityError } from 'fino:model/hub';
import { env, pid } from 'fino:process';
import {
  DataLoader,
  Dataset,
  IterableDataset,
  type SharedBatchDescriptor,
  arrowCollator,
  arrowDataset,
  csvDataset,
  hubDataset,
  httpDataset,
  jsonlDataset,
  parquetDataset,
  sqliteDataset,
} from 'fino:data/dataset';

async function collect<T>(source: AsyncIterable<T>): Promise<T[]> {
  const values: T[] = [];
  for await (const value of source) values.push(value);
  return values;
}

async function waitForAtomicValue(
  values: Int32Array,
  index: number,
  expected: number,
  timeoutMs = 2_000,
): Promise<number> {
  const deadline = performance.now() + timeoutMs;
  let value = Atomics.load(values, index);
  while (value !== expected && performance.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 10));
    value = Atomics.load(values, index);
  }
  return value;
}

describe('Dataset and IterableDataset', () => {
  it('provides deterministic random access and lazy transforms', async (t) => {
    const source = Dataset.from([1, 2, 3, 4, 5]);

    t.equal(source.length, 5);
    t.equal(await source.get(2), 3);
    t.deepEqual(
      await collect(
        source
          .map((value) => value * 2)
          .filter((value) => value > 4)
          .take(2),
      ),
      [6, 8],
    );
    t.deepEqual(await collect(source.batch(2)), [[1, 2], [3, 4], [5]]);
  });

  it('closes upstream iterators after take and cancellation', async (t) => {
    let pulls = 0;
    let closed = 0;
    const source = new IterableDataset<number>(async function* () {
      try {
        for (let value = 0; value < 10; value++) {
          pulls++;
          yield value;
        }
      } finally {
        closed++;
      }
    });

    t.deepEqual(await collect(source.take(2)), [0, 1]);
    t.equal(pulls, 2, 'pull-based iteration does not read ahead');
    t.equal(closed, 1, 'take closes its upstream iterator');

    const controller = new AbortController();
    const iterator = source.iterate({ signal: controller.signal });
    t.deepEqual(await iterator.next(), { done: false, value: 0 });
    controller.abort();
    await t.rejects(() => iterator.next(), /aborted/i);
    t.equal(closed, 2, 'cancellation closes its upstream iterator');
  });

  it('derives repeatable shuffle and split order from seed, epoch, and worker', async (t) => {
    const source = Dataset.from(Array.from({ length: 20 }, (_, index) => index));
    const shuffled = source.shuffle({ bufferSize: 5, seed: 42 });

    const first = await collect(shuffled.iterate({ epoch: 3, workerId: 1 }));
    const second = await collect(shuffled.iterate({ epoch: 3, workerId: 1 }));
    const nextEpoch = await collect(shuffled.iterate({ epoch: 4, workerId: 1 }));

    t.deepEqual(first, second, 'same seed context produces the same order');
    t.notEqual(
      JSON.stringify(first),
      JSON.stringify(nextEpoch),
      'epoch contributes to the random stream',
    );
    t.deepEqual(
      [...first].sort((a, b) => a - b),
      source.toArray(),
    );

    const [train, validation] = source.split([3, 1], { seed: 7 });
    const trainRows = await collect(train!);
    const validationRows = await collect(validation!);
    t.deepEqual(
      [...trainRows, ...validationRows].sort((a, b) => a - b),
      source.toArray(),
      'splits neither duplicate nor omit values',
    );
  });

  it('interleaves finite and streaming inputs without pre-reading either', async (t) => {
    const numbers = Dataset.from([1, 2, 3]);
    const letters = IterableDataset.from(['a', 'b']);

    t.deepEqual(await collect(numbers.interleave(letters)), [1, 'a', 2, 'b', 3]);

    const contextual = Dataset.from(['value']).map((_, context) => context.epoch);
    t.deepEqual(
      await collect(Dataset.from<number>([]).interleave(contextual).iterate({ epoch: 7 })),
      [7],
      'both dataset inputs receive the same iteration context',
    );
  });

  it('rejects invalid indexing, batching, shuffling, and split weights', async (t) => {
    const source = Dataset.from([1, 2, 3]);
    await t.rejects(() => source.get(3), /out of range/i);
    t.throws(() => source.batch(0), /size/i);
    t.throws(() => source.shuffle({ bufferSize: 0 }), /bufferSize/i);
    t.throws(() => source.split([]), /at least one weight/i);
    t.throws(() => source.split([1, 0]), /positive/i);
  });
});

describe('DataLoader', () => {
  it('batches lazily and applies custom and Arrow collators', async (t) => {
    const source = Dataset.from([
      { id: 1, text: 'one' },
      { id: 2, text: 'two' },
      { id: 3, text: 'three' },
    ]);
    const ids = new DataLoader(source, {
      batchSize: 2,
      collate: (rows) => rows.map((row) => row.id),
    });

    t.deepEqual(await collect(ids), [[1, 2], [3]]);

    const arrow = new DataLoader(source, {
      batchSize: 2,
      dropLast: true,
      collate: arrowCollator,
    });
    const batches = await collect(arrow);
    t.equal(batches.length, 1);
    t.equal(batches[0]!.numRows, 2);
    t.deepEqual(batches[0]!.getChild('text')!.toArray(), ['one', 'two']);
  });

  it('makes loader shuffle explicit and repeatable per epoch', async (t) => {
    const loader = new DataLoader(Dataset.from([0, 1, 2, 3, 4, 5]), {
      batchSize: 2,
      shuffle: { bufferSize: 3 },
      seed: 99,
    });

    t.deepEqual(await collect(loader.forEpoch(2)), await collect(loader.forEpoch(2)));
    t.notEqual(
      JSON.stringify(await collect(loader.forEpoch(2))),
      JSON.stringify(await collect(loader.forEpoch(3))),
    );
  });

  it('checkpoints and restores the next deterministic batch', async (t) => {
    let collated = 0;
    const loader = new DataLoader(Dataset.from(Array.from({ length: 12 }, (_, index) => index)), {
      batchSize: 2,
      shuffle: { bufferSize: 4 },
      seed: 73,
      collate(values) {
        collated++;
        return [...values];
      },
    });
    const run = loader.iterate({ epoch: 5, workerId: 2 });
    const first = await run.next();
    const second = await run.next();
    t.equal(first.done, false);
    t.equal(second.done, false);
    const checkpoint = JSON.parse(JSON.stringify(run.state()));
    const expected = await collect({ [Symbol.asyncIterator]: () => run });
    const beforeRestore = collated;
    const restored = await collect({
      [Symbol.asyncIterator]: () => loader.restore(checkpoint),
    });

    t.deepEqual(restored, expected, 'restored traversal resumes at the next unseen batch');
    t.equal(
      collated - beforeRestore,
      expected.length,
      'restore replays source order without re-running collators for skipped batches',
    );
    const reordered = {
      ...checkpoint,
      loader: {
        ...checkpoint.loader,
        shuffle: {
          seed: checkpoint.loader.shuffle.seed,
          bufferSize: checkpoint.loader.shuffle.bufferSize,
        },
      },
    };
    t.deepEqual(
      await collect({
        [Symbol.asyncIterator]: () => loader.restore(reordered),
      }),
      expected,
      'restore compares checkpoint configuration structurally rather than by key order',
    );

    const incompatible = new DataLoader(Dataset.from([1, 2, 3]), { batchSize: 3 });
    t.throws(
      () => incompatible.restore(checkpoint),
      /does not match/i,
      'restore rejects a checkpoint from a differently grouped loader',
    );
  });

  it('runs bounded realm collators concurrently while yielding in source order', async (t) => {
    const stats = new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT * 3);
    const gate = new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT);
    // Hold both initial batches until the observer sees them active, regardless
    // of which Realm starts first or how long cold construction takes.
    const source = Dataset.from(
      [0, 1, 2, 3].map((value) => ({
        value,
        delayMs: 0,
        stats,
        ...(value < 2 ? { gate } : {}),
      })),
    );
    const loader = new DataLoader<typeof source extends Dataset<infer T> ? T : never, number[]>(
      source,
      {
        batchSize: 1,
        prefetch: 2,
        worker: {
          entry: new URL('./fixtures/dataset-worker.ts', import.meta.url).pathname,
          size: 2,
        },
      },
    );

    const counters = new Int32Array(stats);
    const pending = collect(loader);
    try {
      t.equal(await waitForAtomicValue(counters, 0, 2, 30_000), 2, 'both workers become active');
    } finally {
      Atomics.store(new Int32Array(gate), 0, 1);
      Atomics.notify(new Int32Array(gate), 0);
    }
    t.deepEqual(await pending, [[0], [10], [20], [30]]);
    t.equal(counters[0], 0, 'all worker calls have finished');
    t.equal(counters[1], 2, 'realm work is bounded by the configured pool size');
    t.equal(
      await waitForAtomicValue(counters, 2, 4),
      4,
      'every completed worker Realm runs its shutdown hooks',
    );
  });

  it('cancels active realm work and closes the loader source', async (t) => {
    const stats = new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT * 2);
    const gate = new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT);
    let closed = false;
    const source = new IterableDataset(async function* () {
      try {
        for (let value = 0; value < 4; value++) {
          // Stay in flight until cancellation, even if the observer is delayed.
          yield { value, delayMs: 0, stats, gate };
        }
      } finally {
        closed = true;
      }
    });
    const controller = new AbortController();
    const loader = new DataLoader(source, {
      batchSize: 1,
      prefetch: 2,
      worker: {
        entry: new URL('./fixtures/dataset-worker.ts', import.meta.url).pathname,
        size: 2,
      },
    });
    const run = loader.iterate({ signal: controller.signal });
    const pending = run.next();
    const counters = new Int32Array(stats);
    try {
      // A slow observer could miss the former 500ms active-work window entirely.
      await new Promise((resolve) => setTimeout(resolve, 1000));
      while (Atomics.load(counters, 0) === 0)
        await new Promise((resolve) => setTimeout(resolve, 1));
      t.ok(Atomics.load(counters, 0) > 0, 'work stays active until cancellation');
      controller.abort(new Error('stop parallel loader'));

      await t.rejects(() => pending, /stop parallel loader/);
      t.equal(closed, true, 'cancellation closes the source iterator');
    } finally {
      controller.abort(new Error('stop parallel loader'));
      Atomics.store(new Int32Array(gate), 0, 1);
      Atomics.notify(new Int32Array(gate), 0);
      await run.return();
    }

    const retry = new DataLoader(Dataset.from([{ value: 9, delayMs: 1, stats }]), {
      worker: {
        entry: new URL('./fixtures/dataset-worker.ts', import.meta.url).pathname,
      },
    });
    t.deepEqual(await collect(retry), [[90]], 'later realm work remains usable');
  });

  it('observes out-of-order realm failures and closes the source', async (t) => {
    const stats = new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT * 2);
    let closed = false;
    const source = new IterableDataset(async function* () {
      try {
        yield { value: 1, delayMs: 35, stats };
        yield { value: 2, delayMs: 1, stats, fail: true };
      } finally {
        closed = true;
      }
    });
    const loader = new DataLoader(source, {
      batchSize: 1,
      prefetch: 2,
      worker: {
        entry: new URL('./fixtures/dataset-worker.ts', import.meta.url).pathname,
        size: 2,
      },
    });
    const run = loader.iterate();

    t.deepEqual(await run.next(), { done: false, value: [10] });
    await t.rejects(() => run.next(), /worker-2 failed/);
    t.equal(closed, true, 'a failed prefetched worker closes the source iterator');
  });

  it('uses a released SharedArrayBuffer slab as the H2D handoff boundary', async (t) => {
    const loader = new DataLoader<number, SharedBatchDescriptor>(Dataset.from([1, 2, 3, 4]), {
      batchSize: 2,
      prefetch: 2,
      worker: {
        entry: new URL('./fixtures/dataset-worker.ts', import.meta.url).pathname,
        size: 2,
      },
      sharedMemory: {
        slots: 1,
        slotBytes: 16,
      },
    });
    const run = loader.iterate();
    const first = await run.next();
    t.equal(first.done, false);
    const descriptor = first.value!;
    t.ok(descriptor.buffer instanceof SharedArrayBuffer);
    t.deepEqual(
      [...new Uint32Array(descriptor.buffer, descriptor.byteOffset, descriptor.byteLength / 4)],
      [1, 2],
      'worker writes are visible through the zero-copy descriptor',
    );
    const blocked = run.next();
    const beforeRelease = await Promise.race([
      blocked.then(() => 'ready'),
      new Promise<string>((resolve) => setTimeout(() => resolve('blocked'), 10)),
    ]);
    t.equal(beforeRelease, 'blocked', 'an occupied slab applies backpressure');
    descriptor.release();
    descriptor.release();
    const second = await blocked;
    t.equal(second.done, false);
    t.deepEqual(
      [
        ...new Uint32Array(
          second.value!.buffer,
          second.value!.byteOffset,
          second.value!.byteLength / 4,
        ),
      ],
      [3, 4],
    );
    second.value!.release();
    t.deepEqual(await run.next(), { done: true, value: undefined });
  });
});

describe('dataset sources', () => {
  it('snapshots reused byte chunks before decoding Parquet', async (t) => {
    const batch = RecordBatch.from({ id: [1, 2], name: ['a', 'b'] });
    const encoded = writeParquet(batch);
    async function* chunks() {
      const slab = new Uint8Array(3);
      const chunk = slab.subarray(1, 2);
      for (const byte of encoded) {
        chunk[0] = byte;
        yield chunk;
      }
      chunk[0] = 0;
    }
    const batches = await collect<any>(parquetDataset(chunks()));
    t.deepEqual(batches[0]!.toArray(), batch.toArray());
  });

  it('streams CSV and JSONL records', async (t) => {
    const csv = csvDataset('name,age\nAda,36\nGrace,85\n', {
      header: true,
      cast: true,
    });
    t.deepEqual(await collect(csv), [
      { name: 'Ada', age: 36 },
      { name: 'Grace', age: 85 },
    ]);

    const chunks = [new TextEncoder().encode('{"id":1}\n{"id":'), new TextEncoder().encode('2}\n')];
    t.deepEqual(await collect(jsonlDataset(IterableDataset.from(chunks))), [{ id: 1 }, { id: 2 }]);
  });

  it('streams Arrow IPC and Parquet as record batches', async (t) => {
    const batch = RecordBatch.from({ id: [1, 2], name: ['a', 'b'] });

    const arrowBatches = await collect(arrowDataset(tableToIPC(batch)));
    t.equal(arrowBatches.length, 1);
    t.deepEqual(arrowBatches[0]!.toArray(), batch.toArray());

    const parquetBatches = await collect(parquetDataset(writeParquet(batch)));
    t.equal(parquetBatches.length, 1);
    t.deepEqual(parquetBatches[0]!.toArray(), batch.toArray());
  });

  it('streams SQLite statements and decodes HTTP and hub-compatible responses', async (t) => {
    const db = await Database.open(':memory:', { safeIntegers: false });
    await db.exec('CREATE TABLE items (id INTEGER, name TEXT)');
    await db.exec("INSERT INTO items VALUES (1, 'one'), (2, 'two')");

    t.deepEqual(await collect(sqliteDataset(db, 'SELECT * FROM items ORDER BY id')), [
      { id: 1, name: 'one' },
      { id: 2, name: 'two' },
    ]);

    const requests: Request[] = [];
    const remote = httpDataset<{ id: number }>('https://hub.example/data.jsonl', {
      format: 'jsonl',
      headers: { authorization: 'Bearer secret' },
      fetch: async (request) => {
        requests.push(request);
        return new Response('{"id":1}\n{"id":2}\n');
      },
    });
    t.deepEqual(await collect(remote), [{ id: 1 }, { id: 2 }]);
    t.equal(requests[0]!.headers.get('authorization'), 'Bearer secret');

    const cacheDir = join('/tmp', `fino-dataset-hub-${pid}-${Date.now()}`).toString();
    const commit = 'a'.repeat(40);
    const hubBody = new TextEncoder().encode('{"id":3}\n');
    const hub = hubDataset<{ id: number }>('org/corpus', 'train/data.jsonl', {
      format: 'jsonl',
      baseUrl: 'https://hub.example/datasets',
      revision: 'v1',
      token: 'hub-token',
      cacheDir,
      fetch: async (request) => {
        requests.push(request);
        const url = new URL(request.url);
        if (url.pathname === '/api/datasets/org/corpus/revision/v1') {
          return Response.json({
            sha: commit,
            siblings: [{ rfilename: 'train/data.jsonl', size: hubBody.byteLength }],
          });
        }
        if (url.pathname === `/datasets/org/corpus/resolve/${commit}/train/data.jsonl`) {
          return new Response(hubBody, {
            headers: { 'content-length': String(hubBody.byteLength) },
          });
        }
        return new Response('not found', { status: 404 });
      },
    });
    t.deepEqual(await collect(hub), [{ id: 3 }]);
    const resolveReq = requests.find((req) => req.url.includes('/resolve/'));
    t.equal(
      resolveReq?.url,
      `https://hub.example/datasets/org/corpus/resolve/${commit}/train/data.jsonl`,
    );
    t.equal(resolveReq?.headers.get('authorization'), 'Bearer hub-token');
    await db.close();
  });

  it('hubDataset caches via HubClient, supports offline fallback, sha256 verification, and HF_TOKEN', async (t) => {
    const cacheDir = join('/tmp', `fino-dataset-hub-cache-${pid}-${Date.now()}`).toString();
    const commit = 'b'.repeat(40);
    const bytes = new TextEncoder().encode('{"id":10}\n{"id":20}\n');
    const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
    const sha256 = [...digest].map((b) => b.toString(16).padStart(2, '0')).join('');
    const seen: Request[] = [];

    const makeFetch = (advertisedSha: string) => async (request: Request) => {
      seen.push(request);
      const url = new URL(request.url);
      if (url.pathname === '/api/datasets/org/cached/revision/main') {
        return Response.json({
          sha: commit,
          siblings: [
            {
              rfilename: 'split/train.jsonl',
              lfs: { sha256: advertisedSha, size: bytes.byteLength },
            },
          ],
        });
      }
      if (url.pathname === `/datasets/org/cached/resolve/${commit}/split/train.jsonl`) {
        return new Response(bytes, { headers: { 'content-length': String(bytes.byteLength) } });
      }
      return new Response('not found', { status: 404 });
    };

    const prevToken = env.HF_TOKEN;
    env.HF_TOKEN = 'env-hf-token';
    try {
      const ds = hubDataset<{ id: number }>('org/cached', 'split/train.jsonl', {
        format: 'jsonl',
        baseUrl: 'https://hub.example/datasets',
        cacheDir,
        fetch: makeFetch(sha256),
      });
      t.deepEqual(await collect(ds), [{ id: 10 }, { id: 20 }]);
      const resolveRequests = () => seen.filter((r) => r.url.includes('/resolve/'));
      t.equal(resolveRequests().length, 1, 'downloads once on first traversal');
      t.equal(
        resolveRequests()[0]!.headers.get('authorization'),
        'Bearer env-hf-token',
        'uses HF_TOKEN from environment when token option is omitted',
      );

      // Second traversal reuses the content-addressed blob without re-downloading.
      t.deepEqual(await collect(ds), [{ id: 10 }, { id: 20 }]);
      t.equal(resolveRequests().length, 1, 'cached blob is reused on subsequent traversals');

      // Offline fallback serves the cached dataset with zero network calls.
      const offline = hubDataset<{ id: number }>('org/cached', 'split/train.jsonl', {
        format: 'jsonl',
        baseUrl: 'https://hub.example/datasets',
        cacheDir,
        offline: true,
        fetch: async () => {
          throw new Error('offline mode must not touch the network');
        },
      });
      t.deepEqual(await collect(offline), [{ id: 10 }, { id: 20 }]);

      // Explicit HubClient composition works directly.
      const explicitHub = new HubClient({
        endpoint: 'https://hub.example',
        cacheDir,
        lockfile: null,
        offline: true,
      });
      const viaClient = hubDataset<{ id: number }>('org/cached', 'split/train.jsonl', {
        format: 'jsonl',
        hub: explicitHub,
      });
      t.deepEqual(await collect(viaClient), [{ id: 10 }, { id: 20 }]);

      // Corrupted LFS sha256 fails integrity verification before yielding rows.
      const badCacheDir = join('/tmp', `fino-dataset-hub-bad-${pid}-${Date.now()}`).toString();
      const bad = hubDataset<{ id: number }>('org/cached', 'split/train.jsonl', {
        format: 'jsonl',
        baseUrl: 'https://hub.example/datasets',
        cacheDir: badCacheDir,
        fetch: makeFetch('0'.repeat(64)),
      });
      await t.rejects(() => collect(bad), IntegrityError);
    } finally {
      if (prevToken === undefined) delete env.HF_TOKEN;
      else env.HF_TOKEN = prevToken;
    }
  });

  it('cancels an HTTP response body when iteration stops early', async (t) => {
    let canceled = 0;
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('{"id":1}\n{"id":2}\n'));
      },
      cancel() {
        canceled++;
      },
    });
    const remote = httpDataset<{ id: number }>('https://example.test/data.jsonl', {
      format: 'jsonl',
      fetch: async () => new Response(body),
    });

    t.deepEqual(await collect(remote.take(1)), [{ id: 1 }]);
    t.equal(canceled, 1, 'early return cancels the unread response body');
  });

  it('reports non-success HTTP responses before decoding', async (t) => {
    const remote = httpDataset('https://example.test/missing.json', {
      format: 'json',
      fetch: async () => new Response('missing', { status: 404, statusText: 'Not Found' }),
    });
    await t.rejects(() => collect(remote), /404 Not Found/);
  });
});

describe('jsonlDataset line framing', () => {
  const encode = (text: string) => new TextEncoder().encode(text);

  it('bounds an unterminated line with maxLineLength', async (t) => {
    // A source that never sends a newline must not buffer without bound.
    async function* endless() {
      for (let i = 0; i < 100; i++) yield encode('{"pad":"' + 'x'.repeat(64));
    }
    await t.rejects(
      () => collect(jsonlDataset(endless(), { maxLineLength: 1024 })),
      (error: unknown) =>
        error instanceof RangeError && /maxLineLength \(1024\)/.test(String(error)),
    );
    const exact = '{"a":' + '1'.repeat(10) + '}';
    t.deepEqual(
      await collect(jsonlDataset(exact + '\n', { maxLineLength: exact.length })),
      [{ a: 1111111111 }],
      'a line exactly at the limit is accepted',
    );
  });

  it('reports the 1-based line number of a malformed record', async (t) => {
    await t.rejects(
      () => collect(jsonlDataset('{"ok":1}\n\n{"bad":\n')),
      (error: unknown) =>
        error instanceof SyntaxError &&
        /^JSONL line 3: /.test(error.message) &&
        error.cause instanceof SyntaxError,
    );
  });

  it('handles CRLF, blank lines, split multi-byte characters, and a final unterminated line', async (t) => {
    const bytes = encode('{"s":"é"}\r\n  \r\n{"s":"ü"}');
    // Split inside the two-byte "é" so decoding must carry state across chunks.
    const split = bytes.indexOf(0xc3) + 1;
    const chunks = [bytes.subarray(0, split), bytes.subarray(split)];
    t.deepEqual(await collect(jsonlDataset(chunks)), [{ s: 'é' }, { s: 'ü' }]);
    await t.rejects(
      () => collect(jsonlDataset('{"a":1}\n\n', { skipEmptyLines: false })),
      /JSONL line 2/,
      'blank lines are parsed when skipEmptyLines is false',
    );
  });

  it('closes the byte source on early return', async (t) => {
    let closed = false;
    async function* source() {
      try {
        yield encode('{"n":1}\n{"n":2}\n');
        yield encode('{"n":3}\n');
      } finally {
        closed = true;
      }
    }
    for await (const row of jsonlDataset<{ n: number }>(source())) {
      t.equal(row.n, 1);
      break;
    }
    t.ok(closed, 'source generator finalized');
  });
});

describe('dataset random-access sources', () => {
  it('reads Parquet row groups lazily and leaves the source open', async (t) => {
    const file = await new DiskFileSystem().open('tests/fixtures/parquet/row-groups.parquet', 'r');
    const bytes = await file.bytes();
    await file.close();
    const source = trackReads(bytesSource(bytes));
    const all = await collect<RecordBatch>(parquetDataset(source));
    const fullReads = source.stats.reads;
    t.ok(all.length > 1, 'one batch per row group');
    t.deepEqual(
      all.flatMap((batch) => batch.toArray()),
      readParquet(bytes).toArray(),
    );

    source.stats.reads = 0;
    source.stats.bytes = 0;
    for await (const _ of parquetDataset(source)) break;
    t.equal(source.stats.reads, fullReads - (all.length - 1), 'early stop skips later row groups');
    t.equal((await source.read(0, 4)).byteLength, 4, 'dataset does not close the source');
  });

  it('passes the traversal signal to lazy file reads', async (t) => {
    const file = await new DiskFileSystem().open('tests/fixtures/parquet/row-groups.parquet', 'r');
    const parquet = await file.bytes();
    await file.close();
    const ipc = tableToIPC(Table.from([RecordBatch.from({ id: [1, 2, 3] })]), { format: 'file' });
    for (const [name, dataset, bytes] of [
      ['parquet', parquetDataset, parquet],
      ['arrow', arrowDataset, ipc],
    ] as const) {
      const inner = bytesSource(bytes);
      const signals: Array<AbortSignal | undefined> = [];
      const source = {
        size: (options?: { signal?: AbortSignal }) => inner.size(options),
        read: (offset: number, length: number, options?: { signal?: AbortSignal }) => {
          signals.push(options?.signal);
          return inner.read(offset, length, options);
        },
        close: () => inner.close(),
        [Symbol.asyncDispose]: () => inner.close(),
      };
      const controller = new AbortController();
      for await (const _ of dataset(source).iterate({ signal: controller.signal })) break;
      t.ok(signals.length > 1, `${name}: reads happened`);
      t.ok(
        signals.every((signal) => signal === controller.signal),
        `${name}: every read carries the traversal signal`,
      );
    }
  });

  it('reads Arrow IPC file batches lazily from a source', async (t) => {
    // Batches larger than the 64 KiB tail probe so the second body needs its own read.
    const ids = (start: number) => Array.from({ length: 40_000 }, (_, i) => start + i);
    const batches = [RecordBatch.from({ id: ids(0) }), RecordBatch.from({ id: ids(40_000) })];
    const bytes = tableToIPC(Table.from(batches), { format: 'file' });
    const source = trackReads(bytesSource(bytes));
    const seen: unknown[] = [];
    for await (const batch of arrowDataset(source)) {
      seen.push(...batch.toArray());
      break;
    }
    t.deepEqual(seen, batches[0]!.toArray());
    t.ok(source.stats.bytes < bytes.byteLength, 'second batch body was not fetched');
  });
});
