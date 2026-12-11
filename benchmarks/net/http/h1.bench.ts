/**
 * Benchmarks for HTTP/1.1 wire parsing, serialization, and loopback drivers.
 *
 * Run with: ./target/release/fino bench benchmarks/net/http/h1.bench.ts
 */
import { H1ClientDriver, H1ServerDriver } from '../../../js/net/http/h1.ts';
import {
  Arena,
  _buildResponseHead,
  connectionParser,
  parseRequest,
  parseResponse,
  serializeRequest,
  serializeResponse,
} from '../../../js/internal/net/http/h1-wire.ts';
import { Request, Response } from 'internal:net/http/wire';
import { serveHttp } from 'fino:net/http/server';
import { HttpClient } from 'fino:net/http/client';
import { bench } from 'fino:bench';

const encoder = new TextEncoder();

const RAW_GET_REQUEST = encoder.encode(
  'GET /api/v1/users/42?fields=name,email HTTP/1.1\r\n' +
    'Host: example.test\r\n' +
    'User-Agent: fino-bench/1.0\r\n' +
    'Accept: application/json\r\n' +
    'Accept-Encoding: gzip, br\r\n' +
    'Connection: keep-alive\r\n' +
    'X-Request-Id: req-0123456789abcdef\r\n' +
    '\r\n',
);

const PIPELINED_4X_GET = (() => {
  const out = new Uint8Array(RAW_GET_REQUEST.byteLength * 4);
  for (let i = 0; i < 4; i++) out.set(RAW_GET_REQUEST, i * RAW_GET_REQUEST.byteLength);
  return out;
})();

const RAW_JSON_RESPONSE = encoder.encode(
  'HTTP/1.1 200 OK\r\n' +
    'Content-Type: application/json\r\n' +
    'Content-Length: 42\r\n' +
    'Cache-Control: no-cache\r\n' +
    'X-Powered-By: fino\r\n' +
    '\r\n' +
    '{"id":42,"name":"ada","role":"admin","v":1}',
);

const SMALL_JSON_BODY = '{"ok":true,"id":42,"service":"fino"}';
const BODY_1K = 'x'.repeat(1024);
const BODY_64K = 'y'.repeat(65536);

function singleChunkSource(bytes: Uint8Array): AsyncIterable<Uint8Array> {
  return {
    async *[Symbol.asyncIterator]() {
      yield bytes;
    },
  };
}

bench('net/http h1 wire codec', (b) => {
  const sampleRes = new Response(SMALL_JSON_BODY, {
    status: 200,
    headers: {
      'content-type': 'application/json',
      'cache-control': 'no-cache',
      'x-request-id': 'req-1234',
    },
  });
  const sampleReq = new Request('http://example.test/api/v1/items', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: 'Bearer bench-token',
    },
    body: SMALL_JSON_BODY,
  });
  const arena = new Arena(65536);

  b.measure('H1 drivers construct', () => {
    new H1ServerDriver();
    new H1ClientDriver();
  });

  b.measure('_buildResponseHead (200 JSON)', () => _buildResponseHead(sampleRes));

  b.measure('parseRequest (GET 6 headers)', async () => {
    await parseRequest(singleChunkSource(RAW_GET_REQUEST));
  });

  b.measure('parseResponse (200 JSON)', async () => {
    await parseResponse(singleChunkSource(RAW_JSON_RESPONSE));
  });

  b.measure('connectionParser (4 pipelined GETs)', async () => {
    const parser = connectionParser(singleChunkSource(PIPELINED_4X_GET));
    let count = 0;
    await parser.parseNext();
    count++;
    while (parser.parseBufferedNext() !== null) count++;
    if (count !== 4) throw new Error(`expected 4 pipelined requests, got ${count}`);
  });

  b.measure('serializeResponse (200 JSON + Arena)', async () => {
    arena.reset();
    let total = 0;
    for await (const chunk of serializeResponse(sampleRes, arena)) {
      total += chunk.byteLength;
    }
    return total;
  });

  b.measure('serializeRequest (POST JSON + Arena)', async () => {
    arena.reset();
    let total = 0;
    for await (const chunk of serializeRequest(sampleReq, arena)) {
      total += chunk.byteLength;
    }
    return total;
  });
});

bench('net/http h1 loopback keep-alive', (b) => {
  b.measure('GET small JSON (keep-alive)', {
    async setup() {
      const server = serveHttp(
        { port: 0, hostname: '127.0.0.1' },
        () =>
          new Response(SMALL_JSON_BODY, {
            headers: { 'content-type': 'application/json' },
          }),
      );
      await server.ready;
      const client = new HttpClient({ baseUrl: `http://127.0.0.1:${server.port}` });
      // Warm connection pool once outside timed iterations.
      const warm = await client.request('/warm');
      await warm.text();
      return { server, client };
    },
    async fn({ client }) {
      const res = await client.request('/json');
      const text = await res.text();
      if (text.length === 0) throw new Error('empty H1 response');
    },
    async teardown({ server, client }) {
      await client.close();
      await server.close();
    },
  });

  b.measure('POST 1KiB echo (keep-alive)', {
    async setup() {
      const server = serveHttp({ port: 0, hostname: '127.0.0.1' }, async (req) => {
        const text = await req.text();
        return new Response(text);
      });
      await server.ready;
      const client = new HttpClient({ baseUrl: `http://127.0.0.1:${server.port}` });
      const warm = await client.request('/echo', { method: 'POST', body: 'ok' });
      await warm.text();
      return { server, client };
    },
    async fn({ client }) {
      const res = await client.request('/echo', { method: 'POST', body: BODY_1K });
      const text = await res.text();
      if (text.length !== BODY_1K.length) throw new Error('short POST 1KiB echo');
    },
    async teardown({ server, client }) {
      await client.close();
      await server.close();
    },
  });

  b.measure('GET 64KiB body (keep-alive)', {
    async setup() {
      const payload = encoder.encode(BODY_64K);
      const server = serveHttp({ port: 0, hostname: '127.0.0.1' }, () => new Response(payload));
      await server.ready;
      const client = new HttpClient({ baseUrl: `http://127.0.0.1:${server.port}` });
      const warm = await client.request('/blob');
      await warm.arrayBuffer();
      return { server, client };
    },
    async fn({ client }) {
      const res = await client.request('/blob');
      const buf = await res.arrayBuffer();
      if (buf.byteLength !== 65536) throw new Error('short 64KiB response');
    },
    async teardown({ server, client }) {
      await client.close();
      await server.close();
    },
  });
});
