/**
 * fino:ratelimit — keyed rate limiting over any atomic, expiring
 * `fino:store`: fixed window, sliding window, and token bucket.
 *
 * Reach for `RateLimiter` whenever work arriving under some key — a tenant,
 * an API key, a client address, a model route — must be admitted at a bounded
 * rate. It answers one question, "may `key` spend `cost` units now?", and
 * either admits the request or reports exactly when it may be tried again.
 * It does not queue or execute work itself; `wait()` is a convenience that
 * sleeps until the next admission and then retries.
 *
 * ## Design
 *
 * Each key's state is a small record kept in an `AtomicExpiringStore`.
 * Admission is a read–modify–write guarded by an optimistic version check,
 * so any number of Realms or processes sharing one store (for example a
 * `sqliteStore()`) enforce one limit together. Within one limiter, admissions
 * for a key run one at a time, so concurrent callers in one Realm never
 * conflict with each other; conflicts with other limiters on the same store
 * are retried with jittered exponential backoff. Records expire with the
 * store's own TTL once they no longer affect a decision: `sqliteStore()` and
 * `memoryStore()` both reclaim expired records without being read again, so
 * idle keys do not accumulate.
 *
 * A record that is not this limiter's shape (for example one written by an
 * older format under the same namespace) is treated as absent and replaced.
 *
 * Three algorithms share the same `limit` / `windowMs` contract:
 *
 * - `'fixed-window'` counts requests in consecutive windows of `windowMs`
 *   starting at a key's first request. Cheapest and easiest to explain, but a
 *   client can spend `2 × limit` across a window boundary.
 * - `'sliding-window'` estimates the count over the trailing `windowMs` by
 *   weighting the previous window's count by how much of it still overlaps,
 *   which removes the boundary burst at the cost of an approximate tail.
 * - `'token-bucket'` (the default) holds up to `limit` tokens and refills
 *   them continuously at `limit / windowMs` per millisecond, allowing a burst
 *   of `limit` followed by a smooth steady rate.
 *
 * A denied request never mutates state, so rejected callers do not extend
 * their own penalty.
 *
 * ## Determinism
 *
 * Time comes only from the injected `clock` (default `Date.now`, which is
 * virtual inside a `fino:sim` Realm), and `wait()` sleeps through
 * `fino:retry`'s Realm timer, so a limiter in a simulated Realm advances with
 * virtual time. Decisions are a pure function of stored state, the clock, and
 * the requested cost. Each stored timestamp only moves forward, so callers
 * with skewed clocks sharing one store cannot refill a bucket early, and a
 * clock that moves backwards never asks a caller to wait longer than one
 * window (two for the sliding window).
 *
 * ## Telemetry
 *
 * Every denial publishes a `RateLimitEvent` on the `fino:ratelimit` topic
 * (`fino:context/topic`) when it has subscribers. Admissions are not
 * published, so the hot path stays allocation-free for observers.
 *
 * ## Example
 *
 * ```ts no_run
 * import { memoryStore } from 'fino:store';
 * import { RateLimiter, RateLimitError } from 'fino:ratelimit';
 *
 * const limiter = new RateLimiter({ store: memoryStore(), limit: 10, windowMs: 1_000 });
 *
 * const decision = await limiter.take('tenant-42');
 * if (!decision.allowed) console.log(`retry in ${decision.retryAfterMs}ms`);
 *
 * try {
 *   await limiter.acquire('tenant-42');
 * } catch (error) {
 *   if (error instanceof RateLimitError) console.log(error.retryAfterMs);
 * }
 *
 * await limiter.wait('tenant-42', { signal: AbortSignal.timeout(5_000) });
 * ```
 */
import { topic } from 'fino:context/topic';
import { retry } from 'fino:retry';
import {
  StoreConflictError,
  memoryStore,
  updateStoreValue,
  type AtomicExpiringStore,
} from 'fino:store';
import { KeyedSerialExecutor } from 'internal:serial-executor';

/** Admission algorithm used by a `RateLimiter`. */
export type RateLimitAlgorithm = 'fixed-window' | 'sliding-window' | 'token-bucket';

/**
 * Options for `new RateLimiter()`.
 *
 * `limit` is the number of cost units admitted per `windowMs`: the window
 * quota for the window algorithms, and the bucket capacity (refilled over one
 * full `windowMs`) for the token bucket.
 */
