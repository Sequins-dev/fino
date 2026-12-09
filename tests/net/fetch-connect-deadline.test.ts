/**
 * fetch()'s connect deadline: an expired budget rejects with a TimeoutError
 * before any connection is made. The dialer's deadline, abort, and late-socket
 * cleanup are covered in tests/net/connect.test.ts.
 */
import { describe, it } from 'fino:test/test';
import { serveHttp } from 'fino:net/http/server';

describe('fetch connect deadline', () => {
  it('connectTimeoutMs: 0 fails before connecting, even to a literal loopback address', async (t) => {
    let requests = 0;
    const server = serveHttp({ port: 0, hostname: '127.0.0.1' }, (() => {
      requests++;
      return new Response('reached');
    }) as never);
    try {
      const error = await fetch(`http://127.0.0.1:${server.port}/`, {
        connectTimeoutMs: 0,
      } as never).then(
        () => null,
        (failure: Error) => failure,
      );
      t.equal(error?.name, 'TimeoutError', `rejects with a TimeoutError: ${error}`);
      t.equal(error?.message, 'HTTP connection timeout');
      t.equal(requests, 0, 'no request reaches the server');
      const legacy = await fetch(`http://127.0.0.1:${server.port}/`, {
        connectTimeout: 0,
      } as never).then(
        () => null,
        (failure: Error) => failure,
      );
      t.equal(legacy?.name, 'TimeoutError', 'the pre-rename internal connectTimeout still applies');
      t.equal(requests, 0, 'no request reaches the server under the old name either');
    } finally {
      await server.close();
    }
  });
});
