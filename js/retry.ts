/**
 * fino:retry — one generic retry policy: backoff, jitter, Retry-After, and
 * abortable delays for any operation.
 *
 * Reach for `retry(fn, options)` whenever an operation can fail transiently —
 * a network call, a provider rate limit, a contended lock — and should be
 * attempted again after a growing pause. The same small core backs every
 * runtime subsystem that retries: `fino:jobs` delivery backoff,
 * `fino:workflow` activity and step retries, AI provider retries in
 * `fino:ai`, `HttpClient` safe retries, and the OpenTelemetry OTLP exporters.
 * Learning this module therefore explains how all of them pace, cap, and stop.
 *
 * ## Design
 *
 * The module is a stack of independent pieces so callers can use as much of
 * it as fits:
 *
 * - `backoffDelayMs(failures, options)` is a pure function: the delay before
 *   the next attempt after `failures` consecutive failures. The cap grows as
 *   `baseDelayMs * factor^(failures - 1)`, clamped to `maxDelayMs`, then a
 *   jitter strategy spreads it: `'full'` draws from `[0, cap)`, `'equal'` from
 *   `[cap / 2, cap)`, and `'none'` returns the cap itself.
 * - `sleep(ms, options)` waits on the Realm's own timer, so simulated Realms
 *   (`fino:sim`) advance virtual time instead of blocking, and rejects with
 *   the signal's reason as soon as an `AbortSignal` fires.
 * - `parseRetryAfter(value, now)` turns an HTTP `Retry-After` header — either
 *   delta-seconds or an HTTP-date — into a millisecond delay.
 * - `NonRetryableError`, `nonRetryable()`, and `isRetryable()` define one
 *   marker meaning "do not try again", recognized by every retrying subsystem.
 * - `retry(fn, options)` composes the above into the attempt loop and
 *   publishes each scheduled retry on the `fino:retry` topic.
 *
 * Every external effect is injectable: `random` supplies jitter samples
 * (defaulting to `Math.random`, which is seeded inside a simulated Realm),
 * `schedule` replaces the timer, and `now` fixes the clock used for HTTP-date
 * hints. With those injected, a retry run is fully deterministic.
 *
 * ## Deciding whether to retry
 *
 * After a failed attempt, `retry()` stops and rethrows the error when any of
 * these hold, checked in order:
 *
 * 1. the attempt budget (`maxAttempts`, counting the first call) is spent;
 * 2. `options.signal` has aborted;
 * 3. the error carries the non-retryable marker (`isRetryable()` is false) —
 *    the marker always wins, even over a permissive `retryOn`;
 * 4. `retryOn(error, attempt)` returns `false`;
 * 5. the error carries a Retry-After hint larger than `maxRetryAfterMs`, or an
 *    unbounded (`Infinity`) one.
 *
 * Otherwise it waits and calls `fn` again. The final error is rethrown as-is,
 * never wrapped, so callers see the same value they would without retries.
 * An abort observed before an attempt starts, or during a delay, rejects
 * with the signal's reason instead.
 *
 * ## Retry-After hints
 *
 * An error may carry a server-mandated delay as a finite, non-negative
 * `retryAfterMs` number property (`ModelError` in `fino:ai` does). When
 * `honorRetryAfter` is on (the default), that delay replaces the computed
 * backoff verbatim — it is not clamped to `maxDelayMs` and gets no jitter,
 * because the server asked for exactly that pause. Use `maxRetryAfterMs` to
 * give up rather than wait longer than an operation can afford.
 *
 * ## Non-retryable errors across boundaries
 *
 * The marker is structural: a `Symbol.for('fino.retry.nonRetryable')` brand,
 * a `retryable: false` property, or a well-known error `name`
 * (`NonRetryableError`, `NonRetryableJobError`, `NonRetryableWorkflowError`).
 * The name check exists because errors reported across a Realm, process, or
 * Facade boundary as plain `{ name, message }` records — as the `fino:jobs`
 * wire protocol does — keep those strings but lose symbols and class
 * identity. (Structured cloning an `Error` keeps only standard names, so a
 * boundary that clones raw errors should carry `retryable: false` or the name
 * explicitly.) Subclass `NonRetryableError`, or set `retryable: false` on a
 * plain object, to opt out of retries.
 *
 * ## Telemetry
 *
 * When the `fino:retry` topic (`fino:context/topic`) has subscribers, each
 * scheduled retry publishes a `RetryEvent` before its delay begins. The
 * module never calls telemetry APIs directly; a tracing or metrics bridge
 * subscribes to the topic. Give operations a `name` so subscribers can tell
 * them apart.
 *
 * ## Limits
 *
 * This module does not time out an individual attempt — pass the attempt's
 * `signal` into the operation, or compose an `AbortSignal.timeout()` — and it
 * does not persist retry state. Durable, cross-restart retries belong to
 * `fino:jobs`, which uses this module's backoff schedule.
 *
 * ## Example
 *
 * ```ts no_run
 * import { NonRetryableError, retry } from 'fino:retry';
 *
 * const body = await retry(
 *   async ({ attempt, signal }) => {
 *     const res = await fetch('https://api.example.com/items', { signal });
 *     if (res.status === 404) throw new NonRetryableError('no such resource');
 *     if (!res.ok) throw new Error(`HTTP ${res.status} on attempt ${attempt}`);
 *     return res.json();
 *   },
 *   { name: 'items', maxAttempts: 5, baseDelayMs: 200, maxDelayMs: 5_000 },
 * );
 * ```
 */