export interface RateLimiterOptions {
  /** Units admitted per window; a positive integer. */
  limit: number;
  /** Window (or full-refill) duration in milliseconds; positive and finite. */
  windowMs: number;
  /** Admission algorithm. Default `'token-bucket'`. */
  algorithm?: RateLimitAlgorithm | undefined;
  /**
   * Shared state store. Defaults to a private `memoryStore()`, which limits
   * only within this limiter. Share an atomic store to enforce one limit
   * across limiters, Realms, or processes.
   */
  store?: AtomicExpiringStore | undefined;
  /** Store namespace for this limiter's records. Default `"fino:ratelimit"`. */
  namespace?: string | undefined;
  /** Clock returning Unix milliseconds. Default `Date.now`. */
  clock?: (() => number) | undefined;
  /**
   * Optimistic-commit attempts per admission before reporting contention,
   * with jittered exponential backoff between them (capped at 100ms). Default
   * `64`. Only other limiters sharing the store can cause contention.
   */
  maxContentionRetries?: number | undefined;
}

/**
 * Outcome of one admission check.
 *
 * `remaining` is the number of whole units still available after this
 * decision. `resetAt` is when the key's state returns to full capacity, and
 * `retryAfterMs` is how long a denied caller must wait before the same cost
 * could be admitted (`0` when allowed).
 */
export interface RateLimitDecision {
  /** Whether the requested cost was admitted. */
  allowed: boolean;
  /** Key the decision applies to. */
  key: string;
  /** Configured `limit`. */
  limit: number;
  /** Whole units still available after this decision. */
  remaining: number;
  /** Milliseconds until `cost` could be admitted; `0` when allowed. */
  retryAfterMs: number;
  /** Unix milliseconds when the key returns to full capacity. */
  resetAt: number;
  /** Clock reading (Unix milliseconds) the decision was made at. */
  now: number;
}

/** Options for `RateLimiter.take()` and `RateLimiter.acquire()`. */
export interface RateLimitTakeOptions {
  /** Units to spend. Default `1`; must be a positive integer `<= limit`. */
  cost?: number | undefined;
}

/** Options for `RateLimiter.wait()`. */
export interface RateLimitWaitOptions extends RateLimitTakeOptions {
  /** Abort the wait; rejects with the signal's reason. */
  signal?: AbortSignal | null | undefined;
}

/**
 * Event published on the `fino:ratelimit` topic for every denied request.
 *
 * ```ts no_run
 * import { topic } from 'fino:context/topic';
 * import { RATE_LIMIT_TOPIC, type RateLimitEvent } from 'fino:ratelimit';
 *
 * topic<RateLimitEvent>(RATE_LIMIT_TOPIC).subscribe((event) => {
 *   console.log(event.namespace, event.key, event.retryAfterMs);
 * });
 * ```
 */
export interface RateLimitEvent extends RateLimitDecision {
  /** Limiter namespace, separating independent limiters on one store. */
  namespace: string;
  /** Algorithm that produced the decision. */
  algorithm: RateLimitAlgorithm;
  /** Cost that was denied. */
  cost: number;
}

/** Name of the topic that receives a `RateLimitEvent` for every denial. */
export const RATE_LIMIT_TOPIC = 'fino:ratelimit';

const rateLimitTopic = topic<RateLimitEvent>(RATE_LIMIT_TOPIC);

/**
 * Error thrown when other writers on a shared store kept winning the
 * optimistic commit for `maxContentionRetries` attempts. It says nothing
 * about quota; `wait()` retries it instead of surfacing it.
 */
export class RateLimitContentionError extends Error {
  /** Key whose record kept changing. */
  readonly key: string;
  /** Create the contention error. */
  constructor(key: string) {
    super(`rate limit counter contention for ${key}`);
    this.name = 'RateLimitContentionError';
    this.key = key;
  }
}

/**
 * Error thrown by `RateLimiter.acquire()` when a key is over its limit.
 *
 * It carries the denial's `retryAfterMs`, which `fino:retry` honors as a
 * server-style Retry-After hint, so `retry(() => limiter.acquire(key))`
 * waits exactly as long as the limiter asks.
 */
