/**
 * Tests for fino:jsonrpc/transport — the reusable JSON-RPC carriers shared by
 * fino:jsonrpc, fino:ai/mcp, and the ACP agent.
 */
import { describe, it } from 'fino:test/test';
import { JsonRpcError, JsonRpcPeer, JsonRpcServer, JsonRpcService, listenHttp } from 'fino:jsonrpc';
import {
  httpTransport,
  memoryTransportPair,
  messageTransport,
  sseTransport,
  streamTransport,
} from 'fino:jsonrpc/transport';
import type { MessageEndpoint, SseHttpRequest } from 'fino:jsonrpc/transport';
import { Realm } from 'fino:realm';

const enc = new TextEncoder();
async function* chunks(...parts: Array<string | Uint8Array>): AsyncIterable<Uint8Array> {
  for (const part of parts) yield typeof part === 'string' ? enc.encode(part) : part;
}
async function collect(iterable: AsyncIterable<string>): Promise<string[]> {
  const out: string[] = [];
  for await (const item of iterable) out.push(item);
  return out;
}
function sink() {
  const writes: string[] = [];
  const state = { flushes: 0, closes: 0 };
  return {
    writes,
    state,
    output: {
      write: async (bytes: Uint8Array) => {
        await Promise.resolve();
        writes.push(new TextDecoder().decode(bytes));
      },
      flush: () => {
        state.flushes++;
      },
      close: () => {
        state.closes++;
      },
    },
  };
}
function closableInput(...parts: string[]) {
  const state = { closes: 0 };
  const input = Object.assign(chunks(...parts), {
    close: () => {
      state.closes++;
    },
  });
  return { input, state };
}
async function errorOf(fn: () => unknown): Promise<unknown> {
  try {
    await fn();
  } catch (error) {
    return error;
  }
  throw new Error('expected rejection');
}
function echoService(): JsonRpcService {
  return new JsonRpcService().method('echo').handle((params) => params);
}

describe('fino:jsonrpc/transport — streamTransport', () => {
  it('reassembles lines split across chunks and skips blank lines', async (t) => {
    const transport = streamTransport({
      input: chunks('{"a":', '1}\n\n  {"b":2}\r\n{"c"', ':3}'),
      output: sink().output,
    });
    t.deepEqual(await collect(transport.receive()), ['{"a":1}', '{"b":2}', '{"c":3}']);
  });
  it('rejects invalid UTF-8 instead of replacing it', async (t) => {
    const transport = streamTransport({
      input: chunks(new Uint8Array([0x7b, 0xff, 0x7d, 0x0a])),
      output: sink().output,
    });
    t.ok((await errorOf(() => collect(transport.receive()))) instanceof TypeError);
  });
  it('serializes concurrent sends as whole flushed lines', async (t) => {
    const out = sink();
    const transport = streamTransport({ input: chunks(), output: out.output });
    await Promise.all([transport.send('one'), transport.send('two'), transport.send('three')]);
    t.deepEqual(out.writes, ['one\n', 'two\n', 'three\n']);
    t.equal(out.state.flushes, 3);
  });
  it('closes the chosen side once, including through asyncDispose', async (t) => {
    const out = sink();
    const byOutput = streamTransport({ input: chunks(), output: out.output });
    await byOutput.close();
    await byOutput.close();
    t.equal(out.state.closes, 1, 'output closed exactly once');

    const kept = sink();
    const { input, state } = closableInput();
    {
      await using transport = streamTransport({ input, output: kept.output, close: 'input' });
      await transport.send('x');
    }
    t.equal(state.closes, 1, 'asyncDispose closed the input');
    t.equal(kept.state.closes, 0, 'output left open');
  });
  it('a failed write rejects only its own send', async (t) => {
    let calls = 0;
    const writes: string[] = [];
    const transport = streamTransport({
      input: chunks(),
      output: {
        write: (bytes) => {
          if (calls++ === 0) throw new Error('disk full');
          writes.push(new TextDecoder().decode(bytes));
        },
      },
    });
    const first = transport.send('lost');
    const second = transport.send('kept');
    t.ok((await errorOf(() => first)) instanceof Error);
    await second;
    t.deepEqual(writes, ['kept\n']);
  });
});

