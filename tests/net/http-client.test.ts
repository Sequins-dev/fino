/**
 * Tests for fino:net/http/client.
 */
import { describe, it } from 'fino:test/test';
import { serve, serveHttp } from 'fino:net/http/server';
import type { AcceptedHttpRequest } from 'fino:net/http/server';
import { Response as HttpResponse } from '../../js/net/http/index.ts';
// The builtin wire Response class used by the runtime's own servers.
import { Request as WireRequest, Response as WireResponse } from 'internal:net/http/wire';
import { HttpClient } from 'fino:net/http/client';
import { normalizeHttpClientTimeouts } from 'internal:net/http/client-timeouts';
import { topic } from 'fino:context/topic';
import { RETRY_TOPIC, type RetryEvent } from 'fino:retry';
import { Process, env, execPath } from 'fino:process';
import { EventSourceWriter } from 'fino:net/http/eventstream';
import { BytesWriter } from 'fino:stream';
import { MessageEvent } from 'fino:net/http/websocket';
import { h2Available } from '../../js/net/http/h2.ts';
import { h3Available, serve as h3Serve } from 'internal:net/http/h3';
import { quicAvailable } from 'fino:net/quic';
import {
  fetch as pooledFetch,
  _resetFetchH3Pool,
  _fetchH2PoolHas,
  _fetchH3PoolHas,
  _fetchH1PoolState,
  _resetFetchH2Pool,
  _resetFetchAltSvc,
  _fetchAltSvcHas,
  _fetchH3PoolConnectionsForTest,
  _setFetchH3HandshakeTimeoutForTest,
} from 'internal:globals/fetch';
import { Socket } from 'fino:net/socket';
import type { Event, EventTarget } from 'internal:globals/eventtarget';
import * as loop from 'internal:runtime/loop';
import { VirtualTimerQueue } from 'internal:runtime/virtual-timers';
import { compress } from 'fino:compress';
import { TlsSocket, createTlsServerContext } from 'fino:net/tls';
import { sslCtxFree } from 'internal:openssl';
const CERT_PATH = new URL('./fixtures/test.crt', import.meta.url).pathname;
const KEY_PATH = new URL('./fixtures/test.key', import.meta.url).pathname;
const tlsAvailable = (
  globalThis as typeof globalThis & {
    tlsAvailable?: boolean;
  }
).tlsAvailable;
const skipH2 = (!h2Available || !tlsAvailable) && 'requires libnghttp2 + OpenSSL';
const skipH3 = (!quicAvailable || !h3Available) && 'requires QUIC + libnghttp3';
function waitForEvent<T extends Event>(
  target: EventTarget,
  name: string,
  timeoutMs = 5e3,
): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = loop.timeout(timeoutMs);
    timer
      .then(() => reject(new Error('waitForEvent timed out waiting for: ' + name)))
      .catch(() => {});
    target.addEventListener(
      name,
      function handler(event) {
        timer.cancel();
        target.removeEventListener(name, handler);
        resolve(event as T);
      },
      { once: true },
    );
  });
}
function withTimeout<T>(promise: Promise<T>, message: string, timeoutMs = 1e3): Promise<T> {
  const timer = loop.timeout(timeoutMs);
  const guard = timer.then<T>(() => {
    throw new Error(message);
  });
  return Promise.race([promise, guard]).finally(() => timer.cancel());
}
/** Poll `condition` until it holds, failing after `timeoutMs`; the deadline also stops the poll. */
async function waitUntil(
  condition: () => boolean,
  message: string,
  timeoutMs: number,
): Promise<void> {
  const deadline = performance.now() + timeoutMs;
  while (!condition()) {
    if (performance.now() >= deadline) throw new Error(message);
    await loop.timeout(20);
  }
}
describe('HttpClient over HTTP/1.1', { exclusive: true }, () => {
  it('request() returns rich response metadata and body helpers', async (t) => {
    const server = serveHttp({ port: 0 }, async (request) => {
      const body = JSON.stringify({
        method: request.method,
        path: new URL(request.url).pathname,
      });
      return new Response(
        {
          [Symbol.asyncIterator]: async function* () {
            yield new TextEncoder().encode(body);
          },
        },
        {
          status: 201,
          headers: {
            'content-type': 'application/json',
            'x-test': 'client',
          },
          trailers: new Headers({ 'x-trailer': 'done' }),
        },
      );
    });
    const client = new HttpClient({ baseUrl: `http://127.0.0.1:${server.port}` });
    try {
      const res = await client.request('/users', {
        method: 'POST',
        body: 'hello',
      });
      t.equal(res.status, 201);
      t.equal(res.headers.get('x-test'), 'client');
      t.equal(res.protocol, 'http/1.1');
      t.equal(res.session.protocol, 'auto', 'unconfigured clients negotiate');
      t.equal(res.request.method, 'POST');
      t.equal(res.request.url, `http://127.0.0.1:${server.port}/users`);
      t.ok(res.connection, 'connection info is present');
      t.notEqual(
        res.session.id,
        res.connection?.id,
        'session identity differs from connection identity',
      );
      const json = (await res.json()) as {
        method: string;
        path: string;
      };
      t.deepEqual(json, {
        method: 'POST',
        path: '/users',
      });
      t.ok(res.timing.queueEnd >= res.timing.scheduledTime);
      t.ok(res.timing.responseHeadersEnd! >= res.timing.startTime);
      t.ok(res.timing.firstResponseByte! >= res.timing.responseHeadersEnd!);
      t.ok(res.timing.bodyEnd! >= res.timing.firstResponseByte!);
      t.equal((await res.trailers).get('x-trailer'), 'done');
    } finally {
      await client.close();
      await server.close();
    }
  });
  it('bytes(), close(), and toFetchResponse() preserve single-consumption behavior', async (t) => {
    const server = serveHttp({ port: 0 }, async () => new Response('hello'));
    const client = new HttpClient();
    try {
      const res = await client.request(`http://127.0.0.1:${server.port}/bytes`);
      const bytes = await res.bytes();
      t.equal(new TextDecoder().decode(bytes), 'hello');
      await t.rejects(() => res.text(), /Body already consumed/);
      const second = await client.request(`http://127.0.0.1:${server.port}/fetch`);
      const fetchResponse = second.toFetchResponse();
      t.equal(fetchResponse.status, 200);
      t.equal(await fetchResponse.text(), 'hello');
      await t.rejects(() => second.text(), /Body already consumed/);
      const third = await client.request(`http://127.0.0.1:${server.port}/close`);
      await third.close();
      await t.rejects(() => third.text(), /Body already consumed/);
    } finally {
      await client.close();
      await server.close();
    }
  });
  it('fetch() returns a standard Response', async (t) => {
    const server = serveHttp({ port: 0 }, async () => Response.json({ ok: true }));
    const client = new HttpClient({ baseUrl: `http://127.0.0.1:${server.port}` });
    try {
      const res = await client.fetch('/');
      t.equal(res.status, 200);
      t.deepEqual(await res.json(), { ok: true });
    } finally {
      await client.close();
      await server.close();
    }
  });
  it('streams ReadableStream request bodies with or without duplex', async (t) => {
    const server = serveHttp(
      { port: 0 },
      async (request) => new HttpResponse(await request.text()),
    );
    const client = new HttpClient({ baseUrl: `http://127.0.0.1:${server.port}` });
    const stream = (text: string) =>
      new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode(text));
          controller.close();
        },
      });
    try {
      const implicit = await client.request('/', { method: 'POST', body: stream('implicit') });
      t.equal(await implicit.text(), 'implicit');
      const explicit = await client.request('/', {
        method: 'POST',
        body: stream('explicit'),
        duplex: 'half',
      });
      t.equal(await explicit.text(), 'explicit');
      const fromRequest = await client.fetch(
        new WireRequest(`http://127.0.0.1:${server.port}/`, {
          method: 'POST',
          body: stream('request'),
          duplex: 'half',
        }),
      );
      t.equal(await fromRequest.text(), 'request');
      await t.rejects(
        () => client.request('/', { method: 'POST', body: 'x', duplex: 'full' as 'half' }),
        /duplex must be "half"/,
      );
    } finally {
      await client.close();
      await server.close();
    }
  });
  it('session() keeps a stable logical H1 session id across requests', async (t) => {
    const server = serveHttp({ port: 0 }, async () => new Response('ok'));
    const client = new HttpClient();
    try {
      const session = await client.session(`http://127.0.0.1:${server.port}`);
      const first = await session.request({ path: '/one' });
      await first.discard('consume');
      const second = await session.request({ path: '/two' });
      t.equal(first.session.id, session.id);
      t.equal(second.session.id, session.id);
      t.equal(
        first.connection?.id,
        second.connection?.id,
        'H1 reuses its physical connection after response EOF',
      );
      t.equal(second.connection?.reused, true);
      await second.discard('consume');
    } finally {
      await client.close();
      await server.close();
    }
  });
  it('bounds H1 connections and pending acquisition fairly', async (t) => {
    // Bodies stay open until their gate opens, so each response holds its slot
    // until the test consumes it rather than until read-ahead receives it.
    const gates = new Map<string, PromiseWithResolvers<void>>();
    const gate = (path: string) => {
      let entry = gates.get(path);
      if (entry === undefined) gates.set(path, (entry = Promise.withResolvers<void>()));
      return entry;
    };
    const server = serveHttp({ port: 0 }, (async (request: Request) => {
      const opened = gate(new URL(request.url).pathname).promise;
      return new Response({
        [Symbol.asyncIterator]: async function* () {
          yield new TextEncoder().encode('o');
          await opened;
          yield new TextEncoder().encode('k');
        },
      } as never);
    }) as never);
    const client = new HttpClient({
      baseUrl: `http://127.0.0.1:${server.port}`,
      connections: 2,
      maxPendingRequests: 1,
    });
    try {
      const session = await client.session('/');
      const first = await session.request({ path: '/one' });
      const second = await session.request({ path: '/two' });
      t.notEqual(first.connection?.id, second.connection?.id);
      const thirdPromise = session.request({ path: '/three' });
      t.deepEqual(session.capacity, { connections: 2, active: 2, pending: 1, limit: 2 });
      await t.rejects(() => session.request({ path: '/overflow' }), /queue is full/);
      gate('/one').resolve();
      await first.discard('consume');
      const third = await withTimeout(thirdPromise, 'queued H1 request was not released');
      t.equal(third.connection?.id, first.connection?.id, 'oldest waiter reuses released slot');
      gate('/two').resolve();
      gate('/three').resolve();
      await second.discard('consume');
      await third.discard('consume');
      t.equal(session.capacity.active, 0);
    } finally {
      await client.close();
      await server.close();
    }
  });
  it('reuses one body-idle deadline per response instead of one per chunk', async (t) => {
    const chunks = 200;
    const server = serveHttp({ port: 0 }, (() => {
      return new Response({
        [Symbol.asyncIterator]: async function* () {
          for (let i = 0; i < chunks; i++) {
            yield new TextEncoder().encode('x');
            await Promise.resolve();
          }
        },
      } as never);
    }) as never);
    const client = new HttpClient({ baseUrl: `http://127.0.0.1:${server.port}` });
    const Original = globalThis.AbortController;
    let controllers = 0;
    try {
      const response = await client.request('/', { timeouts: { bodyIdle: 5_000 } });
      globalThis.AbortController = class extends Original {
        constructor() {
          super();
          controllers++;
        }
      };
      let received = 0;
      for await (const chunk of response.body!) received += chunk.byteLength;
      globalThis.AbortController = Original;
      t.equal(received, chunks, 'every chunk arrives');
      t.ok(controllers < 5, `reading ${chunks} chunks created ${controllers} abort controllers`);
    } finally {
      globalThis.AbortController = Original;
      await client.close();
      await server.close();
    }
  });
  it('applies headers/body-idle deadlines and content decoding policy', async (t) => {
    let releaseHeaders!: () => void;
    const headersGate = new Promise<void>((resolve) => {
      releaseHeaders = resolve;
    });
    let releaseBody!: () => void;
    const bodyGate = new Promise<void>((resolve) => {
      releaseBody = resolve;
    });
    const packed = compress(new TextEncoder().encode('compressed'), { format: 'gzip' });
    const server = serveHttp({ port: 0 }, async (request) => {
      const path = new URL(request.url).pathname;
      if (path === '/headers-timeout') {
        await headersGate;
        return new Response('late');
      }
      if (path === '/body-timeout') {
        return new Response({
          [Symbol.asyncIterator]: async function* () {
            yield new TextEncoder().encode('first');
            await bodyGate;
            yield new TextEncoder().encode('-late');
          },
        });
      }
      return new Response(packed, { headers: { 'content-encoding': 'gzip' } });
    });
    const origin = `http://127.0.0.1:${server.port}`;
    const client = new HttpClient({ baseUrl: origin });
    try {
      await t.rejects(
        () => client.request('/connect-timeout', { timeouts: { connectTimeoutMs: 0 } }),
        (error: unknown) =>
          (error as Error).name === 'TimeoutError' &&
          /connection timeout/.test((error as Error).message),
      );
      await t.rejects(
        () => client.request('/headers-timeout', { timeouts: { headersTimeoutMs: 20 } }),
        (error: unknown) =>
          (error as Error).name === 'TimeoutError' &&
          /headers timeout/.test((error as Error).message),
      );
      // Hold virtual time until each successful I/O step has completed, then
      // advance the deadline being tested without a 20ms wall-clock race.
      const clock = new VirtualTimerQueue(0);
      loop._setVirtualTimerQueue(clock, () => true);
      try {
        const idle = await client.request('/body-timeout', {
          timeouts: { bodyIdleTimeoutMs: 20 },
        });
        const iterator = idle.body![Symbol.asyncIterator]();
        t.equal(new TextDecoder().decode((await iterator.next()).value), 'first');
        const idleRejected = t.rejects(
          () => iterator.next(),
          (error: unknown) =>
            (error as Error).name === 'TimeoutError' &&
            /body idle timeout/.test((error as Error).message),
        );
        t.equal(clock.earliest(), 20, 'body idle deadline is armed for the next chunk');
        clock.advance();
        await idleRejected;

        const total = await client.request('/body-timeout', { timeouts: { timeoutMs: 20 } });
        t.equal(total.session.capacity.active, 1, 'unread response holds its slot');
        t.equal(clock.earliest(), clock.now() + 20, 'total deadline remains armed after headers');
        clock.advance();
        await Promise.resolve();
        t.equal(total.session.capacity.active, 0, 'total timeout releases an unread response');
      } finally {
        loop._setVirtualTimerQueue(null);
      }
      const decoded = await client.request('/compressed');
      t.equal(await decoded.text(), 'compressed');
      const encoded = await client.request('/compressed', { decompress: false });
      t.equal(encoded.headers.get('content-encoding'), 'gzip');
      t.deepEqual(await encoded.bytes(), packed);
    } finally {
      releaseHeaders();
      releaseBody();
      await client.close();
      await server.close();
    }
  });
  it('accepts the deprecated unsuffixed timeout keys as aliases', async (t) => {
    t.deepEqual(
      normalizeHttpClientTimeouts({ connect: 1, headers: 2, bodyIdle: 3, total: 4 }),
      { connectTimeoutMs: 1, headersTimeoutMs: 2, bodyIdleTimeoutMs: 3, timeoutMs: 4 },
      'legacy keys map onto the canonical names',
    );
    t.deepEqual(
      normalizeHttpClientTimeouts({ total: 4, timeoutMs: 9, headers: 2 }),
      { headersTimeoutMs: 2, timeoutMs: 9 },
      'the Ms spelling wins when both are present',
    );
    t.deepEqual(normalizeHttpClientTimeouts(undefined), {});
    t.deepEqual(
      normalizeHttpClientTimeouts({ unreadBodyTimeoutMs: 7 }),
      { unreadBodyTimeoutMs: 7 },
      'the unread-body timeout survives normalization',
    );
    const configured = new HttpClient({ timeouts: { total: 50, connect: 10 } });
    t.deepEqual(configured.timeouts, { connectTimeoutMs: 10, timeoutMs: 50 });
    const legacy = configured.timeouts as {
      total?: number | undefined;
      connect?: number | undefined;
      headers?: number | undefined;
    };
    t.equal(legacy.total, 50, 'the pre-rename total key stays readable');
    t.equal(legacy.connect, 10, 'the pre-rename connect key stays readable');
    t.equal(legacy.headers, undefined, 'an unset phase stays undefined under its old key');
    t.deepEqual(
      Object.keys(configured.timeouts).sort(),
      ['connectTimeoutMs', 'timeoutMs'],
      'old keys are not enumerated',
    );
    // Modules are strict, so a getter-only alias would throw on assignment.
    legacy.total = 75;
    t.equal(configured.timeouts.timeoutMs, 75, 'writing an old key updates its canonical key');
    legacy.connect = undefined;
    t.deepEqual(configured.timeouts, { timeoutMs: 75 }, 'clearing an old key clears the phase');
    await configured.close();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const server = serveHttp({ port: 0 }, async () => {
      await gate;
      return new HttpResponse('late');
    });
    const client = new HttpClient({ baseUrl: `http://127.0.0.1:${server.port}` });
    try {
      await t.rejects(
        () => client.request('/', { timeouts: { headers: 20 } }),
        (error: unknown) =>
          (error as Error).name === 'TimeoutError' &&
          /headers timeout after 20ms/.test((error as Error).message),
      );
    } finally {
      release();
      await client.close();
      await server.close();
    }
  });
  it('retries only replayable idempotent requests after a stale pooled connection', async (t) => {
    const server = serveHttp(
      { port: 0, idleTimeoutMs: 5 },
      async (request) => new Response(new URL(request.url).pathname),
    );
    const client = new HttpClient({
      baseUrl: `http://127.0.0.1:${server.port}`,
      retry: { attempts: 2 },
    });
    try {
      const first = await client.request('/first');
      await first.discard();
      await loop.timeout(20);
      const retried = await client.request('/retried');
      t.equal(await retried.text(), '/retried');
      t.equal(retried.request.attempt, 2);
    } finally {
      await client.close();
      await server.close();
    }
  });
  it('retries 429/503 responses after the Retry-After delay and reports the attempt', async (t) => {
    const hits: Array<{ path: string; at: number }> = [];
    const server = serveHttp({ port: 0 }, async (request) => {
      const path = new URL(request.url).pathname;
      hits.push({ path, at: performance.now() });
      const count = hits.filter((hit) => hit.path === path).length;
      if (path === '/limited' && count === 1)
        return new HttpResponse('slow down', { status: 429, headers: { 'retry-after': '1' } });
      if (path === '/unavailable' && count < 3) return new HttpResponse('busy', { status: 503 });
      if (path === '/post') return new HttpResponse('nope', { status: 503 });
      return new HttpResponse(`ok ${count}`);
    });
    const events: RetryEvent[] = [];
    const handle = topic<RetryEvent>(RETRY_TOPIC).subscribe((event) => {
      if (event.name === 'fino:net/http/client') events.push(event);
    });
    const client = new HttpClient({
      baseUrl: `http://127.0.0.1:${server.port}`,
      retry: { maxAttempts: 3, baseDelayMs: 10, jitter: 'none' },
    });
    try {
      const limited = await client.request('/limited');
      t.equal(await limited.text(), 'ok 2');
      t.equal(limited.request.attempt, 2);
      const waited = hits[1]!.at - hits[0]!.at;
      t.ok(waited >= 900, `Retry-After: 1 delayed the replay (${waited.toFixed(0)}ms)`);

      const unavailable = await client.request('/unavailable');
      t.equal(await unavailable.text(), 'ok 3');
      t.deepEqual(
        events.map((event) => [event.delayMs, event.retryAfter]),
        [
          [1000, true],
          [10, false],
          [20, false],
        ],
        'Retry-After wins when present; backoff otherwise',
      );

      const post = await client.request('/post', { method: 'POST', body: 'x' });
      t.equal(post.status, 503, 'non-idempotent requests are never replayed');
      await post.discard();
      t.equal(hits.filter((hit) => hit.path === '/post').length, 1);
    } finally {
      handle.dispose();
      await client.close();
      await server.close();
    }
  });
  it('returns the response when Retry-After exceeds maxRetryAfterMs and aborts a pending wait', async (t) => {
    let calls = 0;
    const server = serveHttp({ port: 0 }, async () => {
      calls++;
      return new HttpResponse('later', { status: 503, headers: { 'retry-after': '120' } });
    });
    const client = new HttpClient({
      baseUrl: `http://127.0.0.1:${server.port}`,
      retry: { maxAttempts: 4, maxRetryAfterMs: 5_000 },
    });
    try {
      const res = await client.request('/');
      t.equal(res.status, 503);
      t.equal(await res.text(), 'later', 'the final response body is intact');
      t.equal(calls, 1, 'a 120s Retry-After beyond maxRetryAfterMs is not waited for');
      // Abort only once the 120s wait has begun, however slow the first attempt is.
      const controller = new AbortController();
      const reason = new Error('caller gave up');
      const waits: RetryEvent[] = [];
      const handle = topic<RetryEvent>(RETRY_TOPIC).subscribe((event) => {
        if (event.name !== 'fino:net/http/client') return;
        waits.push(event);
        setTimeout(() => controller.abort(reason), 5);
      });
      const started = performance.now();
      const aborted = await client
        .request('/', {
          retry: { maxAttempts: 2, statuses: [503], maxRetryAfterMs: Infinity },
          signal: controller.signal,
        })
        .then(
          () => undefined,
          (error: unknown) => error,
        )
        .finally(() => handle.dispose());
      t.equal(aborted, reason, 'an abort during a Retry-After wait rejects with its reason');
      t.deepEqual(
        waits.map((event) => event.delayMs),
        [120_000],
        'the abort landed during the Retry-After wait',
      );
      t.ok(performance.now() - started < 60_000, 'the 120s wait was cut short');
      t.equal(calls, 2, 'no attempt ran after the abort');
    } finally {
      await client.close();
      await server.close();
    }
  });
  it('keeps the legacy attempts-only policy: no status retries and no backoff', async (t) => {
    let calls = 0;
    const server = serveHttp({ port: 0 }, async () => {
      calls++;
      return new HttpResponse('busy', { status: 503, headers: { 'retry-after': '0' } });
    });
    const events: RetryEvent[] = [];
    const handle = topic<RetryEvent>(RETRY_TOPIC).subscribe((event) => {
      if (event.name === 'fino:net/http/client') events.push(event);
    });
    const client = new HttpClient({
      baseUrl: `http://127.0.0.1:${server.port}`,
      retry: { attempts: 3 },
    });
    try {
      const res = await client.request('/');
      t.equal(res.status, 503, 'the 503 comes straight back');
      t.equal(res.request.attempt, 1);
      await res.discard();
      t.equal(calls, 1, 'attempts alone never replays a response');
      const optedIn = await client.request('/', { retry: { statuses: [503] } });
      await optedIn.discard();
      t.equal(calls, 4, 'naming a new field opts in to status retries');
      t.deepEqual(
        events.map((event) => event.retryAfter),
        [true, true],
      );
    } finally {
      handle.dispose();
      await client.close();
      await server.close();
    }
  });
  it('returns the response for an unbounded Retry-After even without a limit', async (t) => {
    let calls = 0;
    const server = serveHttp({ port: 0 }, async () => {
      calls++;
      return new HttpResponse('never', {
        status: 503,
        headers: { 'retry-after': '9'.repeat(400) },
      });
    });
    const client = new HttpClient({
      baseUrl: `http://127.0.0.1:${server.port}`,
      retry: { maxAttempts: 3, maxRetryAfterMs: Infinity },
    });
    try {
      const res = await client.request('/');
      t.equal(res.status, 503);
      await res.discard();
      t.equal(calls, 1, 'an overflowing Retry-After is not retried after a short backoff');
    } finally {
      await client.close();
      await server.close();
    }
  });
});
describe('HttpClient protocol sessions', { exclusive: true }, () => {
  it(
    'streams H2 responses before EOF and can discard one without closing the connection',
    { skip: skipH2 },
    async (t) => {
      await _resetFetchH2Pool();
      let releaseStream!: () => void;
      const streamGate = new Promise<void>((resolve) => {
        releaseStream = resolve;
      });
      let releaseDiscard!: () => void;
      const discardGate = new Promise<void>((resolve) => {
        releaseDiscard = resolve;
      });
      const server = serveHttp(
        {
          port: 0,
          tls: {
            cert: CERT_PATH,
            key: KEY_PATH,
          },
        },
        async (request) => {
          const path = new URL(request.url).pathname;
          if (path === '/stream') {
            async function* body() {
              yield new TextEncoder().encode('first');
              await streamGate;
              yield new TextEncoder().encode('-second');
            }
            return new Response(body());
          }
          if (path === '/discard') {
            async function* body() {
              yield new TextEncoder().encode('started');
              await discardGate;
              yield new TextEncoder().encode('-late');
            }
            return new Response(body());
          }
          return new Response('reused');
        },
      );
      const origin = `https://127.0.0.1:${server.port}`;
      const client = new HttpClient({
        baseUrl: origin,
        protocols: ['h2'],
        tls: { rejectUnauthorized: false },
      });
      try {
        const streaming = await withTimeout(
          client.request('/stream'),
          'HttpClient waited for H2 response EOF',
          250,
        );
        const iterator = streaming.body![Symbol.asyncIterator]();
        const first = await withTimeout(
          iterator.next(),
          'first H2 response chunk was not readable before EOF',
          250,
        );
        t.equal(new TextDecoder().decode(first.value), 'first');
        releaseStream();
        const second = await iterator.next();
        const end = await iterator.next();
        t.equal(new TextDecoder().decode(second.value), '-second');
        t.equal(end.done, true);

        const discarded = await withTimeout(
          client.request('/discard'),
          'discardable H2 response did not resolve at headers',
          250,
        );
        await discarded.close();
        const reused = await client.request('/after-discard');
        t.equal(await reused.text(), 'reused', 'discard keeps the H2 connection reusable');
        t.ok(_fetchH2PoolHas(origin), 'pooled H2 connection remains available');
      } finally {
        releaseStream();
        releaseDiscard();
        await client.close();
        await server.close();
        await _resetFetchH2Pool();
      }
    },
  );
  it(
    'HTTPS requests reuse the H2 pool and expose h2 protocol metadata',
    { skip: skipH2 },
    async (t) => {
      await _resetFetchH2Pool();
      let count = 0;
      const server = serveHttp(
        {
          port: 0,
          tls: {
            cert: CERT_PATH,
            key: KEY_PATH,
          },
          idleTimeoutMs: 25,
          headersTimeoutMs: 25,
        },
        async () => new Response(`h2:${++count}`),
      );
      const origin = `https://127.0.0.1:${server.port}`;
      const client = new HttpClient({
        baseUrl: origin,
        protocols: ['h2', 'http/1.1'],
        tls: { rejectUnauthorized: false },
      });
      try {
        const first = await client.request('/one');
        const connectionId = first.connection?.id;
        t.equal(first.protocol, 'h2');
        t.equal(first.session.protocol, 'h2');
        t.equal(await first.text(), 'h2:1');
        t.ok(_fetchH2PoolHas(origin), 'pool entry created');
        const second = await client.request('/two');
        t.equal(second.protocol, 'h2');
        t.equal(await second.text(), 'h2:2');
        t.ok(_fetchH2PoolHas(origin), 'pool entry reused');
        t.equal(second.connection?.id, connectionId);
        t.equal(second.connection?.reused, true);
        t.ok(typeof second.connection?.streamId === 'number');
      } finally {
        await client.close();
        await server.close();
        await _resetFetchH2Pool();
      }
    },
  );
  it(
    'h2 preference with an http/1.1 entry negotiates down against an HTTP/1.1-only TLS peer',
    { skip: skipH2 },
    async (t) => {
      await _resetFetchH2Pool();
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      let count = 0;
      const server = serveHttp(
        { port: 0, tls: { cert: CERT_PATH, key: KEY_PATH, protocols: ['http/1.1'] } },
        async (request) => {
          if (new URL(request.url).pathname === '/slow') await gate;
          return new HttpResponse(`h1:${++count}`);
        },
      );
      const client = new HttpClient({
        baseUrl: `https://127.0.0.1:${server.port}`,
        protocols: ['h2', 'http/1.1'],
        tls: { rejectUnauthorized: false },
      });
      try {
        const first = await client.request('/one');
        t.equal(first.protocol, 'http/1.1', 'response reports the negotiated protocol');
        t.equal(first.session.protocol, 'h2', 'session keeps its preferred protocol');
        t.equal(first.connection?.alpnProtocol, 'http/1.1');
        t.equal(first.connection?.transport, 'tls');
        t.equal(await first.text(), 'h1:1');
        t.ok(!_fetchH2PoolHas(`https://127.0.0.1:${server.port}`), 'no H2 pool entry');

        const slow = client.request('/slow');
        const queued = client.request('/queued');
        await Promise.resolve();
        t.deepEqual(
          first.session.capacity,
          { connections: 1, active: 1, pending: 1, limit: 1 },
          'a negotiated-down slot admits one request at a time',
        );
        release();
        // An unread HTTP/1.1 response holds its slot, so drain each in order.
        const a = await slow;
        t.equal(await a.text(), 'h1:2');
        const b = await queued;
        t.equal(await b.text(), 'h1:3');
        t.equal(a.connection?.id, first.connection?.id, 'slot reuses its one connection');
        t.equal(
          b.connection?.id,
          first.connection?.id,
          'queued request reuses the same connection',
        );
        t.equal(b.connection?.reused, true);
      } finally {
        release();
        await client.close();
        await server.close();
        await _resetFetchH2Pool();
      }
    },
  );
  it('h2-only preference still rejects an HTTP/1.1-only TLS peer', { skip: skipH2 }, async (t) => {
    await _resetFetchH2Pool();
    const server = serveHttp(
      { port: 0, tls: { cert: CERT_PATH, key: KEY_PATH, protocols: ['http/1.1'] } },
      async () => new HttpResponse('h1'),
    );
    const client = new HttpClient({
      baseUrl: `https://127.0.0.1:${server.port}`,
      protocols: ['h2'],
      tls: { rejectUnauthorized: false },
    });
    try {
      await t.rejects(() => client.request('/'), /ALPN did not negotiate h2/);
    } finally {
      await client.close();
      await server.close();
      await _resetFetchH2Pool();
    }
  });
  it(
    'reconnect admits one request per slot until the new connection multiplexes',
    {
      skip: skipH2,
    },
    async (t) => {
      await _resetFetchH2Pool();
      const server = serveHttp(
        { port: 0, tls: { cert: CERT_PATH, key: KEY_PATH } },
        async () => new HttpResponse('ok'),
      );
      const client = new HttpClient({
        baseUrl: `https://127.0.0.1:${server.port}`,
        protocols: ['h2', 'http/1.1'],
        maxConcurrentStreams: 8,
        tls: { rejectUnauthorized: false },
      });
      try {
        const session = await client.session(`https://127.0.0.1:${server.port}`);
        t.equal(session.capacity.limit, 1, 'unproven slot admits one request');
        const first = await session.request({ path: '/' });
        t.equal(first.protocol, 'h2');
        await first.text();
        t.equal(session.capacity.limit, 8, 'h2 slot multiplexes after the first response');
        await session.reconnect({ reason: 'test' });
        t.equal(session.capacity.limit, 1, 'replacement connection must renegotiate');
        const again = await session.request({ path: '/' });
        t.equal(again.protocol, 'h2');
        await again.text();
        t.equal(session.capacity.limit, 8);
      } finally {
        await client.close();
        await server.close();
        await _resetFetchH2Pool();
      }
    },
  );
  it(
    'negotiating sessions stay on their TLS slot when the origin advertises Alt-Svc h3',
    { skip: skipH2 || skipH3 },
    async (t) => {
      await _resetFetchH2Pool();
      await _resetFetchH3Pool();
      await _resetFetchAltSvc();
      let tlsRequests = 0;
      let h3Requests = 0;
      const server = serve(
        {
          port: 0,
          hostname: '127.0.0.1',
          tls: { cert: CERT_PATH, key: KEY_PATH, protocols: ['http/1.1'] },
          h3: true,
        },
        async (incoming) => {
          const accepted = (await incoming.accept()) as AcceptedHttpRequest;
          if (incoming.protocol === 'h3') {
            h3Requests++;
            await accepted.respond(new HttpResponse('h3'));
            return;
          }
          await accepted.respond(
            new HttpResponse(`tls:${++tlsRequests}`, {
              headers: { 'alt-svc': `h3=":${server.port}"; ma=60` },
            }),
          );
        },
      );
      await server.ready;
      const origin = `https://127.0.0.1:${server.port}`;
      const client = new HttpClient({
        baseUrl: origin,
        protocols: ['h2', 'http/1.1'],
        tls: { rejectUnauthorized: false },
      });
      // Default (negotiating) clients do not follow Alt-Svc to h3 either.
      const negotiating = new HttpClient({ baseUrl: origin, tls: { rejectUnauthorized: false } });
      try {
        const first = await client.request('/one');
        t.equal(await first.text(), 'tls:1');
        t.ok(_fetchAltSvcHas(origin), 'Alt-Svc entry is cached');
        const second = await client.request('/two');
        t.equal(second.protocol, 'http/1.1');
        t.equal(await second.text(), 'tls:2', 'HttpClient slot ignores the Alt-Svc upgrade');
        const third = await negotiating.request('/three');
        t.equal(third.session.protocol, 'auto');
        t.equal(third.protocol, 'http/1.1', 'negotiating slot ignores the Alt-Svc upgrade');
        t.equal(await third.text(), 'tls:3');
        t.equal(h3Requests, 0);
      } finally {
        await client.close();
        await negotiating.close();
        await _resetFetchH3Pool();
        await _resetFetchAltSvc();
        await _resetFetchH2Pool();
        await server.close();
      }
    },
  );
  it(
    'drops a new h2 connection from the pool when its first request is aborted',
    { skip: skipH2 },
    async (t) => {
      let entered!: () => void;
      const firstEntered = new Promise<void>((resolve) => {
        entered = resolve;
      });
      let release!: () => void;
      const released = new Promise<void>((resolve) => {
        release = resolve;
      });
      const server = serveHttp({ port: 0, tls: { cert: CERT_PATH, key: KEY_PATH } }, (async (
        request: Request,
      ) => {
        if (new URL(request.url).pathname === '/hang') {
          entered();
          await released;
        }
        return new Response('ok');
      }) as never);
      await _resetFetchH2Pool();
      const origin = `https://127.0.0.1:${server.port}`;
      const init = { tls: { rejectUnauthorized: false }, protocol: 'h2' } as RequestInit;
      try {
        const controller = new AbortController();
        const first = fetch(`${origin}/hang`, { ...init, signal: controller.signal });
        await withTimeout(firstEntered, 'the first request never reached the server', 5e3);
        controller.abort(new Error('first request abandoned'));
        await t.rejects(
          () => withTimeout(first, 'the aborted request never settled', 5e3),
          /first request abandoned/,
        );
        t.notOk(
          _fetchH2PoolHas(origin),
          'the connection that failed its first request is not pooled',
        );
        release();
        const second = await withTimeout(
          fetch(`${origin}/ok`, init),
          'the second request did not complete',
          5e3,
        );
        t.equal(await second.text(), 'ok', 'the next request gets a fresh connection');
      } finally {
        release();
        await withTimeout(_resetFetchH2Pool(), 'resetting the h2 pool hung', 5e3);
        await withTimeout(server.close(), 'server close hung', 5e3);
      }
    },
  );
  it(
    'altSvc: true lets negotiating sessions follow Alt-Svc to h3',
    { skip: skipH2 || skipH3 },
    async (t) => {
      await _resetFetchH3Pool();
      await _resetFetchAltSvc();
      let h3Requests = 0;
      const server = serve(
        {
          port: 0,
          hostname: '127.0.0.1',
          tls: { cert: CERT_PATH, key: KEY_PATH, protocols: ['http/1.1'] },
          h3: true,
        },
        async (incoming) => {
          const accepted = (await incoming.accept()) as AcceptedHttpRequest;
          if (incoming.protocol === 'h3') {
            h3Requests++;
            await accepted.respond(new Response('h3') as never);
            return;
          }
          await accepted.respond(
            new HttpResponse('tls', { headers: { 'alt-svc': `h3=":${server.port}"; ma=60` } }),
          );
        },
      );
      await server.ready;
      const origin = `https://127.0.0.1:${server.port}`;
      const client = new HttpClient({
        baseUrl: origin,
        tls: { rejectUnauthorized: false },
        altSvc: true,
      });
      try {
        t.equal(await (await client.request('/one')).text(), 'tls');
        const second = await client.request('/two');
        t.equal(second.protocol, 'h3', 'the opted-in client upgrades to the advertised h3');
        t.equal(await second.text(), 'h3');
        t.equal(second.connection?.protocol, 'h3');
        t.equal(h3Requests, 1);
      } finally {
        await client.close();
        await _resetFetchH3Pool();
        await _resetFetchAltSvc();
        await server.close();
      }
    },
  );
  it(
    'fetch sends string-bodied POSTs over an Alt-Svc h3 upgrade with the h1/h2 headers',
    { skip: skipH3 },
    async (t) => {
      await _resetFetchAltSvc();
      const seen: Array<Record<string, string | null>> = [];
      const server = serve(
        {
          port: 0,
          hostname: '127.0.0.1',
          tls: { cert: CERT_PATH, key: KEY_PATH, protocols: ['http/1.1'] },
          h3: true,
        },
        async (incoming) => {
          const accepted = (await incoming.accept()) as AcceptedHttpRequest;
          if (incoming.protocol === 'h3') {
            const request = accepted.request;
            seen.push({
              method: request.method,
              contentType: request.headers.get('content-type'),
              acceptEncoding: request.headers.get('accept-encoding'),
              referer: request.headers.get('referer'),
              body: await request.text(),
            });
            await accepted.respond(new Response('h3') as never);
            return;
          }
          await accepted.respond(
            new HttpResponse('tls', { headers: { 'alt-svc': `h3=":${server.port}"; ma=60` } }),
          );
        },
      );
      await server.ready;
      const origin = `https://127.0.0.1:${server.port}`;
      try {
        const init = { tls: { rejectUnauthorized: false } } as never;
        t.equal(await (await pooledFetch(`${origin}/learn`, init)).text(), 'tls');
        const response = await pooledFetch(`${origin}/post`, {
          ...(init as object),
          method: 'POST',
          body: 'hello',
          referrer: `${origin}/page`,
        } as never);
        t.equal(await response.text(), 'h3', 'the POST went over the advertised h3');
        t.deepEqual(seen, [
          {
            method: 'POST',
            contentType: 'text/plain;charset=UTF-8',
            acceptEncoding: seen[0]?.acceptEncoding ?? null,
            referer: `${origin}/page`,
            body: 'hello',
          },
        ]);
        t.ok(seen[0]?.acceptEncoding?.includes('gzip'), 'default Accept-Encoding is sent');
      } finally {
        await _resetFetchAltSvc();
        await server.close();
      }
    },
  );
  it(
    'a quic init verifies the certificate unless tls.rejectUnauthorized is false',
    { skip: skipH3 },
    async (t) => {
      const server = await h3Serve(
        { hostname: '127.0.0.1', port: 0, certificateFile: CERT_PATH, privateKeyFile: KEY_PATH },
        () => new Response('ok'),
      );
      const strict = new HttpClient({ protocols: ['h3'] });
      const lax = new HttpClient({ protocols: ['h3'], tls: { rejectUnauthorized: false } });
      try {
        const url = `https://127.0.0.1:${server.port}/`;
        await t.rejects(
          () => strict.request(url, { quic: { connection: {} } } as never),
          null,
          'the self-signed certificate is rejected by default',
        );
        const ok = await lax.request(url, { quic: { connection: {} } } as never);
        t.equal(await ok.text(), 'ok');
      } finally {
        await strict.close();
        await lax.close();
        await _resetFetchH3Pool();
        await server.close();
      }
    },
  );
  it(
    'Alt-Svc h3 keeps the caller quic connection options and refreshes idle time at body end',
    { skip: skipH3 },
    async (t) => {
      await _resetFetchAltSvc();
      const server = serve(
        {
          port: 0,
          hostname: '127.0.0.1',
          tls: { cert: CERT_PATH, key: KEY_PATH, protocols: ['http/1.1'] },
          h3: true,
        },
        async (incoming) => {
          const accepted = (await incoming.accept()) as AcceptedHttpRequest;
          if (incoming.protocol !== 'h3') {
            await accepted.respond(
              new HttpResponse('tls', { headers: { 'alt-svc': `h3=":${server.port}"; ma=60` } }),
            );
            return;
          }
          if (new URL(accepted.request.url).pathname !== '/slow') {
            await accepted.respond(new Response('fast') as never);
            return;
          }
          const encoder = new TextEncoder();
          const body = new ReadableStream<Uint8Array>({
            async start(controller) {
              controller.enqueue(encoder.encode('a'));
              await new Promise((resolve) => setTimeout(resolve, 1_700));
              controller.enqueue(encoder.encode('b'));
              controller.close();
            },
          });
          await accepted.respond(new Response(body as never) as never);
        },
      );
      await server.ready;
      const origin = `https://127.0.0.1:${server.port}`;
      const client = new HttpClient({
        baseUrl: origin,
        tls: { rejectUnauthorized: false },
        altSvc: true,
      });
      const quic = { connection: { maxIdleTimeoutMs: 2_000 } };
      try {
        t.equal(await (await client.request('/learn', { quic } as never)).text(), 'tls');
        const slow = await client.request('/slow', { quic } as never);
        t.equal(slow.protocol, 'h3');
        const [conn] = _fetchH3PoolConnectionsForTest(`https://127.0.0.1:${server.port}`);
        t.equal(
          conn?.localTransportParameters?.maxIdleTimeoutMs,
          2_000,
          'the Alt-Svc handshake budget did not replace the caller connection options',
        );
        t.equal(await slow.text(), 'ab');
        const next = await client.request('/fast', { quic } as never);
        t.equal(await next.text(), 'fast');
        t.equal(next.connection?.reused, true, 'idle time counts from the end of the body');
      } finally {
        await client.close();
        await _resetFetchAltSvc();
        await server.close();
      }
    },
  );
  it('a pinned h3 request marks a dead Alt-Svc alternative broken', { skip: skipH3 }, async (t) => {
    await _resetFetchAltSvc();
    const unused = Socket.listen({ family: 'ipv4', ip: '127.0.0.1', port: 0 });
    const deadPort = (unused.address as { port: number }).port;
    unused.close();
    const server = serve(
      {
        port: 0,
        hostname: '127.0.0.1',
        tls: { cert: CERT_PATH, key: KEY_PATH, protocols: ['http/1.1'] },
        h3: true,
      },
      async (incoming) => {
        const accepted = (await incoming.accept()) as AcceptedHttpRequest;
        await accepted.respond(
          incoming.protocol === 'h3'
            ? (new Response('h3') as never)
            : new HttpResponse('tls', { headers: { 'alt-svc': `h3=":${deadPort}"; ma=60` } }),
        );
      },
    );
    await server.ready;
    const origin = `https://127.0.0.1:${server.port}`;
    const tcp = new HttpClient({ baseUrl: origin, tls: { rejectUnauthorized: false } });
    const pinned = new HttpClient({
      baseUrl: origin,
      protocols: ['h3'],
      tls: { rejectUnauthorized: false },
    });
    _setFetchH3HandshakeTimeoutForTest(300);
    try {
      await (await tcp.request('/learn')).text();
      t.ok(_fetchAltSvcHas(origin), 'the dead alternative is cached');
      await t.rejects(() => pinned.request('/one'), null, 'pinned requests never fall back to TCP');
      t.notOk(_fetchAltSvcHas(origin), 'the dead alternative is skipped from now on');
      const next = await pinned.request('/two');
      t.equal(await next.text(), 'h3', "the origin's own authority answers instead");
    } finally {
      _setFetchH3HandshakeTimeoutForTest(null);
      await tcp.close();
      await pinned.close();
      await _resetFetchAltSvc();
      await server.close();
    }
  });
  it(
    'h3 sessions apply redirects and decompression exactly like other transports',
    { skip: skipH3 },
    async (t) => {
      const packed = compress(new TextEncoder().encode('compressed'), { format: 'gzip' });
      const server = await h3Serve(
        {
          hostname: '127.0.0.1',
          port: 0,
          certificateFile: CERT_PATH,
          privateKeyFile: KEY_PATH,
        },
        (request: Request) =>
          new URL(request.url).pathname === '/from'
            ? new Response(null, { status: 302, headers: { location: '/gz' } })
            : new Response(packed as never, {
                headers: { 'content-encoding': 'gzip', 'content-type': 'text/plain' },
              }),
      );
      const client = new HttpClient({ protocols: ['h3'], tls: { rejectUnauthorized: false } });
      try {
        const response = await client.request(`https://127.0.0.1:${server.port}/from`);
        t.equal(response.status, 200, 'the redirect is followed over h3');
        t.equal(response.protocol, 'h3');
        t.equal(await response.text(), 'compressed', 'the body is decompressed');
      } finally {
        await client.close();
        await _resetFetchH3Pool();
        await server.close();
      }
    },
  );
  it('streams H2 uploads before the source reaches EOF', { skip: skipH2 }, async (t) => {
    let releaseUpload!: () => void;
    const uploadGate = new Promise<void>((resolve) => {
      releaseUpload = resolve;
    });
    let sawFirst!: () => void;
    const firstChunkSeen = new Promise<void>((resolve) => {
      sawFirst = resolve;
    });
    const server = serveHttp(
      {
        port: 0,
        tls: { cert: CERT_PATH, key: KEY_PATH },
      },
      async (request) => {
        const iterator = request.body![Symbol.asyncIterator]();
        const first = await iterator.next();
        t.equal(new TextDecoder().decode(first.value), 'first');
        sawFirst();
        const second = await iterator.next();
        t.equal(new TextDecoder().decode(second.value), '-second');
        return new Response('uploaded');
      },
    );
    const client = new HttpClient({
      baseUrl: `https://127.0.0.1:${server.port}`,
      protocols: ['h2'],
      tls: { rejectUnauthorized: false },
    });
    try {
      async function* body() {
        yield new TextEncoder().encode('first');
        await uploadGate;
        yield new TextEncoder().encode('-second');
      }
      const responsePromise = client.request('/upload', { method: 'POST', body: body() });
      await withTimeout(firstChunkSeen, 'H2 upload was buffered until EOF', 250);
      releaseUpload();
      const response = await responsePromise;
      t.equal(await response.text(), 'uploaded');
    } finally {
      releaseUpload();
      await client.close();
      await server.close();
      await _resetFetchH2Pool();
    }
  });
  it(
    'explicit H3 session performs requests and reconnect preserves session identity',
    { skip: skipH3 },
    async (t) => {
      let count = 0;
      const server = await h3Serve(
        {
          port: 0,
          hostname: '127.0.0.1',
          certificateFile: CERT_PATH,
          privateKeyFile: KEY_PATH,
        },
        (request) => new Response(`h3:${new URL(request.url).pathname}:${++count}`),
      );
      const client = new HttpClient({ tls: { rejectUnauthorized: false } });
      try {
        const session = await client.session(`https://127.0.0.1:${server.port}`, {
          protocol: 'h3',
        });
        const first = await session.request({ path: '/one' });
        t.equal(first.protocol, 'h3');
        t.equal(first.session.id, session.id);
        t.equal(await first.text(), 'h3:/one:1');
        await session.reconnect({ reason: 'test' });
        const second = await session.request({ path: '/two' });
        t.equal(second.protocol, 'h3');
        t.equal(second.session.id, session.id);
        t.equal(await second.text(), 'h3:/two:2');
        t.notEqual(
          first.connection?.id,
          second.connection?.id,
          'reconnect replaces transport identity',
        );
      } finally {
        await client.close();
        await server.close();
      }
    },
  );
  it('explicit H3 session reuses one transport until reconnect', { skip: skipH3 }, async (t) => {
    const server = await h3Serve(
      {
        port: 0,
        hostname: '127.0.0.1',
        certificateFile: CERT_PATH,
        privateKeyFile: KEY_PATH,
      },
      (request) => new Response(`h3:${new URL(request.url).pathname}`),
    );
    const client = new HttpClient({ tls: { rejectUnauthorized: false } });
    try {
      const session = await client.session(`https://127.0.0.1:${server.port}`, { protocol: 'h3' });
      const first = await session.request({ path: '/one' });
      const firstConnectionId = first.connection?.id;
      t.equal(await first.text(), 'h3:/one');
      const second = await session.request({ path: '/two' });
      t.equal(await second.text(), 'h3:/two');
      t.equal(
        second.connection?.id,
        firstConnectionId,
        'sequential H3 requests reuse the active transport',
      );
      await session.reconnect({ reason: 'test' });
      const third = await session.request({ path: '/three' });
      t.equal(await third.text(), 'h3:/three');
      t.notEqual(
        third.connection?.id,
        firstConnectionId,
        'reconnect replaces the active transport',
      );
    } finally {
      await client.close();
      await server.close();
    }
  });
  it(
    'cancels H3 response streams without closing their connection',
    { skip: skipH3 },
    async (t) => {
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const server = await h3Serve(
        {
          port: 0,
          hostname: '127.0.0.1',
          certificateFile: CERT_PATH,
          privateKeyFile: KEY_PATH,
        },
        (request) => {
          if (new URL(request.url).pathname === '/slow') {
            return new Response({
              [Symbol.asyncIterator]: async function* () {
                yield new TextEncoder().encode('started');
                await gate;
                yield new TextEncoder().encode('-late');
              },
            });
          }
          return new Response('reused');
        },
      );
      const client = new HttpClient({
        protocols: ['h3'],
        tls: { rejectUnauthorized: false },
        maxBufferedResponseBytes: 1024,
      });
      try {
        const session = await client.session(`https://127.0.0.1:${server.port}`, {
          protocol: 'h3',
        });
        const slow = await withTimeout(
          session.request({ path: '/slow' }),
          'H3 waited for body EOF',
        );
        const connectionId = slow.connection?.id;
        await slow.discard('cancel');
        const reused = await session.request({ path: '/after' });
        t.equal(await reused.text(), 'reused');
        t.equal(reused.connection?.id, connectionId);
        t.equal(reused.connection?.reused, true);
        const controller = new AbortController();
        const aborted = await session.request({ path: '/slow', signal: controller.signal });
        const abortedBody = aborted.text();
        controller.abort(new Error('stop H3 body'));
        await t.rejects(() => abortedBody, /stop H3 body/);
        const afterAbort = await session.request({ path: '/after-abort' });
        t.equal(await afterAbort.text(), 'reused');
        t.equal(afterAbort.connection?.id, connectionId);
      } finally {
        release();
        await client.close();
        await server.close();
      }
    },
  );
  it('resets only the stream whose H3 response body fails', { skip: skipH3 }, async (t) => {
    // nghttp3's read_data callback treats any error as fatal to the whole
    // connection, so a failing body must cancel just its own stream.
    const server = await h3Serve(
      {
        port: 0,
        hostname: '127.0.0.1',
        certificateFile: CERT_PATH,
        privateKeyFile: KEY_PATH,
      },
      (request) => {
        if (new URL(request.url).pathname !== '/broken') return new Response('healthy');
        return new Response({
          [Symbol.asyncIterator]: async function* () {
            yield new TextEncoder().encode('partial');
            throw new Error('producer failed');
          },
        } as never);
      },
    );
    const client = new HttpClient({ protocols: ['h3'], tls: { rejectUnauthorized: false } });
    try {
      const session = await client.session(`https://127.0.0.1:${server.port}`, {
        protocol: 'h3',
      });
      const first = await session.request({ path: '/first' });
      t.equal(await first.text(), 'healthy');
      const connectionId = first.connection?.id;
      const broken = await session.request({ path: '/broken' });
      // main rejects within milliseconds; a missing RESET_STREAM leaves the
      // read hanging until the idle timeout. The bound's own error must not
      // be what satisfies the rejection.
      await t.rejects(
        () => withTimeout(broken.text(), 'broken body never settled', 1e3),
        (error) => !/never settled/.test(String(error)),
        'the broken stream is reset, not left to time out',
      );
      const after = await session.request({ path: '/after' });
      t.equal(await after.text(), 'healthy', 'the connection still serves requests');
      t.equal(after.connection?.id, connectionId, 'on the same connection');
    } finally {
      await client.close();
      await server.close();
    }
  });
  it('sends a ReadableStream request body over h3', { skip: skipH3 }, async (t) => {
    const server = await h3Serve(
      {
        port: 0,
        hostname: '127.0.0.1',
        certificateFile: CERT_PATH,
        privateKeyFile: KEY_PATH,
      },
      async (request) => new Response(`got ${await request.text()}`),
    );
    const client = new HttpClient({ protocols: ['h3'], tls: { rejectUnauthorized: false } });
    try {
      const session = await client.session(`https://127.0.0.1:${server.port}`, {
        protocol: 'h3',
      });
      const encoder = new TextEncoder();
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(encoder.encode('streamed '));
          controller.enqueue(encoder.encode('body'));
          controller.close();
        },
      });
      const response = await session.request({ path: '/', method: 'POST', body, duplex: 'half' });
      t.equal(response.protocol, 'h3');
      t.equal(await response.text(), 'got streamed body');
    } finally {
      await client.close();
      await server.close();
    }
  });
  it('resets an unread H3 response that exceeds its buffer bound', { skip: skipH3 }, async (t) => {
    const server = await h3Serve(
      {
        port: 0,
        hostname: '127.0.0.1',
        certificateFile: CERT_PATH,
        privateKeyFile: KEY_PATH,
      },
      (request) =>
        new Response(
          new URL(request.url).pathname === '/large' ? new Uint8Array(64).fill(65) : 'ok',
        ),
    );
    const client = new HttpClient({
      protocols: ['h3'],
      tls: { rejectUnauthorized: false },
      maxBufferedResponseBytes: 4,
    });
    try {
      const session = await client.session(`https://127.0.0.1:${server.port}`, {
        protocol: 'h3',
      });
      const large = await session.request({ path: '/large' });
      const connectionId = large.connection?.id;
      await t.rejects(() => large.bytes(), /buffer exceeded|buffered byte limit/);
      const after = await session.request({ path: '/after' });
      t.equal(await after.text(), 'ok');
      t.equal(after.connection?.id, connectionId);
    } finally {
      await client.close();
      await server.close();
    }
  });
});
describe('HttpClient default protocol negotiation', { exclusive: true }, () => {
  it(
    'offers h2 through ALPN by default and multiplexes once the server selects it',
    { skip: skipH2 },
    async (t) => {
      await _resetFetchH2Pool();
      const server = serveHttp(
        { port: 0, tls: { cert: CERT_PATH, key: KEY_PATH } },
        async () => new WireResponse('ok'),
      );
      const client = new HttpClient({
        baseUrl: `https://127.0.0.1:${server.port}`,
        maxConcurrentStreams: 8,
        tls: { rejectUnauthorized: false },
      });
      try {
        const session = await client.session(`https://127.0.0.1:${server.port}`);
        t.equal(session.protocol, 'auto', 'unconfigured clients negotiate');
        t.equal(session.capacity.limit, 1, 'an unproven slot admits one request');
        const res = await client.request('/');
        t.equal(res.session, session, 'request() shares the negotiating session');
        t.equal(res.protocol, 'h2', 'server selected h2 from the ALPN offer');
        t.equal(res.connection?.alpnProtocol, 'h2');
        t.equal(res.connection?.transport, 'tls');
        t.equal(
          session.currentConnection?.protocol,
          'h2',
          'session reports the negotiated protocol',
        );
        t.equal(await res.text(), 'ok');
        t.equal(session.capacity.limit, 8, 'negotiated h2 slot multiplexes');
      } finally {
        await client.close();
        await server.close();
        await _resetFetchH2Pool();
      }
    },
  );
  it('stays on HTTP/1.1 when the TLS server does not select h2', { skip: skipH2 }, async (t) => {
    await _resetFetchH2Pool();
    const server = serveHttp(
      { port: 0, tls: { cert: CERT_PATH, key: KEY_PATH, protocols: ['http/1.1'] } },
      async () => new WireResponse('h1'),
    );
    const client = new HttpClient({
      baseUrl: `https://127.0.0.1:${server.port}`,
      maxConcurrentStreams: 8,
      tls: { rejectUnauthorized: false },
    });
    try {
      const res = await client.request('/');
      t.equal(res.protocol, 'http/1.1');
      t.equal(res.session.protocol, 'auto');
      t.equal(res.connection?.alpnProtocol, 'http/1.1');
      t.equal(res.session.currentConnection?.protocol, 'http/1.1');
      t.equal(await res.text(), 'h1');
      t.equal(res.session.capacity.limit, 1, 'an HTTP/1.1 slot keeps one request at a time');
    } finally {
      await client.close();
      await server.close();
      await _resetFetchH2Pool();
    }
  });
  it(
    'explicit http/1.1 still pins HTTP/1.1 against an h2-capable server',
    { skip: skipH2 },
    async (t) => {
      await _resetFetchH2Pool();
      const server = serveHttp(
        { port: 0, tls: { cert: CERT_PATH, key: KEY_PATH } },
        async () => new WireResponse('pinned'),
      );
      const client = new HttpClient({
        baseUrl: `https://127.0.0.1:${server.port}`,
        protocols: ['http/1.1'],
        tls: { rejectUnauthorized: false },
      });
      try {
        const res = await client.request('/');
        t.equal(res.session.protocol, 'http/1.1');
        t.equal(res.protocol, 'http/1.1', 'h2 is never offered');
        t.equal(res.connection?.alpnProtocol, 'http/1.1');
        t.equal(await res.text(), 'pinned');
        const auto = await client.session(`https://127.0.0.1:${server.port}`, { protocol: 'auto' });
        t.notEqual(auto, res.session, "an explicit 'auto' session is keyed separately");
        const negotiated = await auto.request({ path: '/' });
        t.equal(negotiated.protocol, 'h2');
        await negotiated.text();
      } finally {
        await client.close();
        await server.close();
        await _resetFetchH2Pool();
      }
    },
  );
  it('keeps cleartext on HTTP/1.1 and never sends the deprecated h2c upgrade', async (t) => {
    const seen: Array<{
      upgrade: string | null;
      settings: string | null;
      connection: string | null;
    }> = [];
    // The server would accept the upgrade, so its absence is the client's choice.
    const server = serveHttp({ port: 0, allowH2cUpgrade: true }, async (request) => {
      seen.push({
        upgrade: request.headers.get('upgrade'),
        settings: request.headers.get('http2-settings'),
        connection: request.headers.get('connection'),
      });
      return new WireResponse('plain');
    });
    for (const protocols of [undefined, []] as const) {
      const client = new HttpClient({
        baseUrl: `http://127.0.0.1:${server.port}`,
        ...(protocols === undefined ? {} : { protocols }),
      });
      try {
        const res = await client.request('/');
        t.equal(res.session.protocol, 'auto', 'omitted or empty protocols negotiate');
        t.equal(res.protocol, 'http/1.1');
        t.equal(res.connection?.transport, 'tcp');
        t.equal(res.connection?.alpnProtocol, null);
        t.equal(await res.text(), 'plain');
      } finally {
        await client.close();
      }
    }
    await server.close();
    t.equal(seen.length, 2);
    for (const request of seen) {
      t.equal(request.upgrade, null, 'no Upgrade: h2c');
      t.equal(request.settings, null, 'no HTTP2-Settings');
      t.ok(!/upgrade/i.test(request.connection ?? ''), 'Connection does not list upgrade');
    }
  });
});
describe('HttpClient realtime helpers', () => {
  it('sse() receives events with inherited headers', async (t) => {
    let sawHeader = false;
    const server = serveHttp({ port: 0 }, async (request) => {
      sawHeader = request.headers.get('authorization') === 'Bearer test';
      const chunks: Uint8Array[] = [];
      const sink = new (class extends BytesWriter {
        protected async doWrite(buf: Uint8Array): Promise<void> {
          chunks.push(buf.slice());
        }
      })();
      const writer = new EventSourceWriter(sink);
      await writer.event({
        data: 'hello',
        id: '1',
      });
      return new Response(
        {
          [Symbol.asyncIterator]: async function* () {
            for (const chunk of chunks) yield chunk;
          },
        },
        { headers: { 'content-type': 'text/event-stream' } },
      );
    });
    const client = new HttpClient({
      baseUrl: `http://127.0.0.1:${server.port}`,
      headers: { authorization: 'Bearer test' },
    });
    try {
      const events = client.sse('/events');
      const message = await waitForEvent<MessageEvent>(events as unknown as EventTarget, 'message');
      t.equal(message.data, 'hello');
      t.equal(sawHeader, true);
      events.close();
    } finally {
      await client.close();
      await server.close();
    }
  });
  it('websocket() connects to H1 routes and rejects non-H1 sessions clearly', async (t) => {
    const server = serve({ port: 0 }, async (incoming) => {
      if (incoming.kind === 'websocket') {
        const socket = await incoming.accept({ protocol: 'chat.v1' });
        socket.addEventListener(
          'message',
          (event) => void socket.send(`echo:${(event as MessageEvent).data}`),
        );
        return;
      }
      await incoming.reject(new Response('no'));
    });
    const client = new HttpClient({ baseUrl: `http://127.0.0.1:${server.port}` });
    try {
      const socket = await client.websocket('/chat', { protocols: ['chat.v1'] });
      const messagePromise = waitForEvent<MessageEvent>(
        socket as unknown as EventTarget,
        'message',
      );
      await socket.send('hi');
      const message = await messagePromise;
      t.equal(message.data, 'echo:hi');
      await socket.close();
      const h2Session = await client.session(`http://127.0.0.1:${server.port}`, { protocol: 'h2' });
      await t.rejects(
        () => h2Session.websocket('/chat'),
        /WebSocket over h2 requires Extended CONNECT, which is not supported yet/,
      );
    } finally {
      await client.close();
      await server.close();
    }
  });
  it('webtransport() validates URLs and is restricted to explicit H3 sessions', async (t) => {
    const client = new HttpClient({ baseUrl: 'https://example.test' });
    try {
      await t.rejects(
        () => client.webtransport('http://example.test/wt'),
        /WebTransport requires https:/,
      );
      const h1Session = await client.session('https://example.test', { protocol: 'http/1.1' });
      await t.rejects(
        () => h1Session.webtransport('/wt'),
        /WebTransport over http\/1\.1 is not supported; use an h3 session/,
      );
      const h3Session = await client.session('https://example.test', { protocol: 'h3' });
      t.equal(h3Session.protocol, 'h3', 'H3 sessions are the supported WebTransport session type');
    } finally {
      await client.close();
    }
  });
});

