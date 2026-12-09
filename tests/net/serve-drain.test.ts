/**
 * Bounded server shutdown and client-abort propagation.
 *
 * `ServeServer.close()` waits for in-flight requests only up to
 * `closeTimeoutMs`, then aborts each request's `request.signal`, cancels its
 * response stream, and closes its connection. A client abandoning a response
 * part-way (an HTTP/1.1 connection close, an HTTP/2 RST_STREAM, an HTTP/3
 * reset) aborts that request's signal and cancels its response stream on the
 * server, even when the response producer is stalled and never writes again.
 */
import { describe, it } from 'fino:test/test';
import { cwd } from 'fino:process';
import { serve, serveHttp } from 'fino:net/http/server';
import { HttpClient } from 'fino:net/http/client';
// The wire Response type that serve() handlers return (a module copy, which
// serve() accepts like the builtin).
import { Response } from '../../js/net/http/index.ts';
import { WebSocketConnection } from 'fino:net/http/websocket';
import { Socket } from 'fino:net/socket';
import { quicAvailable } from 'fino:net/quic';
import { h2Available } from '../../js/net/http/h2.ts';
import { h3Available } from 'internal:net/http/h3/bindings';
import {
  DrainGroup,
  RequestScope,
  abortableBody,
  raceAbort,
} from '../../js/internal/net/http/drain.ts';
// The same module copy drain.ts above binds, so its signals type-check.
import { AbortController } from '../../js/globals/abort.ts';
import type { AbortSignal } from '../../js/globals/abort.ts';

const tls = {
  cert: `${cwd()}/tests/net/fixtures/test.crt`,
  key: `${cwd()}/tests/net/fixtures/test.key`,
};
const skipH2 = !h2Available && 'requires libnghttp2';
const skipH3 = (!quicAvailable || !h3Available) && 'requires QUIC + libnghttp3';
const enc = new TextEncoder();

/** Reject with `${what} timed out` if `promise` has not settled within `ms`. */
function within<T>(promise: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    promise,
    new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`${what} timed out after ${ms} ms`)), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** A promise with its resolver, for observing a server-side event. */
function deferred<T = void>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

/**
 * A response body that sends one chunk and then stalls forever, recording when
 * the server cancels it.
 */
function stalledBody(onCancel: (reason: unknown) => void): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(enc.encode('first'));
    },
    pull() {
      return new Promise<void>(() => {});
    },
    cancel(reason) {
      onCancel(reason);
    },
  });
}

/** Observe `signal` aborting, resolving with its reason. */
function aborted(signal: AbortSignal): Promise<unknown> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve(signal.reason);
    signal.addEventListener('abort', () => resolve(signal.reason), { once: true });
  });
}

