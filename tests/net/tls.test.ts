/**
 * Tests for fino:net/tls — TLS socket layer.
 *
 * These tests use the local HTTPS server fixtures so they do not depend on
 * public DNS or external network availability.
 */
import { describe, it } from 'fino:test/test';
import { serveHttp } from 'fino:net/http/server';
import { createTlsServerContext, TlsReader, TlsSocket, TlsWriter } from 'fino:net/tls';
import * as sock from 'fino:net/socket';
import * as openssl from 'internal:openssl';
import { Response as HttpResponse } from '../../js/net/http/index.ts';
import { Socket } from 'fino:net/socket';
import { h2Available } from '../../js/net/http/h2.ts';
import { env, execPath, Process } from 'fino:process';
import * as loop from 'internal:runtime/loop';
const tlsAvailable = (
  globalThis as typeof globalThis & {
    tlsAvailable?: boolean;
  }
).tlsAvailable;
if (!tlsAvailable && (globalThis as any).process?.env?.FINO_REQUIRE_TLS === '1') {
  throw new Error('FINO_REQUIRE_TLS=1 but OpenSSL (libssl) is not available');
}
const skip = !tlsAvailable && 'OpenSSL (libssl) not available';
const skipAlpn =
  (!tlsAvailable || !h2Available) && 'requires OpenSSL + libnghttp2 ALPN server support';