describe('connection security policy isolation', { exclusive: true }, () => {
  for (const protocol of ['h2', 'h3'] as const) {
    it(
      `global fetch ${protocol} verifies after an insecure request`,
      { skip: protocol === 'h3' ? skipH3 : skipH2 },
      async (t) => {
        const server =
          protocol === 'h3'
            ? await h3Serve(
                {
                  hostname: '127.0.0.1',
                  port: 0,
                  certificateFile: CERT_PATH,
                  privateKeyFile: KEY_PATH,
                },
                () => new Response('ok'),
              )
            : serveHttp(
                {
                  port: 0,
                  idleTimeoutMs: 100,
                  headersTimeoutMs: 100,
                  tls: { cert: CERT_PATH, key: KEY_PATH },
                },
                () => new Response('ok'),
              );
        try {
          const url = `https://127.0.0.1:${server.port}/`;
          const insecure = await pooledFetch(url, { protocol, tls: { rejectUnauthorized: false } });
          t.equal(await insecure.text(), 'ok');
          await t.rejects(async () => {
            const strict = await pooledFetch(url, { protocol });
            await strict.text();
          }, /certificate|verify|TLS|handshake|QUIC|ERR_CRYPTO/i);
          if (protocol === 'h3')
            t.ok(
              _fetchH3PoolHas(`https://127.0.0.1:${server.port}`),
              'failed strict policy does not evict the insecure policy',
            );
        } finally {
          await _resetFetchH2Pool();
          await _resetFetchH3Pool();
          await server.close();
        }
      },
    );
  }
  for (const protocol of ['http/1.1', 'h2', 'h3'] as const) {
    it(
      `${protocol} cannot reuse an insecure connection for a strict request`,
      {
        skip:
          protocol === 'h3'
            ? skipH3
            : protocol === 'h2'
              ? skipH2
              : !tlsAvailable && 'requires OpenSSL',
      },
      async (t) => {
        const server =
          protocol === 'h3'
            ? await h3Serve(
                {
                  hostname: '127.0.0.1',
                  port: 0,
                  certificateFile: CERT_PATH,
                  privateKeyFile: KEY_PATH,
                },
                () => new Response('ok'),
              )
            : serveHttp(
                {
                  port: 0,
                  idleTimeoutMs: 100,
                  headersTimeoutMs: 100,
                  tls: { cert: CERT_PATH, key: KEY_PATH },
                },
                () => new Response('ok'),
              );
        const client = new HttpClient();
        try {
          const session = await client.session(`https://127.0.0.1:${server.port}`, { protocol });
          const first = await session.request({ path: '/', tls: { rejectUnauthorized: false } });
          await first.text();
          const second = await session.request({ path: '/', tls: { rejectUnauthorized: false } });
          await second.text();
          t.equal(second.connection?.id, first.connection?.id, 'same policy reuses connection');
          await t.rejects(async () => {
            const strict = await session.request({ path: '/', tls: { rejectUnauthorized: true } });
            await strict.text();
          }, /certificate|verify|TLS|handshake|QUIC|ERR_CRYPTO/i);
          const withCa = await session.request({
            path: '/',
            tls: { rejectUnauthorized: false, ca: CERT_PATH },
          });
          await withCa.text();
          t.notEqual(withCa.connection?.id, second.connection?.id, 'CA policy is isolated');
          const withIdentity = await session.request({
            path: '/',
            tls: { rejectUnauthorized: false, cert: CERT_PATH, key: KEY_PATH },
          });
          await withIdentity.text();
          t.notEqual(
            withIdentity.connection?.id,
            second.connection?.id,
            'client identity is isolated',
          );
          if (protocol === 'h3') {
            const named = await session.request({
              path: '/',
              quic: { verifyPeer: false, serverName: 'localhost' },
            });
            await named.text();
            const renamed = await session.request({
              path: '/',
              quic: { serverName: 'other.test', verifyPeer: false },
            });
            await renamed.text();
            t.notEqual(
              renamed.connection?.id,
              named.connection?.id,
              'QUIC server name is isolated',
            );
            const again = await session.request({
              path: '/',
              quic: { verifyPeer: false, serverName: 'localhost' },
            });
            await again.text();
            t.equal(
              again.connection?.id,
              named.connection?.id,
              'equivalent QUIC options reuse connection',
            );
          }
          await session.reconnect();
          const reconnected = await session.request({
            path: '/',
            tls: { rejectUnauthorized: false },
          });
          await reconnected.text();
          t.notEqual(
            reconnected.connection?.id,
            first.connection?.id,
            'reconnect releases old policy entries',
          );
          await client.close();
          t.ok(
            !_fetchH1PoolState().some((entry) => entry.key.includes(session.id)),
            'close releases every H1 policy',
          );
          t.ok(
            !_fetchH2PoolHas(`https://127.0.0.1:${server.port}`),
            'close releases every H2 policy',
          );
        } finally {
          await client.close();
          await _resetFetchH2Pool();
          await server.close();
        }
      },
    );
  }
});

