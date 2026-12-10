/**
 * internal:opentelemetry/instrumentations/runtime — spans and metrics for child
 * processes, retry attempts, and runtime-wide single-phase events.
 *
 * Consolidates three runtime instrumentations:
 * - `ProcessInstrumentation`: `process.run` spans (`exec <command>`) and
 *   `fino.process.duration`, injecting `TRACEPARENT`/`TRACESTATE` for children.
 * - `RetryInstrumentation`: instant `retry <name>` spans and
 *   `fino.retry.attempts` counter on `fino:retry`.
 * - `RuntimeEventsInstrumentation`: sandbox audits (`fino:ai/sandbox`), UI
 *   errors/sweeps (`fino:ui/*`), process signals (`process:SIG*`), and
 *   subscriber errors (`execution-flow:error`).
 *
 * ```ts no_run
 * import {
 *   ProcessInstrumentation,
 *   RetryInstrumentation,
 *   RuntimeEventsInstrumentation,
 * } from 'internal:opentelemetry/instrumentations/runtime';
 *
 * const handles = [
 *   new ProcessInstrumentation().enable(sdk),
 *   new RetryInstrumentation().enable(sdk),
 *   new RuntimeEventsInstrumentation().enable(sdk),
 * ];
 * for (const handle of handles) handle.dispose();
 * ```
 *
 * @internal
 */
import type { Disposable, OtelSdkLike } from '../common.ts';
import {
  definedAttributes,
  disposeAll,
  errorMessage,
  errorName,
  errorTypeAttributes,
  instrumentEvents,
  instrumentSpans,
  runtimeTopics,
} from './_topic-spans.ts';

interface ProcessMessage {
  command?: string;
  sandboxed?: boolean;
  pid?: number;
  code?: number | null;
  signal?: number | null;
  error?: unknown;
}

interface RetryMessage {
  name?: string;
  attempt?: number;
  maxAttempts?: number;
  delayMs?: number;
  retryAfter?: boolean;
  error?: unknown;
}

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

function executable(command: string | undefined): string {
  const name = String(command ?? '');
  const slash = name.lastIndexOf('/');
  return slash === -1 ? name : name.slice(slash + 1);
}

function unwrapErrorMessage(error: unknown): string | undefined {
  if (error === undefined || error === null) return undefined;
  const nested = (error as { error?: unknown }).error;
  return errorMessage(nested instanceof Error ? nested : error);
}

/**
 * Instrumentation for `fino:process` children (`exec <command>` client spans
 * and `fino.process.duration`).
 *
 * @internal
 */
export class ProcessInstrumentation {
  /** Subscribes to `process.run` topics and records telemetry on `sdk`. */
  enable(sdk: OtelSdkLike): Disposable {
    return instrumentSpans<ProcessMessage>(sdk, {
      scope: 'fino.process',
      topics: runtimeTopics('process', 'run'),
      kind: 'client',
      activate: false,
      name: (start) => `exec ${executable(start.command)}`,
      attributes: (start) =>
        definedAttributes({
          'process.executable.name': executable(start.command),
          'process.command': start.command,
          'fino.process.sandboxed': start.sandboxed,
        }),
      endAttributes: (end) =>
        definedAttributes({
          'process.pid': end.pid,
          'process.exit.code': end.code,
          'process.exit.signal': end.signal,
        }),
      status: (end) =>
        (end.code !== null && end.code !== undefined && end.code !== 0) ||
        (end.signal !== null && end.signal !== undefined)
          ? {
              code: 'ERROR',
              message:
                end.signal !== null && end.signal !== undefined
                  ? `terminated by signal ${end.signal}`
                  : `exited with code ${end.code}`,
            }
          : { code: 'OK' },
      metrics: {
        duration: {
          name: 'fino.process.duration',
          description: 'Spawn-to-exit time of child processes',
        },
        attributes: (start, end, failed) =>
          definedAttributes({
            'process.executable.name': executable(start.command),
            'process.exit.code': failed ? undefined : end?.code,
            ...errorTypeAttributes(end, failed),
          }),
      },
    });
  }
}

/**
 * Instrumentation for `fino:retry` attempts (instant `retry <name>` spans and
 * `fino.retry.attempts` counter).
 *
 * @internal
 */
export class RetryInstrumentation {
  /** Subscribes to `fino:retry` and records telemetry on `sdk`. */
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
            'error.type': event.error === undefined ? undefined : errorName(event.error),
            'error.message': event.error === undefined ? undefined : errorMessage(event.error),
          }),
      },
      metrics: {
        count: {
          name: 'fino.retry.attempts',
          unit: '{retry}',
          description: 'Failed attempts scheduled for another try',
        },
        attributes: (event) =>
          definedAttributes({
            'retry.name': event.name,
            'error.type': event.error === undefined ? undefined : errorName(event.error),
          }),
      },
    });
  }
}

/**
 * Instrumentation for runtime-wide event topics (sandbox audits, UI errors and
 * sweeps, process signals, and subscriber errors).
 *
 * @internal
 */
export class RuntimeEventsInstrumentation {
  /** Subscribes to runtime event topics and records telemetry on `sdk`. */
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
              'error.message': unwrapErrorMessage(event.error),
            }),
          status: (event) => ({
            code: 'ERROR',
            message: unwrapErrorMessage(event.error) ?? 'error',
          }),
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
              'error.message': unwrapErrorMessage(event),
            }),
          status: (event) => ({ code: 'ERROR', message: unwrapErrorMessage(event) ?? 'error' }),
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
