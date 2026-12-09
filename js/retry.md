---
weight: 17
---
# Retries and Backoff

Transient failures — a rate-limited provider, a 503 from an overloaded
service, a dropped connection — are normal. `fino:retry` is the one place Fino
decides how long to wait before trying again, when to stop, and how a failure
says "do not retry me". Every runtime subsystem that retries is built on it, so
the rules on this page apply to all of them.

## Retry any operation

`retry(fn, options)` calls `fn` until it returns, waiting between failures:

```ts no_run
import { NonRetryableError, retry } from 'fino:retry';

const user = await retry(
  async ({ attempt, signal }) => {
    const res = await fetch('https://api.example.com/users/42', { signal });
    if (res.status === 404) throw new NonRetryableError('no such user');
    if (!res.ok) throw new Error(`HTTP ${res.status} (attempt ${attempt})`);
    return res.json();
  },
  { name: 'load-user', maxAttempts: 5, baseDelayMs: 200, maxDelayMs: 5_000 },
);
```

The operation receives its one-based `attempt`, the `maxAttempts` budget, and
the caller's `signal`. Whatever it returns ends the loop. When the budget runs
out, the last error is rethrown unchanged — no wrapper error to unpack.

## The backoff schedule

After `n` consecutive failures the wait is capped at
`min(maxDelayMs, baseDelayMs * factor^(n - 1))`, then spread by jitter:

| Option        | Default    | Meaning                                       |
| ------------- | ---------- | --------------------------------------------- |
| `maxAttempts` | `3`        | Total calls, including the first              |
| `baseDelayMs` | `100`      | Cap after the first failure                   |
| `factor`      | `2`        | Growth per further failure                    |
| `maxDelayMs`  | `30_000`   | Ceiling for the cap                           |
| `jitter`      | `'full'`   | `'full'`, `'equal'`, or `'none'`              |
| `random`      | `Math.random` | Uniform `[0, 1)` source for jitter         |

Full jitter draws the delay from `[0, cap)`; it is the best default because it
stops a fleet of clients that failed together from retrying together. `'equal'`
keeps at least half the cap; `'none'` makes the schedule exact and predictable.

`backoffDelayMs(failures, options)` exposes the same schedule as a pure function
for code that owns its own loop, such as a durable job queue.

## When retries stop

After a failure, `retry()` rethrows instead of waiting when, in order:

1. the attempt budget is spent;
2. the `signal` has aborted;
3. the error is marked non-retryable;
4. `retryOn(error, attempt)` returns `false`;
5. the error's Retry-After hint exceeds `maxRetryAfterMs` or is unbounded.

The non-retryable marker always wins, even over a `retryOn` that would allow
the retry. Use `retryOn` for policy ("only retry network errors"); use the
marker when the failing code itself knows retrying is pointless.

## Saying "do not retry"

Throw `NonRetryableError` (or a subclass), or brand an error you did not
create with `nonRetryable(error)`. `isRetryable(error)` reports the marker,
which is any of:

- the `NON_RETRYABLE` symbol brand;
- a `retryable: false` property;
- an error `name` of `NonRetryableError`, `NonRetryableJobError`, or
  `NonRetryableWorkflowError`.

The name check matters at boundaries. A failure reported from a worker Realm or
another process as a plain `{ name, message }` record loses its class and
symbols but keeps its name. `NonRetryableJobError` (`fino:jobs`) and
`NonRetryableWorkflowError` (`fino:workflow`) are subclasses of
`NonRetryableError`, so all three are interchangeable everywhere.

## Retry-After

Servers often say how long to wait. `parseRetryAfter(header, now)` understands
both forms of the HTTP `Retry-After` header — delta-seconds (`"120"`) and an
HTTP-date in any of the three RFC 9110 forms — and returns milliseconds, or
`undefined` when the value is missing or malformed. Free text is rejected
rather than guessed at.