describe('internal:net/http/drain', () => {
  it('drain() resolves at once with no in-flight work', async (t) => {
    const group = new DrainGroup();
    const started = performance.now();
    const report = await group.drain(Promise.resolve(), { timeoutMs: 5_000 });
    t.ok(performance.now() - started < 100, 'did not wait for the grace period');
    t.deepEqual(report, { timedOut: false, forced: [], abandoned: false });
  });

  it('drain() aborts live scopes and closes live connections after the deadline', async (t) => {
    const group = new DrainGroup();
    const scope = new RequestScope(group, 'h2', 'GET /stuck');
    group._track(scope);
    let closed = 0;
    const conn = group.connection('tcp', '127.0.0.1:1234', () => closed++);
    const report = await group.drain(new Promise(() => {}), { timeoutMs: 20, settleMs: 20 });
    t.equal(report.timedOut, true);
    t.equal(report.abandoned, true, 'work that never settles is abandoned, not awaited');
    t.deepEqual(report.forced, [
      { kind: 'request', protocol: 'h2', detail: 'GET /stuck' },
      { kind: 'connection', protocol: 'tcp', detail: '127.0.0.1:1234' },
    ]);
    t.equal(scope.signal.aborted, true, 'request signal aborted');
    t.equal((scope.signal.reason as Error).name, 'TimeoutError');
    t.equal(conn.signal.aborted, true, 'connection signal aborted');
    t.equal(closed, 1, 'connection closed once');
    t.equal(group.activeRequests, 0);
    t.equal(group.activeConnections, 0);
  });

  it('drain() reports settled work after forcing it', async (t) => {
    const group = new DrainGroup();
    const scope = new RequestScope(group, 'http/1.1', 'GET /');
    group._track(scope);
    const work = aborted(scope.signal);
    const report = await group.drain(work, { timeoutMs: 10 });
    t.equal(report.timedOut, true);
    t.equal(report.abandoned, false, 'work stopped once aborted');
  });

  it('ended scopes and finished connections are not forced', async (t) => {
    const group = new DrainGroup();
    const scope = new RequestScope(group, 'h2', 'GET /done');
    group._track(scope);
    scope.end();
    scope.abort(new Error('late'));
    t.equal(scope.signal.aborted, false, 'abort after end is a no-op');
    group.connection('tcp', 'peer', () => t.fail('closed a finished connection')).done();
    const report = await group.drain(new Promise(() => {}), { timeoutMs: 5, settleMs: 5 });
    t.deepEqual(report.forced, []);
  });

  it('abortableBody() rejects a pending read and cancels the stream', async (t) => {
    let cancelReason: unknown;
    const controller = new AbortController();
    const body = abortableBody(
      stalledBody((reason) => (cancelReason = reason)),
      controller.signal,
    );
    const iterator = body[Symbol.asyncIterator]();
    const first = await iterator.next();
    t.equal(new TextDecoder().decode(first.value), 'first');
    const pending = iterator.next();
    const reason = new Error('peer left');
    controller.abort(reason);
    await t.rejects(() => pending, /peer left/);
    await delay(0);
    t.equal(cancelReason, reason, 'underlying stream cancelled with the abort reason');
    await t.rejects(() => iterator.next(), /peer left/, 'later reads keep failing');
  });

  it('abortableBody() stops an async iterable through return()', async (t) => {
    let returned = false;
    const controller = new AbortController();
    async function* source() {
      try {
        yield enc.encode('a');
        await new Promise(() => {});
      } finally {
        returned = true;
      }
    }
    const iterator = abortableBody(source(), controller.signal)[Symbol.asyncIterator]();
    await iterator.next();
    // Generators run return() only once suspended at a yield; this one is
    // parked at its yield after the first chunk.
    controller.abort(new Error('stop'));
    await delay(0);
    t.equal(returned, true, 'generator finally ran');
  });

  it('abortableBody() passes chunks through and finishes on done', async (t) => {
    const controller = new AbortController();
    const chunks: string[] = [];
    for await (const chunk of abortableBody(
      new ReadableStream<Uint8Array>({
        start(c) {
          c.enqueue(enc.encode('a'));
          c.enqueue(enc.encode('b'));
          c.close();
        },
      }),
      controller.signal,
    )) {
      chunks.push(new TextDecoder().decode(chunk));
    }
    t.deepEqual(chunks, ['a', 'b']);
    controller.abort(new Error('after the end'));
  });

  it('raceAbort() rejects with the signal reason and passes values through', async (t) => {
    const controller = new AbortController();
    t.equal(await raceAbort(Promise.resolve(7), controller.signal), 7);
    t.equal(await raceAbort(Promise.resolve(8), null), 8);
    const pending = raceAbort(new Promise(() => {}), controller.signal);
    controller.abort(new Error('gone'));
    await t.rejects(() => pending, /gone/);
    await t.rejects(() => raceAbort(Promise.resolve(1), controller.signal), /gone/);
  });
});