export class RateLimitError extends Error {
  /** Rejected key. */
  readonly key: string;
  /** Milliseconds until the cost could be admitted. */
  readonly retryAfterMs: number;
  /** Absolute Unix milliseconds when the cost could be admitted. */
  readonly retryAt: number;
  /** Configured limit. */
  readonly limit: number;
  /** Create an error from a denied decision. */
  constructor(decision: RateLimitDecision, now: number, message?: string) {
    super(message ?? `Rate limit exceeded for ${decision.key}`);
    this.name = 'RateLimitError';
    this.key = decision.key;
    this.retryAfterMs = decision.retryAfterMs;
    this.retryAt = now + decision.retryAfterMs;
    this.limit = decision.limit;
  }
}

/** Persisted per-key state. Field meaning depends on the algorithm. */
interface LimiterState {
  /** Window start (window algorithms) or last refill time (token bucket). */
  at: number;
  /** Units used in the current window, or tokens left in the bucket. */
  value: number;
  /** Units used in the previous window (sliding window only). */
  previous?: number;
}

function isState(value: unknown): value is LimiterState {
  if (value === null || typeof value !== 'object') return false;
  const state = value as Record<string, unknown>;
  return (
    Number.isFinite(state.at) &&
    Number.isFinite(state.value) &&
    (state.previous === undefined || Number.isFinite(state.previous))
  );
}

/** Slack for floating-point accumulation in fractional weights and tokens. */
const EPSILON = 1e-9;
const BACKOFF_BASE_MS = 1;
const BACKOFF_CAP_MS = 100;

interface Evaluation {
  allowed: boolean;
  next: LimiterState;
  remaining: number;
  retryAfterMs: number;
  resetAt: number;
  ttlMs: number;
}

/**
 * Keyed rate limiter over an atomic, expiring store.
 *
 * All methods are safe to call concurrently for the same key; concurrent
 * admissions serialize through the store's optimistic commit.
 */
export class RateLimiter {
  #store: AtomicExpiringStore;
  #namespace: string;
  #limit: number;
  #windowMs: number;
  #algorithm: RateLimitAlgorithm;
  #clock: () => number;
  #maxContentionRetries: number;
  /** Per-key FIFO gate so one limiter never races itself on the same key. */
  #queues = new KeyedSerialExecutor<string>();

  /**
   * Create a limiter. Throws `RangeError` for a non-positive or non-integer
   * `limit`, a non-positive `windowMs`, or an unknown `algorithm`.
   */
  constructor(options: RateLimiterOptions) {
    if (!Number.isInteger(options.limit) || options.limit <= 0) {
      throw new RangeError('limit must be a positive integer');
    }
    if (!Number.isFinite(options.windowMs) || options.windowMs <= 0) {
      throw new RangeError('windowMs must be positive and finite');
    }
    const algorithm = options.algorithm ?? 'token-bucket';
    if (
      algorithm !== 'fixed-window' &&
      algorithm !== 'sliding-window' &&
      algorithm !== 'token-bucket'
    ) {
      throw new RangeError(`unknown rate limit algorithm: ${String(algorithm)}`);
    }
    this.#namespace = options.namespace ?? 'fino:ratelimit';
    this.#store = (options.store ?? memoryStore()).namespace(this.#namespace);
    this.#limit = options.limit;
    this.#windowMs = options.windowMs;
    this.#algorithm = algorithm;
    this.#clock = options.clock ?? Date.now;
    this.#maxContentionRetries = options.maxContentionRetries ?? 64;
  }

  /** Configured units per window. */
  get limit(): number {
    return this.#limit;
  }

  /** Configured window duration in milliseconds. */
  get windowMs(): number {
    return this.#windowMs;
  }

  /** Configured admission algorithm. */
  get algorithm(): RateLimitAlgorithm {
    return this.#algorithm;
  }

  /**
   * Try to spend `cost` units for `key` without throwing.
   *
   * Returns the decision; state changes only when it is allowed. Rejects
   * with `TypeError` for an empty key, `RangeError` for an invalid cost, and
   * `RateLimitContentionError` when other writers on the store keep winning
   * past `maxContentionRetries`.
   */
  async take(key: string, options: RateLimitTakeOptions = {}): Promise<RateLimitDecision> {
    if (typeof key !== 'string' || key === '')
      throw new TypeError('rate limit key must be a non-empty string');
    const cost = options.cost ?? 1;
    if (!Number.isInteger(cost) || cost <= 0 || cost > this.#limit) {
      throw new RangeError(`cost must be an integer between 1 and ${this.#limit}`);
    }
    return this.#queues.run(key, () => this.#take(key, cost));
  }

