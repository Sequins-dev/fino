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
import { TlsSocket } from 'fino:net/tls';
import * as loop from 'internal:runtime/loop';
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

/**
 * A response body that sends one chunk, then waits until `signal` aborts and
 * fails with its reason: a producer that honours `request.signal`.
 */
function signalledBody(signal: AbortSignal): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(enc.encode('first'));
    },
    pull(controller) {
      return aborted(signal).then((reason) => controller.error(reason));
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
    t.equal(report.abandoned, true, 'a handler still pending after the settle cap is reported');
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

  it('WebSocket: sends 1001 Going Away and closes cleanly', async (t) => {
    const opened = deferred();
    const server = serve({ port: 0, closeTimeoutMs: 2_000 }, async (incoming) => {
      if (incoming.kind !== 'websocket') {
        await incoming.reject(new Response('no', { status: 400 }));
        return;
      }
      const ws = await incoming.accept();
      ws.addEventListener('open', () => opened.resolve());
    });
    const client = WebSocketConnection.connect(`ws://127.0.0.1:${server.port}/ws`);
    const clientClosed = new Promise<{ code: number; wasClean: boolean }>((resolve) =>
      client.addEventListener('close', (event) => {
        const close = event as unknown as { code: number; wasClean: boolean };
        resolve({ code: close.code, wasClean: close.wasClean });
      }),
    );
    await within(opened.promise, 2_000, 'websocket open');
    const started = performance.now();
    const report = await within(server.close(), 3_000, 'close()');
    t.ok(performance.now() - started < 1_500, 'closed by the closing handshake, not the deadline');
    t.deepEqual(report, { timedOut: false, forced: [], abandoned: false });
    t.deepEqual(await within(clientClosed, 2_000, 'client close event'), {
      code: 1001,
      wasClean: true,
    });
  });
});

/** Read one HTTP/1.1 response (head plus Content-Length body) from `reader`. */
async function readH1Response(
  reader: ReturnType<Socket['split']>[0],
  pending: { text: string },
): Promise<string> {
  for (;;) {
    const headEnd = pending.text.indexOf('\r\n\r\n');
    if (headEnd >= 0) {
      const length = Number(
        /content-length: *(\d+)/i.exec(pending.text.slice(0, headEnd))?.[1] ?? 0,
      );
      const end = headEnd + 4 + length;
      if (pending.text.length >= end) {
        const response = pending.text.slice(0, end);
        pending.text = pending.text.slice(end);
        return response;
      }
    }
    const chunk = await within(reader.read(), 2_000, 'response read');
    if (chunk.done) throw new Error('connection closed before a full response');
    pending.text += new TextDecoder().decode(chunk.value);
  }
}

/** Resolve true once `reader` reaches EOF (or a reset), false if it delivers data. */
async function readsEof(reader: ReturnType<Socket['split']>[0]): Promise<boolean> {
  try {
    const chunk = await within(reader.read(), 2_000, 'EOF read');
    return chunk.done === true;
  } catch (error) {
    if (error instanceof Error && error.message.includes('timed out')) throw error;
    return true;
  }
}

function h2Frame(type: number, flags: number, streamId: number, payload: Uint8Array): Uint8Array {
  const frame = new Uint8Array(9 + payload.byteLength);
  frame[0] = (payload.byteLength >> 16) & 0xff;
  frame[1] = (payload.byteLength >> 8) & 0xff;
  frame[2] = payload.byteLength & 0xff;
  frame[3] = type;
  frame[4] = flags;
  new DataView(frame.buffer).setUint32(5, streamId & 0x7fffffff);
  frame.set(payload, 9);
  return frame;
}

/** A GET / request header block using HPACK static-table entries only. */
const H2_GET_BLOCK = new Uint8Array([
  0x82, // :method GET
  0x84, // :path /
  0x86, // :scheme http
  0x01, // :authority, literal without indexing (name index 1)
  0x09,
  ...enc.encode('localhost'),
]);