import { topic } from 'fino:context/topic';
import { onAbort } from 'internal:abort';

/**
 * How a backoff cap is spread into an actual delay.
 *
 * - `'full'` (the default) draws uniformly from `[0, cap)`. It decorrelates
 *   simultaneous failures best and is the right choice for most clients.
 * - `'equal'` draws uniformly from `[cap / 2, cap)`, guaranteeing at least
 *   half the cap while still spreading retries.
 * - `'none'` uses the cap exactly, which makes the schedule predictable.
 *
 * `true` and `false` are accepted as shorthands for `'full'` and `'none'`.
 *
 * ```ts no_run
 * import { backoffDelayMs } from 'fino:retry';
 *
 * backoffDelayMs(3, { baseDelayMs: 100, jitter: 'none' });   // 400
 * backoffDelayMs(3, { baseDelayMs: 100, jitter: 'equal', random: () => 0.5 }); // 300
 * ```
 */
export type RetryJitter = 'full' | 'equal' | 'none' | boolean;

/**
 * The exponential backoff schedule shared by every retrying subsystem.
 *
 * After `n` consecutive failures the cap is
 * `min(maxDelayMs, baseDelayMs * factor^(n - 1))`; `jitter` then spreads it.
 * All fields are optional:
 *
 * - `baseDelayMs` — delay cap after the first failure. Default `100`.
 * - `factor` — multiplier for each further failure. Default `2`.
 * - `maxDelayMs` — ceiling for the cap. Default `30_000`.
 * - `jitter` — spreading strategy (`RetryJitter`). Default `'full'`.
 * - `random` — uniform `[0, 1)` source for jitter. Default `Math.random`,
 *   which is deterministic inside a simulated Realm.
 *
 * Negative or non-finite numbers throw a `RangeError` when the policy is used.
 *
 * ```ts no_run
 * import type { BackoffOptions } from 'fino:retry';
 *
 * const gentle: BackoffOptions = { baseDelayMs: 1_000, factor: 3, maxDelayMs: 60_000 };
 * ```
 */