  async #take(key: string, cost: number): Promise<RateLimitDecision> {
    let decision!: RateLimitDecision;
    try {
      await updateStoreValue<LimiterState>(
        this.#store,
        key,
        (raw, ctx) => {
          const now = this.#clock();
          const state = isState(raw) ? raw : null;
          const result = this.#evaluate(state, now, cost);
          decision = {
            allowed: result.allowed,
            key,
            limit: this.#limit,
            remaining: result.remaining,
            retryAfterMs: result.retryAfterMs,
            resetAt: result.resetAt,
            now,
          };
          if (!result.allowed) return ctx.skip();
          ctx.ttl(Math.max(1, Math.ceil(result.ttlMs)));
          return result.next;
        },
        {
          maxAttempts: this.#maxContentionRetries,
          backoff: {
            baseDelayMs: BACKOFF_BASE_MS * 2,
            factor: 2,
            maxDelayMs: BACKOFF_CAP_MS,
            jitter: 'full',
          },
        },
      );
    } catch (error) {
      if (error instanceof StoreConflictError) throw new RateLimitContentionError(key);
      throw error;
    }
    if (!decision.allowed && rateLimitTopic.hasSubscribers) {
      rateLimitTopic.publish({
        ...decision,
        namespace: this.#namespace,
        algorithm: this.#algorithm,
        cost,
      });
    }
    return decision;
  }

  /**
   * Spend `cost` units for `key`, or throw `RateLimitError` when denied.
   */
  async acquire(key: string, options: RateLimitTakeOptions = {}): Promise<RateLimitDecision> {
    const decision = await this.take(key, options);
    if (!decision.allowed) throw new RateLimitError(decision, decision.now);
    return decision;
  }

  /**
   * Spend `cost` units for `key`, sleeping on the Realm timer until they are
   * admitted.
   *
   * Waiters are not queued fairly: each sleeps until its own retry time plus
   * up to 10% jitter, at most 100ms (so a crowd does not wake in lockstep) and then competes
   * again, so under sustained overload an unlucky waiter can wait longer than
   * others. Contention from other writers is retried, never surfaced. Rejects
   * with the signal's reason if `signal` aborts first.
   */
  async wait(key: string, options: RateLimitWaitOptions = {}): Promise<RateLimitDecision> {
    const signal = options.signal ?? undefined;
    return retry(
      async () => {
        let decision: RateLimitDecision;
        try {
          decision = await this.take(key, options);
        } catch (error) {
          if (error instanceof RateLimitContentionError) signal?.throwIfAborted();
          throw error;
        }
        if (decision.allowed) return decision;
        signal?.throwIfAborted();
        const delay = Math.max(1, decision.retryAfterMs);
        const jitter = Math.random() * Math.min(delay * 0.1, BACKOFF_CAP_MS);
        throw Object.assign(new RateLimitError(decision, decision.now), {
          retryAfterMs: delay + jitter,
        });
      },
      {
        name: 'fino:ratelimit',
        maxAttempts: Infinity,
        baseDelayMs: BACKOFF_CAP_MS,
        factor: 1,
        maxDelayMs: BACKOFF_CAP_MS,
        jitter: 'full',
        signal,
        retryOn: (error) =>
          error instanceof RateLimitError || error instanceof RateLimitContentionError,
      },
    );
  }

  /** Forget `key`'s state so it starts again at full capacity. */
  async reset(key: string): Promise<void> {
    await this.#store.delete(key);
  }

  #evaluate(state: LimiterState | null, now: number, cost: number): Evaluation {
    if (this.#algorithm === 'token-bucket') return this.#tokenBucket(state, now, cost);
    if (this.#algorithm === 'sliding-window') return this.#slidingWindow(state, now, cost);
    return this.#fixedWindow(state, now, cost);
  }

  #fixedWindow(state: LimiterState | null, now: number, cost: number): Evaluation {
    const limit = this.#limit;
    const windowMs = this.#windowMs;
    const current = state === null || state.at + windowMs <= now ? { at: now, value: 0 } : state;
    const resetAt = current.at + windowMs;
    if (current.value + cost > limit) {
      return {
        allowed: false,
        next: current,
        remaining: Math.max(0, limit - current.value),
        retryAfterMs: Math.min(windowMs, Math.max(0, resetAt - now)),
        resetAt,
        ttlMs: resetAt - now,
      };
    }
    const value = current.value + cost;
    return {
      allowed: true,
      next: { at: current.at, value },
      remaining: Math.max(0, limit - value),
      retryAfterMs: 0,
      resetAt,
      ttlMs: resetAt - now,
    };
  }

  #slidingWindow(state: LimiterState | null, now: number, cost: number): Evaluation {
    const limit = this.#limit;
    const windowMs = this.#windowMs;
    // Windows are aligned to the key's first request so that a fresh key
    // starts with no inherited weight.
    let at = state?.at ?? now;
    let value = state?.value ?? 0;
    let previous = state?.previous ?? 0;
    const elapsed = Math.max(0, now - at);
    const elapsedWindows = Math.floor(elapsed / windowMs);
    if (elapsedWindows >= 2) {
      at += elapsedWindows * windowMs;
      previous = 0;
      value = 0;
    } else if (elapsedWindows === 1) {
      at += windowMs;
      previous = value;
      value = 0;
    }
    const overlap = 1 - Math.max(0, now - at) / windowMs;
    const used = previous * overlap + value;
    const resetAt = at + 2 * windowMs;
    if (used + cost > limit + EPSILON) {
      // Admission needs `previous * overlap(t) + value + cost <= limit`;
      // the weight decays linearly to the end of this window, after which
      // only `value` (now previous) carries forward.
      let retryAfterMs: number;
      const needed = used + cost - limit;
      if (previous > 0 && value + cost <= limit) {
        retryAfterMs = Math.ceil((needed / previous) * windowMs);
      } else {
        const end = at + windowMs - now;
        const carried = value + cost - limit;
        retryAfterMs = Math.ceil(
          end + (carried > 0 ? (carried / Math.max(value, 1)) * windowMs : 0),
        );
      }
      return {
        allowed: false,
        next: { at, value, previous },
        remaining: Math.max(0, Math.floor(limit - used)),
        retryAfterMs: Math.min(2 * windowMs, Math.max(1, retryAfterMs)),
        resetAt,
        ttlMs: resetAt - now,
      };
    }
    value += cost;
    return {
      allowed: true,
      next: { at, value, previous },
      remaining: Math.max(0, Math.floor(limit - used - cost)),
      retryAfterMs: 0,
      resetAt,
      ttlMs: resetAt - now,
    };
  }

  #tokenBucket(state: LimiterState | null, now: number, cost: number): Evaluation {
    const limit = this.#limit;
    const windowMs = this.#windowMs;
    const ratePerMs = limit / windowMs;
    // Refill time only moves forward: a caller whose clock is behind the
    // last writer's sees no refill instead of rewinding the bucket.
    const at = state === null ? now : Math.max(now, state.at);
    const elapsed = state === null ? 0 : at - state.at;
    const tokens = state === null ? limit : Math.min(limit, state.value + elapsed * ratePerMs);
    if (tokens + EPSILON < cost) {
      const retryAfterMs = Math.min(
        windowMs,
        Math.max(1, Math.ceil(at - now + (cost - tokens) / ratePerMs)),
      );
      const fullInMs = (limit - tokens) / ratePerMs;
      return {
        allowed: false,
        next: { at, value: tokens },
        remaining: Math.floor(tokens + EPSILON),
        retryAfterMs,
        resetAt: at + Math.ceil(fullInMs),
        ttlMs: at - now + fullInMs,
      };
    }
    const left = Math.max(0, tokens - cost);
    const fullInMs = (limit - left) / ratePerMs;
    return {
      allowed: true,
      next: { at, value: left },
      remaining: Math.floor(left + EPSILON),
      retryAfterMs: 0,
      resetAt: at + Math.ceil(fullInMs),
      ttlMs: at - now + fullInMs,
    };
  }
}