interface H2FrameSeen {
  type: number;
  streamId: number;
  payload: Uint8Array;
}

/** Collect frames from a raw HTTP/2 connection until `done` holds. */
async function readH2FramesUntil(
  reader: ReturnType<Socket['split']>[0],
  done: (frames: H2FrameSeen[]) => boolean,
): Promise<H2FrameSeen[]> {
  const frames: H2FrameSeen[] = [];
  let buffer = new Uint8Array(0);
  while (!done(frames)) {
    const chunk = await within(reader.read(), 3_000, 'h2 frame read');
    if (chunk.done) break;
    const merged = new Uint8Array(buffer.byteLength + chunk.value.byteLength);
    merged.set(buffer);
    merged.set(chunk.value, buffer.byteLength);
    buffer = merged;
    while (buffer.byteLength >= 9) {
      const length = (buffer[0]! << 16) | (buffer[1]! << 8) | buffer[2]!;
      if (buffer.byteLength < 9 + length) break;
      frames.push({
        type: buffer[3]!,
        streamId: new DataView(buffer.buffer, buffer.byteOffset).getUint32(5) & 0x7fffffff,
        payload: buffer.slice(9, 9 + length),
      });
      buffer = buffer.slice(9 + length);
    }
  }
  return frames;
}

describe('serve() graceful close', () => {
  it('HTTP/1.1: closes an idle keep-alive connection at once', async (t) => {
    const server = serveHttp({ port: 0, closeTimeoutMs: 5_000 }, async () => new Response('ok'));
    const sock = await Socket.connect({ family: 'ipv4', ip: '127.0.0.1', port: server.port });
    const [reader, writer] = sock.split();
    try {
      await writer.write(enc.encode('GET / HTTP/1.1\r\nHost: x\r\n\r\n'));
      await writer.flush();
      const response = await readH1Response(reader, { text: '' });
      t.match(response, /^HTTP\/1\.1 200/);
      t.match(response, /connection: keep-alive/i, 'the connection stayed open');
      const started = performance.now();
      const report = await within(server.close(), 1_000, 'close()');
      t.ok(performance.now() - started < 500, 'did not wait for closeTimeoutMs');
      t.deepEqual(report, { timedOut: false, forced: [], abandoned: false });
      t.equal(await readsEof(reader), true, 'the server closed the idle connection');
    } finally {
      sock.close();
    }
  });

  it('HTTP/1.1: closes a pooled HttpClient connection at once', async (t) => {
    const server = serveHttp({ port: 0, closeTimeoutMs: 5_000 }, async () => new Response('ok'));
    const client = new HttpClient({ protocols: ['http/1.1'] });
    try {
      const res = await client.request(`http://127.0.0.1:${server.port}/`);
      t.equal(await res.text(), 'ok');
      const started = performance.now();
      const report = await within(server.close(), 1_000, 'close()');
      t.ok(performance.now() - started < 500, 'did not wait for closeTimeoutMs');
      t.deepEqual(report, { timedOut: false, forced: [], abandoned: false });
    } finally {
      await client.close();
    }
  });

  it('HTTP/1.1: finishes an in-flight request with Connection: close', async (t) => {
    const reached = deferred();
    const release = deferred();
    const server = serveHttp({ port: 0, closeTimeoutMs: 5_000 }, async () => {
      reached.resolve();
      await release.promise;
      return new Response('finished');
    });
    const sock = await Socket.connect({ family: 'ipv4', ip: '127.0.0.1', port: server.port });
    const [reader, writer] = sock.split();
    try {
      await writer.write(enc.encode('GET / HTTP/1.1\r\nHost: x\r\n\r\n'));
      await writer.flush();
      await within(reached.promise, 2_000, 'handler start');
      const closed = server.close();
      await delay(20);
      release.resolve();
      const response = await readH1Response(reader, { text: '' });
      t.match(response, /^HTTP\/1\.1 200/);
      t.match(response, /connection: close/i, 'the response announces the close');
      t.ok(response.endsWith('finished'));
      t.equal(await readsEof(reader), true, 'the server closed after responding');
      t.deepEqual(await within(closed, 2_000, 'close()'), {
        timedOut: false,
        forced: [],
        abandoned: false,
      });
    } finally {
      sock.close();
    }
  });

  it('HTTP/2: closes an idle connection at once', { skip: skipH2 }, async (t) => {
    const server = serveHttp(
      { port: 0, tls, closeTimeoutMs: 5_000 },
      async () => new Response('ok'),
    );
    const client = new HttpClient({ protocols: ['h2'], tls: { rejectUnauthorized: false } });
    try {
      const res = await client.request(`https://127.0.0.1:${server.port}/`);
      t.equal(await res.text(), 'ok');
      const started = performance.now();
      const report = await within(server.close(), 1_000, 'close()');
      t.ok(performance.now() - started < 500, 'did not wait for closeTimeoutMs');
      t.deepEqual(report, { timedOut: false, forced: [], abandoned: false });
    } finally {
      await client.close();
    }
  });

  it(
    'HTTP/2: sends GOAWAY at once, finishes accepted streams, refuses newer ones',
    { skip: skipH2 },
    async (t) => {
      const reached = deferred();
      const release = deferred();
      let handled = 0;
      const server = serveHttp({ port: 0, closeTimeoutMs: 5_000 }, async () => {
        handled++;
        reached.resolve();
        await release.promise;
        return new Response('done');
      });
      const sock = await Socket.connect({ family: 'ipv4', ip: '127.0.0.1', port: server.port });
      const [reader, writer] = sock.split();
      try {
        const preface = enc.encode('PRI * HTTP/2.0\r\n\r\nSM\r\n\r\n');
        await writer.write(preface);
        await writer.write(h2Frame(0x4, 0, 0, new Uint8Array(0)));
        await writer.write(h2Frame(0x1, 0x5, 1, H2_GET_BLOCK));
        await writer.flush();
        await within(reached.promise, 2_000, 'handler start');
        const closed = server.close();
        const goaway = await readH2FramesUntil(reader, (frames) =>
          frames.some((f) => f.type === 0x7),
        );
        const frame = goaway.find((f) => f.type === 0x7)!;
        const view = new DataView(frame.payload.buffer, frame.payload.byteOffset);
        t.equal(view.getUint32(0) & 0x7fffffff, 1, 'GOAWAY names stream 1 as the last stream');
        t.equal(view.getUint32(4), 0, 'GOAWAY carries NO_ERROR');
        await writer.write(h2Frame(0x1, 0x5, 3, H2_GET_BLOCK));
        await writer.flush();
        const refused = await readH2FramesUntil(reader, (frames) =>
          frames.some((f) => f.type === 0x3 && f.streamId === 3),
        );
        const rst = refused.find((f) => f.type === 0x3 && f.streamId === 3)!;
        t.equal(
          new DataView(rst.payload.buffer, rst.payload.byteOffset).getUint32(0),
          0x7,
          'REFUSED_STREAM',
        );
        release.resolve();
        const finished = await readH2FramesUntil(reader, (frames) =>
          frames.some((f) => f.type === 0x0 && f.streamId === 1),
        );
        t.ok(
          finished.some((f) => f.type === 0x1 && f.streamId === 1),
          'stream 1 got its response',
        );
        t.deepEqual(await within(closed, 2_000, 'close()'), {
          timedOut: false,
          forced: [],
          abandoned: false,
        });
        t.equal(handled, 1, 'the refused stream never reached the handler');
      } finally {
        sock.close();
      }
    },
  );

  it('TLS: a stalled handshake is abandoned at once without leaking', async (t) => {
    const server = serveHttp(
      { port: 0, tls, closeTimeoutMs: 5_000 },
      async () => new Response('ok'),
    );
    const baseline = loop._activeHandleCounts();
    // Connect but never send a ClientHello: the server waits in SSL_accept.
    const sock = await Socket.connect({ family: 'ipv4', ip: '127.0.0.1', port: server.port });
    try {
      await delay(50);
      const started = performance.now();
      const report = await within(server.close(), 3_000, 'close()');
      t.ok(performance.now() - started < 1_000, 'did not wait for closeTimeoutMs');
      t.deepEqual(report, { timedOut: false, forced: [], abandoned: false });
      t.equal(await readsEof(sock.split()[0]), true, 'the stalled connection was closed');
      await delay(250);
      const after = loop._activeHandleCounts();
      t.ok(
        after.reads <= baseline.reads,
        `no handshake read watch left (${after.reads} > ${baseline.reads})`,
      );
      t.ok(after.timers <= baseline.timers, 'no handshake retry timer left');
    } finally {
      sock.close();
    }
  });

  it('TLS: a ClientHello sent after close() began never reaches freed callbacks', async (t) => {
    // The SSL_CTX's ALPN callback is native code OpenSSL calls from inside
    // SSL_accept; freeing it while a handshake can still run crashes the
    // process (SIGSEGV) on the next ClientHello.
    const server = serveHttp(
      { port: 0, tls, closeTimeoutMs: 2_000 },
      async () => new Response('ok'),
    );
    const sock = await Socket.connect({ family: 'ipv4', ip: '127.0.0.1', port: server.port });
    await delay(50);
    const closing = server.close();
    await delay(20);
    const outcome = await within(
      TlsSocket.upgrade(sock, {
        rejectUnauthorized: false,
        alpn: ['h2', 'http/1.1'],
        servername: 'localhost',
      }).then(
        (conn) => {
          conn.close();
          return 'handshake completed';
        },
        (error: Error) => {
          sock.close();
          return `handshake refused: ${error.message}`;
        },
      ),
      3_000,
      'client handshake',
    );
    const report = await within(closing, 3_000, 'close()');
    t.equal(report.timedOut, false, outcome);
  });

  it('rejects an invalid closeTimeoutMs before binding or loading TLS', (t) => {
    t.throws(
      () =>
        serveHttp(
          { port: 0, tls: { cert: '/nonexistent', key: '/nonexistent' }, closeTimeoutMs: -5 },
          async () => new Response(''),
        ),
      RangeError,
      'validated before the certificate is loaded',
    );
  });
});

