/**
 * Benchmarks for fino:net/http/app
 *
 * Covers routing scalability across 10, 50, and 200 static + parameterized
 * routes (first, middle, last, 404, 405), middleware stack depths (0/3/10),
 * POST JSON schema validation, and OpenAPI generation.
 *
 * Run with: ./target/release/fino bench benchmarks/net/http/app.bench.ts
 */
import { App, body, schema, type Middleware } from 'fino:net/http/app';
import { Request, Response } from 'internal:net/http/wire';
import { v } from 'fino:validate';
import { bench } from 'fino:bench';

function request(
  path: string,
  init: {
    method?: string;
    headers?: Record<string, string>;
    body?: string;
  } = {},
): Request {
  return new Request(`http://example.test${path}`, {
    method: init.method ?? 'GET',
    ...(init.headers !== undefined ? { headers: init.headers } : {}),
    body: init.body === undefined ? null : init.body,
  });
}

function createRoutingApp(): App {
  const app = new App({ name: 'Bench API' });
  const traceMiddleware: Middleware = async (ctx, next) => {
    const res = await next();
    res.headers.set('x-route', ctx.route);
    return res;
  };
  app.use(traceMiddleware);
  app
    .route('/users/:id')
    .value('params', schema.params(v.object({ id: v.string() })))
    .get()
    .handle((ctx) => Response.json({ id: (ctx.params as { id: string }).id }));
  app
    .route('/items/:id')
    .value('params', schema.params(v.object({ id: v.string() })))
    .post()
    .value('body', body.json(v.object({ name: v.string() })))
    .handle((ctx) =>
      Response.json({
        id: (ctx.params as { id: string }).id,
        name: (ctx.body as { name: string }).name,
      }),
    );
  return app;
}

function createScaledApp(routeCount: number, middlewareDepth = 0): App {
  const app = new App({ name: `Bench API ${routeCount}` });
  const passthrough: Middleware = async (_ctx, next) => await next();
  for (let m = 0; m < middlewareDepth; m++) {
    app.use(passthrough);
  }
  const half = Math.floor(routeCount / 2);
  for (let i = 0; i < half; i++) {
    app
      .route(`/static/v1/resource-${i}/summary`)
      .get()
      .handle(() => new Response('ok'));
  }
  for (let i = half; i < routeCount; i++) {
    app
      .route(`/api/v1/entity-${i}/:id/detail`)
      .get()
      .handle(() => new Response('ok'));
  }
  return app;
}

bench('net/http/app routing', (b) => {
  const app = createRoutingApp();
  b.measure('GET route dispatch', () => app.handle(request('/users/42')));
  b.measure('POST json route dispatch', () =>
    app.handle(
      request('/items/7', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{"name":"desk"}',
      }),
    ),
  );
  b.measure('404 dispatch', () => app.handle(request('/missing')));
});

bench('net/http/app route table scaling (10 / 50 / 200 routes)', (b) => {
  const app10 = createScaledApp(10);
  const app50 = createScaledApp(50);
  const app200 = createScaledApp(200);

  b.measure('10 routes — last param route hit', () =>
    app10.handle(request('/api/v1/entity-9/42/detail')),
  );
  b.measure('50 routes — middle static route hit', () =>
    app50.handle(request('/static/v1/resource-12/summary')),
  );
  b.measure('50 routes — last param route hit', () =>
    app50.handle(request('/api/v1/entity-49/42/detail')),
  );
  b.measure('200 routes — first static route hit', () =>
    app200.handle(request('/static/v1/resource-0/summary')),
  );
  b.measure('200 routes — middle param route hit', () =>
    app200.handle(request('/api/v1/entity-150/42/detail')),
  );
  b.measure('200 routes — last param route hit', () =>
    app200.handle(request('/api/v1/entity-199/42/detail')),
  );
  b.measure('200 routes — 404 miss', () =>
    app200.handle(request('/api/v1/does-not-exist/42/detail')),
  );
  b.measure('200 routes — 405 method not allowed', () =>
    app200.handle(request('/api/v1/entity-199/42/detail', { method: 'DELETE' })),
  );
});

bench('net/http/app middleware depth', (b) => {
  const mw0 = createScaledApp(10, 0);
  const mw3 = createScaledApp(10, 3);
  const mw10 = createScaledApp(10, 10);

  b.measure('0 middleware layers', () => mw0.handle(request('/static/v1/resource-0/summary')));
  b.measure('3 middleware layers', () => mw3.handle(request('/static/v1/resource-0/summary')));
  b.measure('10 middleware layers', () => mw10.handle(request('/static/v1/resource-0/summary')));
});

bench('net/http/app OpenAPI', (b) => {
  const app = createRoutingApp();
  b.measure('generate OpenAPI document', () => app.openapi({ version: '1.0.0' }));
});