To pass such a hint through `retry()`, attach it to the thrown error as a
`retryAfterMs` number. The hint replaces the computed backoff verbatim: it is
not clamped by `maxDelayMs` and gets no jitter. Set `maxRetryAfterMs` to give
up rather than wait longer than the operation can afford; set
`honorRetryAfter: false` to ignore hints.

```ts no_run
import { parseRetryAfter, retry } from 'fino:retry';

await retry(
  async () => {
    const res = await fetch('https://api.example.com/jobs', { method: 'PUT' });
    if (res.status === 429 || res.status === 503) {
      const retryAfterMs = parseRetryAfter(res.headers.get('retry-after'));
      throw Object.assign(new Error(`HTTP ${res.status}`), { retryAfterMs });
    }
    return res;
  },
  { maxAttempts: 4, maxRetryAfterMs: 60_000 },
);
```

## Cancellation and time

Waits run on the Realm's own timer via `sleep(ms, { signal })`. Aborting the
signal ends a pending wait at once with the signal's reason, and no further
attempt starts. Inside a simulated Realm (`fino:sim`) that timer is virtual, so
an hour of backoff completes instantly and at exactly the scheduled virtual
times. For other tests, inject `schedule` (a replacement timer) and `random` to
make every delay deterministic.

## Observing retries

Each scheduled retry is delivered to the `onRetry` callback and, when anyone is
listening, published on the `fino:retry` topic as a `RetryEvent` carrying the
operation `name`, the failed `attempt`, the upcoming `delayMs`, whether that
delay came from Retry-After, and the error. Telemetry bridges subscribe to the
topic; the retry module never calls a tracing or metrics API itself.

```ts no_run
import { topic } from 'fino:context/topic';
import { RETRY_TOPIC, type RetryEvent } from 'fino:retry';

topic<RetryEvent>(RETRY_TOPIC).subscribe((event) => {
  console.warn(`${event.name}: retry ${event.attempt} in ${Math.round(event.delayMs)}ms`);
});
```

## Where Fino uses it

| Subsystem | Options | Notes |
| --------- | ------- | ----- |
| `fino:jobs` | `JobRetryPolicy` (`maxAttempts`, `baseMs`, `factor`, `maxMs`, `jitter`) | Durable: the schedule computes each requeue's `runAt`. |
| `fino:workflow` | `WorkflowRetryOptions` (`maxAttempts` plus the backoff fields and `retryOn`) | Activity and step retries; cancelled by the run's `signal`. Waits are not checkpointed. Name `fino:workflow`. |
| `fino:ai` agents | `RetryOptions` (`maxRetries`, `baseDelayMs`, `maxDelayMs`, `retryOn`) | Per model before fallback; honors provider Retry-After; the request `signal` cancels waits. Name `fino:ai`. |
| `HttpClient` | `HttpClientRetryOptions` (`maxAttempts`/`attempts`, backoff fields, `statuses`, `maxRetryAfterMs`) | Idempotent, replayable requests only; retries transport errors and 429/503 responses, honoring Retry-After. A policy with only the legacy `attempts` keeps immediate transport retries and no status retries. Name `fino:net/http/client`. |
| SQLite transactions | `busyTimeoutMs` | Polls a busy lock every 10ms until it has waited `busyTimeoutMs`, counting each gap between polls at most 100ms so a stalled Realm does not use it up, and never past four times `busyTimeoutMs` of real time. Name `fino:database/sqlite`. |
| OTLP exporters | `retry` (`maxAttempts`, `initialBackoffMillis`) | Unjittered doubling; honors Retry-After; `shutdown()` cancels waits. Name `fino:opentelemetry/exporter`. |

`fino load` passes its `--retry` budget to `HttpClient` with no backoff and no
status retries, because waiting or replaying 429/503 responses would distort
the latency and status distributions it measures.

## Limits

`retry()` does not time out individual attempts — give the operation an
`AbortSignal.timeout()` or use the attempt's `signal` — and keeps no state
between calls. Retries that must survive a restart belong in `fino:jobs`.
