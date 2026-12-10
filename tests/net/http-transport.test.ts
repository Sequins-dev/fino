/**
 * Focused tests for internal:net/http/transport and its integration with
 * HttpClient, fetch, and EventSource.
 */
import { describe, it } from 'fino:test/test';
import {
  HttpRedirectError,
  HttpTransport,
  computeReferrerHeader,
  getTransportResponseMetadata,
} from 'internal:net/http/transport';
import { Headers as WireHeaders, Response as WireResponse } from 'internal:net/http/wire';
import { HttpClient } from 'fino:net/http/client';
import { EventSource } from 'fino:net/http/eventsource';
import { serveHttp } from 'fino:net/http/server';
import { compress } from 'fino:compress';
import { h2Available } from 'internal:net/http/h2';
import { encodeBase64 } from 'fino:bytes';
import * as openssl from 'internal:openssl';

const CERT_PATH = new URL('./fixtures/test.crt', import.meta.url).pathname;
const KEY_PATH = new URL('./fixtures/test.key', import.meta.url).pathname;
const tlsAvailable = (globalThis as { tlsAvailable?: boolean }).tlsAvailable === true;
const skipH2 = (!h2Available || !tlsAvailable) && 'requires libnghttp2 + OpenSSL';

describe('internal:net/http/transport', () => {
  it('sends requests, decompresses responses, and honors decompress: false', async (t) => {
    const payload = new TextEncoder().encode('compressed transport payload');
    const gzipped = compress(payload, { format: 'gzip' });
    const server = serveHttp({ port: 0, hostname: '127.0.0.1' }, () => {
      return new WireResponse(gzipped as never, {
        headers: {
          'content-type': 'text/plain',
          'content-encoding': 'gzip',
        },
      });
    });
    const transport = new HttpTransport();
    try {
      const url = `http://127.0.0.1:${server.port}/gz`;
      const decoded = await transport.send({
        url,
        method: 'GET',
        headers: new WireHeaders(),
      });
      t.equal(decoded.headers.get('content-encoding'), null);
      t.equal(await decoded.text(), 'compressed transport payload');

      const raw = await transport.send({
        url,
        method: 'GET',
        headers: new WireHeaders(),
        decompress: false,
      });
      t.equal(raw.headers.get('content-encoding'), 'gzip');
      t.deepEqual(new Uint8Array(await raw.arrayBuffer()), gzipped);
    } finally {
      await transport.close();
      await server.close();
    }
  });

  it('handles redirects (follow, error, manual, cross-origin stripping, and loop cap)', async (t) => {
    let seenAuth: string | null = null;
    let seenMethod = '';
    const target = serveHttp({ port: 0, hostname: '127.0.0.1' }, (req) => {
      seenAuth = req.headers.get('authorization');
      seenMethod = req.method;
      return new WireResponse('landed');
    });
    const source = serveHttp({ port: 0, hostname: '127.0.0.1' }, (req) => {
      const pathname = new URL(req.url).pathname;
      if (pathname === '/cross') {
        return new WireResponse(null, {
          status: 302,
          headers: { location: `http://127.0.0.1:${target.port}/final` },
        });
      }
      if (pathname === '/loop') {
        return new WireResponse(null, { status: 307, headers: { location: '/loop' } });
      }
      return new WireResponse('ok');
    });
    const transport = new HttpTransport();
    try {
      const followed = await transport.send({
        url: `http://127.0.0.1:${source.port}/cross`,
        method: 'POST',
        headers: new WireHeaders({ authorization: 'Bearer secret' }),
        body: 'payload',
      });
      t.equal(followed.redirected, true);
      t.equal(followed.url, `http://127.0.0.1:${target.port}/final`);
      t.equal(await followed.text(), 'landed');
      t.equal(seenMethod, 'GET', '302 converts POST to GET');
      t.equal(seenAuth, null, 'cross-origin redirect strips Authorization');

      const manual = await transport.send({
        url: `http://127.0.0.1:${source.port}/cross`,
        method: 'GET',
        headers: new WireHeaders(),
        redirect: 'manual',
      });
      t.equal(manual.status, 0);
      t.equal(manual.body, null);

      await t.rejects(
        () =>
          transport.send({
            url: `http://127.0.0.1:${source.port}/cross`,
            method: 'GET',
            headers: new WireHeaders(),
            redirect: 'error',
          }),
        HttpRedirectError,
      );

      await t.rejects(
        () =>
          transport.send({
            url: `http://127.0.0.1:${source.port}/loop`,
            method: 'GET',
            headers: new WireHeaders(),
            maxRedirects: 3,
          }),
        HttpRedirectError,
      );
    } finally {
      await transport.close();
      await source.close();
      await target.close();
    }
  });

  it('pools H1 connections per slot and isolates independent HttpTransport instances', async (t) => {
    const server = serveHttp({ port: 0, hostname: '127.0.0.1' }, () => new WireResponse('ok'));
    const transportA = new HttpTransport();
    const transportB = new HttpTransport();
    const clientA = new HttpClient({
      baseUrl: `http://127.0.0.1:${server.port}`,
      transport: transportA,
    } as never);
    const clientB = new HttpClient({
      baseUrl: `http://127.0.0.1:${server.port}`,
      transport: transportB,
    } as never);
    try {
      const resA1 = await clientA.request('/a1');
      t.equal(await resA1.text(), 'ok');
      const resA2 = await clientA.request('/a2');
      t.equal(await resA2.text(), 'ok');
      t.equal(resA2.connection?.id, resA1.connection?.id, 'clientA reuses its H1 slot');
      t.equal(resA2.connection?.reused, true);

      t.equal(transportA.h1PoolState().length, 1, 'transportA holds 1 pooled H1 connection');
      t.equal(transportB.h1PoolState().length, 0, 'transportB is isolated from transportA');

      const resB1 = await clientB.request('/b1');
      t.equal(await resB1.text(), 'ok');
      t.notEqual(resB1.connection?.id, resA1.connection?.id, 'isolated transports do not share');
      t.equal(transportB.h1PoolState().length, 1);

      await clientA.close();
      t.equal(transportA.h1PoolState().length, 0, 'closing clientA releases transportA slots');
      t.equal(transportB.h1PoolState().length, 1, 'closing clientA leaves transportB intact');
    } finally {
      await clientA.close();
      await clientB.close();
      await transportA.close();
      await transportB.close();
      await server.close();
    }
  });

  it(
    'isolates H2 connection pools across custom HttpTransport instances',
    { skip: skipH2 },
    async (t) => {
      const server = serveHttp(
        { port: 0, hostname: '127.0.0.1', tls: { cert: CERT_PATH, key: KEY_PATH } },
        () => new WireResponse('h2-ok'),
      );
      const origin = `https://127.0.0.1:${server.port}`;
      const transportA = new HttpTransport();
      const transportB = new HttpTransport();
      try {
        const resA = await transportA.send({
          url: `${origin}/a`,
          method: 'GET',
          headers: new WireHeaders(),
          protocol: 'h2',
          tls: { rejectUnauthorized: false },
        });
        t.equal(await resA.text(), 'h2-ok');
        t.equal(getTransportResponseMetadata(resA)?.alpnProtocol, 'h2');
        t.equal(transportA.hasH2Entry(origin), true, 'transportA pooled the H2 connection');
        t.equal(transportB.hasH2Entry(origin), false, 'transportB has no entry for the origin');
      } finally {
        await transportA.close();
        await transportB.close();
        await server.close();
      }
    },
  );

  it('aborts in-flight streaming responses cleanly', async (t) => {
    let release!: () => void;
    const hold = new Promise<void>((r) => {
      release = r;
    });
    const server = serveHttp({ port: 0, hostname: '127.0.0.1' }, () => {
      const stream = new ReadableStream({
        async start(controller) {
          controller.enqueue(new TextEncoder().encode('chunk-1'));
          await hold;
          controller.close();
        },
      });
      return new WireResponse(stream as never);
    });
    const transport = new HttpTransport();
    try {
      const controller = new AbortController();
      const res = await transport.send({
        url: `http://127.0.0.1:${server.port}/stream`,
        method: 'GET',
        headers: new WireHeaders(),
        signal: controller.signal,
      });
      const reader = (
        res.body! as unknown as {
          getReader(): { read(): Promise<{ done: boolean; value?: Uint8Array }> };
        }
      ).getReader();
      const first = await reader.read();
      t.equal(new TextDecoder().decode(first.value), 'chunk-1');
      controller.abort(new Error('stopped mid-stream'));
      await t.rejects(() => reader.read(), /stopped mid-stream/);
    } finally {
      release();
      await transport.close();
      await server.close();
    }
  });

  it('supports EventSource streaming and redirects over an injected HttpTransport', async (t) => {
    let seenCookie: string | null = null;
    const server = serveHttp({ port: 0, hostname: '127.0.0.1' }, (req) => {
      const path = new URL(req.url).pathname;
      if (path === '/start') {
        return new WireResponse(null, { status: 302, headers: { location: '/sse' } });
      }
      seenCookie = req.headers.get('cookie');
      return new WireResponse('id: 42\nevent: ping\ndata: hello-transport\n\n', {
        headers: { 'content-type': 'text/event-stream' },
      });
    });
    const transport = new HttpTransport();
    try {
      const received = await new Promise<{ data: string; lastEventId: string }>(
        (resolve, reject) => {
          const timer = setTimeout(() => reject(new Error('SSE timed out')), 3000);
          const es = new EventSource(`http://127.0.0.1:${server.port}/start`, {
            headers: { cookie: 'sid=abc' },
            transport,
          } as never);
          es.addEventListener('ping', (event) => {
            clearTimeout(timer);
            const msg = event as unknown as { data: string; lastEventId: string };
            es.close();
            resolve({ data: msg.data, lastEventId: msg.lastEventId });
          });
        },
      );
      t.equal(received.data, 'hello-transport');
      t.equal(received.lastEventId, '42');
      t.equal(seenCookie, 'sid=abc', 'explicit Cookie header is preserved through EventSource');
    } finally {
      await transport.close();
      await server.close();
    }
  });

  it('enforces W3C SRI through HttpTransport', async (t) => {
    if (!openssl.cryptoAvailable) {
      t.ok(true, 'OpenSSL unavailable — skipping');
      return;
    }
    const payload = new TextEncoder().encode('sri-transport-body');
    const sha512 = `sha512-${encodeBase64(openssl.digest('sha-512', payload))}`;
    const server = serveHttp({ port: 0, hostname: '127.0.0.1' }, () => new WireResponse(payload));
    const transport = new HttpTransport();
    try {
      const ok = await transport.send({
        url: `http://127.0.0.1:${server.port}/`,
        method: 'GET',
        headers: new WireHeaders(),
        integrity: `sha256-wrong ${sha512}`,
      });
      t.equal(await ok.text(), 'sri-transport-body');

      await t.rejects(
        () =>
          transport.send({
            url: `http://127.0.0.1:${server.port}/`,
            method: 'GET',
            headers: new WireHeaders(),
            integrity: 'sha512-wronghash=',
          }),
        TypeError,
      );
    } finally {
      await transport.close();
      await server.close();
    }
  });

  it('computes Referer header per referrerPolicy', (t) => {
    t.equal(computeReferrerHeader('no-referrer', 'unsafe-url', 'https://a.test/x'), null);
    t.equal(computeReferrerHeader('about:client', 'unsafe-url', 'https://a.test/x'), null);
    t.equal(
      computeReferrerHeader('https://a.test/from', 'origin', 'https://b.test/to'),
      'https://a.test/',
    );
    t.equal(computeReferrerHeader('https://a.test/from', 'same-origin', 'https://b.test/to'), null);
    t.equal(
      computeReferrerHeader('https://a.test/from', 'same-origin', 'https://a.test/to'),
      'https://a.test/from',
    );
    t.equal(
      computeReferrerHeader('http://a.test/from', 'strict-origin', 'https://b.test/to'),
      null,
    );
  });
});
