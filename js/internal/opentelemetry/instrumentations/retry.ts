/**
 * internal:opentelemetry/instrumentations/retry — spans and metrics for
 * `fino:retry` attempts.
 *
 * `retry()` publishes a `RetryEvent` on the `fino:retry` topic before each
 * backoff delay. This instrumentation records each as an instant `retry
 * <name>` span (a child of whatever operation is retrying) with `retry.name`,
 * `retry.attempt`, `retry.max_attempts`, `retry.delay_ms`,
 * `retry.after_hint`, `error.type`, and `error.message`, and counts it in
 * `fino.retry.attempts` (by `retry.name` and `error.type`). Workflow steps,
 * durable tasks, and AI model calls all retry through `fino:retry`, so their
 * retries appear here too.
 *
 * ```ts no_run
 * import { RetryInstrumentation } from 'internal:opentelemetry/instrumentations/retry';
 *
 * const handle = new RetryInstrumentation().enable(sdk);
 * handle.dispose();
 * ```
 *
 * @internal
 */
import type { Disposable, OtelSdkLike } from '../common.ts';
import { definedAttributes, instrumentEvents } from './_topic-spans.ts';

interface RetryMessage {
  name?: string;
  attempt?: number;
  maxAttempts?: number;
  delayMs?: number;
  retryAfter?: boolean;
  error?: unknown;
}

function errorName(error: unknown): string | undefined {
  return error === undefined ? undefined : ((error as Error)?.name ?? 'Error');
}

/**
 * Instrumentation for `fino:retry` attempts. See the module overview.
 *
 * ```ts no_run
 * import { RetryInstrumentation } from 'internal:opentelemetry/instrumentations/retry';
 *
 * const handle = new RetryInstrumentation().enable(sdk);
 * handle.dispose();
 * ```
 *
 * @internal
 */
export class RetryInstrumentation {
  /**
   * Subscribe to `fino:retry` and start producing telemetry on `sdk`. The
   * returned disposable removes the subscription.
   *
   * ```ts no_run
   * import { RetryInstrumentation } from 'internal:opentelemetry/instrumentations/retry';
   *
   * const handle = new RetryInstrumentation().enable(sdk);
   * handle.dispose();
   * ```
   *
   * @internal
   */
  enable(sdk: OtelSdkLike): Disposable {
    return instrumentEvents<RetryMessage>(sdk, {
      scope: 'fino.retry',
      topic: 'fino:retry',
      span: {
        name: (event) => `retry ${event.name ?? 'operation'}`,
        attributes: (event) =>
          definedAttributes({
            'retry.name': event.name,
            'retry.attempt': event.attempt,
            'retry.max_attempts': Number.isFinite(event.maxAttempts)
              ? event.maxAttempts
              : undefined,
            'retry.delay_ms': event.delayMs,
            'retry.after_hint': event.retryAfter,
            'error.type': errorName(event.error),
            'error.message':
              event.error === undefined
                ? undefined
                : String((event.error as Error)?.message ?? event.error),
          }),
      },
      metrics: {
        count: {
          name: 'fino.retry.attempts',
          unit: '{retry}',
          description: 'Failed attempts scheduled for another try',
        },
        attributes: (event) =>
          definedAttributes({ 'retry.name': event.name, 'error.type': errorName(event.error) }),
      },
    });
  }
}