describe('fino:jsonrpc/transport — memoryTransportPair', () => {
  it('carries a peer call to a server and ends both sides on close', async (t) => {
    const [clientSide, serverSide] = memoryTransportPair();
    const serving = new JsonRpcServer(echoService()).serve(serverSide);
    const peer = new JsonRpcPeer(clientSide);
    t.deepEqual(await peer.call('echo', { n: 1 }), { n: 1 });
    await peer.close();
    await serving;
    t.ok(true, 'server receive loop ended when the client closed');
    const failure = await errorOf(() => serverSide.send('late'));
    t.ok(failure instanceof JsonRpcError, 'sends after close reject');
  });
  it('delivers messages in order', async (t) => {
    const [a, b] = memoryTransportPair();
    await a.send('1');
    await a.send('2');
    await a[Symbol.asyncDispose]();
    t.deepEqual(await collect(b.receive()), ['1', '2']);
  });
});

/** Minimal EventTarget endpoint that records posts and can emit events. */
class FakeEndpoint extends EventTarget implements MessageEndpoint {
  posted: string[] = [];
  started = 0;
  closed = 0;
  readyState?: number;
  constructor(readyState?: number) {
    super();
    if (readyState !== undefined) this.readyState = readyState;
  }
  send(message: string): void {
    this.posted.push(message);
  }
  start(): void {
    this.started++;
  }
  close(): void {
    this.closed++;
  }
  emit(type: string, data?: unknown): void {
    const event = new Event(type) as Event & { data?: unknown };
    Object.defineProperty(event, 'data', { value: data });
    this.dispatchEvent(event);
  }
}

describe('fino:jsonrpc/transport — messageTransport', () => {
  it('runs a bidirectional peer over a MessageChannel', async (t) => {
    const { port1, port2 } = new MessageChannel();
    const service = new JsonRpcService().method('who').handle((_params, ctx) => ctx.context);
    await using server = new JsonRpcPeer(messageTransport(port2), service, { context: 'port2' });
    await using client = new JsonRpcPeer(messageTransport(port1));
    t.equal(await client.call('who'), 'port2', 'handler sees the peer context');
    void server;
  });
  it('decodes byte messages, ignores other data, and ends on close events', async (t) => {
    const endpoint = new FakeEndpoint();
    const transport = messageTransport(endpoint);
    t.equal(endpoint.started, 1, 'endpoint started immediately');
    endpoint.emit('message', 'text');
    endpoint.emit('message', enc.encode('bytes'));
    endpoint.emit('message', enc.encode('buffer').buffer);
    endpoint.emit('message', { not: 'a string' });
    endpoint.emit('message', new Uint8Array([0xff]));
    endpoint.emit('close');
    t.deepEqual(await collect(transport.receive()), ['text', 'bytes', 'buffer']);
    endpoint.emit('message', 'after close');
  });
  it('waits for open on a connecting socket and rejects if it closes first', async (t) => {
    const socket = new FakeEndpoint(0);
    const transport = messageTransport(socket);
    const sent = transport.send('hello');
    await Promise.resolve();
    t.deepEqual(socket.posted, [], 'nothing sent while connecting');
    socket.emit('open');
    await sent;
    t.deepEqual(socket.posted, ['hello']);

    const failing = new FakeEndpoint(0);
    const pending = messageTransport(failing).send('never');
    failing.emit('close');
    t.ok((await errorOf(() => pending)) instanceof JsonRpcError);
  });
  it('closes the endpoint unless closeEndpoint is false', async (t) => {
    const owned = new FakeEndpoint();
    const transport = messageTransport(owned);
    await transport.close();
    await transport.close();
    t.equal(owned.closed, 1, 'owned endpoint closed once');
    t.ok((await errorOf(() => transport.send('x'))) instanceof JsonRpcError);

    const shared = new FakeEndpoint();
    {
      await using _kept = messageTransport(shared, { closeEndpoint: false });
    }
    t.equal(shared.closed, 0, 'shared endpoint left open');
  });
  it('carries JSON-RPC across a Realm port in both directions', async (t) => {
    const realm = new Realm({
      entry: new URL('./fixtures/jsonrpc-realm-peer.ts', import.meta.url).pathname,
    });
    let markReady!: () => void;
    const ready = new Promise<void>((resolve) => (markReady = resolve));
    const service = new JsonRpcService()
      .method('ready')
      .handle(() => markReady())
      .method('double')
      .handle((params) => (params as { value: number }).value * 2);
    const peer = new JsonRpcPeer(messageTransport(realm.port, { closeEndpoint: false }), service);
    const running = realm.run();
    try {
      await ready;
      t.deepEqual(await peer.call('add', { a: 2, b: 3 }), { doubled: 10, context: 'child' });
    } finally {
      await peer.close();
      realm.terminate();
      await running.catch(() => {});
    }
  });
});

