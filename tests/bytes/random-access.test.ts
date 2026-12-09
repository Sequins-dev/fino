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
  SourceChangedError,
  type PositionalReader,
  type RandomAccessSource,
} from 'fino:bytes/random-access';

const DATA = Uint8Array.from({ length: 256 }, (_, i) => i);
type HttpFetch = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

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

  it('httpSource pins the object version and detects changes', async (t) => {
    // A mutable object: each request sees the current version.
    let object = DATA;
    let etag = '"v1"';
    const seen: Array<Record<string, string | null>> = [];
    let honourPreconditions = true;
    const server = async (input: string | URL | Request, init?: RequestInit) => {
      const request = new Request(input, init);
      seen.push({
        method: request.method,
        ifMatch: request.headers.get('if-match'),
        ifUnmodified: request.headers.get('if-unmodified-since'),
      });
      const headers: Record<string, string> = { etag };
      if (request.method === 'HEAD')
        return new Response(null, {
          headers: { ...headers, 'content-length': String(object.byteLength) },
        });
      const ifMatch = request.headers.get('if-match');
      if (honourPreconditions && ifMatch !== null && ifMatch !== etag)
        return new Response(null, { status: 412, statusText: 'Precondition Failed' });
      const [, start, end] = /^bytes=(\d+)-(\d+)$/.exec(request.headers.get('range')!)!;
      const last = Math.min(Number(end), object.byteLength - 1);
      return new Response(object.slice(Number(start), last + 1), {
        status: 206,
        headers: { ...headers, 'content-range': `bytes ${start}-${last}/${object.byteLength}` },
      });
    };
    const source = httpSource('https://x.test/o', { fetch: server });
    t.deepEqual([...(await source.read(0, 2))], [0, 1]);
    t.equal(seen[1]!.ifMatch, '"v1"', 'ranged GETs carry If-Match with the strong ETag');
    etag = '"v2"';
    await t.rejects(() => source.read(4, 2), SourceChangedError, '412 means the object changed');
    honourPreconditions = false;
    await t.rejects(() => source.read(4, 2), /changed/, 'a different ETag in the reply');
    etag = '"v1"';
    object = Uint8Array.from({ length: 300 }, (_, i) => i % 256);
    await t.rejects(() => source.read(4, 2), /changed/, 'a different Content-Range total');

    // Weak ETags cannot be used with If-Match; Last-Modified pins the version.
    seen.length = 0;
    object = DATA;
    etag = 'W/"weak"';
    const lastModified = 'Wed, 09 Dec 2026 00:00:00 GMT';
    const weak = httpSource('https://x.test/o', {
      fetch: async (input, init) => {
        const response = await server(input, init);
        response.headers.set('last-modified', lastModified);
        return response;
      },
    });
    await weak.read(0, 1);
    t.deepEqual(seen[1], { method: 'GET', ifMatch: null, ifUnmodified: lastModified });
  });

  it('httpSource validates every Content-Range and body length', async (t) => {
    const reply = (contentRange: string, body: Uint8Array<ArrayBuffer>) => async () =>
      new Response(body, { status: 206, headers: { 'content-range': contentRange } });
    const read = (fetch: HttpFetch) =>
      httpSource('https://x.test/o', { fetch, size: 256 }).read(8, 4);
    await t.rejects(() => read(reply('bytes 8-9/256', DATA.slice(8, 10))), /Content-Range/);
    await t.rejects(() => read(reply('bytes 8-11/256', DATA.slice(8, 10))), /2 bytes/);
    await t.rejects(() => read(reply('bytes 8-11/*', DATA.slice(8, 12))), /Content-Range/);
  });

  it('httpSource does not trust a stale or encoded HEAD length', async (t) => {
    const { fetch } = rangeFetch(DATA);
    const stale = httpSource('https://x.test/o', {
      fetch: async (input, init) => {
        const request = new Request(input, init);
        if (request.method === 'HEAD')
          return new Response(null, { headers: { 'content-length': '100' } });
        return fetch(input, init);
      },
    });
    await t.rejects(() => stale.read(90, 20), SourceChangedError, 'no silent truncation at 100');
    const requests: string[] = [];
    const encoded = httpSource('https://x.test/o', {
      fetch: async (input, init) => {
        const request = new Request(input, init);
        requests.push(`${request.method} ${request.headers.get('range')}`);
        if (request.method === 'HEAD')
          return new Response(null, {
            headers: { 'content-length': '40', 'content-encoding': 'gzip' },
          });
        return fetch(input, init);
      },
    });
    t.equal(await encoded.size(), 256, 'a compressed Content-Length is not the object size');
    t.deepEqual(requests, ['HEAD null', 'GET bytes=0-0']);
  });

  it('httpSource downloads an ignored-Range body once for concurrent reads', async (t) => {
    const { fetch, requests } = rangeFetch(DATA, { honourRange: false });
    const source = httpSource('https://x.test/o', { fetch });
    const parts = await Promise.all([source.read(0, 2), source.read(100, 2), source.read(200, 2)]);
    t.deepEqual(
      parts.map((part) => [...part]),
      [
        [0, 1],
        [100, 101],
        [200, 201],
      ],
    );
    t.equal(requests.filter((r) => r.method === 'GET').length, 1, 'one full download');
    const short = httpSource('https://x.test/o', {
      fetch: async () => new Response(DATA.slice(0, 10)),
      size: 256,
    });
    await t.rejects(() => short.read(0, 4), SourceChangedError, 'full body of the wrong size');
  });

  it('httpSource does not pin the version of an error response', async (t) => {
    let failures = 1;
    const fetch = async (input: string | URL | Request, init?: RequestInit) => {
      const request = new Request(input, init);
      if (request.method === 'HEAD') return new Response(null, { status: 405 });
      if (failures-- > 0)
        return new Response('busy', {
          status: 503,
          statusText: 'Service Unavailable',
          headers: { etag: '"error-page"' },
        });
      return new Response(DATA.slice(0, 1), {
        status: 206,
        headers: { etag: '"v1"', 'content-range': 'bytes 0-0/256' },
      });
    };
    const source = httpSource('https://x.test/o', { fetch });
    await t.rejects(() => source.size(), /503/);
    t.equal(await source.size(), 256, 'the retry is not mistaken for a changed object');
  });

  it('httpSource shares an ignored-Range download until every reader gives up', async (t) => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const signals: AbortSignal[] = [];
    // Like fetch(), the body fails once the request signal aborts.
    const slowWhole = async (_input: string | URL | Request, init?: RequestInit) => {
      const signal = init!.signal!;
      signals.push(signal);
      const body = new ReadableStream<Uint8Array>({
        async pull(controller) {
          await Promise.race([
            gate,
            new Promise((_, reject) =>
              signal.addEventListener('abort', () => reject(signal.reason), { once: true }),
            ),
          ]);
          controller.enqueue(DATA.slice());
          controller.close();
        },
      });
      return new Response(body);
    };
    const source = httpSource('https://x.test/o', { fetch: slowWhole, size: 256 });
    const first = new AbortController();
    const reads = [source.read(0, 2, { signal: first.signal }), source.read(100, 2)];
    await new Promise((resolve) => setTimeout(resolve, 1));
    first.abort(new Error('first reader left'));
    await t.rejects(() => reads[0]!, /first reader left/);
    release();
    t.deepEqual([...(await reads[1]!)], [100, 101], 'the other reader still gets its bytes');
    t.equal(signals.length, 1, 'one download');
    t.equal(signals[0]!.aborted, false, 'one reader leaving did not abort the download');

    const lonely = httpSource('https://x.test/o', {
      fetch: async (_input, init) => {
        signals.push(init!.signal!);
        return new Response(new ReadableStream<Uint8Array>({ pull: () => new Promise(() => {}) }));
      },
      size: 256,
    });
    const only = new AbortController();
    const pending = lonely.read(0, 2, { signal: only.signal });
    await new Promise((resolve) => setTimeout(resolve, 1));
    only.abort(new Error('gone'));
    await t.rejects(() => pending, /gone/);
    t.equal(signals.at(-1)!.aborted, true, 'an abandoned download is aborted');
  });

  it('shares one size probe without sharing a caller signal', async (t) => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const probes: AbortSignal[] = [];
    const slowHead = async (input: string | URL | Request, init?: RequestInit) => {
      const request = new Request(input, init);
      probes.push(request.signal);
      await gate;
      return new Response(null, { headers: { 'content-length': '256' } });
    };
    const source = httpSource('https://x.test/o', { fetch: slowHead });
    const controller = new AbortController();
    const first = source.size({ signal: controller.signal });
    const second = source.size();
    controller.abort(new Error('first caller gave up'));
    await t.rejects(() => first, /first caller gave up/);
    release();
    t.equal(await second, 256, 'the other caller still gets the size');
    t.equal(probes.length, 1, 'one probe');
    t.equal(probes[0]!.aborted, false, 'the probe was not aborted by one caller');

    // When every waiter gives up, the probe itself is aborted and retried later.
    const lonely = httpSource('https://x.test/o', {
      fetch: async (input, init) => {
        const request = new Request(input, init);
        probes.push(request.signal);
        return await new Promise<Response>((_, reject) =>
          request.signal.addEventListener('abort', () => reject(request.signal.reason)),
        );
      },
    });
    const only = new AbortController();
    const pending = lonely.size({ signal: only.signal });
    only.abort(new Error('gone'));
    await t.rejects(() => pending, /gone/);
    t.equal(probes.at(-1)!.aborted, true, 'abandoned probe aborted');
  });

  it('fileHandleSource forwards the signal to pread and stops waiting on abort', async (t) => {
    const signals: Array<AbortSignal | undefined> = [];
    const handle: PositionalReader = {
      pread: (_position, _length, options) => {
        signals.push(options?.signal);
        return new Promise<Uint8Array>(() => {});
      },
      size: async () => 256,
    };
    const controller = new AbortController();
    const pending = fileHandleSource(handle).read(0, 4, { signal: controller.signal });
    for (let i = 0; i < 100 && signals.length === 0; i++)
      await new Promise((resolve) => setTimeout(resolve, 1));
    controller.abort(new Error('cancel pread'));
    await t.rejects(() => pending, /cancel pread/);
    t.equal(signals[0], controller.signal);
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