export interface BackoffOptions {
  /** Delay cap in milliseconds after the first failure. Default `100`. */
  baseDelayMs?: number | undefined;
  /** Multiplier applied for each further consecutive failure. Default `2`. */
  factor?: number | undefined;
  /** Upper bound in milliseconds for the computed cap. Default `30_000`. */
  maxDelayMs?: number | undefined;
  /** How the cap is spread into a delay. Default `'full'`. */
  jitter?: RetryJitter | undefined;
  /** Uniform `[0, 1)` sample source for jitter. Default `Math.random`. */
  random?: (() => number) | undefined;
}

/**
 * A scheduler that runs `callback` after `delayMs` and returns an idempotent
 * cancellation function.
 *
 * The default uses the Realm's `setTimeout`, which follows virtual time in a
 * simulated Realm. Inject one to drive delays from a test clock.
 *
 * ```ts no_run
 * import type { RetrySchedule } from 'fino:retry';
 *
 * const immediate: RetrySchedule = (callback) => {
 *   queueMicrotask(callback);
 *   return () => {};
 * };
 * ```
 */
export type RetrySchedule = (callback: () => void, delayMs: number) => () => void;

/**
 * Options for `sleep()`.
 *
 * `signal` rejects the wait with its reason, removing the timer, as soon as it
 * aborts (immediately when already aborted). `schedule` replaces the default
 * Realm timer.
 *
 * ```ts no_run
 * import { sleep } from 'fino:retry';
 *
 * await sleep(250, { signal: AbortSignal.timeout(1_000) });
 * ```
 */
export interface SleepOptions {
  /** Abort the wait early, rejecting with `signal.reason`. */
  signal?: AbortSignal | null | undefined;
  /** Replacement timer; defaults to the Realm's `setTimeout`. */
  schedule?: RetrySchedule | undefined;
}

/**
 * Information passed to each invocation of the operation given to `retry()`.
 *
 * `attempt` is 1 for the first call. `signal` is the caller's
 * `options.signal`, if any, so the operation can cancel its own I/O.
 *
 * ```ts no_run
 * import { retry } from 'fino:retry';
 *
 * await retry(({ attempt, maxAttempts }) => {
 *   console.log(`attempt ${attempt} of ${maxAttempts}`);
 * });
 * ```
 */
export interface RetryAttempt {
  /** One-based attempt number. */
  readonly attempt: number;
  /** Total attempt budget, including the first call. */
  readonly maxAttempts: number;
  /** The caller's abort signal, when one was supplied. */
  readonly signal: AbortSignal | undefined;
}

/**
 * A retry scheduled by `retry()`, delivered to `onRetry` and published on the
 * `fino:retry` topic before the delay starts.
 *
 * `attempt` is the attempt that just failed (1 for the first call), so the
 * next call will be `attempt + 1`. `delayMs` is the wait about to begin and
 * `retryAfter` says whether it came from the error's Retry-After hint rather
 * than the backoff schedule.
 *
 * ```ts no_run
 * import { topic } from 'fino:context/topic';
 * import type { RetryEvent } from 'fino:retry';
 *
 * topic<RetryEvent>('fino:retry').subscribe((event) => {
 *   console.log(`${event.name ?? 'operation'} retry #${event.attempt} in ${event.delayMs}ms`);
 * });
 * ```
 */
export interface RetryEvent {
  /** The operation's `name` option, when given. */
  readonly name: string | undefined;
  /** The attempt that just failed, one-based. */
  readonly attempt: number;
  /** Total attempt budget, including the first call. */
  readonly maxAttempts: number;
  /** Milliseconds the retry will wait before the next attempt. */
  readonly delayMs: number;
  /** Whether `delayMs` came from a Retry-After hint. */
  readonly retryAfter: boolean;
  /** The error the failed attempt threw. */
  readonly error: unknown;
}

