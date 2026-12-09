/**
 * fetch()'s connect deadline: expiry rejects with a TimeoutError, a deadline
 * that has already passed cannot lose a race to a settled step, and a socket
 * that connects after the deadline is closed instead of leaked.
 */
import { describe, it } from 'fino:test/test';
import { serveHttp } from 'fino:net/http/server';
import { Socket } from 'fino:net/socket';
import { _raceConnectDeadline } from 'internal:globals/fetch';

function delay<T>(ms: number, value: T): Promise<T> {
  return new Promise((resolve) => setTimeout(() => resolve(value), ms));
}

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

  it('a step that is already settled cannot win against a passed deadline', async (t) => {
    const late: string[] = [];
    await t.rejects(
      () =>
        _raceConnectDeadline(null, Promise.resolve('ready'), performance.now() - 1, (value) =>
          late.push(value),
        ),
      (error: unknown) => (error as Error).name === 'TimeoutError',
    );
    await Promise.resolve();
    t.deepEqual(late, ['ready'], 'the settled value is handed to onLate');
  });

  it('a value arriving after the deadline goes to onLate; a winner does not', async (t) => {
    const late: string[] = [];
    // The slow step settles only when the test says so. A timer here raced the
    // deadline timer: on a loaded runner both were due in the same loop turn,
    // so the value was already late before the first assertion ran.
    const slow = Promise.withResolvers<string>();
    await t.rejects(
      () =>
        _raceConnectDeadline(null, slow.promise, performance.now() + 5, (value) =>
          late.push(value),
        ),
      (error: unknown) =>
        (error as Error).name === 'TimeoutError' &&
        (error as Error).message === 'HTTP connection timeout',
    );
    t.deepEqual(late, [], 'nothing is late yet');
    slow.resolve('slow');
    await delay(0, null);
    t.deepEqual(late, ['slow'], 'the late value is handed to onLate');

    const won: string[] = [];
    t.equal(
      await _raceConnectDeadline(null, delay(1, 'fast'), performance.now() + 5_000, (value) =>
        won.push(value),
      ),
      'fast',
    );
    await delay(5, null);
    t.deepEqual(won, [], 'a value that wins is not treated as late');
  });

  it('a socket that connects after the deadline is closed', async (t) => {
    const listener = Socket.listen({ family: 'ipv4', ip: '127.0.0.1', port: 0 });
    try {
      let lateSocket: Socket | null = null;
      const connecting = Socket.connect(listener.address);
      await t.rejects(
        () =>
          _raceConnectDeadline(null, connecting, performance.now() - 1, (socket) => {
            lateSocket = socket;
            socket.close();
          }),
        (error: unknown) => (error as Error).name === 'TimeoutError',
      );
      const socket = await connecting;
      await Promise.resolve();
      t.equal(lateSocket, socket, 'the late socket reached onLate');
      t.equal(socket.closed, true, 'and was closed');
    } finally {
      listener.close();
    }
  });
});
