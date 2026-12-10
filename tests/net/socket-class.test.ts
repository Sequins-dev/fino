/**
 * Tests for Socket, Reader, and Writer classes in fino:socket,
 * and serializeRequest / serializeResponse in fino:net/http.
 */
import { describe, it } from 'fino:test/test';
import { Socket } from 'fino:net/socket';
import * as loop from 'internal:runtime/loop';
const encodeUtf8 = (s: string) => new TextEncoder().encode(s);
const decodeUtf8 = (b: ArrayBuffer | ArrayBufferView) => new TextDecoder().decode(b);
import { parseRequest, parseResponse, serializeRequest, serializeResponse } from 'fino:net/http';
async function readAll(reader: AsyncIterable<Uint8Array>) {
  const parts: Uint8Array[] = [];
  let total = 0;
  for await (const chunk of reader) {
    parts.push(chunk);
    total += chunk.byteLength;
  }
  if (parts.length === 0) return new Uint8Array(0);
  if (parts.length === 1) return parts[0]!;
  const out = new Uint8Array(total);
  let pos = 0;
  for (const p of parts) {
    out.set(p, pos);
    pos += p.byteLength;
  }
  return out;
}
describe('Connect / Listen', () => {
  it('Socket supports using disposal', (t) => {
    let server: Socket | null = null;
    {
      using scoped = Socket.listen({
        family: 'ipv4',
        ip: '127.0.0.1',
        port: 0,
      });
      server = scoped;
      t.ok(!scoped.closed, 'socket is open inside using scope');
    }
    t.ok(server.closed, 'socket closes when using scope exits');
  });
  it('ephemeral IPv4 bind reports the assigned port', async (t) => {
    const server = Socket.listen({
      family: 'ipv4',
      ip: '127.0.0.1',
      port: 0,
    });
    try {
      t.ok(
        server.address.family === 'ipv4' && server.address.port > 0,
        'server address includes assigned ephemeral port',
      );
      const clientSock = await Socket.connect({
        family: 'ipv4',
        ip: '127.0.0.1',
        port: (
          server.address as Extract<
            typeof server.address,
            {
              family: 'ipv4';
            }
          >
        ).port,
      });
      const serverConn = await server.accept();
      t.ok(clientSock !== null, 'client connected using assigned port');
      t.ok(serverConn !== null, 'server accepted connection');
      clientSock.close();
      serverConn?.close();
    } finally {
      server.close();
    }
  });
  it('IPv4 TCP — split echo', async (t) => {
    const server = Socket.listen({
      family: 'ipv4',
      ip: '127.0.0.1',
      port: 0,
    });
    const PORT = (
      server.address as Extract<
        typeof server.address,
        {
          family: 'ipv4';
        }
      >
    ).port;
    const clientSock = await Socket.connect({
      family: 'ipv4',
      ip: '127.0.0.1',
      port: PORT,
    });
    const serverConn = await server.accept();
    if (serverConn === null) throw new Error('expected server connection');
    t.ok(clientSock !== null, 'client connected');
    t.ok(serverConn !== null, 'server accepted connection');
    const [serverReader, serverWriter] = serverConn.split();
    const [clientReader, clientWriter] = clientSock.split();
    await clientWriter.write(encodeUtf8('ping'));
    clientWriter.close();
    const received = await readAll(serverReader);
    t.equal(decodeUtf8(received), 'ping', 'server received data');
    serverReader.close();
    await serverWriter.write(encodeUtf8('pong'));
    serverWriter.close();
    const echoed = await readAll(clientReader);
    t.equal(decodeUtf8(echoed), 'pong', 'client received echo');
    clientReader.close();
    server.close();
  });
  it('IPv6 TCP — split echo', async (t) => {
    const server = Socket.listen({
      family: 'ipv6',
      ip: '::1',
      port: 0,
    });
    const PORT = (
      server.address as Extract<
        typeof server.address,
        {
          family: 'ipv6';
        }
      >
    ).port;
    const clientSock = await Socket.connect({
      family: 'ipv6',
      ip: '::1',
      port: PORT,
    });
    const serverConn = await server.accept();
    if (serverConn === null) throw new Error('expected server connection');
    const [serverReader, serverWriter] = serverConn.split();
    const [clientReader, clientWriter] = clientSock.split();
    await clientWriter.write(encodeUtf8('hello-v6'));
    clientWriter.close();
    const received = await readAll(serverReader);
    t.equal(decodeUtf8(received), 'hello-v6', 'IPv6 data received');
    serverReader.close();
    serverWriter.close();
    clientReader.close();
    server.close();
  });
  it('Unix domain socket — split echo', async (t) => {
    const PATH = '/tmp/fino_socket_class_test.sock';
    const server = Socket.listen({
      family: 'unix',
      path: PATH,
    });
    const clientSock = await Socket.connect({
      family: 'unix',
      path: PATH,
    });
    const serverConn = await server.accept();
    if (serverConn === null) throw new Error('expected server connection');
    const [serverReader, serverWriter] = serverConn.split();
    const [clientReader, clientWriter] = clientSock.split();
    await clientWriter.write(encodeUtf8('unix-hello'));
    clientWriter.close();
    const received = await readAll(serverReader);
    t.equal(decodeUtf8(received), 'unix-hello', 'Unix socket data received');
    serverReader.close();
    serverWriter.close();
    clientReader.close();
    server.close();
  });
});
describe('Writer', () => {
  it('Writer.pipe sends all chunks', async (t) => {
    const server = Socket.listen({
      family: 'ipv4',
      ip: '127.0.0.1',
      port: 0,
    });
    const PORT = (
      server.address as Extract<
        typeof server.address,
        {
          family: 'ipv4';
        }
      >
    ).port;
    const clientSock = await Socket.connect({
      family: 'ipv4',
      ip: '127.0.0.1',
      port: PORT,
    });
    const serverConn = await server.accept();
    if (serverConn === null) throw new Error('expected server connection');
    const [serverReader, serverWriter] = serverConn.split();
    const [clientReader, clientWriter] = clientSock.split();
    const chunks = ['chunk-a', 'chunk-b', 'chunk-c'];
    async function* makeIterable() {
      for (const c of chunks) yield encodeUtf8(c);
    }
    await clientWriter.pipe(makeIterable());
    clientWriter.close();
    const received = await readAll(serverReader);
    t.equal(decodeUtf8(received), chunks.join(''), 'pipe sent all chunks');
    serverReader.close();
    serverWriter.close();
    clientReader.close();
    server.close();
  });
});
describe('Server', () => {
  it('[Symbol.asyncIterator] yields connections', async (t) => {
    const server = Socket.listen({
      family: 'ipv4',
      ip: '127.0.0.1',
      port: 0,
    });
    const PORT = (
      server.address as Extract<
        typeof server.address,
        {
          family: 'ipv4';
        }
      >
    ).port;
    const NUM = 3;
    const clientSocks = [];
    for (let i = 0; i < NUM; i++) {
      clientSocks.push(
        await Socket.connect({
          family: 'ipv4',
          ip: '127.0.0.1',
          port: PORT,
        }),
      );
    }
    let accepted = 0;
    const iter = server[Symbol.asyncIterator]();
    for (let i = 0; i < NUM; i++) {
      const { value: conn } = await iter.next();
      t.ok(conn instanceof Socket, 'accepted connection is a Socket');
      conn.close();
      accepted++;
    }
    t.equal(accepted, NUM, 'accepted all connections');
    for (const c of clientSocks) c.close();
    server.close();
  });
  it('a pending accept() resolves null when its listener closes', async (t) => {
    const server = Socket.listen({ family: 'ipv4', ip: '127.0.0.1', port: 0 });
    const pending = server.accept();
    // Let accept() park on the listener's readiness watch first.
    await loop.timeout(5);
    server.close();
    const result = await Promise.race([pending, loop.timeout(1_000).then(() => 'hung' as const)]);
    t.equal(result, null, 'the parked accept ends with null instead of hanging or throwing');
  });
  it('two concurrent accepts both settle when their listener closes', async (t) => {
    const server = Socket.listen({ family: 'ipv4', ip: '127.0.0.1', port: 0 });
    const first = server.accept();
    const second = server.accept();
    // Let both accepts park on the listener's readiness watch first.
    await loop.timeout(5);
    server.close();
    const deadline = loop.timeout(1_000);
    const hung = deadline.then(() => 'hung' as const);
    try {
      t.deepEqual(
        await Promise.all([Promise.race([first, hung]), Promise.race([second, hung])]),
        [null, null],
        'neither parked accept is stranded by the other',
      );
    } finally {
      deadline.cancel();
    }
  });
  it('two concurrent accepts each take one of two connections', async (t) => {
    const server = Socket.listen({ family: 'ipv4', ip: '127.0.0.1', port: 0 });
    const port = (server.address as Extract<typeof server.address, { family: 'ipv4' }>).port;
    const accepted: Array<Socket | null> = [];
    const clients: Socket[] = [];
    try {
      const first = server.accept();
      const second = server.accept();
      await loop.timeout(5);
      clients.push(await Socket.connect({ family: 'ipv4', ip: '127.0.0.1', port }));
      clients.push(await Socket.connect({ family: 'ipv4', ip: '127.0.0.1', port }));
      const deadline = loop.timeout(1_000);
      const hung = deadline.then(() => 'hung' as const);
      try {
        for (const result of await Promise.all([
          Promise.race([first, hung]),
          Promise.race([second, hung]),
        ])) {
          if (result instanceof Socket) accepted.push(result);
        }
      } finally {
        deadline.cancel();
      }
      t.equal(accepted.length, 2, 'both accepts completed with a connection');
    } finally {
      for (const socket of [...accepted, ...clients]) socket?.close();
      server.close();
    }
  });
});
describe('HTTP integration', () => {
  it('serializeResponse + parseResponse roundtrip via Socket', async (t) => {
    const server = Socket.listen({
      family: 'ipv4',
      ip: '127.0.0.1',
      port: 0,
    });
    const PORT = (
      server.address as Extract<
        typeof server.address,
        {
          family: 'ipv4';
        }
      >
    ).port;
    const clientSock = await Socket.connect({
      family: 'ipv4',
      ip: '127.0.0.1',
      port: PORT,
    });
    const serverConn = await server.accept();
    if (serverConn === null) throw new Error('expected server connection');
    const [serverReader, serverWriter] = serverConn.split();
    const [clientReader, clientWriter] = clientSock.split();
    const res = new Response('hello, http!', {
      status: 200,
      headers: {
        'content-type': 'text/plain',
        'content-length': '12',
      },
    });
    await serverWriter.pipe(serializeResponse(res));
    serverWriter.close();
    const parsed = await parseResponse(clientReader);
    t.equal(parsed.status, 200, 'status is 200');
    t.equal(parsed.headers.get('content-type'), 'text/plain', 'content-type header');
    t.equal(await parsed.text(), 'hello, http!', 'body text matches');
    serverReader.close();
    clientReader.close();
    server.close();
  });
  it('serializeRequest + parseRequest roundtrip via Socket', async (t) => {
    const server = Socket.listen({
      family: 'ipv4',
      ip: '127.0.0.1',
      port: 0,
    });
    const PORT = (
      server.address as Extract<
        typeof server.address,
        {
          family: 'ipv4';
        }
      >
    ).port;
    const clientSock = await Socket.connect({
      family: 'ipv4',
      ip: '127.0.0.1',
      port: PORT,
    });
    const serverConn = await server.accept();
    if (serverConn === null) throw new Error('expected server connection');
    const [serverReader, serverWriter] = serverConn.split();
    const [clientReader, clientWriter] = clientSock.split();
    const req = new Request('http://localhost/api/test', {
      method: 'POST',
      body: 'request-body',
      headers: {
        'content-type': 'text/plain',
        'content-length': '12',
      },
    });
    await clientWriter.pipe(serializeRequest(req));
    clientWriter.close();
    const parsed = await parseRequest(serverReader);
    t.equal(parsed.method, 'POST', 'method is POST');
    t.ok(parsed.url.includes('/api/test'), 'URL includes path');
    t.equal(parsed.headers.get('content-type'), 'text/plain', 'content-type header');
    t.equal(await parsed.text(), 'request-body', 'body text matches');
    serverReader.close();
    serverWriter.close();
    clientReader.close();
    server.close();
  });
});
describe('Socket lifecycle', () => {
  it('Socket.close() removes a pending split-reader watch', async (t) => {
    const server = Socket.listen({
      family: 'ipv4',
      ip: '127.0.0.1',
      port: 0,
    });
    const clientSock = await Socket.connect({
      family: 'ipv4',
      ip: '127.0.0.1',
      port: (
        server.address as Extract<
          typeof server.address,
          {
            family: 'ipv4';
          }
        >
      ).port,
    });
    const serverConn = await server.accept();
    if (serverConn === null) throw new Error('expected server connection');
    const [clientReader] = clientSock.split();
    const baselineReads = loop._activeHandleCounts().reads;
    try {
      void clientReader.readAtMost(1);
      await new Promise((resolve) => setTimeout(resolve, 5));
      t.equal(
        loop._activeHandleCounts().reads,
        baselineReads + 1,
        'the pending socket read installs one watch',
      );
      clientSock.close();
      t.equal(
        loop._activeHandleCounts().reads,
        baselineReads,
        'closing the socket removes the pending read watch',
      );
    } finally {
      clientSock.close();
      serverConn.close();
      server.close();
    }
  });
  it('Socket.close() marks socket as closed', async (t) => {
    const server = Socket.listen({
      family: 'ipv4',
      ip: '127.0.0.1',
      port: 0,
    });
    const PORT = (
      server.address as Extract<
        typeof server.address,
        {
          family: 'ipv4';
        }
      >
    ).port;
    const clientSock = await Socket.connect({
      family: 'ipv4',
      ip: '127.0.0.1',
      port: PORT,
    });
    const serverConn = await server.accept();
    if (serverConn === null) throw new Error('expected server connection');
    t.ok(!clientSock.closed, 'socket not closed initially');
    clientSock.close();
    t.ok(clientSock.closed, 'socket closed after close()');
    if (serverConn === null) throw new Error('expected server connection');
    serverConn.close();
    server.close();
  });
});

