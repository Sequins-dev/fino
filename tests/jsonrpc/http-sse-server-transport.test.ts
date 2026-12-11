import { describe, it } from 'fino:test/test';
import {
  INVALID_REQUEST,
  JsonRpcPeer,
  JsonRpcService,
  PARSE_ERROR,
  listenHttp,
} from 'fino:jsonrpc';
import {
  httpSseServerTransport,
  httpTransport,
  type HttpSseSessionContext,
} from 'fino:jsonrpc/transport';
import { parseEventStream } from 'fino:net/http/eventstream';

function rpcBody(method: string, params?: unknown, id: number | string = 1): string {
  return JSON.stringify({
    jsonrpc: '2.0',
    id,
    method,
    ...(params !== undefined ? { params } : {}),
  });
}

function notifyBody(method: string, params?: unknown): string {
  return JSON.stringify({
    jsonrpc: '2.0',
    method,
    ...(params !== undefined ? { params } : {}),
  });
}

function demoService(onNotify?: (note: unknown, sessionId?: string) => void) {
  let connectionAborted = false;
  const service = new JsonRpcService()
    .method('initialize')
    .handle(() => ({ ok: true }))
    .method('echo')
    .handle((params, ctx) => {
      const meta = ctx.context as HttpSseSessionContext;
      ctx.connectionSignal?.addEventListener('abort', () => {
        connectionAborted = true;
      });
      return { params, sessionId: meta.sessionId };
    })
    .method('note')
    .handle((params, ctx) => {
      const meta = ctx.context as HttpSseSessionContext;
      onNotify?.(params, meta.sessionId);
    });
  return { service, isConnectionAborted: () => connectionAborted };
}

