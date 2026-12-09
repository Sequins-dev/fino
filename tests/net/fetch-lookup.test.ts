/**
 * fetch()'s internal `lookup` hook: it replaces DNS resolution for the
 * request, its rejection fails the request before connecting, and it is
 * refused unless the request uses a dedicated pool slot.
 */
import { describe, it } from 'fino:test/test';
import { serveHttp } from 'fino:net/http/server';
import { _closeFetchPoolSlot } from 'internal:globals/fetch';

/** serveHttp on an ephemeral loopback port with a plain Response handler. */
function serve(handler: (request: Request) => Response | Promise<Response>) {
  return serveHttp({ port: 0, hostname: '127.0.0.1' }, handler as never);
}

describe('fetch lookup hook', () => {
  it('resolves the hostname through the injected lookup', async (t) => {
    const server = serve(() => new Response('reached'));
    const origin = `http://lookup.invalid:${server.port}`;
    const seen: string[] = [];
    try {
      const response = await fetch(`${origin}/`, {
        poolSlot: 'lookup-test',
        lookup: async (hostname: string) => {
          seen.push(hostname);
          return { address: '127.0.0.1', family: 4 };
        },
      } as never);
      t.equal(await response.text(), 'reached');
      t.deepEqual(seen, ['lookup.invalid']);
    } finally {
      await _closeFetchPoolSlot(origin, 'lookup-test');
      await server.close();
    }
  });

  it('fails the request when the lookup rejects', async (t) => {
    let requests = 0;
    const server = serve(() => {
      requests++;
      return new Response('reached');
    });
    try {
      const error = await fetch(`http://127.0.0.1:${server.port}/`, {
        poolSlot: 'lookup-reject',
        lookup: async () => {
          throw new Error('denied by lookup');
        },
      } as never).then(
        () => null,
        (failure: Error) => failure,
      );
      t.match(String(error), /denied by lookup/);
      t.equal(requests, 0);
    } finally {
      await server.close();
    }
  });

  it('requires a pool slot and rejects h3', async (t) => {
    const lookup = async () => ({ address: '127.0.0.1', family: 4 });
    await t.rejects(() => fetch('http://127.0.0.1:9/', { lookup } as never), /requires poolSlot/);
    await t.rejects(
      () => fetch('https://127.0.0.1:9/', { lookup, poolSlot: 's', protocol: 'h3' } as never),
      /requires poolSlot/,
    );
  });
});