describe('serve() close() with nothing in flight', () => {
  it('resolves immediately with an empty report', async (t) => {
    const server = serveHttp({ port: 0, closeTimeoutMs: 5_000 }, async () => new Response('ok'));
    const started = performance.now();
    const report = await within(server.close(), 1_000, 'close()');
    t.ok(performance.now() - started < 500, 'did not wait for closeTimeoutMs');
    t.deepEqual(report, { timedOut: false, forced: [], abandoned: false });
  });

  it('resolves immediately after a completed request', async (t) => {
    const server = serveHttp({ port: 0, closeTimeoutMs: 5_000 }, async () => new Response('ok'));
    const sock = await Socket.connect({ family: 'ipv4', ip: '127.0.0.1', port: server.port });
    const [reader, writer] = sock.split();
    await writer.write(enc.encode('GET / HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n'));
    await writer.flush();
    let text = '';
    for (;;) {
      const chunk = await within(reader.read(), 2_000, 'response read');
      if (chunk.done) break;
      text += new TextDecoder().decode(chunk.value);
    }
    t.ok(text.startsWith('HTTP/1.1 200'), 'request completed');
    const report = await within(server.close(), 1_000, 'close()');
    t.equal(report.timedOut, false);
    sock.close();
  });

  it('returns the same report from repeated calls and from asyncDispose', async (t) => {
    const server = serveHttp({ port: 0 }, async () => new Response('ok'));
    const first = server.close();
    t.equal(server.close(), first, 'close() is idempotent');
    await server[Symbol.asyncDispose]();
    t.deepEqual(await first, { timedOut: false, forced: [], abandoned: false });
  });

  it('rejects an invalid closeTimeoutMs', (t) => {
    t.throws(
      () => serveHttp({ port: 0, closeTimeoutMs: -1 }, async () => new Response('')),
      RangeError,
    );
    t.throws(
      () => serveHttp({ port: 0, closeTimeoutMs: Number.NaN }, async () => new Response('')),
      RangeError,
    );
  });
});