describe('fino:jsonrpc/transport — httpSseServerTransport', () => {
  it('validates required options and replayBufferSize', (t) => {
    t.throws(() => httpSseServerTransport({}), TypeError);
    t.throws(
      () => httpSseServerTransport({ service: new JsonRpcService(), replayBufferSize: -1 }),
      RangeError,
    );
    t.throws(
      () => httpSseServerTransport({ service: new JsonRpcService(), replayBufferSize: 1.5 }),
      RangeError,
    );
  });

  it('manages session issuance, context propagation, lifecycle hooks, and DELETE teardown', async (t) => {
    const opened: string[] = [];
    const closed: string[] = [];
    const { service, isConnectionAborted } = demoService();
    await using transport = httpSseServerTransport({
      service,
      sessionHeader: 'x-rpc-session',
      generateSessionId: () => `sess-${opened.length + 1}`,
      onSessionOpen: (id) => opened.push(id),
      onSessionClose: (id) => closed.push(id),
    });

    const beforeInit = await transport.handle(
      new Request('http://127.0.0.1/rpc', { method: 'POST', body: rpcBody('echo', { a: 1 }) }),
    );
    t.equal(beforeInit.status, 400, 'non-init request without session header returns 400');

    const unknownSession = await transport.handle(
      new Request('http://127.0.0.1/rpc', {
        method: 'POST',
        headers: { 'x-rpc-session': 'nope' },
        body: rpcBody('echo', { a: 1 }),
      }),
    );
    t.equal(unknownSession.status, 404, 'unknown session id returns 404');

    const init = await transport.handle(
      new Request('http://127.0.0.1/rpc', { method: 'POST', body: rpcBody('initialize') }),
    );
    t.equal(init.status, 200);
    t.equal(init.headers.get('x-rpc-session'), 'sess-1');
    t.deepEqual(opened, ['sess-1']);
    t.deepEqual(transport.sessions(), ['sess-1']);
    t.ok(transport.hasSession('sess-1'));

    const echo = await transport.handle(
      new Request('http://127.0.0.1/rpc', {
        method: 'POST',
        headers: { 'x-rpc-session': 'sess-1' },
        body: rpcBody('echo', { hi: true }, 2),
      }),
    );
    t.equal(echo.status, 200);
    t.deepEqual((await echo.json()).result, { params: { hi: true }, sessionId: 'sess-1' });
    t.notOk(isConnectionAborted());

    const methodNotAllowed = await transport.handle(
      new Request('http://127.0.0.1/rpc', { method: 'PUT' }),
    );
    t.equal(methodNotAllowed.status, 405);

    const del = await transport.handle(
      new Request('http://127.0.0.1/rpc', {
        method: 'DELETE',
        headers: { 'x-rpc-session': 'sess-1' },
      }),
    );
    t.equal(del.status, 202);
    t.deepEqual(closed, ['sess-1']);
    t.ok(isConnectionAborted(), 'session connectionSignal aborts on DELETE');
    t.notOk(transport.hasSession('sess-1'));

    const afterDel = await transport.handle(
      new Request('http://127.0.0.1/rpc', {
        method: 'POST',
        headers: { 'x-rpc-session': 'sess-1' },
        body: rpcBody('echo', {}, 3),
      }),
    );
    t.equal(afterDel.status, 404, 'terminated session is rejected with 404');
  });

  it('enforces default same-origin, allow-list, and async predicate Origin policies', async (t) => {
    const { service } = demoService();
    await using defaultPolicy = httpSseServerTransport({ service });
    const crossOrigin = await defaultPolicy.handle(
      new Request('http://127.0.0.1/rpc', {
        method: 'POST',
        headers: { Origin: 'https://evil.example' },
        body: rpcBody('initialize'),
      }),
    );
    t.equal(crossOrigin.status, 403, 'cross-origin rejected by default');

    const sameOriginRes = await defaultPolicy.handle(
      new Request('http://127.0.0.1/rpc', {
        method: 'POST',
        headers: { Origin: 'http://127.0.0.1' },
        body: rpcBody('initialize'),
      }),
    );
    t.equal(sameOriginRes.status, 200, 'same-origin allowed by default');

    await using listPolicy = httpSseServerTransport({
      service,
      allowedOrigins: ['https://trusted.example'],
    });
    t.equal(
      (
        await listPolicy.handle(
          new Request('http://127.0.0.1/rpc', {
            method: 'POST',
            headers: { Origin: 'https://trusted.example' },
            body: rpcBody('initialize'),
          }),
        )
      ).status,
      200,
    );
    t.equal(
      (
        await listPolicy.handle(
          new Request('http://127.0.0.1/rpc', {
            method: 'POST',
            headers: { Origin: 'https://other.example' },
            body: rpcBody('initialize'),
          }),
        )
      ).status,
      403,
    );

    await using predicatePolicy = httpSseServerTransport({
      service,
      allowedOrigins: async (origin) => origin.endsWith('.internal'),
    });
    t.equal(
      (
        await predicatePolicy.handle(
          new Request('http://127.0.0.1/rpc', {
            method: 'POST',
            headers: { Origin: 'https://app.internal' },
            body: rpcBody('initialize'),
          }),
        )
      ).status,
      200,
    );
    t.equal(
      (
        await predicatePolicy.handle(
          new Request('http://127.0.0.1/rpc', {
            method: 'POST',
            headers: { Origin: 'https://app.external' },
            body: rpcBody('initialize'),
          }),
        )
      ).status,
      403,
    );
  });

  it('handles parse errors, single notifications, batch POSTs, and rejects batched init', async (t) => {
    const notes: unknown[] = [];
    const { service } = demoService((note) => notes.push(note));
    await using transport = httpSseServerTransport({ service });

    const parseErr = await transport.handle(
      new Request('http://127.0.0.1/rpc', { method: 'POST', body: '{bad json' }),
    );
    t.equal(parseErr.status, 200);
    t.equal((await parseErr.json()).error.code, PARSE_ERROR);

    const batchedInit = await transport.handle(
      new Request('http://127.0.0.1/rpc', {
        method: 'POST',
        body: `[${rpcBody('initialize')}]`,
      }),
    );
    t.equal(batchedInit.status, 400);
    t.equal((await batchedInit.json()).error.code, INVALID_REQUEST);

    const init = await transport.handle(
      new Request('http://127.0.0.1/rpc', { method: 'POST', body: rpcBody('initialize') }),
    );
    const sessionId = init.headers.get('x-jsonrpc-session-id')!;

    const notifyOnlyBatch = await transport.handle(
      new Request('http://127.0.0.1/rpc', {
        method: 'POST',
        headers: { 'x-jsonrpc-session-id': sessionId },
        body: `[${notifyBody('note', { tag: 'n1' })},${notifyBody('note', { tag: 'n2' })}]`,
      }),
    );
    t.equal(notifyOnlyBatch.status, 202);
    t.deepEqual(notes.map((n) => (n as { tag: string }).tag).sort(), ['n1', 'n2']);

    const mixedBatch = await transport.handle(
      new Request('http://127.0.0.1/rpc', {
        method: 'POST',
        headers: { 'x-jsonrpc-session-id': sessionId },
        body: `[${rpcBody('echo', { v: 'first' }, 10)},${notifyBody('note', { tag: 'n3' })},${rpcBody('echo', { v: 'second' }, 11)}]`,
      }),
    );
    t.equal(mixedBatch.status, 200);
    const replies = await mixedBatch.json();
    t.equal(replies.length, 2);
    t.equal(replies[0].id, 10);
    t.deepEqual(replies[0].result.params, { v: 'first' });
    t.equal(replies[1].id, 11);
    t.deepEqual(replies[1].result.params, { v: 'second' });
    t.ok(notes.some((n) => (n as { tag: string }).tag === 'n3'));
  });

  it('supports SSE fan-out, Last-Event-ID ring-buffer replay, filtered broadcast, and disconnect cleanup', async (t) => {
    const { service } = demoService();
    await using transport = httpSseServerTransport({
      service,
      replayBufferSize: 2,
      eventName: 'rpc',
    });

    const init1 = await transport.handle(
      new Request('http://127.0.0.1/rpc', { method: 'POST', body: rpcBody('initialize') }),
    );
    const s1 = init1.headers.get('x-jsonrpc-session-id')!;
    const init2 = await transport.handle(
      new Request('http://127.0.0.1/rpc', { method: 'POST', body: rpcBody('initialize') }),
    );
    const s2 = init2.headers.get('x-jsonrpc-session-id')!;

    // GET validation
    t.equal(
      (await transport.handle(new Request('http://127.0.0.1/rpc', { method: 'GET' }))).status,
      400,
    );
    t.equal(
      (
        await transport.handle(
          new Request('http://127.0.0.1/rpc', {
            method: 'GET',
            headers: { 'x-jsonrpc-session-id': 'missing', accept: 'text/event-stream' },
          }),
        )
      ).status,
      404,
    );
    t.equal(
      (
        await transport.handle(
          new Request('http://127.0.0.1/rpc', {
            method: 'GET',
            headers: { 'x-jsonrpc-session-id': s1, accept: 'application/json' },
          }),
        )
      ).status,
      406,
    );

    // Open two concurrent SSE streams on s1 (fan-out) and one on s2
    const abortA = new AbortController();
    const res1a = await transport.handle(
      new Request('http://127.0.0.1/rpc', {
        method: 'GET',
        headers: { 'x-jsonrpc-session-id': s1, accept: 'text/event-stream' },
        signal: abortA.signal,
      }),
    );
    const res1b = await transport.handle(
      new Request('http://127.0.0.1/rpc', {
        method: 'GET',
        headers: { 'x-jsonrpc-session-id': s1, accept: 'text/event-stream' },
      }),
    );
    const res2 = await transport.handle(
      new Request('http://127.0.0.1/rpc', {
        method: 'GET',
        headers: { 'x-jsonrpc-session-id': s2, accept: 'text/event-stream' },
      }),
    );

    const iter1a = parseEventStream(res1a.body!)[Symbol.asyncIterator]();
    const iter1b = parseEventStream(res1b.body!)[Symbol.asyncIterator]();
    const iter2 = parseEventStream(res2.body!)[Symbol.asyncIterator]();

    t.equal(await transport.send(s1, '{"seq":1}'), true);
    const ev1a = (await iter1a.next()).value;
    const ev1b = (await iter1b.next()).value;
    t.equal(ev1a.type, 'rpc');
    t.equal(ev1a.data, '{"seq":1}');
    t.equal(ev1b.id, ev1a.id, 'both open streams on s1 receive the same fanned-out event');
    t.equal(ev1b.data, '{"seq":1}');

    // Abort stream 1a; stream 1b must keep working cleanly
    abortA.abort();
    await Promise.resolve();

    // Send two more events so seq=1 is evicted from the ring buffer (size 2 holds seq=2, seq=3)
    await transport.send(s1, '{"seq":2}');
    await transport.broadcast('{"seq":3}', (id) => id === s1);
    t.equal((await iter1b.next()).value.data, '{"seq":2}');
    const ev3 = (await iter1b.next()).value;
    t.equal(ev3.data, '{"seq":3}');

    // Filtered broadcast to s2 only
    await transport.broadcast('{"only":"s2"}', (id) => id === s2);
    t.equal((await iter2.next()).value.data, '{"only":"s2"}');

    // Reconnect with evicted Last-Event-ID (ev1a.id) -> replays the full retained buffer (seq 2 and 3)
    const replayEvicted = await transport.handle(
      new Request('http://127.0.0.1/rpc', {
        method: 'GET',
        headers: {
          'x-jsonrpc-session-id': s1,
          accept: 'text/event-stream',
          'last-event-id': ev1a.id,
        },
      }),
    );
    const replayEvictedIter = parseEventStream(replayEvicted.body!)[Symbol.asyncIterator]();
    const r1 = (await replayEvictedIter.next()).value;
    const r2 = (await replayEvictedIter.next()).value;
    t.equal(r1.data, '{"seq":2}');
    t.equal(r2.data, '{"seq":3}');

    // Reconnect with r1.id -> replays only seq 3
    const replayPartial = await transport.handle(
      new Request('http://127.0.0.1/rpc', {
        method: 'GET',
        headers: {
          'x-jsonrpc-session-id': s1,
          accept: 'text/event-stream',
          'last-event-id': r1.id,
        },
      }),
    );
    const replayPartialIter = parseEventStream(replayPartial.body!)[Symbol.asyncIterator]();
    t.equal((await replayPartialIter.next()).value.data, '{"seq":3}');

    // close() shuts down all sessions and closes open SSE streams
    await transport.close();
    t.equal((await iter1b.next()).done, true);
    t.equal((await iter2.next()).done, true);
    t.equal(await transport.send(s1, '{"late":true}'), false);
    t.deepEqual(transport.sessions(), []);
  });

  it('interoperates end-to-end with client httpTransport() over listenHttp()', async (t) => {
    const { service } = demoService();
    const serverTransport = httpSseServerTransport({
      service,
      sessionHeader: 'x-test-session',
    });
    await using listener = listenHttp(serverTransport.handle, { port: 0, path: '/rpc' });
    await using _transport = serverTransport;
    await listener.ready;

    let pushed!: (value: unknown) => void;
    const pushedPromise = new Promise<unknown>((resolve) => (pushed = resolve));
    const clientService = new JsonRpcService().method('server.ping').handle((params) => {
      pushed(params);
    });
    await using peer = new JsonRpcPeer(
      httpTransport({
        url: `http://127.0.0.1:${listener.port}/rpc`,
        sessionHeader: 'x-test-session',
        eventStream: true,
      }),
      clientService,
    );

    t.deepEqual(await peer.call('initialize'), { ok: true });
    const reply = (await peer.call('echo', { n: 42 })) as { params: unknown; sessionId: string };
    t.deepEqual(reply.params, { n: 42 });
    t.ok(serverTransport.hasSession(reply.sessionId));

    // Wait briefly for the standalone GET SSE stream to attach, then push from server
    for (let i = 0; i < 20; i++) {
      await serverTransport.send(reply.sessionId, notifyBody('server.ping', { hello: 'sse' }));
      const settled = await Promise.race([
        pushedPromise.then(() => true),
        new Promise<false>((resolve) => setTimeout(() => resolve(false), 15)),
      ]);
      if (settled) break;
    }
    t.deepEqual(await pushedPromise, { hello: 'sse' });
  });

  it('enforces maxBodyBytes, maxSessions eviction, and allowedHosts against DNS rebinding', async (t) => {
    const { service } = demoService();
    await using transport = httpSseServerTransport({
      service,
      maxBodyBytes: 64,
      maxSessions: 2,
      allowedHosts: ['127.0.0.1', 'localhost'],
    });

    // DNS rebinding attempt: Host and Origin match each other, but Host is not in allowedHosts.
    const rebindReq = new Request('http://evil.test:8080/rpc', {
      method: 'POST',
      headers: { Origin: 'http://evil.test:8080' },
      body: rpcBody('initialize'),
    });
    const rebindRes = await transport.handle(rebindReq);
    t.equal(rebindRes.status, 403, 'DNS-rebinding Host rejected with 403');

    // Oversized POST body rejected with 413 (both buffered and chunked/streamed).
    const bigRes = await transport.handle(
      new Request('http://127.0.0.1:8080/rpc', {
        method: 'POST',
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'initialize',
          params: 'x'.repeat(200),
        }),
      }),
    );
    t.equal(bigRes.status, 413, 'oversized POST body rejected with 413');

    // Streamed body exceeding maxBodyBytes aborts early without buffering full stream.
    let pulled = 0;
    const streamBody = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulled++;
        if (pulled > 10) {
          controller.close();
          return;
        }
        controller.enqueue(new Uint8Array(32).fill(65));
      },
    });
    const bigStreamRes = await transport.handle(
      new Request('http://127.0.0.1:8080/rpc', {
        method: 'POST',
        body: streamBody,
        duplex: 'half',
      } as RequestInit),
    );
    t.equal(bigStreamRes.status, 413, 'streamed oversized body rejected with 413');
    t.ok(pulled <= 4, `stream aborted early after crossing maxBodyBytes (pulled=${pulled})`);

    // Session cap evicts the oldest idle session when full.
    const s1 = (
      await transport.handle(
        new Request('http://127.0.0.1:8080/rpc', { method: 'POST', body: rpcBody('initialize') }),
      )
    ).headers.get('x-jsonrpc-session-id')!;
    const s2 = (
      await transport.handle(
        new Request('http://127.0.0.1:8080/rpc', { method: 'POST', body: rpcBody('initialize') }),
      )
    ).headers.get('x-jsonrpc-session-id')!;
    const s3 = (
      await transport.handle(
        new Request('http://127.0.0.1:8080/rpc', { method: 'POST', body: rpcBody('initialize') }),
      )
    ).headers.get('x-jsonrpc-session-id')!;
    t.equal(transport.sessions().length, 2, 'active sessions capped at maxSessions');
    t.equal(transport.hasSession(s1), false, 'oldest idle session was evicted');
    t.equal(transport.hasSession(s2), true);
    t.equal(transport.hasSession(s3), true);
  });
});