/**
 * Policy for `retry()`: the backoff schedule plus the attempt budget, the
 * retry predicate, Retry-After handling, cancellation, and observation hooks.
 *
 * - `maxAttempts` — total attempts including the first. Default `3`; values
 *   below `1` (and `NaN`) behave as `1`. `Infinity` means no budget, for
 *   loops bounded by `retryOn` (a deadline, say) or by `signal`.
 * - `retryOn(error, attempt)` — return `false` to stop on this error. Default:
 *   retry everything not marked non-retryable.
 * - `honorRetryAfter` — use an error's `retryAfterMs` hint as the delay.
 *   Default `true`.
 * - `maxRetryAfterMs` — give up instead of waiting longer than this for a
 *   Retry-After hint. Default `Infinity`.
 * - `signal` — abort between attempts and during delays.
 * - `schedule` — replacement timer for delays.
 * - `onRetry(event)` — called synchronously before each delay.
 * - `name` — label carried on `RetryEvent`s.
 *
 * ```ts no_run
 * import type { RetryOptions } from 'fino:retry';
 *
 * const policy: RetryOptions = {
 *   name: 'billing',
 *   maxAttempts: 4,
 *   baseDelayMs: 250,
 *   retryOn: (error) => !(error instanceof TypeError),
 * };
 * ```
 */
export interface RetryOptions extends BackoffOptions {
  /** Total attempts, including the first call. Default `3`. */
  maxAttempts?: number | undefined;
  /** Return `false` to stop retrying on this error. */
  retryOn?: ((error: unknown, attempt: number) => boolean) | undefined;
  /** Use an error's `retryAfterMs` hint as the delay. Default `true`. */
  honorRetryAfter?: boolean | undefined;
  /** Give up rather than wait longer than this for a Retry-After hint. */
  maxRetryAfterMs?: number | undefined;
  /** Abort between attempts and during delays. */
  signal?: AbortSignal | null | undefined;
  /** Replacement timer for delays; defaults to the Realm's `setTimeout`. */
  schedule?: RetrySchedule | undefined;
  /** Observe each scheduled retry before its delay begins. */
  onRetry?: ((event: RetryEvent) => void) | undefined;
  /** Label carried on `RetryEvent`s so subscribers can tell operations apart. */
  name?: string | undefined;
}

/**
 * Name of the topic that receives a `RetryEvent` for every retry scheduled by
 * `retry()`.
 *
 * ```ts no_run
 * import { topic } from 'fino:context/topic';
 * import { RETRY_TOPIC, type RetryEvent } from 'fino:retry';
 *
 * const retries = topic<RetryEvent>(RETRY_TOPIC);
 * ```
 */
export const RETRY_TOPIC = 'fino:retry';

/**
 * Registered symbol that brands an error as non-retryable.
 *
 * `Symbol.for` makes the brand visible to every module in a Realm. It does not
 * survive structured cloning, which is why `isRetryable()` also checks
 * `retryable: false` and well-known error names.
 *
 * ```ts no_run
 * import { NON_RETRYABLE } from 'fino:retry';
 *
 * const error = Object.assign(new Error('bad input'), { [NON_RETRYABLE]: true });
 * ```
 */
export const NON_RETRYABLE: unique symbol = Symbol.for('fino.retry.nonRetryable') as any;

const NON_RETRYABLE_NAMES = new Set([
  'NonRetryableError',
  'NonRetryableJobError',
  'NonRetryableWorkflowError',
]);

/**
 * An error that stops every Fino retry loop immediately.
 *
 * Throw it (or a subclass) from an operation when trying again cannot help —
 * invalid input, a missing resource, a permission failure. `retry()`,
 * `fino:jobs`, `fino:workflow`, and the other retrying subsystems all honor
 * it. `NonRetryableJobError` and `NonRetryableWorkflowError` are subclasses.
 * Pass `cause` in `options` to keep the underlying error.
 *
 * ```ts no_run
 * import { NonRetryableError, retry } from 'fino:retry';
 *
 * await retry(async () => {
 *   throw new NonRetryableError('account closed');
 * }); // rejects after one attempt
 * ```
 */
export class NonRetryableError extends Error {
  /** Always `false`; part of the structural non-retryable marker. */
  readonly retryable = false;
  /** Construct the error with a reason and optional `cause`. */
  constructor(message?: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'NonRetryableError';
    Object.defineProperty(this, NON_RETRYABLE, { value: true });
  }
}

