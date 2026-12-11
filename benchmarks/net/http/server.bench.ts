/**
 * Benchmarks for fino:net/http/server (`serve` / `serveHttp`).
 *
 * Covers end-to-end loopback throughput across plain HTTP/1.1, TLS HTTP/1.1,
 * and TLS HTTP/2 (when available) for small JSON and 64KiB responses.
 *
 * Run with: ./target/release/fino bench benchmarks/net/http/server.bench.ts
 */
import { Response } from 'internal:net/http/wire';
import { serve, serveHttp } from 'fino:net/http/server';
import { HttpClient } from 'fino:net/http/client';
import { h2Available } from '../../../js/net/http/h2.ts';
import { bench } from 'fino:bench';

const tlsAvailable = Boolean(
  (globalThis as typeof globalThis & { tlsAvailable?: boolean }).tlsAvailable,
);
const CERT_PATH = new URL('../../../tests/net/fixtures/test.crt', import.meta.url).pathname;
const KEY_PATH = new URL('../../../tests/net/fixtures/test.key', import.meta.url).pathname;

const SMALL_JSON = '{"status":"ok","items":[1,2,3,4]}';
const BODY_64K = new Uint8Array(65536).fill(0x41);

bench('net/http server (HTTP/1.1 plain)', (b) => {
  b.measure('serveHttp() small JSON keep-alive', {
    async setup() {
      const server = serveHttp(
        { port: 0, hostname: '127.0.0.1' },
        () =>
          new Response(SMALL_JSON, {
            headers: { 'content-type': 'application/json' },
          }),
      );
      await server.ready;
      const client = new HttpClient({ baseUrl: `http://127.0.0.1:${server.port}` });
      await (await client.request('/warm')).text();
      return { server, client };
    },
    async fn({ client }) {
      const res = await client.request('/api/status');
      await res.text();
    },
    async teardown({ server, client }) {
      await client.close();
      await server.close();
    },
  });

  b.measure('serve() accept-API small JSON keep-alive', {
    async setup() {
      const server = serve({ port: 0, hostname: '127.0.0.1' }, async (incoming) => {
        if (incoming.kind === 'request') {
          const accepted = await incoming.accept();
          await accepted.respond(
            new Response(SMALL_JSON, { headers: { 'content-type': 'application/json' } }),
          );
          return;
        }
        await incoming.reject(new Response('unsupported', { status: 400 }));
      });
      await server.ready;
      const client = new HttpClient({ baseUrl: `http://127.0.0.1:${server.port}` });
      await (await client.request('/warm')).text();
      return { server, client };
    },
    async fn({ client }) {
      const res = await client.request('/api/status');
      await res.text();
    },
    async teardown({ server, client }) {
      await client.close();
      await server.close();
    },
  });

  b.measure('serveHttp() 64KiB payload keep-alive', {
    async setup() {
      const server = serveHttp({ port: 0, hostname: '127.0.0.1' }, () => new Response(BODY_64K));
      await server.ready;
      const client = new HttpClient({ baseUrl: `http://127.0.0.1:${server.port}` });
      await (await client.request('/warm')).arrayBuffer();
      return { server, client };
    },
    async fn({ client }) {
      const res = await client.request('/payload');
      const buf = await res.arrayBuffer();
      if (buf.byteLength !== BODY_64K.byteLength) throw new Error('short 64KiB response');
    },
    async teardown({ server, client }) {
      await client.close();
      await server.close();
    },
  });
});

if (tlsAvailable) {
  bench('net/http server (TLS)', (b) => {
    b.measure('serveHttp() HTTPS/1.1 small JSON keep-alive', {
      async setup() {
        const server = serveHttp(
          {
            port: 0,
            hostname: '127.0.0.1',
            tls: { cert: CERT_PATH, key: KEY_PATH, protocols: ['http/1.1'] },
          },
          () =>
            new Response(SMALL_JSON, {
              headers: { 'content-type': 'application/json' },
            }),
        );
        await server.ready;
        const client = new HttpClient({
          baseUrl: `https://127.0.0.1:${server.port}`,
          tls: { rejectUnauthorized: false },
          protocols: ['http/1.1'],
        });
        await (await client.request('/warm')).text();
        return { server, client };
      },
      async fn({ client }) {
        const res = await client.request('/api/status');
        await res.text();
      },
      async teardown({ server, client }) {
        await client.close();
        await server.close();
      },
    });

    if (h2Available) {
      b.measure('serveHttp() HTTPS/2 small JSON multiplexed', {
        async setup() {
          const server = serveHttp(
            {
              port: 0,
              hostname: '127.0.0.1',
              tls: { cert: CERT_PATH, key: KEY_PATH, protocols: ['h2'] },
            },
            () =>
              new Response(SMALL_JSON, {
                headers: { 'content-type': 'application/json' },
              }),
          );
          await server.ready;
          const client = new HttpClient({
            baseUrl: `https://127.0.0.1:${server.port}`,
            tls: { rejectUnauthorized: false },
            protocols: ['h2'],
          });
          await (await client.request('/warm')).text();
          return { server, client };
        },
        async fn({ client }) {
          const res = await client.request('/api/status');
          await res.text();
        },
        async teardown({ server, client }) {
          await client.close();
          await server.close();
        },
      });
    }
  });
}
