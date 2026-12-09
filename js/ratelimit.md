---
weight: 17
---
# Rate Limiting

`fino:ratelimit` admits work arriving under a key — a tenant, an API key, a
client address — at a bounded rate. A `RateLimiter` answers one question: may
this key spend `cost` units now? If not, it says exactly how long to wait.

```ts no_run
import { RateLimiter } from 'fino:ratelimit';

const limiter = new RateLimiter({ limit: 100, windowMs: 60_000 });

const decision = await limiter.take(tenantId);
if (!decision.allowed) {
  return new Response('slow down', {
    status: 429,
    headers: { 'retry-after': String(Math.ceil(decision.retryAfterMs / 1000)) },
  });
}
```

## Choosing an algorithm

Every algorithm reads `limit` units per `windowMs`.

| Algorithm          | Behavior                                                              |
| ------------------ | --------------------------------------------------------------------- |
| `'token-bucket'`   | Default. Bursts up to `limit`, then refills smoothly at `limit / windowMs`. |
| `'fixed-window'`   | A hard quota per window starting at the key's first request. Allows up to `2 × limit` across a boundary. |
| `'sliding-window'` | Weights the previous window's count by its remaining overlap, removing the boundary burst. |

A denied request never changes state, so a client that keeps hammering does
not extend its own penalty.

## Three ways to ask

- `take(key, { cost })` returns a `RateLimitDecision` and never throws for a
  denial.
- `acquire(key, { cost })` throws `RateLimitError`. The error carries
  `retryAfterMs`, which `fino:retry` honors, so
  `retry(() => limiter.acquire(key))` waits exactly as long as the limiter asks.
- `wait(key, { cost, signal })` sleeps on the Realm timer until admitted.

`reset(key)` forgets a key's state.

## Sharing limits

By default each limiter keeps state in a private `memoryStore()`. Pass any
`AtomicExpiringStore` — for example a `sqliteStore()` opened by several
processes — and every limiter using the same store and `namespace` enforces
one limit together. Admission is an optimistic read–modify–write, retried on
conflict, so concurrent callers never over-admit.

## Determinism and telemetry

Time comes only from the `clock` option (default `Date.now`), and `wait()`
sleeps through `fino:retry`, so inside a `fino:sim` Realm a limiter runs on
virtual time. Each denial publishes a `RateLimitEvent` on the
`fino:ratelimit` topic when someone subscribes.

`fino:ai/gateway`'s `GatewayPolicy` is a `RateLimiter` per tenant key in front
of a model.
