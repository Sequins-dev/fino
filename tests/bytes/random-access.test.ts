import { describe, it } from 'fino:test/test';
import { MemoryFileSystem } from 'fino:file/memory';
import {
  bytesSource,
  fileHandleSource,
  httpSource,
  isRandomAccessSource,
  openFileSource,
  readRanges,
  trackReads,
  type PositionalReader,
  type RandomAccessSource,
} from 'fino:bytes/random-access';

const DATA = Uint8Array.from({ length: 256 }, (_, i) => i);

// Every adapter must satisfy the same observable contract.
async function contract(
  t: {
    deepEqual(a: unknown, b: unknown, m?: string): void;
    equal(a: unknown, b: unknown, m?: string): void;
    rejects(fn: () => Promise<unknown>, expected?: unknown, m?: string): Promise<void>;
  },
  name: string,
  make: () => Promise<RandomAccessSource>,
): Promise<void> {
  const source = await make();
  t.equal(await source.size(), 256, `${name}: size`);
  t.deepEqual([...(await source.read(10, 4))], [10, 11, 12, 13], `${name}: interior read`);
  t.deepEqual(
    [...(await source.read(250, 100))],
    [250, 251, 252, 253, 254, 255],
    `${name}: clamped`,
  );
  t.equal((await source.read(256, 4)).byteLength, 0, `${name}: read at end is empty`);
  t.equal((await source.read(1000, 4)).byteLength, 0, `${name}: read past end is empty`);
  t.equal((await source.read(5, 0)).byteLength, 0, `${name}: zero-length read`);
  await t.rejects(() => source.read(-1, 1), RangeError, `${name}: negative offset`);
  await t.rejects(() => source.read(0, 1.5), RangeError, `${name}: fractional length`);
  const aborted = AbortSignal.abort(new Error('stop'));
  await t.rejects(() => source.read(0, 1, { signal: aborted }), /stop/, `${name}: aborted`);
  const parallel = await Promise.all([source.read(0, 2), source.read(100, 2), source.read(200, 2)]);
  t.deepEqual(
    parallel.map((bytes) => [...bytes]),
    [
      [0, 1],
      [100, 101],
      [200, 201],
    ],
    `${name}: concurrent reads`,
  );
  await source.close();
  await source.close();
  await t.rejects(() => source.read(0, 1), /closed/, `${name}: read after close`);
}

function rangeFetch(
  object: Uint8Array,
  options: { honourRange?: boolean; head?: 'ok' | 'no-length' | 'fail' } = {},
) {
  const requests: Array<{ method: string; range: string | null; auth: string | null }> = [];
  const fetchImpl = async (input: string | URL | Request, init?: RequestInit) => {
    const request = new Request(input, init);
    const range = request.headers.get('range');
    requests.push({ method: request.method, range, auth: request.headers.get('authorization') });
    if (request.method === 'HEAD') {
      if (options.head === 'fail') return new Response(null, { status: 405 });
      const headers: Record<string, string> =
        options.head === 'no-length' ? {} : { 'content-length': String(object.byteLength) };
      return new Response(null, { status: 200, headers });
    }
    if (options.honourRange === false || range === null) return new Response(object.slice());
    const match = /^bytes=(\d+)-(\d+)$/.exec(range)!;
    const start = Number(match[1]);
    if (start >= object.byteLength)
      return new Response(null, {
        status: 416,
        headers: { 'content-range': `bytes */${object.byteLength}` },
      });
    const end = Math.min(Number(match[2]), object.byteLength - 1);
    return new Response(object.slice(start, end + 1), {
      status: 206,
      headers: { 'content-range': `bytes ${start}-${end}/${object.byteLength}` },
    });
  };
  return { fetch: fetchImpl, requests };
}