describe('HttpClient idle connections', () => {
  const fixture = new URL('../fixtures/http-idle-client.ts', import.meta.url).pathname;
  const decoder = new TextDecoder();
  async function readAll(stream: AsyncIterable<Uint8Array>): Promise<string> {
    let text = '';
    for await (const chunk of stream) text += decoder.decode(chunk, { stream: true });
    return text + decoder.decode();
  }

  // The pool's idle eviction is 60s; a process held open by an idle
  // connection would still be running well past this bound.
  const EXIT_BOUND_MS = 20_000;

  for (const [protocol, skipCase] of [
    ['http/1.1', false],
    ['h2', skipH2],
  ] as const) {
    it(`do not keep a process alive (${protocol})`, { skip: skipCase }, async (t) => {
      const tls = protocol === 'h2';
      const server = serveHttp(
        { port: 0, ...(tls ? { tls: { cert: CERT_PATH, key: KEY_PATH } } : {}) },
        (async () => new Response('pooled')) as never,
      );
      try {
        const url = `${tls ? 'https' : 'http'}://127.0.0.1:${server.port}/`;
        const proc = new Process(execPath, ['run', fixture, url, protocol]);
        proc.stdin.close();
        const output = Promise.all([readAll(proc.stdout), readAll(proc.stderr)]);
        const bound = loop.timeout(EXIT_BOUND_MS);
        const exited = await Promise.race([proc.wait().then(() => true), bound.then(() => false)]);
        bound.cancel();
        if (!exited) proc.kill();
        const [stdout, stderr] = await output;
        t.ok(exited, `the process exited within ${EXIT_BOUND_MS}ms`);
        t.equal(stdout.trim(), `200 pooled ${protocol}`, stderr);
      } finally {
        await server.close();
      }
    });
  }
});
describe('HttpClient streaming uploads', { exclusive: true }, () => {
  const encoder = new TextEncoder();
  const protocols = [
    { name: 'HTTP/1.1 chunked', skip: false as const, h2: false },
    { name: 'h2', skip: skipH2, h2: true },
  ];
  function startServer(h2: boolean, handler: (request: Request) => Promise<Response>) {
    const server = serveHttp(
      h2 ? { port: 0, tls: { cert: CERT_PATH, key: KEY_PATH } } : { port: 0 },
      handler as never,
    );
    const client = new HttpClient({
      baseUrl: `${h2 ? 'https' : 'http'}://127.0.0.1:${server.port}`,
      ...(h2 ? { protocols: ['h2'] as const, tls: { rejectUnauthorized: false } } : {}),
    });
    return { server, client };
  }
  for (const protocol of protocols) {
    it(
      `${protocol.name}: aborting mid-upload rejects, cancels the source, and ends the server body`,
      { skip: protocol.skip },
      async (t) => {
        if (protocol.h2) await _resetFetchH2Pool();
        let firstChunk!: (size: number) => void;
        const gotFirst = new Promise<number>((resolve) => (firstChunk = resolve));
        let serverEnded!: (outcome: string) => void;
        const ended = new Promise<string>((resolve) => (serverEnded = resolve));
        const { server, client } = startServer(protocol.h2, async (request) => {
          const reader = request.body!.getReader();
          try {
            const first = await reader.read();
            firstChunk(first.value?.byteLength ?? 0);
            while (!(await reader.read()).done) {
              // Drain until the aborted upload ends the body.
            }
            serverEnded('eof');
          } catch {
            serverEnded('error');
          }
          return new WireResponse('done') as never;
        });
        let cancelled = false;
        const body = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(encoder.encode('first'));
          },
          // The second chunk never comes: only the abort can end this upload.
          pull: () => new Promise<void>(() => {}),
          cancel() {
            cancelled = true;
          },
        });
        const controller = new AbortController();
        try {
          const pending = client.request('/', {
            method: 'POST',
            body,
            duplex: 'half',
            signal: controller.signal,
          });
          t.equal(await withTimeout(gotFirst, 'server never saw the first upload chunk', 3e3), 5);
          controller.abort();
          await t.rejects(
            () => withTimeout(pending, 'aborted upload never settled', 3e3),
            (error: unknown) => (error as Error).name === 'AbortError',
          );
          const outcome = await withTimeout(ended, 'server body never ended after abort', 3e3);
          t.ok(outcome === 'error' || outcome === 'eof', `server body ended (${outcome})`);
          t.ok(cancelled, 'the source stream was cancelled');
        } finally {
          await withTimeout(client.close(), 'client close hung', 3e3);
          await withTimeout(server.close(), 'server close hung', 3e3);
        }
      },
    );
  }
  it('HTTP/1.1 chunked: a stalled server applies backpressure to the source stream', async (t) => {
    const chunkBytes = 64 * 1024;
    const totalChunks = 256; // 16 MiB: far beyond any socket buffer.
    let pulled = 0;
    let releaseServer!: () => void;
    const serverGate = new Promise<void>((resolve) => (releaseServer = resolve));
    const { server, client } = startServer(false, async (request) => {
      await withTimeout(serverGate, 'test never released the server', 10e3);
      let received = 0;
      for await (const chunk of request.body!) received += (chunk as Uint8Array).byteLength;
      return new WireResponse(String(received)) as never;
    });
    const body = new ReadableStream<Uint8Array>(
      {
        pull(controller) {
          if (pulled === totalChunks) return controller.close();
          pulled++;
          controller.enqueue(new Uint8Array(chunkBytes));
        },
      },
      { highWaterMark: 1 },
    );
    try {
      const pending = client.request('/', { method: 'POST', body, duplex: 'half' });
      await loop.timeout(500);
      t.ok(
        pulled < totalChunks / 2,
        `source paused while the server was not reading (${pulled}/${totalChunks} chunks pulled)`,
      );
      releaseServer();
      const response = await withTimeout(pending, 'upload never completed', 10e3);
      t.equal(await response.text(), String(chunkBytes * totalChunks), 'every byte arrived');
      t.equal(pulled, totalChunks);
    } finally {
      releaseServer();
      await withTimeout(client.close(), 'client close hung', 3e3);
      await withTimeout(server.close(), 'server close hung', 3e3);
    }
  });
  it(
    'h2: the upload pauses on flow control when the peer grants no window',
    { skip: skipH2 },
    async (t) => {
      await _resetFetchH2Pool();
      // A minimal h2 peer: completes TLS with ALPN h2 and sends its SETTINGS,
      // then reads and discards everything without ever sending WINDOW_UPDATE.
      // Only HTTP/2 flow control (not TCP) can stop the client from sending.
      const context = createTlsServerContext({ cert: CERT_PATH, key: KEY_PATH, alpn: ['h2'] });
      const listener = Socket.listen({ family: 'ipv4', ip: '127.0.0.1', port: 0 });
      const port = (listener.address as { port: number }).port;
      let peerReceived = 0;
      let peer: TlsSocket | null = null;
      const served = (async () => {
        const tcp = await listener.accept();
        peer = await TlsSocket.accept(tcp!.fd, context.ctx);
        const [reader, writer] = peer.split();
        await writer.write(new Uint8Array([0, 0, 0, 4, 0, 0, 0, 0, 0]));
        await writer.flush();
        try {
          for await (const chunk of reader) peerReceived += chunk.byteLength;
        } catch {
          // The client resets or closes the connection when the test aborts.
        }
      })();
      void served.catch(() => {});
      const chunkBytes = 64 * 1024;
      let pulled = 0;
      let cancelled = false;
      const body = new ReadableStream<Uint8Array>(
        {
          pull(controller) {
            pulled++;
            controller.enqueue(new Uint8Array(chunkBytes));
          },
          cancel() {
            cancelled = true;
          },
        },
        { highWaterMark: 1 },
      );
      const client = new HttpClient({
        baseUrl: `https://127.0.0.1:${port}`,
        protocols: ['h2'],
        tls: { rejectUnauthorized: false },
      });
      const controller = new AbortController();
      try {
        const pending = client.request('/', {
          method: 'POST',
          body,
          duplex: 'half',
          signal: controller.signal,
        });
        void pending.catch(() => {});
        await loop.timeout(500);
        // The default stream and connection windows are 65,535 bytes: about
        // one chunk on the wire plus the chunks queued ahead of the pump.
        t.ok(pulled <= 4, `source paused at the flow-control window (${pulled} chunks pulled)`);
        t.ok(peerReceived < 4 * chunkBytes, `peer saw ${peerReceived} bytes`);
        controller.abort();
        await t.rejects(
          () => withTimeout(pending, 'aborted h2 upload never settled', 3e3),
          (error: unknown) => (error as Error).name === 'AbortError',
        );
        await withTimeout(
          (async () => {
            while (!cancelled) await loop.timeout(10);
          })(),
          'the source stream was never cancelled',
          3e3,
        );
        t.ok(cancelled, 'the source stream was cancelled');
      } finally {
        await withTimeout(client.close(), 'client close hung', 3e3).catch(() => {});
        (peer as TlsSocket | null)?.close();
        listener.close();
        sslCtxFree(context.ctx);
        await _resetFetchH2Pool();
      }
    },
  );
});
// Read from a raw peer connection until `done` accepts everything received.
async function readUntil(
  reader: AsyncIterable<Uint8Array>,
  done: (bytes: Uint8Array) => boolean,
): Promise<void> {
  let received = new Uint8Array(0);
  for await (const chunk of reader) {
    const next = new Uint8Array(received.byteLength + chunk.byteLength);
    next.set(received);
    next.set(chunk, received.byteLength);
    received = next;
    if (done(received)) return;
  }
}
const endsHttpHead = (bytes: Uint8Array) => new TextDecoder().decode(bytes).includes('\r\n\r\n');
// True once a client HEADERS frame follows the 24-byte HTTP/2 connection preface.
function hasH2Headers(bytes: Uint8Array): boolean {
  let offset = 24;
  while (offset + 9 <= bytes.byteLength) {
    if (bytes[offset + 3] === 0x1) return true;
    offset += 9 + ((bytes[offset]! << 16) | (bytes[offset + 1]! << 8) | bytes[offset + 2]!);
  }
  return false;
}
describe('HttpClient unread response bodies', { exclusive: true }, () => {
  it('h1: a connection dying under an unread body releases its slot', async (t) => {
    // Raw peer: the first connection sends headers and part of a declared
    // 100-byte body, then dies; later connections answer normally.
    const listener = Socket.listen({ family: 'ipv4', ip: '127.0.0.1', port: 0 });
    const port = (listener.address as { port: number }).port;
    const encoder = new TextEncoder();
    let connections = 0;
    const served = (async () => {
      while (true) {
        const tcp = await listener.accept();
        if (tcp === null) return;
        const index = connections++;
        const [reader, writer] = tcp.split();
        await readUntil(reader, endsHttpHead);
        const response =
          index === 0
            ? 'HTTP/1.1 200 OK\r\ncontent-length: 100\r\n\r\npartial'
            : 'HTTP/1.1 200 OK\r\ncontent-length: 2\r\nconnection: close\r\n\r\nok';
        await writer.write(encoder.encode(response));
        await writer.flush();
        tcp.close();
      }
    })();
    void served.catch(() => {});
    const client = new HttpClient({ baseUrl: `http://127.0.0.1:${port}`, connections: 1 });
    try {
      const session = await client.session('/');
      const first = await session.request({ path: '/unread' });
      const queued = session.request({ path: '/queued' });
      const second = await withTimeout(queued, 'queued H1 request stayed stranded', 5e3);
      t.equal(await second.text(), 'ok', 'the queued request proceeds on a new connection');
      t.equal(connections, 2, 'the truncated connection is never reused');
      await t.rejects(
        () => first.text(),
        /93 body bytes left/,
        'the unread body reports the truncated message',
      );
      t.equal(session.capacity.active, 0, 'no slot is still held');
    } finally {
      await client.close();
      listener.close();
    }
  });
  for (const variant of [
    { label: 'releases its stream slot', first: [7], more: [] },
    // 80 KiB fills the read-ahead window, so the client is not reading the
    // stream when it fails; only the stream reporting its failure frees the
    // slot. The first 65,535 bytes use up h2's initial window; the rest waits
    // for the client's WINDOW_UPDATE.
    {
      label: 'releases its slot past the read-ahead window',
      first: [16_384, 16_384, 16_384, 16_383],
      more: [16_384],
    },
  ]) {
    it(
      `h2: a connection dying under an unread body ${variant.label}`,
      { skip: skipH2 },
      async (t) => {
        await _resetFetchH2Pool();
        // Raw h2 peer. The first connection answers stream 1 with HEADERS and an
        // unterminated DATA frame, then dies; later connections answer stream 1
        // with a complete header-only 200.
        const context = createTlsServerContext({ cert: CERT_PATH, key: KEY_PATH, alpn: ['h2'] });
        const listener = Socket.listen({ family: 'ipv4', ip: '127.0.0.1', port: 0 });
        const port = (listener.address as { port: number }).port;
        const settings = [0, 0, 0, 4, 0, 0, 0, 0, 0];
        // HPACK 0x88 is the static-table `:status: 200`.
        const headers = (flags: number) => [0, 0, 1, 1, flags, 0, 0, 0, 1, 0x88];
        const dataFrames = (sizes: number[]) =>
          sizes.flatMap((size) => [
            0,
            size >> 8,
            size & 0xff,
            0,
            0,
            0,
            0,
            0,
            1,
            ...new Uint8Array(size),
          ]);
        const hasWindowUpdate = (bytes: Uint8Array) => {
          for (let offset = 0; offset + 9 <= bytes.byteLength; ) {
            if (bytes[offset + 3] === 0x8) return true;
            offset += 9 + ((bytes[offset]! << 16) | (bytes[offset + 1]! << 8) | bytes[offset + 2]!);
          }
          return false;
        };
        let connections = 0;
        const served = (async () => {
          while (true) {
            const tcp = await listener.accept();
            if (tcp === null) return;
            const index = connections++;
            const peer = await TlsSocket.accept(tcp.fd, context.ctx);
            const [reader, writer] = peer.split();
            await writer.write(new Uint8Array(settings));
            await writer.flush();
            await readUntil(reader, hasH2Headers);
            const frames =
              index === 0 ? [...headers(0x4), ...dataFrames(variant.first)] : headers(0x5);
            await writer.write(new Uint8Array(frames));
            await writer.flush();
            if (index === 0) {
              if (variant.more.length > 0) {
                await readUntil(reader, hasWindowUpdate);
                await writer.write(new Uint8Array(dataFrames(variant.more)));
                await writer.flush();
                // Let the client take it in before the connection dies.
                await loop.timeout(100);
              }
              peer.close();
              continue;
            }
            void (async () => {
              try {
                for await (const _ of reader);
              } catch {}
            })();
          }
        })();
        void served.catch(() => {});
        const client = new HttpClient({
          baseUrl: `https://127.0.0.1:${port}`,
          protocols: ['h2'],
          connections: 1,
          maxConcurrentStreams: 1,
          tls: { rejectUnauthorized: false },
        });
        try {
          const session = await client.session('/');
          const first = await session.request({ path: '/unread' });
          t.equal(first.protocol, 'h2');
          const queued = session.request({ path: '/queued' });
          const second = await withTimeout(queued, 'queued H2 request stayed stranded', 5e3);
          t.equal(second.status, 200, 'the queued request proceeds on a new connection');
          await second.close();
          t.equal(connections, 2);
          await t.rejects(
            () => first.text(),
            /H2 connection closed/,
            'the unread body reports the dead connection',
          );
          t.equal(session.capacity.active, 0, 'no slot is still held');
        } finally {
          await client.close();
          await withTimeout(_resetFetchH2Pool(), 'resetting the h2 pool hung', 5e3);
          listener.close();
        }
      },
    );
  }
  it('cancels a body left unread past unreadBodyTimeoutMs and frees its slot', async (t) => {
    const gate = Promise.withResolvers<void>();
    let cancelled = 0;
    const server = serveHttp({ port: 0 }, (async (request: Request) => {
      if (new URL(request.url).pathname === '/queued') return new Response('ok');
      return new Response({
        [Symbol.asyncIterator]: async function* () {
          try {
            yield new TextEncoder().encode('first');
            await gate.promise;
            yield new TextEncoder().encode('never');
          } finally {
            cancelled++;
          }
        },
      } as never);
    }) as never);
    const client = new HttpClient({
      baseUrl: `http://127.0.0.1:${server.port}`,
      connections: 1,
      timeouts: { unreadBodyTimeoutMs: 100 },
    });
    try {
      const session = await client.session('/');
      const first = await session.request({ path: '/stalled' });
      const second = await withTimeout(
        session.request({ path: '/queued' }),
        'the unread-body timeout never released the slot',
        5e3,
      );
      t.equal(await second.text(), 'ok');
      await t.rejects(
        () => first.text(),
        /unread for 100ms/,
        'the cancelled body reports the timeout',
      );
      t.equal(session.capacity.active, 0);
    } finally {
      gate.resolve();
      await client.close();
      await server.close();
    }
    t.equal(cancelled, 1, 'the server saw its response stream end');
  });
  it('an abort after headers fails the unread body and frees its slot', async (t) => {
    const gate = Promise.withResolvers<void>();
    const server = serveHttp({ port: 0 }, (async (request: Request) => {
      if (new URL(request.url).pathname === '/queued') return new Response('ok');
      return new Response({
        [Symbol.asyncIterator]: async function* () {
          yield new TextEncoder().encode('first');
          await gate.promise;
        },
      } as never);
    }) as never);
    const client = new HttpClient({ baseUrl: `http://127.0.0.1:${server.port}`, connections: 1 });
    const controller = new AbortController();
    try {
      const session = await client.session('/');
      const first = await session.request({ path: '/stalled', signal: controller.signal });
      const body = first.body![Symbol.asyncIterator]();
      t.equal(new TextDecoder().decode((await body.next()).value), 'first');
      const reading = body.next();
      controller.abort(new Error('caller gave up'));
      await t.rejects(() => reading, /caller gave up/, 'the in-flight read sees the abort reason');
      const second = await withTimeout(
        session.request({ path: '/queued' }),
        'the aborted body kept its slot',
        5e3,
      );
      t.equal(await second.text(), 'ok');
      await t.rejects(() => first.text(), /Body already consumed/);
    } finally {
      gate.resolve();
      await client.close();
      await server.close();
    }
  });
  it('does not count time the application spends awaiting the next chunk', async (t) => {
    const server = serveHttp({ port: 0 }, (async () => {
      return new Response({
        [Symbol.asyncIterator]: async function* () {
          yield new TextEncoder().encode('slow ');
          await loop.timeout(300);
          yield new TextEncoder().encode('body');
        },
      } as never);
    }) as never);
    const client = new HttpClient({
      baseUrl: `http://127.0.0.1:${server.port}`,
      timeouts: { unreadBodyTimeoutMs: 100 },
    });
    try {
      const response = await client.request('/');
      t.equal(await response.text(), 'slow body', 'a waiting reader is never cut off');
    } finally {
      await client.close();
      await server.close();
    }
  });
  it('releases the slot of a fully received body nobody reads', async (t) => {
    const server = serveHttp({ port: 0 }, (async () => new Response('small')) as never);
    const client = new HttpClient({
      baseUrl: `http://127.0.0.1:${server.port}`,
      connections: 1,
      timeouts: { unreadBodyTimeoutMs: Infinity },
    });
    try {
      const first = await client.request('/one');
      const second = await withTimeout(
        client.request('/two'),
        'a buffered body kept its slot',
        5e3,
      );
      t.equal(await second.text(), 'small');
      t.equal(await first.text(), 'small', 'the read-ahead body is still readable later');
      t.ok(first.timing.firstResponseByte !== undefined, 'first byte is timed on arrival');
    } finally {
      await client.close();
      await server.close();
    }
  });
  for (const protocol of ['h2', 'h3'] as const) {
    it(
      `${protocol}: releases the slot of a fully received body larger than the read-ahead window`,
      { skip: protocol === 'h2' ? skipH2 : skipH3 },
      async (t) => {
        await _resetFetchH2Pool();
        // Past the 64 KiB window the read-ahead pump stops, so only the stream
        // reporting that it ended can free the slot of a body nobody reads.
        const large = new Uint8Array(200_000).map((_, index) => index & 0xff);
        const handler = (request: Request) =>
          new Response(new URL(request.url).pathname === '/large' ? large : 'ok');
        const server =
          protocol === 'h2'
            ? serveHttp({ port: 0, tls: { cert: CERT_PATH, key: KEY_PATH } }, handler as never)
            : await h3Serve(
                {
                  port: 0,
                  hostname: '127.0.0.1',
                  certificateFile: CERT_PATH,
                  privateKeyFile: KEY_PATH,
                },
                handler,
              );
        const client = new HttpClient({
          protocols: [protocol],
          connections: 1,
          maxConcurrentStreams: 1,
          tls: { rejectUnauthorized: false },
          timeouts: { unreadBodyTimeoutMs: 30_000 },
        });
        try {
          const session = await client.session(`https://127.0.0.1:${server.port}`, { protocol });
          const first = await session.request({ path: '/large' });
          t.equal(first.protocol, protocol);
          const second = await withTimeout(
            session.request({ path: '/queued' }),
            'a fully received body past the read-ahead window kept its slot',
            5e3,
          );
          t.equal(await second.text(), 'ok');
          const body = new Uint8Array(await first.arrayBuffer());
          t.equal(body.byteLength, large.byteLength, 'the unread body is still complete');
          t.ok(
            body.every((value, index) => value === large[index]),
            'and byte-for-byte intact',
          );
          t.equal(session.capacity.active, 0, 'no slot is still held');
        } finally {
          await client.close();
          await withTimeout(_resetFetchH2Pool(), 'resetting the h2 pool hung', 5e3);
          await server.close();
        }
      },
    );
  }
  it('rejects a negative or NaN unreadBodyTimeoutMs', (t) => {
    for (const value of [-1, Number.NaN]) {
      t.throws(
        () => normalizeHttpClientTimeouts({ unreadBodyTimeoutMs: value }),
        RangeError,
        `${value} is rejected`,
      );
      t.throws(() => new HttpClient({ timeouts: { unreadBodyTimeoutMs: value } }), RangeError);
    }
    t.deepEqual(normalizeHttpClientTimeouts({ unreadBodyTimeoutMs: Infinity }), {
      unreadBodyTimeoutMs: Infinity,
    });
  });
  it('does not cut off a slow consumer once it starts reading', async (t) => {
    const server = serveHttp({ port: 0 }, (async () => {
      return new Response({
        [Symbol.asyncIterator]: async function* () {
          // The body stays open between chunks, so only the timer could end it.
          for (let i = 0; i < 3; i++) {
            yield new TextEncoder().encode(`c${i};`);
            await loop.timeout(100);
          }
        },
      } as never);
    }) as never);
    const client = new HttpClient({
      baseUrl: `http://127.0.0.1:${server.port}`,
      timeouts: { unreadBodyTimeoutMs: 50 },
    });
    try {
      const response = await client.request('/');
      let text = '';
      for await (const chunk of response.body!) {
        text += new TextDecoder().decode(chunk);
        // Per-chunk work longer than the unread-body timeout.
        await loop.timeout(150);
      }
      t.equal(text, 'c0;c1;c2;', 'every chunk arrives');
    } finally {
      await client.close();
      await server.close();
    }
  });
  it('keeps TCP backpressure on an unread HTTP/1.1 body instead of buffering it', async (t) => {
    const chunk = new Uint8Array(64 * 1024);
    const total = 64 * 1024 * 1024;
    let produced = 0;
    const server = serveHttp({ port: 0 }, (async () => {
      return new Response({
        [Symbol.asyncIterator]: async function* () {
          while (produced < total) {
            produced += chunk.byteLength;
            yield chunk;
          }
        },
      } as never);
    }) as never);
    const client = new HttpClient({
      baseUrl: `http://127.0.0.1:${server.port}`,
      timeouts: { unreadBodyTimeoutMs: Infinity },
    });
    try {
      const response = await client.request('/');
      await loop.timeout(300);
      // Kernel socket buffers (a few MiB on Linux loopback) plus the small
      // read-ahead window; a 16 MiB read-ahead would pass 12 MiB on any kernel.
      t.ok(
        produced < 12 * 1024 * 1024,
        `the server stayed blocked (${produced} of ${total} bytes)`,
      );
      let received = 0;
      for await (const part of response.body!) received += part.byteLength;
      t.equal(received, total, 'the whole body still arrives once read');
    } finally {
      await client.close();
      await server.close();
    }
  });
  it(
    'releases the slot when an h3 server vanishes under an unread body',
    { skip: skipH3 },
    async (t) => {
      const fixture = new URL('../fixtures/h3-stalled-body-server.ts', import.meta.url).pathname;
      const proc = new Process(execPath, ['run', fixture, CERT_PATH, KEY_PATH]);
      proc.stdin.close();
      const client = new HttpClient({
        protocols: ['h3'],
        tls: { rejectUnauthorized: false },
        connections: 1,
        maxConcurrentStreams: 1,
        timeouts: { unreadBodyTimeoutMs: Infinity },
      });
      // The client's QUIC connection, to see how much of the body has arrived.
      const quicConnections: { stats: { bytesReceived: number } }[] = [];
      const created = topic<{ connection: { stats: { bytesReceived: number } } }>(
        'quic.session.created.client',
      ).subscribe((event) => quicConnections.push(event.connection));
      try {
        const stdout = proc.stdout[Symbol.asyncIterator]();
        let banner = '';
        const readUntil = async (pattern: RegExp, message: string) => {
          while (!pattern.test(banner)) {
            const next = await withTimeout(stdout.next(), message, 10e3);
            if (next.done) throw new Error(`the h3 server exited: ${banner}`);
            banner += new TextDecoder().decode(next.value);
          }
        };
        await readUntil(/port \d+\n/, 'the h3 server never started');
        const port = Number(/port (\d+)/.exec(banner)![1]);
        const session = await client.session(`https://127.0.0.1:${port}`, { protocol: 'h3' });
        // The per-request QUIC idle timeout bounds how long a silent peer lasts.
        const first = await session.request({
          path: '/stalled',
          quic: { connection: { maxIdleTimeoutMs: 1_000 } },
        });
        t.equal(first.protocol, 'h3');
        // Wait until the whole 256 KiB has arrived, so the 64 KiB read-ahead
        // window is full and the pump has stopped reading: from then on only
        // the stream reporting its failure out of band can free the slot.
        await waitUntil(
          () => quicConnections.some((connection) => connection.stats.bytesReceived >= 256 * 1024),
          'the h3 body never arrived',
          5e3,
        );
        const killedAt = performance.now();
        proc.kill(9);
        await waitUntil(
          () => session.capacity.active === 0,
          'the dead connection kept the unread body slot',
          8e3,
        );
        t.ok(
          performance.now() - killedAt < 5_000,
          'the slot is released on the request idle timeout, not a default',
        );
        await t.rejects(() => first.text(), undefined, 'the unread body reports the failure');
      } finally {
        created.dispose();
        proc.kill(9);
        await withTimeout(proc.wait(), 'the h3 server did not exit', 5e3).catch(() => {});
        await withTimeout(client.close(), 'closing the client hung', 5e3).catch(() => {});
      }
    },
  );
  it('keeps a claimed body readable through garbage collection', async (t) => {
    const fixture = new URL('../fixtures/http-client-claimed-body-gc.ts', import.meta.url).pathname;
    const proc = new Process(execPath, ['run', fixture], {
      env: { ...env, FINO_ALLOW_NATIVES_SYNTAX: '1' },
    });
    proc.stdin.close();
    const decoder = new TextDecoder();
    const readAll = async (stream: AsyncIterable<Uint8Array>) => {
      let text = '';
      for await (const chunk of stream) text += decoder.decode(chunk, { stream: true });
      return text;
    };
    const output = Promise.all([readAll(proc.stdout), readAll(proc.stderr)]);
    const bound = loop.timeout(20_000);
    const exited = await Promise.race([proc.wait().then(() => true), bound.then(() => false)]);
    bound.cancel();
    if (!exited) proc.kill();
    const [stdout, stderr] = await output;
    t.ok(exited, 'the fixture exited within 20s');
    t.deepEqual(
      stdout.trim().split('\n'),
      ['body ok c0;c1;c2;c3;c4;', 'fetch ok c0;c1;c2;c3;c4;'],
      stderr,
    );
  });
  it('releases the slot when an unread response is garbage-collected', async (t) => {
    const fixture = new URL('../fixtures/http-client-collected-body.ts', import.meta.url).pathname;
    const proc = new Process(execPath, ['run', fixture], {
      env: { ...env, FINO_ALLOW_NATIVES_SYNTAX: '1' },
    });
    proc.stdin.close();
    const decoder = new TextDecoder();
    const readAll = async (stream: AsyncIterable<Uint8Array>) => {
      let text = '';
      for await (const chunk of stream) text += decoder.decode(chunk, { stream: true });
      return text;
    };
    const output = Promise.all([readAll(proc.stdout), readAll(proc.stderr)]);
    const bound = loop.timeout(20_000);
    const exited = await Promise.race([proc.wait().then(() => true), bound.then(() => false)]);
    bound.cancel();
    if (!exited) proc.kill();
    const [stdout, stderr] = await output;
    t.ok(exited, 'the fixture exited within 20s');
    t.equal(stdout.trim().split('\n').at(-1), 'queued request proceeded', stderr);
  });
});
