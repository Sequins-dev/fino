/**
 * Benchmarks for HTTP/2 header marshaling, frame helpers, and loopback RPC.
 *
 * Run with: ./target/release/fino bench benchmarks/net/http/h2.bench.ts
 */
import { h2Available, h2Version } from '../../../js/net/http/h2.ts';
import {
  _parseH2ContentLength,
  _parseH2StatusHeader,
} from '../../../js/internal/net/http/h2/server.ts';
import { buildNvArray } from 'internal:ffi/marshal';
import { Response } from 'internal:net/http/wire';
import { serveHttp } from 'fino:net/http/server';
import { HttpClient } from 'fino:net/http/client';
import { bench } from 'fino:bench';

const tlsAvailable = Boolean(
  (globalThis as typeof globalThis & { tlsAvailable?: boolean }).tlsAvailable,
);
const CERT_PATH = new URL('../../../tests/net/fixtures/test.crt', import.meta.url).pathname;
const KEY_PATH = new URL('../../../tests/net/fixtures/test.key', import.meta.url).pathname;

const HEADERS_5: [string, string][] = [
  [':method', 'GET'],
  [':scheme', 'https'],
  [':authority', 'example.test'],
  [':path', '/api/v1/users/42'],
  ['accept', 'application/json'],
];

const HEADERS_25: [string, string][] = [
  ...HEADERS_5,
  ...Array.from({ length: 20 }, (_, i): [string, string] => [
    `x-bench-header-${i}`,
    `value-${i}-payload-abcdef0123456789`,
  ]),
];

const BODY_64K = new Uint8Array(65536).fill(0x61);

bench('net/http h2 marshaling & helpers', (b) => {
  b.measure('H2 availability flags', () => (h2Available ? h2Version : null));
  b.measure('buildNvArray (5 headers)', () => buildNvArray(HEADERS_5));
  b.measure('buildNvArray (25 headers)', () => buildNvArray(HEADERS_25));
  b.measure('_parseH2StatusHeader + _parseH2ContentLength', () => {
    const s = _parseH2StatusHeader('200');
    const c = _parseH2ContentLength('65536');
    return s + c;
  });
});

if (!h2Available || !tlsAvailable) {
  console.log(
    'SKIP: libnghttp2 or OpenSSL unavailable; H2 loopback benchmarks were not registered',
  );
} else {
  bench('net/http h2 loopback multiplexed', (b) => {
    b.measure('H2 single GET JSON', {
      async setup() {
        const server = serveHttp(
          {
            port: 0,
            hostname: '127.0.0.1',
            tls: { cert: CERT_PATH, key: KEY_PATH, protocols: ['h2'] },
          },
          () =>
            new Response('{"ok":true,"proto":"h2"}', {
              headers: { 'content-type': 'application/json' },
            }),
        );
        await server.ready;
        const client = new HttpClient({
          baseUrl: `https://127.0.0.1:${server.port}`,
          tls: { rejectUnauthorized: false },
          protocols: ['h2'],
        });
        const warm = await client.request('/warm');
        await warm.text();
        return { server, client };
      },
      async fn({ client }) {
        const res = await client.request('/ping');
        await res.text();
      },
      async teardown({ server, client }) {
        await client.close();
        await server.close();
      },
    });

    b.measure('H2 16 concurrent multiplexed GETs', {
      async setup() {
        const server = serveHttp(
          {
            port: 0,
            hostname: '127.0.0.1',
            tls: { cert: CERT_PATH, key: KEY_PATH, protocols: ['h2'] },
          },
          (req) => new Response(new URL(req.url).pathname),
        );
        await server.ready;
        const client = new HttpClient({
          baseUrl: `https://127.0.0.1:${server.port}`,
          tls: { rejectUnauthorized: false },
          protocols: ['h2'],
        });
        const warm = await client.request('/warm');
        await warm.text();
        return { server, client };
      },
      async fn({ client }) {
        const reqs: Promise<string>[] = [];
        for (let i = 0; i < 16; i++) {
          reqs.push(client.request(`/item/${i}`).then((r) => r.text()));
        }
        await Promise.all(reqs);
      },
      async teardown({ server, client }) {
        await client.close();
        await server.close();
      },
    });

    b.measure('H2 64KiB body download', {
      async setup() {
        const server = serveHttp(
          {
            port: 0,
            hostname: '127.0.0.1',
            tls: { cert: CERT_PATH, key: KEY_PATH, protocols: ['h2'] },
          },
          () => new Response(BODY_64K),
        );
        await server.ready;
        const client = new HttpClient({
          baseUrl: `https://127.0.0.1:${server.port}`,
          tls: { rejectUnauthorized: false },
          protocols: ['h2'],
        });
        const warm = await client.request('/blob');
        await warm.arrayBuffer();
        return { server, client };
      },
      async fn({ client }) {
        const res = await client.request('/blob');
        const buf = await res.arrayBuffer();
        if (buf.byteLength !== BODY_64K.byteLength) throw new Error('short H2 body');
      },
      async teardown({ server, client }) {
        await client.close();
        await server.close();
      },
    });
  });
}
