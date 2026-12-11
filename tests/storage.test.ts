import { describe, it } from 'fino:test/test';
import { SourceChangedError } from 'fino:bytes/random-access';
import { S3Client, S3Error, S3FileSystem, presignS3Url, signS3Request } from 'fino:storage';
import { RecordBatch } from 'fino:data/arrow';
import { ParquetFile, writeParquet } from 'fino:data/parquet';

const credentials = {
  accessKeyId: 'AKIDEXAMPLE',
  secretAccessKey: 'wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY',
};

// S3Client takes `typeof fetch`, but it always passes a single Request.
const fakeFetch = (handler: (req: Request) => Promise<Response>): typeof fetch =>
  ((input: RequestInfo | URL) => handler(input as Request)) as typeof fetch;

const body = (bytes: Uint8Array): ArrayBuffer => bytes.slice().buffer as ArrayBuffer;

interface RangeServer {
  fs: S3FileSystem;
  requests: Request[];
}

// Fake object store that honours inclusive single byte ranges like S3, or
// ignores Range entirely when `honourRange` is false.
function rangeServer(object: Uint8Array, honourRange = true): RangeServer {
  const requests: Request[] = [];
  const fs = new S3FileSystem(
    new S3Client({
      endpoint: 'https://s3.example.test',
      region: 'us-test-1',
      bucket: 'bucket',
      credentials,
      fetch: fakeFetch(async (req) => {
        requests.push(req);
        if (req.method === 'HEAD')
          return new Response(null, { headers: { 'content-length': String(object.byteLength) } });
        const range = req.headers.get('range');
        if (!honourRange || range === null) return new Response(body(object));
        const match = /^bytes=(\d+)-(\d*)$/.exec(range);
        if (match === null) return new Response('bad range', { status: 400 });
        const start = Number(match[1]);
        if (start >= object.byteLength)
          return new Response(null, {
            status: 416,
            headers: { 'content-range': `bytes */${object.byteLength}` },
          });
        const end = Math.min(
          match[2] === '' ? object.byteLength - 1 : Number(match[2]),
          object.byteLength - 1,
        );
        return new Response(body(object.subarray(start, end + 1)), {
          status: 206,
          headers: { 'content-range': `bytes ${start}-${end}/${object.byteLength}` },
        });
      }),
    }),
  );
  return { fs, requests };
}

const listing = (body: string): string =>
  `<?xml version="1.0" encoding="UTF-8"?>\n<ListBucketResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/">${body}</ListBucketResult>`;