/**
 * Mark an existing error as non-retryable and return it.
 *
 * Objects are branded in place (non-enumerable, so serialization is
 * unchanged); primitives are wrapped in a `NonRetryableError` whose `cause` is
 * the original value. Use it to stop retries on an error you did not create:
 *
 * ```ts no_run
 * import { nonRetryable, retry } from 'fino:retry';
 *
 * await retry(async () => {
 *   try {
 *     return await charge();
 *   } catch (error) {
 *     if (isCardDeclined(error)) throw nonRetryable(error);
 *     throw error;
 *   }
 * });
 * ```
 */
export function nonRetryable<E>(error: E): E extends object ? E : NonRetryableError {
  if ((typeof error === 'object' && error !== null) || typeof error === 'function') {
    Object.defineProperty(error, NON_RETRYABLE, { value: true, configurable: true });
    return error as any;
  }
  return new NonRetryableError(String(error), { cause: error }) as any;
}

/**
 * Report whether `error` may be retried — `false` only when it carries the
 * non-retryable marker.
 *
 * The marker is any of: the `NON_RETRYABLE` brand, a `retryable` property
 * strictly equal to `false`, or a `name` of `NonRetryableError`,
 * `NonRetryableJobError`, or `NonRetryableWorkflowError`. Every other value,
 * including primitives, `null`, and `undefined`, is retryable; whether it is
 * worth retrying is the caller's `retryOn` policy.
 *
 * ```ts no_run
 * import { isRetryable, NonRetryableError } from 'fino:retry';
 *
 * isRetryable(new Error('timeout'));              // true
 * isRetryable(new NonRetryableError('bad input')); // false
 * isRetryable({ name: 'NonRetryableJobError', message: 'cloned' }); // false
 * ```
 */
export function isRetryable(error: unknown): boolean {
  if ((typeof error !== 'object' || error === null) && typeof error !== 'function') return true;
  const record = error as Record<PropertyKey, unknown>;
  if (record[NON_RETRYABLE] === true || record.retryable === false) return false;
  return !(typeof record.name === 'string' && NON_RETRYABLE_NAMES.has(record.name));
}

/**
 * Read the Retry-After hint carried by an error, in milliseconds.
 *
 * Returns the error's `retryAfterMs` property when it is a non-negative
 * number, and `undefined` otherwise. `Infinity` is a valid hint — a server
 * asking for an unbounded wait — and `retry()` treats it as "give up".
 *
 * ```ts no_run
 * import { retryAfterHintMs } from 'fino:retry';
 *
 * retryAfterHintMs(Object.assign(new Error('slow down'), { retryAfterMs: 2_000 })); // 2000
 * retryAfterHintMs(new Error('boom')); // undefined
 * ```
 */
export function retryAfterHintMs(error: unknown): number | undefined {
  if ((typeof error !== 'object' || error === null) && typeof error !== 'function')
    return undefined;
  const value = (error as { retryAfterMs?: unknown }).retryAfterMs;
  return typeof value === 'number' && !Number.isNaN(value) && value >= 0 ? value : undefined;
}