describe('fino:bytes/random-access adapters', () => {
  it('bytesSource satisfies the contract without copying', async (t) => {
    await contract(t, 'bytes', async () => bytesSource(DATA));
    const view = await bytesSource(DATA).read(3, 2);
    t.equal(view.buffer, DATA.buffer, 'reads alias the source buffer');
    t.equal(await bytesSource(DATA.buffer).size(), 256, 'accepts ArrayBuffer');
  });

  it('fileHandleSource satisfies the contract over a filesystem handle', async (t) => {
    const fs = new MemoryFileSystem();
    await fs.writeFile('/data.bin', DATA);
    await contract(t, 'file', () => openFileSource(fs, '/data.bin'));
  });

  it('fileHandleSource refills short preads and respects handle ownership', async (t) => {
    let closed = 0;
    const handle: PositionalReader = {
      // Return at most 3 bytes per call, like a pipe-backed or chunked handle.
      pread: async (position, length) => DATA.subarray(position, position + Math.min(3, length)),
      size: async () => 256n,
      close: async () => {
        closed++;
      },
    };
    const source = fileHandleSource(handle);
    t.deepEqual([...(await source.read(0, 8))], [0, 1, 2, 3, 4, 5, 6, 7], 'filled across preads');
    await source.close();
    t.equal(closed, 1, 'owned handle closed');
    await fileHandleSource(handle, { closeHandle: false }).close();
    t.equal(closed, 1, 'borrowed handle left open');
  });

  it('fileHandleSource reports a handle that ends early as a short read', async (t) => {
    const handle: PositionalReader = {
      pread: async (position, length) => DATA.subarray(position, Math.min(position + length, 10)),
      size: async () => 256,
    };
    await t.rejects(() => fileHandleSource(handle).read(0, 20), /short read/);
  });

  it('httpSource satisfies the contract with Range requests', async (t) => {
    await contract(t, 'http', async () => httpSource('https://x.test/o', rangeFetch(DATA)));
    const { fetch, requests } = rangeFetch(DATA);
    const source = httpSource('https://x.test/o', {
      fetch,
      headers: { authorization: 'Bearer t' },
    });
    await source.read(16, 16);
    await source.read(0, 4);
    t.deepEqual(
      requests.map((r) => [r.method, r.range]),
      [
        ['HEAD', null],
        ['GET', 'bytes=16-31'],
        ['GET', 'bytes=0-3'],
      ],
      'one HEAD, then exact inclusive ranges',
    );
    t.ok(
      requests.every((r) => r.auth === 'Bearer t'),
      'headers forwarded',
    );
  });

  it('httpSource probes the size with a one-byte range when HEAD is unusable', async (t) => {
    for (const head of ['no-length', 'fail'] as const) {
      const { fetch, requests } = rangeFetch(DATA, { head });
      t.equal(await httpSource('https://x.test/o', { fetch }).size(), 256, head);
      t.deepEqual(requests.at(-1), { method: 'GET', range: 'bytes=0-0', auth: null });
    }
    const empty = rangeFetch(new Uint8Array(0), { head: 'fail' });
    t.equal(await httpSource('https://x.test/o', { fetch: empty.fetch }).size(), 0, '416 probe');
  });

  it('httpSource falls back to one full download when the server ignores Range', async (t) => {
    const { fetch, requests } = rangeFetch(DATA, { honourRange: false });
    const source = httpSource('https://x.test/o', { fetch, size: 256 });
    t.deepEqual([...(await source.read(4, 2))], [4, 5]);
    t.deepEqual([...(await source.read(200, 2))], [200, 201]);
    t.equal(requests.length, 1, 'later reads are served from the buffered body');
  });

  it('httpSource rejects mismatched ranges and failing statuses', async (t) => {
    const wrong = async () =>
      new Response(new Uint8Array(4), {
        status: 206,
        headers: { 'content-range': 'bytes 0-3/256' },
      });
    await t.rejects(
      () => httpSource('https://x.test/o', { fetch: wrong, size: 256 }).read(8, 4),
      /Content-Range bytes 0-3\/256/,
    );
    const missing = async () => new Response('nope', { status: 404, statusText: 'Not Found' });
    await t.rejects(
      () => httpSource('https://x.test/o', { fetch: missing, size: 256 }).read(0, 4),
      /404 Not Found/,
    );
    t.throws(() => httpSource('https://x.test/o', { size: -1 }), RangeError);
  });

  it('isRandomAccessSource recognizes sources structurally', (t) => {
    t.ok(isRandomAccessSource(bytesSource(DATA)));
    t.notOk(isRandomAccessSource(DATA));
    t.notOk(isRandomAccessSource({ read() {}, size() {} }), 'close() is required');
  });
});

describe('readRanges and trackReads', () => {
  it('coalesces nearby spans and returns results in request order', async (t) => {
    const source = trackReads(bytesSource(DATA));
    const parts = await readRanges(
      source,
      [
        { offset: 100, length: 2 },
        { offset: 0, length: 2 },
        { offset: 4, length: 2 },
        { offset: 1, length: 4 },
        { offset: 300, length: 2 },
        { offset: 7, length: 0 },
      ],
      { maxGap: 8 },
    );
    t.deepEqual(
      parts.map((p) => [...p]),
      [[100, 101], [0, 1], [4, 5], [1, 2, 3, 4], [], []],
    );
    t.deepEqual(source.stats, { reads: 3, bytes: 8 }, '0..6 merged; 100 and 300 separate');
  });

  it('honors maxGap and maxReadLength', async (t) => {
    const source = trackReads(bytesSource(DATA));
    await readRanges(
      source,
      [
        { offset: 0, length: 4 },
        { offset: 5, length: 4 },
      ],
      { maxGap: 0 },
    );
    t.equal(source.stats.reads, 2, 'gap of one byte is not merged with maxGap 0');
    source.stats.reads = 0;
    await readRanges(
      source,
      [
        { offset: 0, length: 4 },
        { offset: 4, length: 4 },
        { offset: 8, length: 4 },
      ],
      { maxReadLength: 8 },
    );
    t.equal(source.stats.reads, 2, 'merged reads stay within maxReadLength');
    await t.rejects(() => readRanges(source, [{ offset: -1, length: 1 }]), RangeError);
  });
});