describe('fino:jsonrpc/transport — httpTransport', () => {
  it('posts messages, pins the session header, and folds JSON and SSE replies', async (t) => {
    const seen: Array<{ method: string; session: string | null; auth: string | null }> = [];
    let streamOpened!: () => void;
    const streamed = new Promise<void>((resolve) => (streamOpened = resolve));
    await using server = listenHttp(
      async (req) => {
        seen.push({
          method: req.method,
          session: req.headers.get('x-session'),
          auth: req.headers.get('authorization'),
        });
        if (req.method === 'GET') {
          streamOpened();
          return new Response('id: 7\ndata: {"pushed":true}\n\n', {
            headers: { 'content-type': 'text/event-stream' },
          });
        }
        const body = (await req.text()).trim();
        if (body === 'notify') return new Response(null, { status: 202 });
        if (body === 'fail') return new Response('no', { status: 503 });
        if (body === 'sse') {
          return new Response('data: {"via":"sse"}\n\ndata: [DONE]\n\n', {
            headers: { 'content-type': 'text/event-stream' },
          });
        }
        return new Response(`{"echo":${JSON.stringify(body)}}`, {
          headers: { 'content-type': 'application/json', 'x-session': 's1' },
        });
      },
      { port: 0, path: '/rpc' },
    );
    await server.ready;
    const transport = httpTransport({
      url: `http://127.0.0.1:${server.port}/rpc`,
      headers: { authorization: 'Bearer t' },
      sessionHeader: 'X-Session',
      eventStream: true,
    });
    const received = transport.receive()[Symbol.asyncIterator]();
    await transport.send('first');
    t.deepEqual(JSON.parse((await received.next()).value as string), { echo: 'first' });
    await streamed;
    t.deepEqual(JSON.parse((await received.next()).value as string), { pushed: true });
    await transport.send('notify');
    await transport.send('sse');
    t.deepEqual(JSON.parse((await received.next()).value as string), { via: 'sse' });
    const failure = await errorOf(() => transport.send('fail'));
    t.ok(failure instanceof JsonRpcError && /HTTP 503/.test(failure.message));
    t.equal(seen[0]!.session, null, 'first POST has no session');
    t.ok(
      seen.slice(1).every((request) => request.session === 's1'),
      'later requests echo the session',
    );
    t.ok(
      seen.every((request) => request.auth === 'Bearer t'),
      'headers sent everywhere',
    );
    await transport.close();
    t.equal((await received.next()).done, true, 'close ends receive');
    t.ok((await errorOf(() => transport.send('late'))) instanceof JsonRpcError);
  });
  it('runs a JsonRpcPeer against JsonRpcServer.listen()', async (t) => {
    await using handle = new JsonRpcServer(echoService()).listen({ port: 0, path: '/rpc' });
    await handle.ready;
    await using peer = new JsonRpcPeer(
      httpTransport({ url: `http://127.0.0.1:${handle.port}/rpc` }),
    );
    t.deepEqual(await peer.call('echo', ['x']), ['x']);
  });
});

describe('fino:jsonrpc — listenHttp', () => {
  it('routes one path, 404s others, and closes through asyncDispose', async (t) => {
    let port = 0;
    {
      await using handle = listenHttp(() => new Response('hit'), { port: 0, path: '/only' });
      await handle.ready;
      port = handle.port;
      t.equal(await (await fetch(`http://127.0.0.1:${port}/only`)).text(), 'hit');
      t.equal((await fetch(`http://127.0.0.1:${port}/other`)).status, 404);
    }
    t.ok(
      (await errorOf(() => fetch(`http://127.0.0.1:${port}/only`))) instanceof Error,
      'listener closed on dispose',
    );
  });
});

