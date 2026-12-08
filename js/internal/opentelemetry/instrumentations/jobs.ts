/**
 * internal/opentelemetry/instrumentations/jobs — background-job execution spans from `fino:jobs` lifecycle events.
 *
 * The `fino:jobs` service publishes runtime topic events as it dispatches each
 * queued job: `jobs.job.start` when a processor begins an attempt and
 * `jobs.job.end` when that attempt resolves. This instrumentation turns each
 * matched start/end pair into a single OpenTelemetry span named `JOB <task>`,
 * so job processing shows up in traces alongside the request or scheduler tick
 * that enqueued the work.
 *
 * Executions are correlated by job id. A `start` event opens an entry in an
 * in-flight map holding the task name, queue, attempt number, and start
 * timestamp; the matching `end` event closes it and emits the span. An `end`
 * with no recorded `start` (published before the instrumentation subscribed, or
 * for a job whose start was dropped) is silently ignored, so the map never
 * leaks half-open executions. The `end` event carries a `status` that reflects
 * the outcome the service recorded — `done` for a completed attempt, `waiting`
 * for a durable job that parked, and `failed` for an attempt that errored;
 * only `failed` produces an `ERROR` span status, everything else is `OK`.
 *
 * Spans are recorded through {@link createRuntimeClientSpan}, so a job that runs
 * inside an active trace nests under it and one dispatched by background
 * machinery becomes a root. Events are only turned into spans while tracer
 * context recording is enabled, so no work is done when tracing is off.
 *
 * This module is internal to the OpenTelemetry implementation and is wired up by
 * the instrumentation registry; application code enables it by configuring the
 * SDK rather than importing it directly.
 *
 * ```ts no_run
 * import { JobsInstrumentation } from 'internal:opentelemetry/instrumentations/jobs';
 * import { getSpanProcessor } from 'internal:opentelemetry/traces.ts';
 *
 * const instrumentation = new JobsInstrumentation();
 * const handle = instrumentation.enable({
 *   recordSpan(span) { getSpanProcessor()?.onEnd(span); },
 * });
 *
 * // ... application runs; jobs are dispatched and traced ...
 *
 * handle.dispose();
 * ```
 *
 * @internal
 */
import type { Attributes, Disposable, OtelSdkLike } from '../common.ts';
import {
  definedAttributes,
  disposeAll,
  errorTypeAttributes,
  instrumentEvents,
  instrumentSpans,
  runtimeTopics,
} from './_topic-spans.ts';
import { runtimeTopicName } from '../../diagnostics.ts';

/**
 * Fields a `fino:jobs` runtime topic message may carry. Every field is
 * optional because each phase and event publishes a different subset.
 *
 * @internal
 */
interface JobsRuntimeEvent {
  jobId?: string;
  task?: string;
  queue?: string;
  attempt?: number;
  status?: string;
  outcome?: string;
  durationMs?: number;
  deduped?: boolean;
  message?: string;
  nextRunAt?: number;
  workflowRunId?: string;
  waitingOn?: { type?: string } | null;
  scheduleId?: string;
  skipped?: boolean;
  error?: unknown;
  timeUnixNano?: number;
}

function jobAttributes(event: JobsRuntimeEvent): Attributes {
  return definedAttributes({
    'job.id': event.jobId,
    'job.task': event.task,
    'job.queue': event.queue,
    'job.attempt': event.attempt,
  });
}

function jobsEvent(
  sdk: OtelSdkLike,
  operation: string,
  phase: string,
  name: string,
  metric: string,
  description: string,
  attributes: (event: JobsRuntimeEvent) => Attributes,
  failed = false,
): Disposable {
  return instrumentEvents<JobsRuntimeEvent>(sdk, {
    scope: 'jobs',
    topic: runtimeTopicName('jobs', operation, phase),
    span: {
      name: () => name,
      attributes,
      ...(failed ? { status: (event) => ({ code: 'ERROR', message: event.message ?? name }) } : {}),
    },
    metrics: {
      count: { name: metric, unit: '{job}', description },
      attributes: (event) =>
        definedAttributes({ 'job.task': event.task, 'job.queue': event.queue }),
    },
  });
}
/**
 * Instrumentation that records one span per background-job execution attempt.
 *
 * Subscribing with {@link enable} attaches listeners to the `jobs.job.start`
 * and `jobs.job.end` topics. Each start is buffered by job id and each matching
 * end flushes a `JOB <task>` client span into the supplied SDK sink, carrying
 * `job.id`, `job.task`, `job.queue`, `job.attempt`, and `job.outcome`
 * attributes when those fields are present. A `failed` outcome sets an `ERROR`
 * span status with an explanatory message; all other outcomes are `OK`.
 *
 * Only start/end pairs observed while tracer context recording is enabled
 * produce spans, and an end without a buffered start is ignored, so the
 * internal map cannot accumulate stale entries. A single instance can serve one
 * SDK sink at a time — call {@link enable} once and hold its disposable for the
 * lifetime of the tracer provider.
 *
 * ```ts no_run
 * import { JobsInstrumentation } from 'internal:opentelemetry/instrumentations/jobs';
 *
 * const collected = [];
 * const handle = new JobsInstrumentation().enable({
 *   recordSpan(span) { collected.push(span); },
 * });
 *
 * // Later, when the job service and instrumentation both wind down:
 * handle.dispose();
 * ```
 *
 * @internal
 */
