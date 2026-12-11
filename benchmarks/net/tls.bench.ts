/**
 * Benchmarks for fino:net/tls
 *
 * Covers TLS 1.3 loopback handshake latency, steady-state bulk read/write
 * throughput (64KiB), small-record ping-pong (64B), and the failed connect
 * rejection path.
 *
 * Run with: ./target/release/fino bench benchmarks/net/tls.bench.ts
 */
import { TlsSocket, createTlsServerContext, type TlsReader } from 'fino:net/tls';
import { Socket } from 'fino:net/socket';
import { sslCtxFree } from 'internal:openssl';
import { bench } from 'fino:bench';

const tlsAvailable = Boolean(
  (globalThis as typeof globalThis & { tlsAvailable?: boolean }).tlsAvailable,
);
const CERT_PATH = new URL('../../tests/net/fixtures/test.crt', import.meta.url).pathname;
const KEY_PATH = new URL('../../tests/net/fixtures/test.key', import.meta.url).pathname;

const PAYLOAD_64B = new Uint8Array(64).fill(0x41);
const PAYLOAD_64K = new Uint8Array(65536).fill(0x42);

async function readExact(reader: TlsReader, n: number, scratch: Uint8Array): Promise<void> {
  let remaining = n;
  while (remaining > 0) {
    const res = await reader.readInto(scratch.subarray(0, Math.min(remaining, scratch.byteLength)));
    if (res.done) throw new Error('unexpected TLS EOF');
    remaining -= res.value;
  }
}

bench('net/tls', (b) => {
  b.measure('TlsSocket static surface', () => {
    void TlsSocket.connect;
    void TlsSocket.upgrade;
    void TlsSocket.accept;
  });

  b.measure('failed TLS connect rejects', async () => {
    let server: ReturnType<typeof Socket.listen>;
    try {
      server = Socket.listen({
        family: 'ipv4',
        ip: '127.0.0.1',
        port: 0,
      });
    } catch (_) {
      return;
    }
    const accepted = server.accept().then((sock) => sock?.close());
    try {
      await TlsSocket.connect(server.address, {
        hostname: 'localhost',
        rejectUnauthorized: false,
      });
      throw new Error('failed TLS connect unexpectedly succeeded');
    } catch (err) {
      if (String((err as Error).message ?? err).includes('unexpectedly succeeded')) throw err;
    } finally {
      server.close();
      await accepted.catch(() => {});
    }
  });
});

if (!tlsAvailable) {
  console.log('SKIP: OpenSSL (libssl) not available; TLS loopback benchmarks were not registered');
} else {
  bench('net/tls loopback', (b) => {
    b.measure('TLS 1.3 loopback handshake', {
      setup() {
        const listener = Socket.listen({ family: 'ipv4', ip: '127.0.0.1', port: 0 });
        const serverCtx = createTlsServerContext({ cert: CERT_PATH, key: KEY_PATH });
        let stopped = false;
        const acceptLoop = (async () => {
          while (!stopped) {
            let raw: Socket | null;
            try {
              raw = await listener.accept();
            } catch {
              break;
            }
            if (raw === null) break;
            void TlsSocket.accept(raw.fd, serverCtx.ctx)
              .then((tls) => tls.close())
              .catch(() => raw.close());
          }
        })();
        return {
          listener,
          serverCtx,
          address: listener.address,
          stop: async () => {
            stopped = true;
            listener.close();
            await acceptLoop.catch(() => {});
            sslCtxFree(serverCtx.ctx);
          },
        };
      },
      async fn({ address }) {
        const client = await TlsSocket.connect(address, {
          hostname: 'localhost',
          rejectUnauthorized: false,
        });
        client.close();
      },
      async teardown(ctx) {
        await ctx.stop();
      },
    });

    b.measure('TLS 64B ping-pong round trip', {
      async setup() {
        const listener = Socket.listen({ family: 'ipv4', ip: '127.0.0.1', port: 0 });
        const serverCtx = createTlsServerContext({ cert: CERT_PATH, key: KEY_PATH });
        const serverAccept = listener.accept().then((raw) => {
          if (raw === null) throw new Error('listener closed');
          return TlsSocket.accept(raw.fd, serverCtx.ctx);
        });
        const client = await TlsSocket.connect(listener.address, {
          hostname: 'localhost',
          rejectUnauthorized: false,
        });
        const server = await serverAccept;
        const [serverReader, serverWriter] = server.split();
        const [clientReader, clientWriter] = client.split();
        const serverScratch = new Uint8Array(64);
        const clientScratch = new Uint8Array(64);

        const echoLoop = (async () => {
          try {
            while (true) {
              const res = await serverReader.readInto(serverScratch);
              if (res.done) break;
              await serverWriter.write(serverScratch.subarray(0, res.value));
              await serverWriter.flush();
            }
          } catch {}
        })();

        return {
          listener,
          serverCtx,
          serverReader,
          serverWriter,
          clientReader,
          clientWriter,
          clientScratch,
          echoLoop,
        };
      },
      async fn({ clientReader, clientWriter, clientScratch }) {
        await clientWriter.write(PAYLOAD_64B);
        await clientWriter.flush();
        await readExact(clientReader, PAYLOAD_64B.byteLength, clientScratch);
      },
      async teardown({
        listener,
        serverCtx,
        serverReader,
        serverWriter,
        clientReader,
        clientWriter,
        echoLoop,
      }) {
        await Promise.allSettled([
          clientWriter.close(),
          clientReader.close(),
          serverWriter.close(),
          serverReader.close(),
        ]);
        listener.close();
        await echoLoop.catch(() => {});
        sslCtxFree(serverCtx.ctx);
      },
    });

    b.measure('TLS 64KiB bulk transfer round trip', {
      async setup() {
        const listener = Socket.listen({ family: 'ipv4', ip: '127.0.0.1', port: 0 });
        const serverCtx = createTlsServerContext({ cert: CERT_PATH, key: KEY_PATH });
        const serverAccept = listener.accept().then((raw) => {
          if (raw === null) throw new Error('listener closed');
          return TlsSocket.accept(raw.fd, serverCtx.ctx);
        });
        const client = await TlsSocket.connect(listener.address, {
          hostname: 'localhost',
          rejectUnauthorized: false,
        });
        const server = await serverAccept;
        const [serverReader, serverWriter] = server.split();
        const [clientReader, clientWriter] = client.split();
        const serverScratch = new Uint8Array(16384);
        const clientScratch = new Uint8Array(16384);

        const echoLoop = (async () => {
          try {
            while (true) {
              const res = await serverReader.readInto(serverScratch);
              if (res.done) break;
              await serverWriter.write(serverScratch.subarray(0, res.value));
              await serverWriter.flush();
            }
          } catch {}
        })();

        return {
          listener,
          serverCtx,
          serverReader,
          serverWriter,
          clientReader,
          clientWriter,
          clientScratch,
          echoLoop,
        };
      },
      async fn({ clientReader, clientWriter, clientScratch }) {
        const send = (async () => {
          await clientWriter.write(PAYLOAD_64K);
          await clientWriter.flush();
        })();
        await readExact(clientReader, PAYLOAD_64K.byteLength, clientScratch);
        await send;
      },
      async teardown({
        listener,
        serverCtx,
        serverReader,
        serverWriter,
        clientReader,
        clientWriter,
        echoLoop,
      }) {
        await Promise.allSettled([
          clientWriter.close(),
          clientReader.close(),
          serverWriter.close(),
          serverReader.close(),
        ]);
        listener.close();
        await echoLoop.catch(() => {});
        sslCtxFree(serverCtx.ctx);
      },
    });
  });
}