/**
 * Parse an HTTP `Retry-After` header value into a delay in milliseconds.
 *
 * Accepts both forms defined by
 * [RFC 9110 §10.2.3](https://www.rfc-editor.org/rfc/rfc9110#section-10.2.3):
 * delta-seconds (a non-negative integer such as `"120"`) and an HTTP-date.
 * Dates must be one of the three
 * [RFC 9110 §5.6.7](https://www.rfc-editor.org/rfc/rfc9110#section-5.6.7)
 * forms — IMF-fixdate (`"Wed, 21 Oct 2015 07:28:00 GMT"`), or the obsolete
 * RFC 850 and asctime forms — with a weekday that matches the date. Fractional
 * seconds are tolerated; a delta too large to represent yields `Infinity`. A
 * date in the past yields `0`. `now` is the clock, in epoch milliseconds,
 * used to resolve dates (and two-digit RFC 850 years); it defaults to
 * `Date.now()`, which is virtual inside a simulated Realm.
 *
 * Returns `undefined` for a missing, empty, negative, or unparseable value —
 * including free text such as `"soon 5"` — so callers fall back to their
 * backoff schedule.
 *
 * ```ts no_run
 * import { parseRetryAfter } from 'fino:retry';
 *
 * parseRetryAfter('3');   // 3000
 * parseRetryAfter('Wed, 21 Oct 2015 07:28:30 GMT', Date.parse('Wed, 21 Oct 2015 07:28:00 GMT')); // 30000
 * parseRetryAfter('soon'); // undefined
 * ```
 */
export function parseRetryAfter(
  value: string | null | undefined,
  now: number = Date.now(),
): number | undefined {
  if (typeof value !== 'string') return undefined;
  const text = value.trim();
  if (text === '') return undefined;
  if (/^\d+(?:\.\d+)?$/.test(text)) return Math.ceil(Number(text) * 1e3);
  const at = parseHttpDate(text, now);
  return at === undefined ? undefined : Math.max(0, at - now);
}

const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const LONG_WEEKDAYS = [
  'Sunday',
  'Monday',
  'Tuesday',
  'Wednesday',
  'Thursday',
  'Friday',
  'Saturday',
];
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const IMF_FIXDATE =
  /^(Sun|Mon|Tue|Wed|Thu|Fri|Sat), (\d{2}) ([A-Z][a-z]{2}) (\d{4}) (\d{2}):(\d{2}):(\d{2}) GMT$/;
const RFC850_DATE =
  /^(Sunday|Monday|Tuesday|Wednesday|Thursday|Friday|Saturday), (\d{2})-([A-Z][a-z]{2})-(\d{2}) (\d{2}):(\d{2}):(\d{2}) GMT$/;
const ASCTIME_DATE =
  /^(Sun|Mon|Tue|Wed|Thu|Fri|Sat) ([A-Z][a-z]{2}) ( \d|\d{2}) (\d{2}):(\d{2}):(\d{2}) (\d{4})$/;

/**
 * Parse the three HTTP-date forms of RFC 9110 §5.6.7 to epoch milliseconds.
 * The weekday must match the date and every field must be in range, so free
 * text that a lenient `Date.parse` would accept is rejected.
 */
function parseHttpDate(text: string, now: number): number | undefined {
  let weekday: number;
  let day: string;
  let month: string;
  let year: number;
  let time: [string, string, string];
  let match = IMF_FIXDATE.exec(text);
  if (match !== null) {
    weekday = WEEKDAYS.indexOf(match[1]!);
    [day, month] = [match[2]!, match[3]!];
    year = Number(match[4]);
    time = [match[5]!, match[6]!, match[7]!];
  } else if ((match = RFC850_DATE.exec(text)) !== null) {
    weekday = LONG_WEEKDAYS.indexOf(match[1]!);
    [day, month] = [match[2]!, match[3]!];
    // A two-digit year more than 50 years in the future means the past century.
    const currentYear = new Date(now).getUTCFullYear();
    year = Math.floor(currentYear / 100) * 100 + Number(match[4]);
    if (year > currentYear + 50) year -= 100;
    time = [match[5]!, match[6]!, match[7]!];
  } else if ((match = ASCTIME_DATE.exec(text)) !== null) {
    weekday = WEEKDAYS.indexOf(match[1]!);
    [month, day] = [match[2]!, match[3]!.trim()];
    year = Number(match[7]);
    time = [match[4]!, match[5]!, match[6]!];
  } else {
    return undefined;
  }
  const monthIndex = MONTHS.indexOf(month);
  const [hours, minutes, seconds] = time.map(Number) as [number, number, number];
  if (monthIndex < 0 || hours > 23 || minutes > 59 || seconds > 60) return undefined;
  const at = Date.UTC(year, monthIndex, Number(day), hours, minutes, Math.min(seconds, 59));
  const date = new Date(at);
  // Reject impossible days (31 Feb) and a weekday that contradicts the date.
  if (date.getUTCDate() !== Number(day) || date.getUTCDay() !== weekday) return undefined;
  return at;
}