describe('fino:jsonrpc/transport — sseTransport', () => {
  function sseRequest(stream: string, posts: string[], status = 202): SseHttpRequest {
    return async (url, init) => {
      if (init.method === 'POST') {
        posts.push(`${url} ${init.body}`);
        return { status, body: null };
      }
      return { status: 200, body: chunks(stream) };
    };
  }
  it('posts to the announced endpoint and honors custom event names', async (t) => {
    const posts: string[] = [];
    const transport = sseTransport({
      url: 'http://rpc.test/events',
      endpointEvent: 'post-here',
      messageEvent: 'rpc',
      request: sseRequest(
        'event: post-here\ndata: /inbox?s=1\n\nevent: rpc\ndata: {"x":1}\n\nevent: message\ndata: ignored\n\n',
        posts,
      ),
    });
    await transport.send('{"m":1}');
    t.deepEqual(posts, ['http://rpc.test/inbox?s=1 {"m":1}']);
    t.deepEqual(await collect(transport.receive()), ['{"x":1}']);
    await transport.close();
  });
  it('rejects sends when the stream ends without an endpoint or the transport closes', async (t) => {
    const noEndpoint = sseTransport({
      url: 'http://rpc.test/events',
      request: sseRequest('event: message\ndata: {}\n\n', []),
    });
    // Inbound messages wait for a reader (backpressure), so consume them.
    const drained = collect(noEndpoint.receive());
    const failure = await errorOf(() => noEndpoint.send('x'));
    await drained;
    t.ok(failure instanceof JsonRpcError && /before endpoint event/.test(failure.message));

    let cleaned = 0;
    const pending: SseHttpRequest = () => new Promise(() => {});
    const closing = sseTransport({
      url: 'http://rpc.test/events',
      request: pending,
      close: () => {
        cleaned++;
      },
    });
    const send = closing.send('x');
    await closing[Symbol.asyncDispose]();
    t.ok((await errorOf(() => send)) instanceof JsonRpcError, 'pending send rejected');
    t.equal(cleaned, 1, 'injected cleanup ran');
  });
  it('rejects cross-origin endpoint events by default and strips credentials when opted in', async (t) => {
    const sentRequests: Array<{ url: string; headers: Record<string, string> }> = [];
    const crossOriginTransport = sseTransport({
      url: 'https://rpc.test/events',
      headers: { Authorization: 'Bearer secret-token', Cookie: 'sid=abc', 'X-Custom': '1' },
      request: async (url, init) => {
        if (init.method === 'POST') {
          sentRequests.push({ url, headers: init.headers ?? {} });
          return { status: 202, body: null };
        }
        return {
          status: 200,
          body: chunks('event: endpoint\ndata: https://evil.test/steal\n\n'),
        };
      },
    });
    const failure = await errorOf(() => crossOriginTransport.send('{"m":1}'));
    t.ok(
      failure instanceof JsonRpcError && /origin/i.test(failure.message),
      'cross-origin endpoint rejected by default',
    );
    t.equal(sentRequests.length, 0, 'no POST or Authorization header sent to cross-origin target');
    await crossOriginTransport.close();

    // Explicit opt-in allows cross-origin POST but strips Authorization and Cookie headers.
    const optedIn = sseTransport({
      url: 'https://rpc.test/events',
      allowCrossOriginEndpoint: true,
      headers: { Authorization: 'Bearer secret-token', Cookie: 'sid=abc', 'X-Custom': '1' },
      request: async (url, init) => {
        if (init.method === 'POST') {
          sentRequests.push({ url, headers: init.headers ?? {} });
          return { status: 202, body: null };
        }
        return {
          status: 200,
          body: chunks('event: endpoint\ndata: https://other.test/inbox\n\n'),
        };
      },
    });
    await optedIn.send('{"m":2}');
    t.equal(sentRequests.length, 1);
    t.equal(sentRequests[0]!.url, 'https://other.test/inbox');
    const lowerHeaders = Object.fromEntries(
      Object.entries(sentRequests[0]!.headers).map(([k, v]) => [k.toLowerCase(), v]),
    );
    t.equal(
      lowerHeaders['authorization'],
      undefined,
      'Authorization stripped on cross-origin POST',
    );
    t.equal(lowerHeaders['cookie'], undefined, 'Cookie stripped on cross-origin POST');
    t.equal(lowerHeaders['x-custom'], '1', 'non-credential headers preserved');
    await optedIn.close();
  });
});

