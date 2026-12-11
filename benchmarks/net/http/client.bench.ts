/**
 * Benchmarks for fino:net/http/client (`HttpClient` and global `fetch`).
 *
 * Covers pooled keep-alive requests, transparent gzip decompression, redirect
 * hops, and client construction.
 *
 * Run with: ./target/release/fino bench benchmarks/net/http/client.bench.ts
 */
import { HttpClient } from 'fino:net/http/client';
import { Response } from 'internal:net/http/wire';
import { serveHttp } from 'fino:net/http/server';
import { compress } from 'fino:compress';
import { bench } from 'fino:bench';

const encoder = new TextEncoder();
const JSON_BODY = JSON.stringify({
  ok: true,
  items: Array.from({ length: 32 }, (_, i) => ({ id: i, name: `item-${i}` })),
});
const GZIP_16K = compress(encoder.encode('compressed-response-line-0123456789\n'.repeat(450)), {
  format: 'gzip',
});

bench('net/http client construction', (b) => {
  b.measure('construct default HttpClient', () => new HttpClient());
  b.measure(
    'construct configured HttpClient',
    () =>
      new HttpClient({
        baseUrl: 'https://example.test/api/',
        headers: { authorization: 'Bearer token', accept: 'application/json' },
      }),
  );
});

bench('net/http client loopback', (b) => {
  b.measure('HttpClient.request() pooled JSON keep-alive', {
    async setup() {
      const server = serveHttp(
        { port: 0, hostname: '127.0.0.1' },
        () => new Response(JSON_BODY, { headers: { 'content-type': 'application/json' } }),
      );
      await server.ready;
      const client = new HttpClient({ baseUrl: `http://127.0.0.1:${server.port}` });
      await (await client.request('/warm')).json();
      return { server, client };
    },
    async fn({ client }) {
      const res = await client.request('/data');
      await res.json();
    },
    async teardown({ server, client }) {
      await client.close();
      await server.close();
    },
  });

  b.measure('global fetch() pooled keep-alive', {
    async setup() {
      const server = serveHttp(
        { port: 0, hostname: '127.0.0.1' },
        () => new Response(JSON_BODY, { headers: { 'content-type': 'application/json' } }),
      );
      await server.ready;
      const url = `http://127.0.0.1:${server.port}/data`;
      await (await fetch(url)).text();
      return { server, url };
    },
    async fn({ url }) {
      const res = await fetch(url);
      await res.text();
    },
    async teardown({ server }) {
      await server.close();
    },
  });

  b.measure('HttpClient transparent gzip 16KiB decompression', {
    async setup() {
      const server = serveHttp(
        { port: 0, hostname: '127.0.0.1' },
        () =>
          new Response(GZIP_16K, {
            headers: {
              'content-type': 'text/plain',
              'content-encoding': 'gzip',
            },
          }),
      );
      await server.ready;
      const client = new HttpClient({ baseUrl: `http://127.0.0.1:${server.port}` });
      await (await client.request('/gz')).text();
      return { server, client };
    },
    async fn({ client }) {
      const res = await client.request('/gz');
      const text = await res.text();
      if (text.length === 0) throw new Error('empty decompressed body');
    },
    async teardown({ server, client }) {
      await client.close();
      await server.close();
    },
  });

  b.measure('HttpClient 1-hop 302 redirect', {
    async setup() {
      const server = serveHttp({ port: 0, hostname: '127.0.0.1' }, (req) => {
        const path = new URL(req.url).pathname;
        if (path === '/start') {
          return new Response(null, { status: 302, headers: { location: '/final' } });
        }
        return new Response('done');
      });
      await server.ready;
      const client = new HttpClient({ baseUrl: `http://127.0.0.1:${server.port}` });
      await (await client.request('/start')).text();
      return { server, client };
    },
    async fn({ client }) {
      const res = await client.request('/start');
      const text = await res.text();
      if (text !== 'done') throw new Error(`unexpected redirect body: ${text}`);
    },
    async teardown({ server, client }) {
      await client.close();
      await server.close();
    },
  });
});