function nonNegative(name: string, value: number): number {
  if (typeof value !== 'number' || Number.isNaN(value) || value < 0)
    throw new RangeError(`${name} must be a non-negative number`);
  return value;
}

function jitterMode(jitter: RetryJitter | undefined): 'full' | 'equal' | 'none' {
  if (jitter === undefined || jitter === true) return 'full';
  if (jitter === false) return 'none';
  if (jitter === 'full' || jitter === 'equal' || jitter === 'none') return jitter;
  throw new RangeError(`jitter must be 'full', 'equal', 'none', or a boolean`);
}

/**
 * Compute the delay in milliseconds before the next attempt after `failures`
 * consecutive failed attempts.
 *
 * The cap is `min(maxDelayMs, baseDelayMs * factor^(failures - 1))`; values of
 * `failures` below 1 are treated as 1. `jitter` then spreads the cap (see
 * `RetryJitter`), drawing samples from `random`. Any jittered policy draws
 * exactly one sample per call, even when the cap is `0`, so a seeded sequence
 * advances predictably. The function is pure given `random`. Throws `RangeError` for a negative or `NaN` `baseDelayMs`,
 * `factor`, or `maxDelayMs`, or an unknown `jitter`. `maxDelayMs` may be
 * `Infinity` for an unbounded schedule.
 *
 * ```ts no_run
 * import { backoffDelayMs } from 'fino:retry';
 *
 * const policy = { baseDelayMs: 500, maxDelayMs: 8_000, jitter: 'none' } as const;
 * backoffDelayMs(1, policy); // 500
 * backoffDelayMs(2, policy); // 1000
 * backoffDelayMs(9, policy); // 8000
 * backoffDelayMs(3, { ...policy, jitter: 'full', random: () => 0.25 }); // 500
 * ```
 */
export function backoffDelayMs(failures: number, options: BackoffOptions = {}): number {
  const base = nonNegative('baseDelayMs', options.baseDelayMs ?? 100);
  const factor = nonNegative('factor', options.factor ?? 2);
  const max = nonNegative('maxDelayMs', options.maxDelayMs ?? 3e4);
  const mode = jitterMode(options.jitter);
  const exponent = Math.max(0, Math.floor(failures) - 1);
  const grown = base === 0 ? 0 : base * Math.pow(factor, exponent);
  const cap = Math.min(max, Number.isNaN(grown) ? max : grown);
  if (mode === 'none') return cap;
  // Draw a sample even for a zero cap so seeded random sequences advance by
  // exactly one value per jittered delay, whatever the policy.
  const sample = (options.random ?? Math.random)();
  if (cap === 0) return 0;
  if (mode === 'equal') return cap / 2 + (sample * cap) / 2;
  return sample * cap;
}

function defaultSchedule(callback: () => void, delayMs: number): () => void {
  const handle = setTimeout(callback, delayMs);
  return () => clearTimeout(handle);
}

/**
 * Wait `ms` milliseconds on the Realm's timer, rejecting early if
 * `options.signal` aborts.
 *
 * An already-aborted signal rejects immediately with its reason without
 * scheduling a timer. Aborting during the wait cancels the timer and rejects
 * with the reason; completing the wait removes the abort listener. The default
 * timer follows virtual time in a simulated Realm (`fino:sim`); pass
 * `options.schedule` to substitute another clock. A negative or `NaN` `ms`
 * throws `RangeError`.
 *
 * ```ts no_run
 * import { sleep } from 'fino:retry';
 *
 * const controller = new AbortController();
 * setTimeout(() => controller.abort(new Error('cancelled')), 10);
 * await sleep(60_000, { signal: controller.signal }); // rejects after ~10ms
 * ```
 */