describe('Socket liveness', () => {
  const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 5));

  async function connectedPair(): Promise<{ client: Socket; peer: Socket; done: () => void }> {
    const server = Socket.listen({ family: 'ipv4', ip: '127.0.0.1', port: 0 });
    const port = (server.address as { port: number }).port;
    const client = await Socket.connect({ family: 'ipv4', ip: '127.0.0.1', port });
    const peer = (await server.accept())!;
    return {
      client,
      peer,
      done: () => {
        client.close();
        peer.close();
        server.close();
      },
    };
  }

  it('unref() stops a pending read from keeping the Realm alive until ref()', async (t) => {
    const pair = await connectedPair();
    try {
      const [reader] = pair.client.split();
      const before = loop._activeHandleCounts().referencedReads;
      const pending = reader.read();
      await settle();
      t.equal(loop._activeHandleCounts().referencedReads, before + 1, 'a read is live work');
      t.equal(pair.client.unref(), pair.client, 'unref() returns the socket');
      t.equal(loop._activeHandleCounts().referencedReads, before, 'unreferenced while parked');
      pair.client.ref();
      t.equal(loop._activeHandleCounts().referencedReads, before + 1, 'ref() restores it');
      pair.client.unref();
      const [, peerWriter] = pair.peer.split();
      await peerWriter.write(encodeUtf8('wake'));
      await peerWriter.close();
      const chunk = await pending;
      t.equal(decodeUtf8(chunk.value!), 'wake', 'an unreferenced read still delivers data');
    } finally {
      pair.done();
    }
  });

  it('closing an unreferenced socket clears the flag for a reused descriptor', async (t) => {
    const first = await connectedPair();
    first.client.unref();
    const fd = first.client.fd;
    first.done();
    const second = await connectedPair();
    try {
      const [reader] = second.client.split();
      const before = loop._activeHandleCounts().referencedReads;
      void reader.read();
      await settle();
      t.equal(
        loop._activeHandleCounts().referencedReads,
        before + 1,
        `a fresh socket${second.client.fd === fd ? ' on the reused descriptor' : ''} is referenced`,
      );
    } finally {
      second.done();
    }
  });
});
