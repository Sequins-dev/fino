/** Focused tests for `internal:net/http/router` (`PathMatcher<T>`) and `App` dispatch fast paths. */
import { describe, it } from 'fino:test/test';
import { PathMatcher } from 'internal:net/http/router';
import { App, errorHandler } from 'fino:net/http/app';
import { Request, Response } from 'internal:net/http/message';

describe('internal:net/http/router PathMatcher', () => {
  it('matches static routes in O(1) and distinguishes trailing slashes', (t) => {
    const m = new PathMatcher<string>();
    m.add('/', 'root');
    m.add('/health', 'health');
    m.add('/users/profile', 'profile');

    t.deepEqual(m.match('/'), { value: 'root', params: {}, order: 0 });
    t.deepEqual(m.match('/health'), { value: 'health', params: {}, order: 1 });
    t.deepEqual(m.match('/users/profile'), { value: 'profile', params: {}, order: 2 });
    t.equal(m.match('/health/'), null);
    t.equal(m.match('/missing'), null);
    t.equal(m.test('/health'), true);
    t.equal(m.test('/missing'), false);
  });

  it('matches :param and trailing /* routes via the segment radix trie', (t) => {
    const m = new PathMatcher<string>();
    m.add('/users/:id', 'user');
    m.add('/orgs/:org/repos/:repo', 'repo');
    m.add('/files/*', 'files');
    m.add('/*', 'catchall');

    const user = m.match('/users/42');
    t.equal(user?.value, 'user');
    t.deepEqual(user?.params, { id: '42' });

    const encoded = m.match('/users/hello%20world');
    t.equal(encoded?.value, 'user');
    t.deepEqual(encoded?.params, { id: 'hello%20world' });

    const repo = m.match('/orgs/fino/repos/runtime');
    t.equal(repo?.value, 'repo');
    t.deepEqual(repo?.params, { org: 'fino', repo: 'runtime' });

    const file = m.match('/files/a/b/c.txt');
    t.equal(file?.value, 'files');
    t.deepEqual(file?.params, { '0': 'a/b/c.txt' });

    const rootWild = m.match('/other/path');
    t.equal(rootWild?.value, 'catchall');
    t.deepEqual(rootWild?.params, { '0': 'other/path' });

    t.equal(m.test('/users/42'), true);
    t.equal(m.test('/files/x/y'), true);
  });

  it('strictly preserves registration-order precedence across static, trie, and URLPattern fallback tiers', (t) => {
    // 1. Wildcard registered BEFORE static wins over static.
    const wildFirst = new PathMatcher<string>();
    wildFirst.add('/*', 'wild');
    wildFirst.add('/health', 'static');
    t.equal(wildFirst.match('/health')?.value, 'wild');

    // 2. Param registered BEFORE static wins over static.
    const paramFirst = new PathMatcher<string>();
    paramFirst.add('/users/:id', 'param');
    paramFirst.add('/users/me', 'static');
    const hitParam = paramFirst.match('/users/me');
    t.equal(hitParam?.value, 'param');
    t.deepEqual(hitParam?.params, { id: 'me' });

    // 3. Static registered BEFORE param wins over param.
    const staticFirst = new PathMatcher<string>();
    staticFirst.add('/users/me', 'static');
    staticFirst.add('/users/:id', 'param');
    t.equal(staticFirst.match('/users/me')?.value, 'static');
    t.equal(staticFirst.match('/users/99')?.value, 'param');

    // 4. Regex fallback registered BEFORE param wins when regex matches, falls through otherwise.
    const regexFirst = new PathMatcher<string>();
    regexFirst.add('/items/:id(\\d+)', 'numeric');
    regexFirst.add('/items/:slug', 'slug');
    t.equal(regexFirst.match('/items/123')?.value, 'numeric');
    t.deepEqual(regexFirst.match('/items/123')?.params, { id: '123' });
    t.equal(regexFirst.match('/items/abc')?.value, 'slug');
    t.deepEqual(regexFirst.match('/items/abc')?.params, { slug: 'abc' });

    // 5. Param registered BEFORE regex fallback wins over regex fallback.
    const paramBeforeRegex = new PathMatcher<string>();
    paramBeforeRegex.add('/items/:slug', 'slug');
    paramBeforeRegex.add('/items/:id(\\d+)', 'numeric');
    t.equal(paramBeforeRegex.match('/items/123')?.value, 'slug');
    t.equal(paramBeforeRegex.test('/items/123'), true);
  });

  it('routes optional/custom URLPattern features through the precompiled fallback', (t) => {
    const m = new PathMatcher<string>();
    m.add('/archive/:year(\\d{4})/:month?', 'archive');

    const withMonth = m.match('/archive/2026/12');
    t.equal(withMonth?.value, 'archive');
    t.deepEqual(withMonth?.params, { year: '2026', month: '12' });

    const withoutMonth = m.match('/archive/2026');
    t.equal(withoutMonth?.value, 'archive');
    t.equal(withoutMonth?.params.year, '2026');

    t.equal(m.match('/archive/abcd'), null);
    t.equal(m.test('/archive/2026'), true);
    t.equal(m.test('/archive/abcd'), false);
  });

  it('App preserves 405 Allow header semantics across static, param, wildcard, and regex routes', async (t) => {
    const app = new App();
    app.get('/items/:id').handle((ctx) => Response.json({ id: ctx.params?.id }));
    app.post('/items/:id(\\d+)').handle((ctx) => Response.json({ created: ctx.params?.id }));
    app.delete('/items/special').handle(() => new Response(null, { status: 204 }));

    const numericPut = (await app.handle(
      new Request('http://example.test/items/42', { method: 'PUT' }),
    )) as Response;
    t.equal(numericPut.status, 405);
    t.deepEqual((numericPut.headers.get('allow') ?? '').split(', ').sort(), ['GET', 'POST']);

    const specialPut = (await app.handle(
      new Request('http://example.test/items/special', { method: 'PUT' }),
    )) as Response;
    t.equal(specialPut.status, 405);
    t.deepEqual((specialPut.headers.get('allow') ?? '').split(', ').sort(), ['DELETE', 'GET']);

    const miss = (await app.handle(
      new Request('http://example.test/unknown', { method: 'PUT' }),
    )) as Response;
    t.equal(miss.status, 404);
    t.equal(miss.headers.get('allow'), null);
  });

  it('App executes synchronous value/use/handler stacks via the zero-Promise fast path and transitions cleanly to async', async (t) => {
    const app = new App();
    const order: string[] = [];
    const syncBranch = app
      .value('role', () => {
        order.push('sync-producer');
        return 'admin';
      })
      .use((ctx) => {
        order.push(`sync-use:${String(ctx.role)}`);
      });
    syncBranch.get('/sync').handle((ctx) => {
      order.push('sync-handler');
      return new Response(`ok:${String(ctx.role)}`);
    });
    syncBranch.get('/async').handle(async (ctx) => {
      await Promise.resolve();
      order.push('async-handler');
      return new Response(`async:${String(ctx.role)}`);
    });
    app
      .layer(errorHandler())
      .value('tag', () => 'err-test')
      .get('/sync-throw')
      .handle(() => {
        throw new Error('sync-boom');
      });

    const syncRes = (await app.handle(new Request('http://example.test/sync'))) as Response;
    t.equal(syncRes.status, 200);
    t.equal(await syncRes.text(), 'ok:admin');
    t.deepEqual(order, ['sync-producer', 'sync-use:admin', 'sync-handler']);

    order.length = 0;
    const asyncRes = (await app.handle(new Request('http://example.test/async'))) as Response;
    t.equal(asyncRes.status, 200);
    t.equal(await asyncRes.text(), 'async:admin');
    t.deepEqual(order, ['sync-producer', 'sync-use:admin', 'async-handler']);

    const errRes = (await app.handle(new Request('http://example.test/sync-throw'))) as Response;
    t.equal(errRes.status, 500);
  });
});
