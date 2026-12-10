/**
 * Unit and wire tests for internal:net/http/semantics.
 */
import { describe, it } from 'fino:test/test';
import {
  CONNECTION_SPECIFIC_HEADERS,
  hasConnectionClose,
  isBodylessStatus,
  isConnectionSpecificHeader,
  isForbiddenMultiplexedHeader,
  isIdempotentMethod,
  isInformationalStatus,
  isRedirectStatus,
  isSafeMethod,
  multiplexedRequestHeaders,
  multiplexedResponseHeaders,
  parseConnectionTokens,
  responseHasBody,
  stripHopByHopHeaders,
} from 'internal:net/http/semantics';
import { Headers, Response as WireResponse, parseResponse } from 'internal:net/http/wire';
import { serveHttp } from 'fino:net/http/server';
import { h2Available } from 'internal:net/http/h2';

const CERT_PATH = new URL('./fixtures/test.crt', import.meta.url).pathname;
const KEY_PATH = new URL('./fixtures/test.key', import.meta.url).pathname;
const tlsAvailable = (globalThis as { tlsAvailable?: boolean }).tlsAvailable === true;
const skipH2 = (!h2Available || !tlsAvailable) && 'requires libnghttp2 + OpenSSL';

async function* chunksOf(text: string): AsyncIterable<Uint8Array> {
  yield new TextEncoder().encode(text);
}

describe('internal:net/http/semantics — hop-by-hop & multiplexed headers', () => {
  it('identifies fixed connection-specific headers case-insensitively', (t) => {
    for (const name of [
      'connection',
      'Connection',
      'keep-alive',
      'Keep-Alive',
      'proxy-connection',
      'Proxy-Connection',
      'transfer-encoding',
      'Transfer-Encoding',
      'upgrade',
      'Upgrade',
    ]) {
      t.equal(isConnectionSpecificHeader(name), true, `${name} is connection-specific`);
    }
    t.equal(CONNECTION_SPECIFIC_HEADERS.size, 5, '5 fixed connection-specific headers');
    t.equal(isConnectionSpecificHeader('content-type'), false);
    t.equal(isConnectionSpecificHeader('te'), false);
  });

  it('parses Connection tokens and detects close', (t) => {
    t.deepEqual(
      [...parseConnectionTokens('keep-alive, X-Custom-Hop, , Upgrade')],
      ['keep-alive', 'x-custom-hop', 'upgrade'],
    );
    t.equal(parseConnectionTokens(null).size, 0);
    t.equal(parseConnectionTokens('').size, 0);
    t.equal(hasConnectionClose('close'), true);
    t.equal(hasConnectionClose('keep-alive, CLOSE'), true);
    t.equal(hasConnectionClose('keep-alive'), false);
    t.equal(hasConnectionClose(null), false);
  });

  it('enforces RFC 9113 / RFC 9114 forbidden header rules including TE', (t) => {
    for (const name of [
      'connection',
      'keep-alive',
      'proxy-connection',
      'transfer-encoding',
      'upgrade',
    ]) {
      t.equal(isForbiddenMultiplexedHeader(name, 'x', { isRequest: true }), true);
      t.equal(isForbiddenMultiplexedHeader(name, 'x', { isRequest: false }), true);
    }
    t.equal(
      isForbiddenMultiplexedHeader('te', 'trailers', { isRequest: true }),
      false,
      'te: trailers allowed on requests',
    );
    t.equal(
      isForbiddenMultiplexedHeader('te', 'gzip', { isRequest: true }),
      true,
      'te: gzip forbidden on requests',
    );
    t.equal(
      isForbiddenMultiplexedHeader('te', 'trailers, deflate', { isRequest: true }),
      true,
      'te with extra coding forbidden on requests',
    );
    t.equal(
      isForbiddenMultiplexedHeader('te', 'trailers', { isRequest: false }),
      true,
      'te always forbidden on responses',
    );
    t.equal(isForbiddenMultiplexedHeader('x-trace', '1', { isRequest: true }), false);
  });

  it('strips fixed hop-by-hop headers, Connection-listed headers, pseudo-headers, and host', (t) => {
    const input: Array<[string, string]> = [
      [':method', 'GET'],
      ['Host', 'example.test'],
      ['Connection', 'keep-alive, X-Hop-One, X-Hop-Two'],
      ['Keep-Alive', 'timeout=5'],
      ['Proxy-Connection', 'keep-alive'],
      ['Transfer-Encoding', 'chunked'],
      ['Upgrade', 'h2c'],
      ['X-Hop-One', 'secret-1'],
      ['x-hop-two', 'secret-2'],
      ['TE', 'Trailers'],
      ['X-Keep', 'ok'],
    ];

    t.deepEqual(multiplexedRequestHeaders(input), [
      ['te', 'trailers'],
      ['x-keep', 'ok'],
    ]);

    t.deepEqual(multiplexedResponseHeaders(input), [
      ['host', 'example.test'],
      ['x-keep', 'ok'],
    ]);

    t.deepEqual(
      stripHopByHopHeaders(
        [
          ['TE', 'gzip'],
          ['X-Extra', 'drop'],
          ['X-Keep', 'yes'],
        ],
        { allowTeTrailers: true, extra: new Set(['x-extra']) },
      ),
      [['x-keep', 'yes']],
    );
  });
});