describe('serve() client abort mid-stream', () => {
  // An HTTP/1.1 EOF may be a half-close, so it aborts request.signal but does
  // not cancel the response; a producer honouring the signal stops itself.
  it('HTTP/1.1: a closed connection aborts the signal of a waiting stream', async (t) => {
    const signalAborted = deferred<unknown>();
    const server = serveHttp({ port: 0, closeTimeoutMs: 5_000 }, async (req) => {
      void aborted(req.signal).then(signalAborted.resolve);
      return new Response(signalledBody(req.signal) as never);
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
    } finally {
      const report = await within(server.close(), 2_000, 'close()');
      t.equal(report.timedOut, false, 'nothing was left for close() to force');
    }
  });

  it('HTTP/1.1: a half-closed client still receives the whole streamed response', async (t) => {
    const release = deferred();
    const server = serveHttp({ port: 0 }, async () => {
      return new Response(
        new ReadableStream<Uint8Array>({
          async start(controller) {
            controller.enqueue(enc.encode('first-'));
            await release.promise;
            controller.enqueue(enc.encode('last'));
            controller.close();
          },
        }) as never,
        { trailers: new Headers({ 'x-done': 'yes' }) },
      );
    });
    const sock = await Socket.connect({ family: 'ipv4', ip: '127.0.0.1', port: server.port });
    const [reader, writer] = sock.split();
    try {
      await writer.write(enc.encode('GET / HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n'));
      await writer.flush();
      await writer.close();
      await delay(50);
      release.resolve();
      let text = '';
      for (;;) {
        const chunk = await within(reader.read(), 2_000, 'response read');
        if (chunk.done) break;
        text += new TextDecoder().decode(chunk.value);
      }
      t.ok(text.includes('first-'), 'first chunk arrived');
      t.ok(text.includes('last'), 'the body continued after the half-close');
      t.ok(
        text.includes('0\r\nx-done: yes\r\n\r\n'),
        'the chunked terminator and trailers arrived',
      );
    } finally {
      sock.close();
      await within(server.close(), 2_000, 'close()');
    }
  });

  it('HTTP/1.1: an aborted fetch aborts the handler signal', async (t) => {
    const signalAborted = deferred<unknown>();
    const server = serveHttp({ port: 0 }, async (req) => {
      void aborted(req.signal).then(signalAborted.resolve);
      return new Response(signalledBody(req.signal) as never);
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

// Forced close frees native state (nghttp2 sessions, SSL objects) while
// handlers, writers, and pooled clients may still be mid-call. Each round mixes
// idle, in-flight, and signal-ignoring late responders, so native frees race
// every later use; a use-after-free shows up as a crash, not an assertion.
describe('serve() forced close native lifetime stress', () => {
  it('survives repeated forced closes with late h1/h2 responders', { skip: skipH2 }, async (t) => {
    const rounds = 12;
    let settled = 0;
    for (let round = 0; round < rounds; round++) {
      const late: Promise<unknown>[] = [];
      const server = serveHttp({ port: 0, tls, closeTimeoutMs: 30 }, async (req) => {
        const path = new URL(req.url).pathname;
        if (path === '/fast') return new Response('fast');
        if (path === '/stream') return new Response(signalledBody(req.signal) as never);
        // Far beyond the socket buffers for a client that never reads: the
        // TLS write parks on WANT_WRITE and the forced close frees the SSL*.
        if (path === '/big') return new Response(new Uint8Array(8 * 1024 * 1024));
        // Trailers produced after the forced close freed the nghttp2 session.
        if (path === '/trailers') {
          const body = new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(enc.encode('body'));
            },
            pull(controller) {
              return delay(5).then(() => controller.close());
            },
          });
          return new Response(body as never, {
            trailers: () => delay(60).then(() => new Headers({ 'x-done': '1' })),
          });
        }
        // Ignores its signal and answers after the session was force-closed.
        const answered = delay(60).then(
          () =>
            new Response('late', {
              headers: { 'x-round': String(round) },
            }),
        );
        late.push(answered);
        return answered;
      });
      const h2 = new HttpClient({ protocols: ['h2'], tls: { rejectUnauthorized: false } });
      // Bodies are never read, and an h1 session slot frees only at body end;
      // one slot per request keeps a response that beat the forced close from
      // queueing the rest behind it.
      const h1 = new HttpClient({
        protocols: ['http/1.1'],
        connections: 10,
        tls: { rejectUnauthorized: false },
      });
      const base = `https://127.0.0.1:${server.port}`;
      try {
        await (await h2.request(`${base}/fast`)).text();
        const paths = ['/late', '/stream', '/big', '/trailers', '/fast'];
        // Headers only: response bodies are never read, so large writes stall.
        const pending = new Set<string>();
        const track = (label: string, request: Promise<{ status: number }>) => {
          pending.add(label);
          return request.then((r) => r.status).finally(() => pending.delete(label));
        };
        const requests = paths.flatMap((path) => [
          track(`h2 ${path}`, h2.request(`${base}${path}`)),
          track(`h1 ${path}`, h1.request(`${base}${path}`)),
        ]);
        await delay(10);
        await within(server.close(), 3_000, `close() round ${round}`);
        const outcomes = await within(Promise.allSettled(requests), 5_000, 'requests settle').catch(
          (error: Error) => {
            throw new Error(`${error.message} (round ${round}, pending: ${[...pending]})`);
          },
        );
        settled += outcomes.length;
        await within(Promise.allSettled(late), 3_000, `late handlers round ${round}`);
        await delay(20);
      } finally {
        await within(Promise.allSettled([h2.close(), h1.close()]), 3_000, 'client close');
      }
    }
    t.equal(settled, rounds * 10, 'every request settled');
  });
});
