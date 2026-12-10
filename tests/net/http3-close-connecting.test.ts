/**
 * Closing an HTTP/3 session or a WebTransport before its QUIC connection is up
 * must not leave a connect running: a QUIC endpoint keeps its UDP socket and
 * handshake timers until the attempt times out, long after the caller closed.
 * The QUIC lifecycle topics show which endpoints were created and closed.
 */
import { describe, it } from 'fino:test/test';
import { topic } from 'fino:context/topic';
import { quicAvailable } from 'fino:net/quic';
import { HttpClient } from 'fino:net/http/client';
import { timeout } from 'internal:runtime/loop';

/** Track QUIC endpoints opened and closed while `fn` runs. */
async function trackEndpoints<T>(
  fn: (state: { open: Set<unknown>; connecting: Promise<void> }) => Promise<T>,
): Promise<{ result: T; open: Set<unknown> }> {
  const open = new Set<unknown>();
  let connected!: () => void;
  const connecting = new Promise<void>((resolve) => (connected = resolve));
  const handles = [
    topic<{ endpoint: unknown }>('quic.endpoint.created').subscribe(({ endpoint }) =>
      open.add(endpoint),
    ),
    topic<{ endpoint: unknown }>('quic.endpoint.connect').subscribe(() => connected()),
    topic<{ endpoint: unknown }>('quic.endpoint.closed').subscribe(({ endpoint }) =>
      open.delete(endpoint),
    ),
  ];
  try {
    return { result: await fn({ open, connecting }), open };
  } finally {
    for (const handle of handles) handle.dispose();
  }
}

describe('HTTP/3 close while connecting', () => {
  it('ends a QUIC connect in flight when the client closes', async (t) => {
    if (!quicAvailable) return t.ok(true, 'QUIC unavailable on this host');
    const { result, open } = await trackEndpoints(async ({ connecting }) => {
      // Nothing listens on port 1, so the handshake would wait out its timeout.
      const client = new HttpClient({ baseUrl: 'https://127.0.0.1:1', protocols: ['h3'] });
      const pending = client.webtransport('/').then(
        () => 'connected',
        (error: Error) => error.message,
      );
      await connecting;
      await client.close();
      const deadline = timeout(2_000);
      try {
        return await Promise.race([pending, deadline.then(() => 'still connecting')]);
      } finally {
        deadline.cancel();
      }
    });
    t.notEqual(result, 'still connecting', 'closing the client ends the connect');
    t.equal(open.size, 0, 'the endpoint is closed');
  });

  it('lets a QUIC connect in flight finish across a reconnect', async (t) => {
    if (!quicAvailable) return t.ok(true, 'QUIC unavailable on this host');
    const client = new HttpClient({ protocols: ['h3'] });
    const { result, open } = await trackEndpoints(async ({ open, connecting }) => {
      const session = await client.session('https://127.0.0.1:1', { protocol: 'h3' });
      let settled: string | undefined;
      const pending = session.webtransport('/').then(
        () => 'connected',
        (error: Error) => (settled = error.message),
      );
      await connecting;
      await session.reconnect({ reason: 'test' });
      // The connect is waiting out its handshake timeout, so nothing but the
      // reconnect could settle it within this window.
      await timeout(200);
      const afterReconnect = { settled, open: open.size };
      await session.close();
      await pending;
      return afterReconnect;
    });
    await client.close();
    t.equal(result.settled, undefined, 'the reconnect does not fail the connect');
    t.equal(result.open, 1, 'its endpoint stays open');
    t.equal(open.size, 0, 'closing the session then ends it');
  });

  it('starts no QUIC connect for a WebTransport closed before it connected', async (t) => {
    if (!quicAvailable) return t.ok(true, 'QUIC unavailable on this host');
    const { open } = await trackEndpoints(async () => {
      const transport = new WebTransport('https://127.0.0.1:1/');
      transport.ready.catch(() => {});
      transport.close();
      await transport.closed;
      // Give the transport's client module load and address lookup, the steps
      // before a connect would start, time to finish.
      await timeout(200);
    });
    t.equal(open.size, 0, 'no endpoint is left open');
  });
});