export class JobsInstrumentation {
  /**
   * Subscribe to the `fino:jobs` topics and begin recording spans and metrics.
   *
   * - `jobs.enqueue` (operation): a `producer` span `enqueue <task>` with
   *   `job.task`, `job.queue`, `job.id`, and `job.deduped`; its context is
   *   stored with the job so runs can link back to it. Counts
   *   `fino.job.enqueued`.
   * - `jobs.job` (operation): a span `JOB <task>` per attempt with `job.id`,
   *   `job.task`, `job.queue`, `job.attempt`, and `job.outcome`, linked to the
   *   enqueue span and active while the task runs. Status is `ERROR` when the
   *   attempt ended `failed` or threw. Records `fino.job.duration` (seconds,
   *   by task, queue, and outcome).
   * - `jobs.job.retry`, `.dead`, `.park`, `.cancel`, `.requeue`,
   *   `jobs.schedule.fire`, and `jobs.lease.expire` (events): an instant span
   *   each plus a matching `fino.job.*` counter.
   *
   * The returned disposable removes every subscription.
   *
   * ```ts no_run
   * import { JobsInstrumentation } from 'internal:opentelemetry/instrumentations/jobs';
   *
   * const handle = new JobsInstrumentation().enable(sdk);
   * handle.dispose();
   * ```
   *
   * @internal
   */
  enable(sdk: OtelSdkLike): Disposable {
    return disposeAll([
      instrumentSpans<JobsRuntimeEvent>(sdk, {
        scope: 'jobs',
        topics: runtimeTopics('jobs', 'enqueue'),
        kind: 'producer',
        name: (start) => `enqueue ${start.task ?? 'unknown'}`,
        attributes: (start) =>
          definedAttributes({ 'job.task': start.task, 'job.queue': start.queue }),
        endAttributes: (end) =>
          definedAttributes({ 'job.id': end.jobId, 'job.deduped': end.deduped }),
        metrics: {
          count: { name: 'fino.job.enqueued', unit: '{job}', description: 'Jobs enqueued' },
          attributes: (start, end, failed) =>
            definedAttributes({
              'job.task': start.task,
              'job.queue': start.queue,
              'job.deduped': end?.deduped,
              ...errorTypeAttributes(end, failed),
            }),
        },
      }),
      instrumentSpans<JobsRuntimeEvent>(sdk, {
        scope: 'jobs',
        topics: runtimeTopics('jobs', 'job'),
        key: (event) => event.jobId,
        kind: 'client',
        name: (start) => `JOB ${start.task ?? 'unknown'}`,
        attributes: jobAttributes,
        endAttributes: (end) => (end.status !== undefined ? { 'job.outcome': end.status } : {}),
        status: (end) =>
          end.status === 'failed'
            ? { code: 'ERROR', message: `job attempt ended with status ${end.status}` }
            : { code: 'OK' },
        recordException: true,
        metrics: {
          duration: { name: 'fino.job.duration', description: 'Duration of job attempts' },
          attributes: (start, end, failed) =>
            definedAttributes({
              'job.task': start.task,
              'job.queue': start.queue,
              'job.outcome': failed ? 'error' : end?.status,
              ...errorTypeAttributes(end, failed),
            }),
        },
      }),
      jobsEvent(
        sdk,
        'job',
        'retry',
        'JOB retry',
        'fino.job.retries',
        'Job attempts scheduled for retry',
        (event) =>
          definedAttributes({
            ...jobAttributes(event),
            'error.message': event.message,
            'job.next_run_at': event.nextRunAt,
          }),
      ),
      jobsEvent(
        sdk,
        'job',
        'dead',
        'JOB dead',
        'fino.job.dead',
        'Jobs moved to the dead-letter state',
        (event) => definedAttributes({ ...jobAttributes(event), 'error.message': event.message }),
        true,
      ),
      jobsEvent(
        sdk,
        'job',
        'park',
        'JOB park',
        'fino.job.parked',
        'Durable jobs parked waiting',
        (event) =>
          definedAttributes({
            ...jobAttributes(event),
            'workflow.run.id': event.workflowRunId,
            'workflow.wait.type': event.waitingOn?.type,
          }),
      ),
      jobsEvent(
        sdk,
        'job',
        'cancel',
        'JOB cancel',
        'fino.job.cancelled',
        'Jobs cancelled',
        (event) => definedAttributes({ ...jobAttributes(event), 'job.status': event.status }),
      ),
      jobsEvent(
        sdk,
        'job',
        'requeue',
        'JOB requeue',
        'fino.job.requeued',
        'Jobs requeued manually',
        (event) => definedAttributes({ ...jobAttributes(event), 'job.status': event.status }),
      ),
      jobsEvent(
        sdk,
        'schedule',
        'fire',
        'JOB schedule fire',
        'fino.job.schedule.fires',
        'Schedule firings',
        (event) =>
          definedAttributes({
            'job.schedule.id': event.scheduleId,
            'job.id': event.jobId,
            'job.schedule.skipped': event.skipped,
          }),
      ),
      jobsEvent(
        sdk,
        'lease',
        'expire',
        'JOB lease expire',
        'fino.job.lease.expirations',
        'Expired job leases',
        (event) =>
          definedAttributes({ ...jobAttributes(event), 'job.lease.outcome': event.outcome }),
      ),
    ]);
  }
}