const CERT_PATH = new URL('./fixtures/test.crt', import.meta.url).pathname;
const KEY_PATH = new URL('./fixtures/test.key', import.meta.url).pathname;
const IP_CERT_PATH = new URL('./fixtures/ip-127.crt', import.meta.url).pathname;
const IP_KEY_PATH = new URL('./fixtures/ip-127.key', import.meta.url).pathname;
const encodeUtf8 = (s: string): Uint8Array => new TextEncoder().encode(s);
const decodeUtf8 = (b: ArrayBuffer | ArrayBufferView): string => new TextDecoder().decode(b);
async function readAll(reader: AsyncIterable<Uint8Array>): Promise<string> {
  const chunks: Uint8Array[] = [];
  for await (const chunk of reader) chunks.push(chunk);
  const total = chunks.reduce((n, chunk) => n + chunk.byteLength, 0);
  const all = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    all.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return decodeUtf8(all);
}
describe('TlsSocket', () => {
  it('release baseline does not expose session reuse or renegotiation helpers', (t) => {
    const surface = TlsSocket.prototype as unknown as Record<string, unknown>;
    for (const name of ['getSession', 'setSession', 'renegotiate', 'setKeyCert']) {
      t.equal(surface[name], undefined, `${name} is not a public TlsSocket helper`);
    }
  });
  it('connects to a local TLS server and exposes an open socket', { skip }, async (t) => {
    const server = serveHttp(
      {
        port: 0,
        hostname: '127.0.0.1',
        tls: {
          cert: CERT_PATH,
          key: KEY_PATH,
        },
      },
      () => new Response('ok'),
    );
    try {
      const tls = await TlsSocket.connect(
        {
          family: 'ipv4',
          ip: '127.0.0.1',
          port: server.port,
        },
        {
          hostname: 'localhost',
          rejectUnauthorized: false,
        },
      );
      t.ok(!tls.closed, 'TlsSocket is open');
      t.equal(tls.negotiatedProtocol, null, 'no ALPN is negotiated by default');
      tls.close();
      t.ok(tls.closed, 'TlsSocket is closed');
    } finally {
      await server.close();
    }
  });
  it(
    'TlsReader/TlsWriter pipe request and response bytes over loopback TLS',
    { skip },
    async (t) => {
      const server = serveHttp(
        {
          port: 0,
          hostname: '127.0.0.1',
          tls: {
            cert: CERT_PATH,
            key: KEY_PATH,
          },
        },
        (req) => new Response('tls:' + new URL(req.url).pathname),
      );
      try {
        const tls = await TlsSocket.connect(
          {
            family: 'ipv4',
            ip: '127.0.0.1',
            port: server.port,
          },
          {
            hostname: 'localhost',
            rejectUnauthorized: false,
          },
        );
        const [reader, writer] = tls.split();
        await writer.write(
          encodeUtf8(
            `GET /pipe HTTP/1.1\r\nHost: localhost:${server.port}\r\nConnection: close\r\n\r\n`,
          ),
        );
        await writer.close();
        const response = await readAll(reader);
        await reader.close();
        t.ok(response.startsWith('HTTP/1.1 200'), 'got HTTP response over TLS');
        t.ok(response.includes('\r\n\r\n'), 'response has header terminator');
        t.ok(response.endsWith('tls:/pipe'), 'response body came from local TLS server');
      } finally {
        await server.close();
      }
    },
  );
  for (const closer of ['reader', 'socket'] as const) {
    it(`a parked split read settles promptly when the ${closer} closes`, { skip }, async (t) => {
      const server = serveHttp(
        {
          port: 0,
          hostname: '127.0.0.1',
          tls: {
            cert: CERT_PATH,
            key: KEY_PATH,
          },
        },
        () => new Response('unused') as never,
      );
      try {
        const tls = await TlsSocket.connect(
          { family: 'ipv4', ip: '127.0.0.1', port: server.port },
          { hostname: 'localhost', rejectUnauthorized: false },
        );
        const [reader, writer] = tls.split();
        // No request is sent, so the server never writes and the read parks
        // on the descriptor's readiness.
        const pending = reader.read();
        await new Promise((resolve) => setTimeout(resolve, 20));
        if (closer === 'reader') await reader.close();
        else tls.close();
        let bound: ReturnType<typeof setTimeout> | undefined;
        const result = await Promise.race([
          pending,
          new Promise<'hung'>((resolve) => {
            bound = setTimeout(() => resolve('hung'), 1_000);
          }),
        ]).finally(() => clearTimeout(bound));
        t.notEqual(result, 'hung', 'the parked read wakes instead of hanging');
        t.equal((result as { done: boolean }).done, true, 'and ends the stream');
        await writer.close().catch(() => {});
        await reader.close();
      } finally {
        await server.close();
      }
    });
  }
  it('close() works without split and is idempotent', { skip }, async (t) => {
    const server = serveHttp(
      {
        port: 0,
        hostname: '127.0.0.1',
        tls: {
          cert: CERT_PATH,
          key: KEY_PATH,
        },
      },
      () => new Response('unused'),
    );
    try {
      const tls = await TlsSocket.connect(
        {
          family: 'ipv4',
          ip: '127.0.0.1',
          port: server.port,
        },
        {
          hostname: 'localhost',
          rejectUnauthorized: false,
        },
      );
      t.ok(!tls.closed, 'open before close');
      tls.close();
      t.ok(tls.closed, 'closed after close');
      tls.close();
      t.ok(tls.closed, 'double-close remains closed');
    } finally {
      await server.close();
    }
  });
  it(
    'releases split TLS ownership exactly once after an immediate socket close',
    { skip },
    async (t) => {
      const server = serveHttp(
        {
          port: 0,
          hostname: '127.0.0.1',
          tls: {
            cert: CERT_PATH,
            key: KEY_PATH,
          },
        },
        () => new Response('unused') as never,
      );
      try {
        const tls = await TlsSocket.connect(
          {
            family: 'ipv4',
            ip: '127.0.0.1',
            port: server.port,
          },
          {
            hostname: 'localhost',
            rejectUnauthorized: false,
          },
        );
        const [reader, writer] = tls.split();
        tls.close();
        await reader.close();
        await writer.close();
        t.ok(tls.closed, 'direct and split-half cleanup share one idempotent teardown');
      } finally {
        await server.close();
      }
    },
  );
  it('rejects the local self-signed certificate by default', { skip }, async (t) => {
    const server = serveHttp(
      {
        port: 0,
        hostname: '127.0.0.1',
        tls: {
          cert: CERT_PATH,
          key: KEY_PATH,
        },
      },
      () => new Response('unreachable'),
    );
    try {
      await t.rejects(
        () =>
          TlsSocket.connect(
            {
              family: 'ipv4',
              ip: '127.0.0.1',
              port: server.port,
            },
            { hostname: 'localhost' },
          ),
        /TLS handshake failed|certificate|verify|self-signed/i,
        'self-signed fixture is rejected when verification is enabled',
      );
    } finally {
      await server.close();
    }
  });
  it(
    'concurrent TLS verification failures report clean SSL errors without poisoning valid handshakes',
    { skip },
    async (t) => {
      const server = serveHttp(
        {
          port: 0,
          hostname: '127.0.0.1',
          tls: {
            cert: CERT_PATH,
            key: KEY_PATH,
          },
        },
        () => new HttpResponse('concurrent-ok'),
      );
      const opened: TlsSocket[] = [];
      try {
        const addr = {
          family: 'ipv4' as const,
          ip: '127.0.0.1',
          port: server.port,
        };
        const failingCount = 12;
        const validCount = 6;
        const tasks: Array<
          Promise<
            | { kind: 'fail' | 'valid'; status: 'ok'; socket: TlsSocket }
            | { kind: 'fail' | 'valid'; status: 'err'; error: unknown }
          >
        > = [];
        for (let i = 0; i < failingCount; i++) {
          tasks.push(
            TlsSocket.connect(addr, { hostname: 'localhost', rejectUnauthorized: true }).then(
              (socket) => ({ kind: 'fail' as const, status: 'ok' as const, socket }),
              (error) => ({ kind: 'fail' as const, status: 'err' as const, error }),
            ),
          );
          if (i < validCount) {
            tasks.push(
              TlsSocket.connect(addr, {
                hostname: 'localhost',
                rejectUnauthorized: true,
                ca: CERT_PATH,
              }).then(
                (socket) => ({ kind: 'valid' as const, status: 'ok' as const, socket }),
                (error) => ({ kind: 'valid' as const, status: 'err' as const, error }),
              ),
            );
          }
        }
        const results = await Promise.all(tasks);
        let verifiedFailures = 0;
        let verifiedSuccesses = 0;
        for (const result of results) {
          if (result.status === 'ok') {
            opened.push(result.socket);
          }
          if (result.kind === 'fail') {
            t.equal(result.status, 'err', 'untrusted handshake rejects');
            const message =
              result.status === 'err' && result.error instanceof Error
                ? result.error.message
                : String(result.status === 'err' ? result.error : 'unexpectedly succeeded');
            t.match(
              message,
              /TLS handshake failed \(error=1\):.*certificate verify failed/i,
              `untrusted handshake reports SSL_ERROR_SSL verify failure, got: ${message}`,
            );
            t.notOk(
              /error=5|no error/i.test(message),
              `untrusted handshake never reports stale ERR queue error=5/no error: ${message}`,
            );
            verifiedFailures++;
          } else {
            t.equal(
              result.status,
              'ok',
              `concurrent trusted handshake succeeds${result.status === 'err' ? `: ${String(result.error)}` : ''}`,
            );
            verifiedSuccesses++;
          }
        }
        t.equal(verifiedFailures, failingCount, 'all untrusted handshakes failed cleanly');
        t.equal(verifiedSuccesses, validCount, 'all concurrent trusted handshakes succeeded');
        t.equal(
          openssl.getErrorString(),
          'no error',
          'OpenSSL thread-local error queue is drained after concurrent handshakes',
        );

        // A follow-up valid handshake after the failing burst still succeeds cleanly.
        const followup = await TlsSocket.connect(addr, {
          hostname: 'localhost',
          rejectUnauthorized: true,
          ca: CERT_PATH,
        });
        opened.push(followup);
        t.ok(!followup.closed, 'subsequent trusted handshake succeeds after failing burst');
      } finally {
        for (const socket of opened) socket.close();
        await server.close();
      }
    },
  );
  it('rejectUnauthorized:false accepts the local self-signed certificate', { skip }, async (t) => {
    const server = serveHttp(
      {
        port: 0,
        hostname: '127.0.0.1',
        tls: {
          cert: CERT_PATH,
          key: KEY_PATH,
        },
      },
      () => new Response('accepted'),
    );
    try {
      const tls = await TlsSocket.connect(
        {
          family: 'ipv4',
          ip: '127.0.0.1',
          port: server.port,
        },
        {
          hostname: 'localhost',
          rejectUnauthorized: false,
        },
      );
      t.ok(!tls.closed, 'connected with rejectUnauthorized=false');
      tls.close();
    } finally {
      await server.close();
    }
  });
  it('custom CA accepts the local self-signed certificate for localhost', { skip }, async (t) => {
    const server = serveHttp(
      {
        port: 0,
        hostname: '127.0.0.1',
        tls: {
          cert: CERT_PATH,
          key: KEY_PATH,
        },
      },
      () => new Response('trusted'),
    );
    let tls: TlsSocket | null = null;
    try {
      tls = await TlsSocket.connect(
        {
          family: 'ipv4',
          ip: '127.0.0.1',
          port: server.port,
        },
        {
          hostname: 'localhost',
          ca: CERT_PATH,
        },
      );
      t.ok(!tls.closed, 'connected with custom CA');
      tls.close();
    } finally {
      await server.close();
    }
  });
  it('exposes peer certificate and verify metadata after handshake', { skip }, async (t) => {
    const server = serveHttp(
      {
        port: 0,
        hostname: '127.0.0.1',
        tls: {
          cert: CERT_PATH,
          key: KEY_PATH,
        },
      },
      () => new Response('trusted'),
    );
    let tls: TlsSocket | null = null;
    try {
      tls = await TlsSocket.connect(
        {
          family: 'ipv4',
          ip: '127.0.0.1',
          port: server.port,
        },
        {
          hostname: 'localhost',
          ca: CERT_PATH,
        },
      );
      const certificate = tls.getPeerCertificate();
      const verify = tls.getVerifyResult();
      const info = tls.getPeerInfo();
      t.ok(certificate instanceof Uint8Array, 'peer certificate is returned as DER bytes');
      t.ok(certificate.byteLength > 0, 'peer certificate is non-empty');
      t.equal(verify.code, 0, 'verify code is success');
      t.equal(verify.reason, null, 'verify reason is null on success');
      t.equal(info.authorized, true, 'peer info reports authorized');
      t.equal(info.verify.code, 0, 'peer info carries verify result');
    } finally {
      tls?.close();
      await server.close();
    }
  });
  it(
    'mTLS clientAuth request marks clients without certificates as unauthorized',
    { skip },
    async (t) => {
      const listener = Socket.listen({ family: 'ipv4', ip: '127.0.0.1', port: 0 });
      const { ctx, callbacks } = createTlsServerContext({
        cert: CERT_PATH,
        key: KEY_PATH,
        ca: CERT_PATH,
        clientAuth: 'request',
      });
      try {
        // 1. Client connects without a client certificate -> authorized must be false.
        const serverNoCert = (async () => {
          const accepted = await listener.accept();
          if (accepted === null) throw new Error('expected client connection');
          const serverTls = await TlsSocket.accept(accepted.fd, ctx);
          try {
            return serverTls.getPeerInfo();
          } finally {
            serverTls.close();
          }
        })();
        const clientNoCert = await TlsSocket.connect(listener.address, {
          hostname: 'localhost',
          ca: CERT_PATH,
        });
        const noCertPeer = await serverNoCert;
        clientNoCert.close();
        t.equal(noCertPeer.peerCertificate, null, 'no client certificate was presented');
        t.equal(
          noCertPeer.authorized,
          false,
          'missing client certificate is never treated as authorized',
        );

        // 2. Client connects with a trusted client certificate -> authorized is true.
        const serverWithCert = (async () => {
          const accepted = await listener.accept();
          if (accepted === null) throw new Error('expected client connection');
          const serverTls = await TlsSocket.accept(accepted.fd, ctx);
          try {
            return serverTls.getPeerInfo();
          } finally {
            serverTls.close();
          }
        })();
        const clientWithCert = await TlsSocket.connect(listener.address, {
          hostname: 'localhost',
          ca: CERT_PATH,
          cert: CERT_PATH,
          key: KEY_PATH,
        });
        const withCertPeer = await serverWithCert;
        clientWithCert.close();
        t.ok(withCertPeer.peerCertificate instanceof Uint8Array, 'client certificate is present');
        t.equal(withCertPeer.authorized, true, 'valid client certificate is authorized');
      } finally {
        listener.close();
        for (const cb of callbacks) (cb as { close?: () => void }).close?.();
        openssl.sslCtxFree(ctx);
      }
    },
  );
  it(
    'getPeerInfo().authorized is false when peer verification is disabled',
    { skip },
    async (t) => {
      const server = serveHttp(
        {
          port: 0,
          hostname: '127.0.0.1',
          tls: { cert: CERT_PATH, key: KEY_PATH },
        },
        () => new HttpResponse('ok'),
      );
      let tls: TlsSocket | null = null;
      try {
        tls = await TlsSocket.connect(
          { family: 'ipv4', ip: '127.0.0.1', port: server.port },
          { hostname: 'localhost', rejectUnauthorized: false },
        );
        const info = tls.getPeerInfo();
        t.ok(info.peerCertificate instanceof Uint8Array, 'server certificate is visible');
        t.equal(info.authorized, false, 'authorized is false when rejectUnauthorized is false');
      } finally {
        tls?.close();
        await server.close();
      }
    },
  );
  it(
    'TlsSocket.upgrade requires hostname unless rejectUnauthorized is false and rejects control bytes',
    { skip },
    async (t) => {
      const listener = Socket.listen({ family: 'ipv4', ip: '127.0.0.1', port: 0 });
      const acceptDone = (async () => {
        const peer = await listener.accept();
        peer?.close();
      })();
      let raw: Socket | null = null;
      try {
        raw = await Socket.connect(listener.address);
        await t.rejects(
          () => TlsSocket.upgrade(raw!),
          TypeError,
          'upgrade without hostname rejects when verification is enabled',
        );
        await t.rejects(
          () => TlsSocket.upgrade(raw!, { hostname: 'localhost\0.evil.test' }),
          TypeError,
          'upgrade rejects NUL byte in hostname before handshake',
        );
        await t.rejects(
          () => TlsSocket.upgrade(raw!, { hostname: 'localhost\r\n' }),
          TypeError,
          'upgrade rejects CRLF control bytes in hostname before handshake',
        );
      } finally {
        raw?.close();
        listener.close();
        await acceptDone.catch(() => {});
      }
    },
  );
  it(
    'verifies IP literal certificates via iPAddress SAN and rejects mismatched IPs',
    { skip },
    async (t) => {
      const server = serveHttp(
        {
          port: 0,
          hostname: '127.0.0.1',
          tls: { cert: IP_CERT_PATH, key: IP_KEY_PATH },
        },
        () => new HttpResponse('ip-ok'),
      );
      let matched: TlsSocket | null = null;
      try {
        matched = await TlsSocket.connect(
          { family: 'ipv4', ip: '127.0.0.1', port: server.port },
          { hostname: '127.0.0.1', ca: IP_CERT_PATH },
        );
        t.equal(matched.getPeerInfo().authorized, true, 'matching IP SAN certificate verifies');
        matched.close();
        matched = null;

        await t.rejects(
          () =>
            TlsSocket.connect(
              { family: 'ipv4', ip: '127.0.0.1', port: server.port },
              { hostname: '127.0.0.2', ca: IP_CERT_PATH },
            ),
          /TLS handshake failed|certificate|verify/i,
          'mismatched IP literal is rejected',
        );
      } finally {
        matched?.close();
        await server.close();
      }
    },
  );
  it('rejects partial client certificate options before connecting', { skip }, async (t) => {
    await t.rejects(
      () =>
        TlsSocket.connect(
          {
            family: 'ipv4',
            ip: '127.0.0.1',
            port: 9,
          },
          {
            cert: CERT_PATH,
          },
        ),
      /cert.*key|key.*cert/i,
      'cert without key is rejected before TCP connect',
    );
    await t.rejects(
      () =>
        TlsSocket.connect(
          {
            family: 'ipv4',
            ip: '127.0.0.1',
            port: 9,
          },
          {
            key: KEY_PATH,
          },
        ),
      /cert.*key|key.*cert/i,
      'key without cert is rejected before TCP connect',
    );
  });
  it('custom CA still rejects a hostname mismatch', { skip }, async (t) => {
    const server = serveHttp(
      {
        port: 0,
        hostname: '127.0.0.1',
        tls: {
          cert: CERT_PATH,
          key: KEY_PATH,
        },
      },
      () => new Response('unreachable'),
    );
    try {
      await t.rejects(
        () =>
          TlsSocket.connect(
            {
              family: 'ipv4',
              ip: '127.0.0.1',
              port: server.port,
            },
            {
              hostname: 'not-localhost.test',
              ca: CERT_PATH,
            },
          ),
        /hostname|certificate|verify|TLS handshake failed/i,
        'hostname mismatch is rejected even when the CA is trusted',
      );
    } finally {
      await server.close();
    }
  });
  it(
    'reports negotiated ALPN protocol when the client offers http/1.1',
    { skip: skipAlpn },
    async (t) => {
      const server = serveHttp(
        {
          port: 0,
          hostname: '127.0.0.1',
          tls: {
            cert: CERT_PATH,
            key: KEY_PATH,
          },
        },
        () => new Response('alpn'),
      );
      try {
        const tls = await TlsSocket.connect(
          {
            family: 'ipv4',
            ip: '127.0.0.1',
            port: server.port,
          },
          {
            hostname: 'localhost',
            rejectUnauthorized: false,
            alpn: ['http/1.1'],
          },
        );
        t.equal(tls.negotiatedProtocol, 'http/1.1', 'negotiated http/1.1');
        tls.close();
      } finally {
        await server.close();
      }
    },
  );
  it('prefers h2 when the client offers h2 before http/1.1', { skip: skipAlpn }, async (t) => {
    const server = serveHttp(
      {
        port: 0,
        hostname: '127.0.0.1',
        tls: {
          cert: CERT_PATH,
          key: KEY_PATH,
        },
      },
      () => new Response('alpn'),
    );
    try {
      const tls = await TlsSocket.connect(
        {
          family: 'ipv4',
          ip: '127.0.0.1',
          port: server.port,
        },
        {
          hostname: 'localhost',
          rejectUnauthorized: false,
          alpn: ['h2', 'http/1.1'],
        },
      );
      t.equal(
        tls.negotiatedProtocol,
        'h2',
        'server selects h2 from the offered ALPN preference list',
      );
      tls.close();
    } finally {
      await server.close();
    }
  });
  it('failed upgrade leaves the original socket caller-owned', { skip }, async (t) => {
    const listener = Socket.listen({
      family: 'ipv4',
      ip: '127.0.0.1',
      port: 0,
    });
    const acceptDone = (async () => {
      const conn = await listener.accept();
      conn.close();
    })();
    let sock: Socket | null = null;
    try {
      sock = await Socket.connect({
        family: 'ipv4',
        ip: '127.0.0.1',
        port: listener.address.port,
      });
      await t.rejects(
        () =>
          TlsSocket.upgrade(sock!, {
            hostname: 'localhost',
            rejectUnauthorized: false,
          }),
        /TLS handshake failed|wrong version|unexpected|handshake/i,
        'TLS upgrade rejects against a plaintext server',
      );
      t.ok(!sock.closed, 'failed upgrade does not close the caller-owned socket');
    } finally {
      if (sock && !sock.closed) sock.close();
      listener.close();
      await acceptDone.catch(() => {});
    }
  });
  it('split halves stop using the SSL object once the socket closes', { skip }, async (t) => {
    // close() frees the shared SSL object while the split halves stay open.
    // The fixture reads and writes through them afterwards; malloc
    // scribbling turns any use of the freed object into a crash.
    const fixture = new URL('../fixtures/tls-split-after-close.ts', import.meta.url).pathname;
    const proc = new Process(execPath, ['run', fixture, CERT_PATH, KEY_PATH], {
      env: { ...env, MallocScribble: '1', MallocPreScribble: '1', MALLOC_PERTURB_: '85' },
    });
    proc.stdin.close();
    const output = Promise.all([readAll(proc.stdout), readAll(proc.stderr)]);
    const bound = loop.timeout(20_000);
    const status = await Promise.race([proc.wait(), bound.then(() => null)]);
    bound.cancel();
    if (status === null) proc.kill();
    const [stdout, stderr] = await output;
    t.equal(stdout.trim(), 'hello done=true write=TLS socket closed during write', stderr);
    t.equal(status?.code, 0, `the fixture exited cleanly (${JSON.stringify(status)})`);
  });
});
describe('TLS halves sharing one descriptor', () => {
  /**
   * A client SSL whose handshake has not run yet, split into halves over a raw
   * TCP connection to a local TLS server. The first SSL_read or SSL_write then
   * drives the handshake, so both halves park on readability (WANT_READ) of
   * the same descriptor until the server's flight arrives.
   */
  async function unhandshakenHalves() {
    const server = serveHttp(
      { port: 0, hostname: '127.0.0.1', tls: { cert: CERT_PATH, key: KEY_PATH } },
      () => new HttpResponse('ok', { headers: { connection: 'close' } }),
    );
    const fd = sock.socket(sock.AF_INET, sock.SOCK_STREAM, 0);
    sock.setNonblocking(fd);
    sock.connect(fd, { family: 'ipv4', ip: '127.0.0.1', port: server.port });
    await loop.writable(fd);
    const ctx = openssl.sslCtxNewClient();
    const ssl = openssl.sslNew(ctx);
    openssl.sslSetVerify(ssl, 0);
    openssl.sslSetFd(ssl, fd);
    openssl.sslSetConnectState(ssl);
    const lease: { ssl: object | null; fd: number } = { ssl, fd };
    const reader = new TlsReader(lease, () => {});
    const writer = new TlsWriter(lease, () => {});
    return {
      reader,
      writer,
      async dispose() {
        lease.ssl = null;
        await reader.close().catch(() => {});
        openssl.sslFree(ssl);
        sock.close(fd);
        openssl.sslCtxFree(ctx);
        await server.close();
      },
    };
  }
  /** Settle `work`, or report 'hung' after `ms`. */
  async function within<T>(work: Promise<T>, ms = 5_000): Promise<T | 'hung'> {
    const deadline = loop.timeout(ms);
    try {
      return await Promise.race([work, deadline.then(() => 'hung' as const)]);
    } finally {
      deadline.cancel();
    }
  }
  const REQUEST = encodeUtf8('GET / HTTP/1.1\r\nhost: localhost\r\nconnection: close\r\n\r\n');

  it('a parked read and a write that hits WANT_READ both complete', { skip }, async (t) => {
    const halves = await unhandshakenHalves();
    try {
      // The read parks first; the write then needs the same handshake bytes.
      const response = readAll(halves.reader);
      const sent = (async () => {
        await halves.writer.write(REQUEST);
        await halves.writer.flush();
        return 'sent';
      })();
      t.equal(await within(sent), 'sent', 'the write completed the handshake and its request');
      const text = await within(response);
      t.ok(
        typeof text === 'string' && text.startsWith('HTTP/1.1 200'),
        'the parked read was not stranded and received the response',
      );
    } finally {
      await halves.dispose();
    }
  });

  it('closing only the reader leaves a writer parked on WANT_READ working', { skip }, async (t) => {
    const halves = await unhandshakenHalves();
    try {
      const read = halves.reader.read();
      const sent = (async () => {
        await halves.writer.write(REQUEST);
        await halves.writer.flush();
        return 'sent';
      })();
      // Let both halves reach their wait; the server cannot answer before a
      // loop turn, so neither has woken yet.
      for (let i = 0; i < 20; i++) await Promise.resolve();
      await halves.reader.close();
      const readResult = await within(read);
      t.equal(
        readResult !== 'hung' && readResult.done,
        true,
        'the closed reader ends its own parked read',
      );
      t.equal(await within(sent), 'sent', "the writer's wait survived the reader's close");
    } finally {
      await halves.dispose();
    }
  });
});
