/**
 * internal:opentelemetry/instrumentations/process — spans and metrics for
 * child processes spawned through `fino:process`.
 *
 * `Process` publishes the `process.run` runtime operation: `start` just
 * before the child is spawned, `end` when `wait()` observes its exit, and
 * `error` when spawning (or strict-sandbox setup) fails. Each child becomes
 * one `client` span `exec <command>` with `process.executable.name`,
 * `process.pid`, `process.exit.code`, `process.exit.signal`, and
 * `fino.process.sandboxed`; a non-zero exit code or a terminating signal sets
 * `ERROR` status. `fino.process.duration` records spawn-to-exit time.
 *
 * The span's context is injected into the child's environment using the
 * OpenTelemetry environment-variable carrier names (`TRACEPARENT`,
 * `TRACESTATE`), so an instrumented child process can continue the trace.
 * Strict-sandbox launches are traced but do not receive the variables.
 *
 * ```ts no_run
 * import { ProcessInstrumentation } from 'internal:opentelemetry/instrumentations/process';
 *
 * const handle = new ProcessInstrumentation().enable(sdk);
 * handle.dispose();
 * ```
 *
 * @internal
 */
import type { Disposable, OtelSdkLike } from '../common.ts';
import {
  definedAttributes,
  errorTypeAttributes,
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

function executable(command: string | undefined): string {
  const name = String(command ?? '');
  const slash = name.lastIndexOf('/');
  return slash === -1 ? name : name.slice(slash + 1);
}

/**
 * Instrumentation for `fino:process` children. See the module overview for
 * the mapping and propagation behavior.
 *
 * ```ts no_run
 * import { ProcessInstrumentation } from 'internal:opentelemetry/instrumentations/process';
 *
 * const handle = new ProcessInstrumentation().enable(sdk);
 * handle.dispose();
 * ```
 *
 * @internal
 */
export class ProcessInstrumentation {
  /**
   * Subscribe to the `process.run` topics and start producing telemetry on
   * `sdk`. The returned disposable removes every subscription.
   *
   * ```ts no_run
   * import { ProcessInstrumentation } from 'internal:opentelemetry/instrumentations/process';
   *
   * const handle = new ProcessInstrumentation().enable(sdk);
   * handle.dispose();
   * ```
   *
   * @internal
   */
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