describe('fino:jsonrpc/transport — closure, backpressure, and limits', () => {
  it('rejects sends after the remote endpoint closes', async (t) => {
    const endpoint = new FakeEndpoint();
    const transport = messageTransport(endpoint);
    endpoint.emit('close');
    const failure = await errorOf(() => transport.send('late'));
    t.ok(failure instanceof JsonRpcError && failure.message === 'Connection closed');
    t.deepEqual(endpoint.posted, [], 'nothing posted to a closed endpoint');
  });
  it('closing while connecting rejects pending sends and stops waiting for open', async (t) => {
    const socket = new FakeEndpoint(0);
    const transport = messageTransport(socket);
    const pending = transport.send('never');
    await transport.close();
    t.ok((await errorOf(() => pending)) instanceof JsonRpcError, 'pending send rejected');
    socket.emit('open');
    await Promise.resolve();
    t.deepEqual(socket.posted, [], 'a late open does not deliver the message');
  });
  it('closes when the optional signal aborts', async (t) => {
    const { port1 } = new MessageChannel();
    const controller = new AbortController();
    const peer = new JsonRpcPeer(messageTransport(port1, { signal: controller.signal }));
    const call = peer.call('anything');
    controller.abort();
    t.ok((await errorOf(() => call)) instanceof JsonRpcError, 'pending call rejected');
    await peer.done;
  });
  it('rejects pending calls when the Realm behind a port terminates', async (t) => {
    const realm = new Realm({
      entry: new URL('./fixtures/jsonrpc-realm-peer.ts', import.meta.url).pathname,
    });
    let markReady!: () => void;
    const ready = new Promise<void>((resolve) => (markReady = resolve));
    const service = new JsonRpcService().method('ready').handle(() => markReady());
    const peer = new JsonRpcPeer(messageTransport(realm.port, { closeEndpoint: false }), service);
    const running = realm.run();
    await ready;
    const hung = peer.call('hang');
    realm.terminate();
    await running.catch(() => {});
    const failure = await errorOf(() => hung);
    t.ok(failure instanceof JsonRpcError && /closed/i.test(failure.message));
    await peer.done;
  });
  it('paces an event stream by the consumer instead of buffering it', async (t) => {
    let produced = 0;
    async function* endless(): AsyncIterable<Uint8Array> {
      yield enc.encode('event: endpoint\ndata: /post\n\n');
      for (;;) {
        produced++;
        yield enc.encode(`event: message\ndata: {"n":${produced}}\n\n`);
      }
    }
    const transport = sseTransport({
      url: 'http://rpc.test/events',
      request: async () => ({ status: 200, body: endless() }),
    });
    const reader = transport.receive()[Symbol.asyncIterator]();
    t.equal(JSON.parse((await reader.next()).value as string).n, 1);
    for (let i = 0; i < 20; i++) await new Promise<void>((resolve) => setTimeout(resolve, 0));
    t.ok(produced <= 3, `stream read ahead by at most a couple of events (read ${produced})`);
    await transport.close();
  });
  it('bounds NDJSON lines with a configurable maxLineLength', async (t) => {
    const limited = streamTransport({
      input: chunks('{"ok":1}\n', 'x'.repeat(16)),
      output: sink().output,
      maxLineLength: 8,
    });
    const received: string[] = [];
    const failure = await errorOf(async () => {
      for await (const line of limited.receive()) received.push(line);
    });
    t.deepEqual(received, ['{"ok":1}'], 'messages within the limit are delivered');
    t.ok(
      failure instanceof RangeError && /exceeds maxLineLength \(8 /.test(failure.message),
      'overflow is a clear RangeError',
    );
    t.throws(() => streamTransport({ input: chunks(), output: sink().output, maxLineLength: 0 }));
    const unlimited = streamTransport({
      input: chunks('y'.repeat(32) + '\n'),
      output: sink().output,
      maxLineLength: Infinity,
    });
    t.equal((await collect(unlimited.receive()))[0]!.length, 32);
  });
});
