/**
 * internal:shutdown — process shutdown hooks.
 *
 * Maintains the root realm's in-process shutdown hook stack. Hooks are used by
 * the CLI and runtime services that need deterministic cleanup after command
 * execution but before process exit. Hooks run in reverse registration order,
 * and hooks registered during shutdown are also drained.
 *
 * ```typescript no_run
 * import * as shutdown from 'internal:shutdown';
 *
 * const hook = shutdown.registerShutdownHook(async () => {
 *   // close resources
 * });
 * hook.dispose();
 * ```
 *
 * @internal
 */
import { onAbort, withDeadline } from 'internal:abort';
import { timeout as loopTimeout } from 'internal:runtime/loop';
/**
 * A shutdown callback: a function invoked once during `runShutdownHooks`.
 *
 * Hooks may be synchronous or return a promise; `runShutdownHooks` awaits each
 * one before moving to the next, so an async hook holds up shutdown until it
 * settles. A hook's return value is ignored, but a thrown error (or rejected
 * promise) is captured and surfaced after the remaining hooks have run.
 *
 * @internal
 */
type ShutdownHook = () => void | Promise<void>;
/**
 * The aggregate error thrown when more than one shutdown hook fails.
 *
 * When a single hook fails, `runShutdownHooks` re-throws that error unchanged.
 * When two or more fail, it throws a plain `Error` whose message joins the
 * individual failure messages and whose `errors` array holds the original
 * thrown values in the order they were caught (reverse-registration order,
 * batch by batch). Inspect `errors` to recover the underlying failures.
 *
 * @internal
 */
interface ShutdownError extends Error {
  errors?: unknown[];
}
/**
 * Options for one registered hook.
 *
 * @internal
 */
interface ShutdownHookOptions {
  /**
   * Force the hook's work to end when it misses the run's per-hook deadline,
   * such as by terminating the Realm it was waiting for. Called at most once.
   */
  onTimeout?: () => void;
}
/**
 * Options for {@link runShutdownHooks}.
 *
 * @internal
 */
interface RunShutdownHooksOptions {
  /**
   * How long each hook may take before it is reported as failed, its
   * `onTimeout` is called, and shutdown moves on. Omitted or `0` waits
   * indefinitely, which is the default for an ordinary program: a parent that
   * exits while a child Realm is still working waits for that work.
   */
  hookTimeoutMs?: number;
}
const shutdownHooks: ShutdownHook[] = [];
const hookOptions = new WeakMap<ShutdownHook, ShutdownHookOptions>();
/**
 * Whether any shutdown hook is currently registered and waiting to run.
 *
 * @internal
 */
export function hasShutdownHooks(): boolean {
  return shutdownHooks.length > 0;
}
/**
 * Register a function to run during runtime shutdown.
 *
 * The hook may be synchronous or async and runs once, in reverse-registration
 * order relative to its siblings — the last hook registered runs first. The
 * returned object has a `dispose()` method that removes the hook if shutdown
 * has not yet reached it; `dispose()` is idempotent, so calling it more than
 * once (or after the hook has already run) is a harmless no-op. Registering a
 * hook from inside another hook while shutdown is in progress is allowed — it
 * will be picked up in a later drain batch. Passing a non-function throws a
 * `TypeError`.
 *
 * ```typescript no_run
 * import { registerShutdownHook } from 'internal:shutdown';
 *
 * const registered = registerShutdownHook(() => {
 *   // flush metrics
 * });
 * registered.dispose();
 * ```
 *
 * @internal
 */
export function registerShutdownHook(fn: ShutdownHook, options: ShutdownHookOptions = {}) {
  if (typeof fn !== 'function') throw new TypeError('Shutdown hook must be a function');
  // A wrapper keeps per-registration options distinct when one function is
  // registered twice.
  const hook: ShutdownHook = () => fn();
  hookOptions.set(hook, options);
  shutdownHooks.push(hook);
  let active = true;
  return {
    dispose() {
      if (!active) return;
      active = false;
      const index = shutdownHooks.indexOf(hook);
      if (index !== -1) shutdownHooks.splice(index, 1);
    },
  };
}
/**
 * Run all registered shutdown hooks and surface collected failures.
 *
 * Hooks execute in reverse-registration order. If one hook fails, that error is
 * re-thrown. If multiple hooks fail, an aggregate `Error` is thrown with an
 * `errors` array containing the original failures.
 *
 * ```typescript no_run
 * import { registerShutdownHook, runShutdownHooks } from 'internal:shutdown';
 *
 * registerShutdownHook(() => {});
 * await runShutdownHooks();
 * ```
 *
 * @internal
 */
export async function runShutdownHooks(options: RunShutdownHooksOptions = {}) {
  const hookTimeoutMs = options.hookTimeoutMs ?? 0;
  const errors: unknown[] = [];
  // Run in reverse-registration order. Loop until the array is empty so that
  // hooks registered *during* shutdown (e.g. by an async hook's cleanup) are
  // also executed rather than silently dropped.
  while (shutdownHooks.length > 0) {
    // Pop a snapshot of what's registered now, then run in reverse order.
    const batch = shutdownHooks.splice(0, shutdownHooks.length);
    for (let i = batch.length - 1; i >= 0; i--) {
      try {
        await runHook(batch[i]!, hookTimeoutMs);
      } catch (error) {
        errors.push(error);
      }
    }
  }
  if (errors.length === 1) throw errors[0];
  if (errors.length > 1) {
    const aggregate: ShutdownError = new Error(
      errors.map((error) => (error instanceof Error ? error.message : String(error))).join('; ') ||
        'Shutdown hooks failed',
    );
    aggregate.errors = errors;
    throw aggregate;
  }
}

/** Schedule a deadline callback on the runtime loop timer and return an idempotent canceler. */
function scheduleLoopTimeout(callback: () => void, delayMs: number): () => void {
  const expiry = loopTimeout(delayMs);
  let canceled = false;
  void expiry.then(() => {
    if (!canceled) callback();
  });
  return () => {
    if (canceled) return;
    canceled = true;
    expiry.cancel();
  };
}

/** Run one hook, bounded by `timeoutMs` when it is positive. */
async function runHook(hook: ShutdownHook, timeoutMs: number): Promise<void> {
  if (timeoutMs <= 0) {
    await hook();
    return;
  }
  const onTimeout = hookOptions.get(hook)?.onTimeout;
  const timeoutReason = new Error(
    onTimeout === undefined
      ? `a shutdown hook did not finish within ${timeoutMs}ms`
      : `a shutdown hook did not finish within ${timeoutMs}ms and was forced to stop`,
  );
  await withDeadline(
    (signal) => {
      if (onTimeout !== undefined) {
        onAbort(signal, () => {
          try {
            onTimeout();
          } catch {
            // Forced cleanup is best effort; the timeout itself is the failure.
          }
        });
      }
      return hook();
    },
    {
      timeoutMs,
      timeoutReason,
      schedule: scheduleLoopTimeout,
    },
  );
}