describe('serve() close() with a handler that never finishes', () => {
  it('HTTP/1.1: resolves after closeTimeoutMs and aborts the handler signal', async (t) => {
    const reached = deferred();
    let reason: unknown;
    const server = serveHttp({ port: 0, closeTimeoutMs: 150 }, async (req) => {
      reached.resolve();
      reason = await aborted(req.signal);
      return new Response('too late');
    });
    const sock = await Socket.connect({ family: 'ipv4', ip: '127.0.0.1', port: server.port });
    const [, writer] = sock.split();
    await writer.write(enc.encode('GET /block?x=1 HTTP/1.1\r\nHost: x\r\n\r\n'));
    await writer.flush();
    await within(reached.promise, 2_000, 'handler start');
    const started = performance.now();
    const report = await within(server.close(), 3_000, 'close()');
    const elapsed = performance.now() - started;
    t.ok(elapsed >= 140, `waited for the grace period (${Math.round(elapsed)} ms)`);
    t.equal(report.timedOut, true);
    t.equal(report.abandoned, false, 'the handler stopped once aborted');
    t.deepEqual(report.forced[0], {
      kind: 'request',
      protocol: 'http/1.1',
      detail: 'GET /block?x=1',
    });
    t.equal(report.forced[1]?.kind, 'connection');
    t.equal(report.forced[1]?.protocol, 'tcp');
    t.match(report.forced[1]?.detail ?? '', /^127\.0\.0\.1:\d+$/);
    t.equal((reason as Error)?.name, 'TimeoutError', 'handler saw a TimeoutError reason');
    sock.close();
  });

  it('HTTP/1.1: resolves even when the handler ignores its signal', async (t) => {
    const reached = deferred();
    const server = serveHttp({ port: 0, closeTimeoutMs: 100 }, async () => {
      reached.resolve();
      return new Promise<Response>(() => {});
    });
    const sock = await Socket.connect({ family: 'ipv4', ip: '127.0.0.1', port: server.port });
    const [, writer] = sock.split();
    await writer.write(enc.encode('GET /ignore HTTP/1.1\r\nHost: x\r\n\r\n'));
    await writer.flush();
    await within(reached.promise, 2_000, 'handler start');
    const report = await within(server.close(), 3_000, 'close()');
    t.equal(report.timedOut, true);
    t.equal(report.forced[0]?.detail, 'GET /ignore');
    sock.close();
  });

  it('HTTP/1.1: cancels a stalled streaming response at the deadline', async (t) => {
    const cancelled = deferred<unknown>();
    const server = serveHttp(
      { port: 0, closeTimeoutMs: 100 },
      async () => new Response(stalledBody(cancelled.resolve) as never),
    );
    const sock = await Socket.connect({ family: 'ipv4', ip: '127.0.0.1', port: server.port });
    const [reader, writer] = sock.split();
    await writer.write(enc.encode('GET /stream HTTP/1.1\r\nHost: x\r\n\r\n'));
    await writer.flush();
    await within(reader.read(), 2_000, 'first chunk');
    const report = await within(server.close(), 3_000, 'close()');
    t.equal(report.timedOut, true);
    t.equal(report.forced[0]?.detail, 'GET /stream');
    const reason = await within(cancelled.promise, 1_000, 'stream cancel');
    t.equal((reason as Error).name, 'TimeoutError');
    sock.close();
  });

  it(
    'HTTP/2: resolves after closeTimeoutMs and aborts the handler signal',
    { skip: skipH2 },
    async (t) => {
      const reached = deferred();
      let reason: unknown;
      const server = serveHttp({ port: 0, tls, closeTimeoutMs: 150 }, async (req) => {
        reached.resolve();
        reason = await aborted(req.signal);
        return new Response('too late');
      });
      const client = new HttpClient({ protocols: ['h2'], tls: { rejectUnauthorized: false } });
      try {
        const pending = client
          .request(`https://127.0.0.1:${server.port}/h2-block`)
          .then((r) => r.text())
          .catch((error: unknown) => error);
        await within(reached.promise, 3_000, 'handler start');
        const report = await within(server.close(), 3_000, 'close()');
        t.equal(report.timedOut, true);
        t.deepEqual(report.forced[0], { kind: 'request', protocol: 'h2', detail: 'GET /h2-block' });
        t.equal(report.forced[1]?.protocol, 'tls');
        t.equal((reason as Error)?.name, 'TimeoutError');
        await within(pending, 2_000, 'client request settles');
      } finally {
        await client.close();
      }
    },
  );

  it(
    'HTTP/3: resolves after closeTimeoutMs and aborts the handler signal',
    { skip: skipH3 },
    async (t) => {
      const reached = deferred();
      let reason: unknown;
      const server = serveHttp(
        { hostname: '127.0.0.1', port: 0, tls, h3: true, closeTimeoutMs: 150 },
        async (req) => {
          reached.resolve();
          reason = await aborted(req.signal);
          return new Response('too late');
        },
      );
      await server.ready;
      const client = new HttpClient({ protocols: ['h3'], tls: { rejectUnauthorized: false } });
      try {
        const pending = client
          .request(`https://127.0.0.1:${server.port}/h3-block`)
          .then((r) => r.text())
          .catch((error: unknown) => error);
        await within(reached.promise, 3_000, 'handler start');
        const report = await within(server.close(), 4_000, 'close()');
        t.equal(report.timedOut, true);
        t.deepEqual(report.forced[0], { kind: 'request', protocol: 'h3', detail: 'GET /h3-block' });
        t.equal((reason as Error)?.name, 'TimeoutError');
        await within(pending, 3_000, 'client request settles');
      } finally {
        await client.close();
      }
    },
  );

  it('WebSocket: force-closes an upgraded connection left open', async (t) => {
    const opened = deferred();
    const server = serve({ port: 0, closeTimeoutMs: 100 }, async (incoming) => {
      if (incoming.kind !== 'websocket') {
        await incoming.reject(new Response('no', { status: 400 }));
        return;
      }
      const ws = await incoming.accept();
      ws.addEventListener('open', () => opened.resolve());
    });
    const client = WebSocketConnection.connect(`ws://127.0.0.1:${server.port}/ws`);
    const clientClosed = new Promise<void>((resolve) =>
      client.addEventListener('close', () => resolve()),
    );
    await within(opened.promise, 2_000, 'websocket open');
    const report = await within(server.close(), 3_000, 'close()');
    t.equal(report.timedOut, true);
    t.ok(
      report.forced.some((work) => work.kind === 'connection' && work.protocol === 'tcp'),
      'the upgraded connection was force-closed',
    );
    await within(clientClosed, 2_000, 'client close event');
  });
});

