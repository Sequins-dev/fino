/**
 * internal:opentelemetry/instrumentations/runtime-events — spans and metrics
 * for runtime-wide event topics that have no operation lifetime.
 *
 * | Topic | Telemetry |
 * |---|---|
 * | `fino:ai/sandbox` | Denied and failed capability uses, including `resource.wallClock` kills, become instant `sandbox <capability>` spans. Every audit event counts in `fino.ai.sandbox.capability.uses`, by capability and outcome. |
 * | `fino:ui/render:error`, `fino:ui/action:error`, `fino:ui/sweep:error` | Instant `ui <kind> error` spans with `ERROR` status, counted in `fino.ui.errors` by kind. |
 * | `fino:ui/sweep` | Counted in `fino.ui.sweeps`. |
 * | `process:<SIGNAL>` | Instant `signal <SIGNAL>` spans, counted in `fino.process.signals` by signal. |
 * | `execution-flow:error` | A throwing topic subscriber or context binding becomes an instant `subscriber error` span with `ERROR` status, counted in `fino.execution_flow.errors` by topic. |
 *
 * Signal topics are matched by name, so nothing subscribes to a signal until
 * the application asks for it with `signal(name)`.
 *
 * ```ts no_run
 * import { RuntimeEventsInstrumentation } from 'internal:opentelemetry/instrumentations/runtime-events';
 *
 * const handle = new RuntimeEventsInstrumentation().enable(sdk);
 * handle.dispose();
 * ```
 *
 * @internal
 */
import type { Disposable, OtelSdkLike } from '../common.ts';
import { definedAttributes, disposeAll, instrumentEvents } from './_topic-spans.ts';

interface SandboxAuditMessage {
  capability?: string;
  target?: string;
  outcome?: string;
  reason?: string;
}

interface FlowErrorMessage {
  error?: unknown;
  topicName?: string;
}

const UI_ERROR_KINDS: Record<string, string> = {
  'fino:ui/render:error': 'render',
  'fino:ui/action:error': 'action',
  'fino:ui/sweep:error': 'sweep',
};

function errorText(error: unknown): string | undefined {
  if (error === undefined || error === null) return undefined;
  const nested = (error as { error?: unknown }).error;
  const value = nested instanceof Error ? nested : error;
  return String((value as Error)?.message ?? value);
}

/**
 * Instrumentation for runtime event topics. See the module overview.
 *
 * ```ts no_run
 * import { RuntimeEventsInstrumentation } from 'internal:opentelemetry/instrumentations/runtime-events';
 *
 * const instrumentation = new RuntimeEventsInstrumentation();
 * ```
 *
 * @internal
 */
export class RuntimeEventsInstrumentation {
  /**
   * Subscribe to the runtime event topics and record telemetry on `sdk`.
   * The returned disposable removes every subscription.
   *
   * ```ts no_run
   * import { RuntimeEventsInstrumentation } from 'internal:opentelemetry/instrumentations/runtime-events';
   *
   * const handle = new RuntimeEventsInstrumentation().enable(sdk);
   * handle.dispose();
   * ```
   */
  enable(sdk: OtelSdkLike): Disposable {
    return disposeAll([
      instrumentEvents<SandboxAuditMessage>(sdk, {
        scope: 'fino.ai.sandbox',
        topic: 'fino:ai/sandbox',
        span: {
          name: (event) => `sandbox ${event.capability ?? 'capability'}`,
          // Successful uses are high-volume and fully described by the counter.
          when: (event) => event.outcome !== 'used',
          attributes: (event) =>
            definedAttributes({
              'fino.sandbox.capability': event.capability,
              'fino.sandbox.target': event.target,
              'fino.sandbox.outcome': event.outcome,
              'fino.sandbox.reason': event.reason,
            }),
          status: (event) => ({ code: 'ERROR', message: event.reason ?? String(event.outcome) }),
        },
        metrics: {
          count: {
            name: 'fino.ai.sandbox.capability.uses',
            unit: '{use}',
            description: 'Sandbox capability uses by outcome',
          },
          attributes: (event) =>
            definedAttributes({
              'fino.sandbox.capability': event.capability,
              'fino.sandbox.outcome': event.outcome,
            }),
        },
      }),
      instrumentEvents<FlowErrorMessage>(sdk, {
        scope: 'fino.execution_flow',
        topic: 'execution-flow:error',
        span: {
          name: () => 'subscriber error',
          attributes: (event) =>
            definedAttributes({
              'fino.topic.name': event.topicName,
              'error.type': (event.error as Error)?.name,
              'error.message': errorText(event.error),
            }),
          status: (event) => ({ code: 'ERROR', message: errorText(event.error) ?? 'error' }),
        },
        metrics: {
          count: {
            name: 'fino.execution_flow.errors',
            unit: '{error}',
            description: 'Errors thrown by topic subscribers and context bindings',
          },
          attributes: (event) => definedAttributes({ 'fino.topic.name': event.topicName }),
        },
      }),
      instrumentEvents<object>(sdk, {
        scope: 'fino.ui',
        topic: (name) => name in UI_ERROR_KINDS,
        span: {
          name: (_event, topic) => `ui ${UI_ERROR_KINDS[topic]} error`,
          attributes: (event, topic) =>
            definedAttributes({
              'fino.ui.error.kind': UI_ERROR_KINDS[topic],
              'error.message': errorText(event),
            }),
          status: (event) => ({ code: 'ERROR', message: errorText(event) ?? 'error' }),
        },
        metrics: {
          count: { name: 'fino.ui.errors', unit: '{error}', description: 'UI errors' },
          attributes: (_event, topic) => ({ 'fino.ui.error.kind': UI_ERROR_KINDS[topic]! }),
        },
      }),
      instrumentEvents(sdk, {
        scope: 'fino.ui',
        topic: 'fino:ui/sweep',
        metrics: {
          count: { name: 'fino.ui.sweeps', unit: '{sweep}', description: 'UI session sweeps' },
        },
      }),
      instrumentEvents<object>(sdk, {
        scope: 'fino.process',
        topic: (name) => name.startsWith('process:SIG'),
        span: {
          name: (_event, topic) => `signal ${topic.slice('process:'.length)}`,
          attributes: (_event, topic) => ({ 'process.signal': topic.slice('process:'.length) }),
        },
        metrics: {
          count: {
            name: 'fino.process.signals',
            unit: '{signal}',
            description: 'Signals delivered to the process',
          },
          attributes: (_event, topic) => ({ 'process.signal': topic.slice('process:'.length) }),
        },
      }),
    ]);
  }
}
