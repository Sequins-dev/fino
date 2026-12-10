/**
 * internal:signals/reactive-query — lazy reactive signal backed by an async
 * reader, a topic/event invalidation subscription, and an optional periodic
 * reconciliation timer.
 *
 * Unifies the live query signal lifecycle shared across `fino:workflow`
 * (`watchRun` / `WorkflowStore.watch`) and `fino:jobs` (`Jobs.job`,
 * `Jobs.stats`): lazy activation on first subscriber, stale-read protection
 * across overlapping refreshes, error isolation, optional reconciliation
 * polling, and deterministic cleanup on unsubscribe.
 *
 * @internal
 */
import { lazy, type ReadonlySignal } from 'fino:signals';

/** Disposable handle or plain cleanup callback returned by a subscription. */
export type ReactiveQuerySubscription = { dispose(): void } | (() => void);

/** Configuration for {@link reactiveQuery}. */
export interface ReactiveQueryOptions<T> {
  /** Initial signal value before the first `read()` resolves. */
  initial: T;
  /** Async query executed on activation, invalidation events, and reconcile ticks. */
  read: () => Promise<T>;
  /**
   * Register for invalidation notifications while the signal has subscribers.
   * Call `refresh()` whenever the underlying data may have changed.
   */
  subscribe: (refresh: () => void) => ReactiveQuerySubscription;
  /**
   * Optional periodic reconciliation interval in milliseconds. When positive
   * and finite, `read()` is also polled at this interval while subscribed.
   */
  reconcileMs?: number;
  /**
   * Optional callback invoked when `read()` throws or rejects. By default
   * failures are swallowed so the signal preserves its last known value and
   * retries on the next invalidation or reconcile tick.
   */
  onError?: (error: unknown) => void;
}

/**
 * Create a lazy {@link ReadonlySignal} that reads asynchronously on activation,
 * refreshes when `subscribe` triggers, optionally reconciles on an interval,
 * ignores out-of-order stale reads, and disposes its subscription and timer
 * when all subscribers leave.
 */
export function reactiveQuery<T>(options: ReactiveQueryOptions<T>): ReadonlySignal<T> {
  return lazy<T>(options.initial, (set) => {
    let active = true;
    let latest = 0;
    let applied = 0;

    const refresh = () => {
      if (!active) return;
      const seq = ++latest;
      let pending: Promise<T>;
      try {
        pending = Promise.resolve(options.read());
      } catch (error) {
        options.onError?.(error);
        return;
      }
      pending.then(
        (value) => {
          if (active && seq >= applied) {
            applied = seq;
            set(value);
          }
        },
        (error) => {
          if (active) options.onError?.(error);
        },
      );
    };

    refresh();
    const handle = options.subscribe(refresh);
    const reconcileMs = options.reconcileMs;
    const timer =
      reconcileMs !== undefined && Number.isFinite(reconcileMs) && reconcileMs > 0
        ? setInterval(refresh, reconcileMs)
        : undefined;

    return () => {
      active = false;
      if (timer !== undefined) clearInterval(timer);
      if (typeof handle === 'function') handle();
      else handle.dispose();
    };
  });
}