describe('serve() client abort mid-stream', () => {
  it('HTTP/1.1: a closed connection aborts the signal of a stalled stream', async (t) => {
    const signalAborted = deferred<unknown>();
    const cancelled = deferred<unknown>();
    const server = serveHttp({ port: 0, closeTimeoutMs: 5_000 }, async (req) => {
      void aborted(req.signal).then(signalAborted.resolve);
      return new Response(stalledBody(cancelled.resolve) as never);
    });
    try {
      const sock = await Socket.connect({ family: 'ipv4', ip: '127.0.0.1', port: server.port });
      const [reader, writer] = sock.split();
      await writer.write(enc.encode('GET /s HTTP/1.1\r\nHost: x\r\n\r\n'));
      await writer.flush();
      await within(reader.read(), 2_000, 'first chunk');
      sock.close();
      const reason = await within(signalAborted.promise, 2_000, 'handler signal abort');
      t.equal((reason as Error).name, 'AbortError');
      await within(cancelled.promise, 2_000, 'response stream cancel');
    } finally {
      const report = await within(server.close(), 2_000, 'close()');
      t.equal(report.timedOut, false, 'nothing was left for close() to force');
    }
  });

  it('HTTP/1.1: an aborted fetch aborts the handler signal', async (t) => {
    const signalAborted = deferred<unknown>();
    const cancelled = deferred<unknown>();
    const server = serveHttp({ port: 0 }, async (req) => {
      void aborted(req.signal).then(signalAborted.resolve);
      return new Response(stalledBody(cancelled.resolve) as never);
    });
    const client = new HttpClient({ protocols: ['http/1.1'] });
    try {
      const controller = new AbortController();
      const res = await client.request(`http://127.0.0.1:${server.port}/`, {
        signal: controller.signal,
      });
      const reader = res.body![Symbol.asyncIterator]();
      await within(reader.next(), 2_000, 'first chunk');
      controller.abort(new Error('client gave up'));
      await reader.next().catch(() => {});
      await within(signalAborted.promise, 2_000, 'handler signal abort');
      await within(cancelled.promise, 2_000, 'response stream cancel');
      t.ok(true);
    } finally {
      await client.close();
      await within(server.close(), 2_000, 'close()');
    }
  });

  it(
    'HTTP/2: RST_STREAM aborts the handler signal of a stalled stream',
    { skip: skipH2 },
    async (t) => {
      const signalAborted = deferred<unknown>();
      const cancelled = deferred<unknown>();
      const server = serveHttp({ port: 0, tls }, async (req) => {
        void aborted(req.signal).then(signalAborted.resolve);
        return new Response(stalledBody(cancelled.resolve) as never);
      });
      const client = new HttpClient({ protocols: ['h2'], tls: { rejectUnauthorized: false } });
      try {
        const controller = new AbortController();
        const res = await client.request(`https://127.0.0.1:${server.port}/`, {
          signal: controller.signal,
        });
        const reader = res.body![Symbol.asyncIterator]();
        await within(reader.next(), 2_000, 'first chunk');
        controller.abort(new Error('client gave up'));
        await reader.next().catch(() => {});
        const reason = await within(signalAborted.promise, 2_000, 'handler signal abort');
        t.equal((reason as Error).name, 'AbortError');
        await within(cancelled.promise, 2_000, 'response stream cancel');
      } finally {
        await client.close();
        const report = await within(server.close(), 2_000, 'close()');
        t.equal(report.timedOut, false);
      }
    },
  );

  it(
    'HTTP/3: a reset stream aborts the handler signal of a stalled stream',
    { skip: skipH3 },
    async (t) => {
      const signalAborted = deferred<unknown>();
      const cancelled = deferred<unknown>();
      const server = serveHttp({ hostname: '127.0.0.1', port: 0, tls, h3: true }, async (req) => {
        void aborted(req.signal).then(signalAborted.resolve);
        return new Response(stalledBody(cancelled.resolve) as never);
      });
      await server.ready;
      const client = new HttpClient({ protocols: ['h3'], tls: { rejectUnauthorized: false } });
      try {
        const controller = new AbortController();
        const res = await client.request(`https://127.0.0.1:${server.port}/`, {
          signal: controller.signal,
        });
        const reader = res.body![Symbol.asyncIterator]();
        await within(reader.next(), 3_000, 'first chunk');
        controller.abort(new Error('client gave up'));
        await reader.next().catch(() => {});
        await within(signalAborted.promise, 3_000, 'handler signal abort');
        await within(cancelled.promise, 3_000, 'response stream cancel');
        t.ok(true);
      } finally {
        await client.close();
        await within(server.close(), 4_000, 'close()');
      }
    },
  );
});