describe('fino:storage', () => {
  it('does not expose internal base64urlEncode helper', async (t) => {
    const mod = await import('fino:storage');
    t.equal('base64urlEncode' in mod, false, 'base64urlEncode is not a public export');
  });

  it('snapshots accepted writes before the object upload is flushed', async (t) => {
    let uploaded: Uint8Array = new Uint8Array();
    const fs = new S3FileSystem(
      new S3Client({
        endpoint: 'https://s3.example.test',
        region: 'test',
        credentials,
        fetch: async (request: Request) => {
          uploaded = await request.bytes();
          return new Response('');
        },
      }),
    );
    const file = await fs.open('/data', 'w');
    try {
      const writer = file.writer();
      const slab = new Uint8Array([0, 1, 0]);
      const chunk = slab.subarray(1, 2);
      await writer.write(chunk);
      chunk[0] = 2;
      await writer.write(chunk);
      chunk[0] = 3;
      await writer.flush();
      t.deepEqual(uploaded, new Uint8Array([1, 2]));
      t.deepEqual(await file.pread(1, 5), new Uint8Array([2]), 'reads the flushed buffer');
    } finally {
      await file.close();
    }
  });
  it('signs S3 requests and presigned URLs with SigV4', async (t) => {
    const signed = await signS3Request(
      new Request('https://examplebucket.s3.amazonaws.com/test.txt'),
      {
        region: 'us-east-1',
        service: 's3',
        credentials,
        now: new Date('2013-05-24T00:00:00Z'),
        payloadHash: 'UNSIGNED-PAYLOAD',
      },
    );
    t.equal(signed.headers.get('x-amz-date'), '20130524T000000Z');
    t.ok(
      (signed.headers.get('authorization') ?? '').startsWith(
        'AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE/20130524/us-east-1/s3/aws4_request',
      ),
      'authorization header is SigV4',
    );

    const url = await presignS3Url('GET', 'https://examplebucket.s3.amazonaws.com/test.txt', {
      region: 'us-east-1',
      credentials,
      now: new Date('2013-05-24T00:00:00Z'),
      expiresIn: 60,
    });
    t.equal(url.searchParams.get('X-Amz-Algorithm'), 'AWS4-HMAC-SHA256');
    t.equal(url.searchParams.get('X-Amz-Expires'), '60');
    t.ok(url.searchParams.get('X-Amz-Signature')!.length > 0, 'signature is present');
  });

  it('maps S3 client methods to signed HTTP requests', async (t) => {
    const calls: Request[] = [];
    const client = new S3Client({
      endpoint: 'https://s3.example.test',
      region: 'us-test-1',
      bucket: 'bucket',
      credentials,
      fetch: async (req) => {
        calls.push(req);
        if (req.method === 'HEAD')
          return new Response(null, { headers: { 'content-length': '5', etag: '"e"' } });
        return new Response('hello');
      },
      clock: () => new Date('2020-01-02T03:04:05Z'),
    });
    const head = await client.headObject('a.txt');
    t.equal(head.size, 5);
    const got = await client.getObject('a.txt');
    t.equal(await got.text(), 'hello');
    t.equal(calls[0]!.method, 'HEAD');
    t.equal(calls[1]!.method, 'GET');
    t.equal(calls[1]!.url, 'https://bucket.s3.example.test/a.txt');
    t.ok(calls[1]!.headers.has('authorization'), 'request is signed');
  });

  it('provides an async object-backed FileSystem', async (t) => {
    const objects = new Map<string, Uint8Array>();
    const fs = new S3FileSystem(
      new S3Client({
        endpoint: 'https://s3.example.test',
        region: 'us-test-1',
        bucket: 'bucket',
        credentials,
        fetch: async (req) => {
          const key = new URL(req.url).pathname.slice(1);
          if (req.method === 'PUT') {
            objects.set(key, await req.bytes());
            return new Response('');
          }
          if (req.method === 'GET') return new Response(objects.get(key) ?? new Uint8Array());
          if (req.method === 'HEAD')
            return new Response(null, {
              status: objects.has(key) ? 200 : 404,
              headers: { 'content-length': String(objects.get(key)?.byteLength ?? 0) },
            });
          if (req.method === 'DELETE') {
            objects.delete(key);
            return new Response('');
          }
          return new Response('<ListBucketResult></ListBucketResult>');
        },
      }),
    );
    await fs.writeFile('/note.txt', new TextEncoder().encode('hello'));
    t.equal(new TextDecoder().decode(await fs.readFile('/note.txt')), 'hello');
    t.equal((await fs.stat('/note.txt')).size, 5);
    await fs.unlink('/note.txt');
    await t.rejects(() => fs.stat('/note.txt'), /S3/);
  });

  it('reads positional ranges with a signed Range header', async (t) => {
    const object = new TextEncoder().encode('0123456789');
    const { fs, requests } = rangeServer(object);
    const file = await fs.open('/data.bin');
    try {
      t.equal(new TextDecoder().decode(await file.pread(2, 3)), '234');
      t.equal(requests.length, 1);
      const req = requests[0]!;
      t.equal(req.method, 'GET');
      t.equal(req.headers.get('range'), 'bytes=2-4');
      t.match(req.headers.get('authorization') ?? '', /SignedHeaders=[^,]*\brange\b/);
      t.equal(new TextDecoder().decode(await file.pread(8n, 5)), '89', 'short read at EOF');
      t.equal(requests[1]!.headers.get('range'), 'bytes=8-12');
      t.deepEqual(await file.pread(10, 4), new Uint8Array(), 'read at EOF is empty');
      t.deepEqual(await file.pread(25, 4), new Uint8Array(), 'read past EOF is empty');
      t.deepEqual(await file.pread(3, 0), new Uint8Array(), 'zero-length read');
      t.equal(requests.length, 4, 'zero-length read sends no request');
    } finally {
      await file.close();
    }
  });

  it('openSource reads Parquet columns with ranged GETs', async (t) => {
    const rows = 20_000;
    const batch = RecordBatch.from({
      id: Array.from({ length: rows }, (_, i) => i),
      label: Array.from({ length: rows }, (_, i) => `label-${i}-${'x'.repeat(200)}`),
    });
    const object = writeParquet(batch);
    const { fs, requests } = rangeServer(object);
    const client = fs.client;
    await using file = await ParquetFile.open(await client.openSource('/data.parquet'));
    const table = await file.read({ columns: ['id'] });
    t.deepEqual(table.getChild('id')!.toArray(), batch.getChild('id')!.toArray());
    t.equal(requests[0]!.method, 'HEAD', 'size comes from one HEAD');
    const gets = requests.slice(1);
    t.ok(gets.length > 0 && gets.every((req) => req.method === 'GET' && req.headers.has('range')));
    const fetched = gets.reduce((sum, req) => {
      const [, start, end] = /bytes=(\d+)-(\d+)/.exec(req.headers.get('range')!)!;
      return sum + Math.min(Number(end), object.byteLength - 1) - Number(start) + 1;
    }, 0);
    t.ok(fetched < object.byteLength / 2, `fetched ${fetched} of ${object.byteLength} bytes`);
  });

  it('openSource pins the object ETag and forwards abort signals', async (t) => {
    let object = new TextEncoder().encode('0123456789');
    let etag = '"one"';
    const requests: Request[] = [];
    let hang = false;
    const client = new S3Client({
      endpoint: 'https://s3.example.test',
      region: 'us-test-1',
      bucket: 'bucket',
      credentials,
      fetch: fakeFetch(async (req) => {
        requests.push(req);
        if (req.method === 'HEAD')
          return new Response(null, {
            headers: { 'content-length': String(object.byteLength), etag },
          });
        if (hang)
          return await new Promise<Response>((_, reject) =>
            req.signal.addEventListener('abort', () => reject(req.signal.reason)),
          );
        if (req.headers.get('if-match') !== etag) return new Response(null, { status: 412 });
        const [, start, end] = /^bytes=(\d+)-(\d+)$/.exec(req.headers.get('range')!)!;
        return new Response(body(object.subarray(Number(start), Number(end) + 1)), {
          status: 206,
          headers: { 'content-range': `bytes ${start}-${end}/${object.byteLength}`, etag },
        });
      }),
    });
    const source = await client.openSource('data.bin');
    t.equal(new TextDecoder().decode(await source.read(2, 3)), '234');
    t.equal(requests[1]!.headers.get('if-match'), '"one"');
    t.ok(requests[1]!.headers.has('authorization'), 'ranged GETs are signed');
    object = new TextEncoder().encode('abcdefghij');
    etag = '"two"';
    await t.rejects(() => source.read(0, 2), SourceChangedError);
    const controller = new AbortController();
    controller.abort(new Error('stop'));
    await t.rejects(() => source.read(0, 2, { signal: controller.signal }), /stop/);
    hang = true;
    const live = new AbortController();
    const pending = (await client.openSource('data.bin')).read(0, 1, { signal: live.signal });
    while (requests.at(-1)!.method !== 'GET')
      await new Promise((resolve) => setTimeout(resolve, 1));
    live.abort(new Error('cancel ranged GET'));
    await t.rejects(() => pending, /cancel ranged GET/);
    t.equal(requests.at(-1)!.signal.aborted, true, 'the signed request saw the abort');
  });

  it('slices the full body when a server ignores Range', async (t) => {
    const object = new TextEncoder().encode('0123456789');
    const { fs, requests } = rangeServer(object, false);
    const file = await fs.open('/data.bin');
    try {
      t.equal(new TextDecoder().decode(await file.pread(2, 3)), '234');
      t.equal(new TextDecoder().decode(await file.pread(8, 5)), '89');
      t.deepEqual(await file.pread(20, 5), new Uint8Array());
      t.equal(requests[0]!.headers.get('range'), 'bytes=2-4');
    } finally {
      await file.close();
    }
  });

  it('propagates non-range failures from positional reads', async (t) => {
    const fs = new S3FileSystem(
      new S3Client({
        endpoint: 'https://s3.example.test',
        region: 'us-test-1',
        credentials,
        fetch: fakeFetch(async () => new Response(null, { status: 403 })),
      }),
    );
    const file = await fs.open('/data.bin');
    try {
      await t.rejects(
        () => file.pread(0, 4),
        (err: unknown) => err instanceof S3Error && err.status === 403,
      );
    } finally {
      await file.close();
    }
  });

  it('sends open-ended and explicit ranges from getObject', async (t) => {
    const calls: Request[] = [];
    const client = new S3Client({
      endpoint: 'https://s3.example.test',
      region: 'us-test-1',
      credentials,
      fetch: fakeFetch(async (req) => {
        calls.push(req);
        return new Response('x', { status: 206 });
      }),
    });
    t.equal((await client.getObject('k', { range: { start: 5 } })).status, 206);
    await client.getObject('k', { range: { start: 1n, end: 9n } });
    await client.getObject('k');
    t.equal(calls[0]!.headers.get('range'), 'bytes=5-');
    t.equal(calls[1]!.headers.get('range'), 'bytes=1-9');
    t.equal(calls[2]!.headers.get('range'), null);
  });

  it('decodes XML entities in listed keys and continuation tokens', async (t) => {
    const queries: URLSearchParams[] = [];
    const pages = [
      listing(
        '<Name>bucket</Name><IsTruncated>true</IsTruncated>' +
          '<Contents><Key>a&amp;b &lt;c&gt; &quot;d&quot; &apos;e&apos;</Key>' +
          '<LastModified>2020-01-02T03:04:05.000Z</LastModified>' +
          '<ETag>&quot;etag1&quot;</ETag><Size>12</Size></Contents>' +
          '<Contents><Key><![CDATA[raw<&>]]></Key><Size>0</Size></Contents>' +
          '<NextContinuationToken>tok&amp;en/+=</NextContinuationToken>',
      ),
      listing(
        '<IsTruncated>false</IsTruncated><Contents><Key>z&#x2603;</Key><Size>3</Size></Contents>',
      ),
    ];
    const client = new S3Client({
      endpoint: 'https://s3.example.test',
      region: 'us-test-1',
      bucket: 'bucket',
      credentials,
      fetch: fakeFetch(async (req) => {
        queries.push(new URL(req.url).searchParams);
        return new Response(pages[queries.length - 1]);
      }),
    });
    const first = await client.listObjectsV2({ prefix: 'a&', maxKeys: 2 });
    t.deepEqual(first, {
      objects: [
        {
          key: 'a&b <c> "d" \'e\'',
          size: 12,
          etag: 'etag1',
          lastModified: '2020-01-02T03:04:05.000Z',
        },
        { key: 'raw<&>', size: 0, etag: undefined, lastModified: undefined },
      ],
      isTruncated: true,
      nextContinuationToken: 'tok&en/+=',
    });
    const second = await client.listObjectsV2({
      continuationToken: first.nextContinuationToken ?? '',
    });
    t.equal(queries[0]!.get('prefix'), 'a&');
    t.equal(queries[0]!.get('max-keys'), '2');
    t.equal(queries[1]!.get('continuation-token'), 'tok&en/+=');
    t.deepEqual(
      second.objects.map((o) => o.key),
      ['z\u2603'],
    );
    t.equal(second.isTruncated, false);
    t.equal(second.nextContinuationToken, undefined);
  });

  it('decodes multipart upload ids and rejects malformed listings', async (t) => {
    const client = new S3Client({
      endpoint: 'https://s3.example.test',
      region: 'us-test-1',
      credentials,
      fetch: fakeFetch(
        async (req) =>
          new Response(
            new URL(req.url).searchParams.has('uploads')
              ? '<InitiateMultipartUploadResult><UploadId>up&amp;1</UploadId></InitiateMultipartUploadResult>'
              : '<ListBucketResult><Contents>',
          ),
      ),
    });
    t.equal((await client.createMultipartUpload('k')).uploadId, 'up&1');
    await t.rejects(() => client.listObjectsV2());
  });

  it('produces deterministic SigV4 signatures with session tokens and matching file/fs Stat metadata', async (t) => {
    const sessionCreds = { ...credentials, sessionToken: 'sess-token-123' };
    const now = new Date('2013-05-24T00:00:00Z');
    const signedA = await signS3Request(
      new Request('https://examplebucket.s3.amazonaws.com/test.txt?b=2&a=1'),
      { region: 'us-east-1', credentials: sessionCreds, now, payloadHash: 'UNSIGNED-PAYLOAD' },
    );
    const signedB = await signS3Request(
      new Request('https://examplebucket.s3.amazonaws.com/test.txt?a=1&b=2'),
      { region: 'us-east-1', credentials: sessionCreds, now, payloadHash: 'UNSIGNED-PAYLOAD' },
    );
    t.equal(signedA.headers.get('x-amz-security-token'), 'sess-token-123');
    t.equal(
      signedA.headers.get('authorization'),
      signedB.headers.get('authorization'),
      'query order is canonicalized identically in signS3Request',
    );
    t.match(
      signedA.headers.get('authorization') ?? '',
      /SignedHeaders=host;x-amz-content-sha256;x-amz-date;x-amz-security-token, Signature=[0-9a-f]{64}$/,
    );

    const urlA = await presignS3Url(
      'GET',
      'https://examplebucket.s3.amazonaws.com/test.txt?b=2&a=1',
      { region: 'us-east-1', credentials: sessionCreds, now, expiresIn: 300 },
    );
    const urlB = await presignS3Url(
      'GET',
      'https://examplebucket.s3.amazonaws.com/test.txt?a=1&b=2',
      { region: 'us-east-1', credentials: sessionCreds, now, expiresIn: 300 },
    );
    t.equal(urlA.searchParams.get('X-Amz-Security-Token'), 'sess-token-123');
    t.equal(urlA.searchParams.get('X-Amz-SignedHeaders'), 'host');
    t.equal(
      urlA.searchParams.get('X-Amz-Signature'),
      urlB.searchParams.get('X-Amz-Signature'),
      'query order is canonicalized identically in presignS3Url',
    );
    t.match(urlA.searchParams.get('X-Amz-Signature') ?? '', /^[0-9a-f]{64}$/);

    const { fs } = rangeServer(new TextEncoder().encode('hello world'));
    const fsStat = await fs.stat('/file.txt');
    const handle = await fs.open('/file.txt', 'r');
    try {
      const fileStat = await handle.stat();
      t.equal(fsStat.isFile(), true);
      t.equal(fileStat.isFile(), true);
      t.equal(fsStat.size, 11);
      t.equal(fileStat.size, 11);
      t.equal(fsStat.mode, fileStat.mode);
      t.equal(fsStat.blksize, fileStat.blksize);
      t.equal(fsStat.blocks, fileStat.blocks);
      t.equal(fsStat.nlink, fileStat.nlink);
      t.equal(await handle.size(), 11n);
    } finally {
      await handle.close();
    }
  });

  it('S3File.writer().close() flushes dirty chunks directly and avoids redundant uploads', async (t) => {
    const uploads: Uint8Array[] = [];
    const client = new S3Client({
      endpoint: 'https://s3.example.test',
      region: 'us-test-1',
      credentials,
      fetch: fakeFetch(async (req) => {
        if (req.method === 'PUT') {
          uploads.push(await req.bytes());
          return new Response(null, { status: 200 });
        }
        return new Response(null, { status: 404 });
      }),
    });
    const fs = new S3FileSystem(client);

    // Write via subarray view and call only close() (no explicit flush()).
    const file = await fs.open('/written.txt', 'w');
    const backing = new TextEncoder().encode('PREFIX-world-SUFFIX');
    const view = backing.subarray(7, 12); // "world"
    const writer = file.writer();
    writer.write('hello ');
    writer.write(view);
    await writer.close();
    await writer.close(); // second close is a no-op
    t.equal(uploads.length, 1, 'close() flushed dirty writer exactly once');
    t.equal(
      new TextDecoder().decode(uploads[0]),
      'hello world',
      'uploaded exact written bytes without surrounding ArrayBuffer data',
    );
    await file.close();

    // Explicit flush() followed by close() uploads only once.
    const file2 = await fs.open('/flushed.txt', 'w');
    const writer2 = file2.writer();
    writer2.write('once');
    await writer2.flush();
    await writer2.close();
    t.equal(uploads.length, 2, 'close() after flush() does not re-upload');
    t.equal(new TextDecoder().decode(uploads[1]), 'once');
    await file2.close();
  });

  it('multipartUpload preserves the original upload error when abortMultipartUpload also fails', async (t) => {
    let abortAttempted = false;
    const client = new S3Client({
      endpoint: 'https://s3.example.test',
      region: 'us-test-1',
      credentials,
      fetch: fakeFetch(async (req) => {
        const url = new URL(req.url);
        if (req.method === 'POST' && url.searchParams.has('uploads')) {
          return new Response(
            '<InitiateMultipartUploadResult><UploadId>up-1</UploadId></InitiateMultipartUploadResult>',
          );
        }
        if (req.method === 'PUT') {
          return new Response(null, { status: 500 });
        }
        if (req.method === 'DELETE' && url.searchParams.has('uploadId')) {
          abortAttempted = true;
          return new Response(null, { status: 503 });
        }
        return new Response(null, { status: 404 });
      }),
    });

    const err = await client.multipartUpload('broken.bin', ['chunk-1']).catch((e: unknown) => e);
    t.equal(abortAttempted, true, 'attempted to abort failed multipart upload');
    t.ok(err instanceof S3Error, 'throws S3Error');
    t.equal(
      (err as S3Error).status,
      500,
      'original uploadPart 500 error is preserved rather than masked by abort 503',
    );
  });
});