describe('internal:net/http/semantics — status codes and methods', () => {
  it('classifies informational and bodyless statuses consistently', (t) => {
    for (const status of [100, 101, 102, 103, 199]) {
      t.equal(isInformationalStatus(status), true, `${status} is informational`);
      t.equal(isBodylessStatus(status), true, `${status} is bodyless`);
      t.equal(responseHasBody(status, 'GET'), false, `${status} GET has no body`);
    }
    for (const status of [204, 205, 304]) {
      t.equal(isInformationalStatus(status), false, `${status} is not informational`);
      t.equal(isBodylessStatus(status), true, `${status} is bodyless`);
      t.equal(responseHasBody(status, 'GET'), false, `${status} GET has no body`);
    }
    for (const status of [200, 201, 206, 301, 302, 404, 500]) {
      t.equal(isBodylessStatus(status), false, `${status} allows a body`);
      t.equal(responseHasBody(status, 'GET'), true, `${status} GET allows a body`);
      t.equal(responseHasBody(status, 'HEAD'), false, `${status} HEAD never has a body`);
      t.equal(responseHasBody(status, 'head'), false, `${status} lowercase head has no body`);
    }
  });

  it('classifies redirect statuses and safe/idempotent methods', (t) => {
    for (const status of [301, 302, 303, 307, 308]) {
      t.equal(isRedirectStatus(status), true, `${status} is redirect`);
    }
    for (const status of [200, 300, 304, 400]) {
      t.equal(isRedirectStatus(status), false, `${status} is not redirect`);
    }
    for (const method of ['GET', 'HEAD', 'OPTIONS', 'TRACE']) {
      t.equal(isSafeMethod(method), true);
      t.equal(isIdempotentMethod(method), true);
    }
    for (const method of ['PUT', 'DELETE']) {
      t.equal(isSafeMethod(method), false);
      t.equal(isIdempotentMethod(method), true);
    }
    for (const method of ['POST', 'PATCH']) {
      t.equal(isSafeMethod(method), false);
      t.equal(isIdempotentMethod(method), false);
    }
  });

  it('parseResponse treats 205 Reset Content and HEAD as bodyless without waiting for EOF', async (t) => {
    const res205 = await parseResponse(chunksOf('HTTP/1.1 205 Reset Content\r\n\r\n'));
    t.equal(res205.status, 205);
    t.equal(res205.body, null, '205 has null body');
    t.equal(await res205.text(), '');

    const resHead = await parseResponse(
      chunksOf('HTTP/1.1 200 OK\r\nContent-Length: 999\r\n\r\n'),
      'HEAD',
    );
    t.equal(resHead.status, 200);
    t.equal(resHead.body, null, 'HEAD has null body even with Content-Length');
  });

  it(
    'HTTP/2 server strips proxy-connection, upgrade, te, and Connection-listed response headers',
    { skip: skipH2 },
    async (t) => {
      const server = serveHttp(
        { port: 0, hostname: '127.0.0.1', tls: { cert: CERT_PATH, key: KEY_PATH } },
        () =>
          new WireResponse('ok', {
            headers: new Headers([
              ['connection', 'x-custom-hop'],
              ['x-custom-hop', 'should-strip'],
              ['proxy-connection', 'keep-alive'],
              ['upgrade', 'h2c'],
              ['te', 'trailers'],
              ['x-preserved', 'yes'],
            ]),
          }),
      );
      try {
        const res = await fetch(`https://127.0.0.1:${server.port}/`, {
          protocol: 'h2',
          tls: { rejectUnauthorized: false },
        } as never);
        t.equal(res.status, 200);
        t.equal(await res.text(), 'ok');
        t.equal(res.headers.get('x-preserved'), 'yes');
        for (const forbidden of [
          'connection',
          'x-custom-hop',
          'proxy-connection',
          'upgrade',
          'te',
        ]) {
          t.equal(res.headers.get(forbidden), null, `${forbidden} is stripped on HTTP/2 response`);
        }
      } finally {
        await server.close();
      }
    },
  );
});