export function sleep(ms: number, options: SleepOptions = {}): Promise<void> {
  nonNegative('ms', ms);
  const signal = options.signal;
  if (signal?.aborted) return Promise.reject(signal.reason);
  const schedule = options.schedule ?? defaultSchedule;
  return new Promise<void>((resolve, reject) => {
    let settled = false;
    let cancel = () => {};
    const stopAbort = onAbort(signal, (reason) => {
      if (settled) return;
      settled = true;
      cancel();
      reject(reason);
    });
    try {
      cancel = schedule(() => {
        if (settled) return;
        settled = true;
        stopAbort();
        resolve();
      }, ms);
    } catch (error) {
      settled = true;
      stopAbort();
      reject(error);
    }
  });
}

const retryTopic = topic<RetryEvent>(RETRY_TOPIC);

/**
 * Call `fn` until it succeeds, retrying failures with exponential backoff.
 *
 * Each call receives a `RetryAttempt`. A returned value (or resolved promise)
 * ends the loop. A thrown error is retried unless the budget is spent, the
 * signal aborted, the error is marked non-retryable, `retryOn` declines it, or
 * its Retry-After hint exceeds `maxRetryAfterMs` — see the module overview for
 * the exact order. The final error is rethrown unchanged; an abort observed
 * before an attempt or during a delay rejects with `signal.reason`.
 *
 * Before each delay `retry()` calls `onRetry` and, when the topic has
 * subscribers, publishes a `RetryEvent` on `fino:retry`. An exception thrown
 * by `onRetry` propagates and ends the loop.
 *
 * ```ts no_run
 * import { retry } from 'fino:retry';
 *
 * const controller = new AbortController();
 * const value = await retry(
 *   async ({ signal }) => (await fetch('https://example.com/health', { signal })).text(),
 *   { maxAttempts: 4, baseDelayMs: 100, signal: controller.signal },
 * );
 * ```
 */
export async function retry<T>(
  fn: (attempt: RetryAttempt) => T | PromiseLike<T>,
  options: RetryOptions = {},
): Promise<T> {
  const requested = options.maxAttempts ?? 3;
  const maxAttempts =
    requested === Infinity
      ? Infinity
      : Number.isFinite(requested)
        ? Math.max(1, Math.floor(requested))
        : 1;
  const signal = options.signal ?? undefined;
  const honorRetryAfter = options.honorRetryAfter ?? true;
  const maxRetryAfterMs = options.maxRetryAfterMs ?? Infinity;
  // Validate the schedule before the first call so a bad policy fails fast.
  backoffDelayMs(1, { ...options, jitter: 'none' });
  jitterMode(options.jitter);
  for (let attempt = 1; ; attempt++) {
    if (signal?.aborted) throw signal.reason;
    try {
      return await fn({ attempt, maxAttempts, signal });
    } catch (error) {
      if (attempt >= maxAttempts) throw error;
      if (signal?.aborted) throw error;
      if (!isRetryable(error)) throw error;
      if (options.retryOn !== undefined && !options.retryOn(error, attempt)) throw error;
      const hint = honorRetryAfter ? retryAfterHintMs(error) : undefined;
      // A hint beyond the limit (or an unbounded one) means "not within this call".
      if (hint !== undefined && (hint > maxRetryAfterMs || !Number.isFinite(hint))) throw error;
      const delayMs = hint ?? backoffDelayMs(attempt, options);
      const event: RetryEvent = {
        name: options.name,
        attempt,
        maxAttempts,
        delayMs,
        retryAfter: hint !== undefined,
        error,
      };
      options.onRetry?.(event);
      if (retryTopic.hasSubscribers) retryTopic.publish(event);
      await sleep(delayMs, { signal, schedule: options.schedule });
    }
  }
}
