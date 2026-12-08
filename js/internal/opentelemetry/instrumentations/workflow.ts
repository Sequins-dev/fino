/**
 * internal:opentelemetry/instrumentations/workflow — spans and metrics for
 * durable workflow runs, steps, waits, and signals.
 *
 * `fino:workflow` (and `fino:task` durable tasks, which run as workflows)
 * publishes these runtime topics; this instrumentation maps them:
 *
 * | Topic | Span | Metrics |
 * |---|---|---|
 * | `workflow.run` | `workflow <id>` (`workflow.id`, `workflow.run.id`, `workflow.run.mode`, `workflow.run.status`) | `fino.workflow.run.duration` |
 * | `workflow.step` | `workflow step <stepId>` (`workflow.step.id`, `workflow.step.index`, `workflow.step.activity`) | `fino.workflow.step.duration` |
 * | `workflow.wait.start` (event) | instant `workflow wait` (`workflow.wait.type`, `workflow.wait.id`) | `fino.workflow.waits` |
 * | `workflow.signal.deliver` (event) | instant `workflow signal <name>` | `fino.workflow.signals` |
 *
 * A run started with telemetry stores its span context in the persisted run
 * state; every later resume (often in another process, after a timer or a
 * signal) links its `workflow <id>` span back to that start, so one durable
 * run reads as a single causal story. Steps are children of the run span and
 * are active while the step body executes.
 *
 * ```ts no_run
 * import { WorkflowInstrumentation } from 'internal:opentelemetry/instrumentations/workflow';
 *
 * const handle = new WorkflowInstrumentation().enable(sdk);
 * handle.dispose();
 * ```
 *
 * @internal
 */
import type { Disposable, OtelSdkLike } from '../common.ts';
import { runtimeTopicName } from '../../diagnostics.ts';
import {
  definedAttributes,
  disposeAll,
  errorTypeAttributes,
  instrumentEvents,
  instrumentSpans,
  runtimeTopics,
} from './_topic-spans.ts';

interface WorkflowMessage {
  workflowId?: string;
  runId?: string;
  mode?: string;
  status?: string;
  stepId?: string;
  index?: number;
  activity?: boolean;
  type?: string;
  id?: string;
  name?: string;
  dueAt?: number;
  timeoutAt?: number;
  error?: unknown;
}

/**
 * Instrumentation for durable workflow runs, steps, waits, and signals. See
 * the module overview for the topic-to-telemetry mapping.
 *
 * ```ts no_run
 * import { WorkflowInstrumentation } from 'internal:opentelemetry/instrumentations/workflow';
 *
 * const handle = new WorkflowInstrumentation().enable(sdk);
 * handle.dispose();
 * ```
 *
 * @internal
 */
export class WorkflowInstrumentation {
  /**
   * Subscribe to the workflow topics and start producing telemetry on `sdk`.
   * The returned disposable removes every subscription.
   *
   * ```ts no_run
   * import { WorkflowInstrumentation } from 'internal:opentelemetry/instrumentations/workflow';
   *
   * const handle = new WorkflowInstrumentation().enable(sdk);
   * handle.dispose();
   * ```
   *
   * @internal
   */
  enable(sdk: OtelSdkLike): Disposable {
    const ids = (event: WorkflowMessage) =>
      definedAttributes({ 'workflow.id': event.workflowId, 'workflow.run.id': event.runId });
    return disposeAll([
      instrumentSpans<WorkflowMessage>(sdk, {
        scope: 'fino.workflow',
        topics: runtimeTopics('workflow', 'run'),
        name: (start) => `workflow ${start.workflowId}`,
        attributes: (start) => ({ ...ids(start), 'workflow.run.mode': start.mode }),
        endAttributes: (end) => definedAttributes({ 'workflow.run.status': end.status }),
        recordException: true,
        metrics: {
          duration: {
            name: 'fino.workflow.run.duration',
            description: 'Duration of one workflow run segment (start or resume)',
          },
          attributes: (start, end, failed) =>
            definedAttributes({
              'workflow.id': start.workflowId,
              'workflow.run.status': failed ? 'error' : end?.status,
              ...errorTypeAttributes(end, failed),
            }),
        },
      }),
      instrumentSpans<WorkflowMessage>(sdk, {
        scope: 'fino.workflow',
        topics: runtimeTopics('workflow', 'step'),
        name: (start) => `workflow step ${start.stepId}`,
        attributes: (start) =>
          definedAttributes({
            ...ids(start),
            'workflow.step.id': start.stepId,
            'workflow.step.index': start.index,
            'workflow.step.activity': start.activity,
          }),
        recordException: true,
        metrics: {
          duration: {
            name: 'fino.workflow.step.duration',
            description: 'Duration of executed (not replayed) workflow steps',
          },
          attributes: (start, end, failed) =>
            definedAttributes({
              'workflow.id': start.workflowId,
              'workflow.step.id': start.stepId,
              ...errorTypeAttributes(end, failed),
            }),
        },
      }),
      instrumentEvents<WorkflowMessage>(sdk, {
        scope: 'fino.workflow',
        topic: runtimeTopicName('workflow', 'wait', 'start'),
        span: {
          name: () => 'workflow wait',
          attributes: (event) =>
            definedAttributes({
              ...ids(event),
              'workflow.wait.type': event.type,
              'workflow.wait.id': event.id,
              'workflow.wait.due_at': event.dueAt,
              'workflow.wait.timeout_at': event.timeoutAt,
            }),
        },
        metrics: {
          count: {
            name: 'fino.workflow.waits',
            unit: '{wait}',
            description: 'Workflow waits entered',
          },
          attributes: (event) =>
            definedAttributes({
              'workflow.id': event.workflowId,
              'workflow.wait.type': event.type,
            }),
        },
      }),
      instrumentEvents<WorkflowMessage>(sdk, {
        scope: 'fino.workflow',
        topic: runtimeTopicName('workflow', 'signal', 'deliver'),
        span: {
          name: (event) => `workflow signal ${event.name}`,
          kind: 'producer',
          attributes: (event) =>
            definedAttributes({ ...ids(event), 'workflow.signal.name': event.name }),
        },
        metrics: {
          count: {
            name: 'fino.workflow.signals',
            unit: '{signal}',
            description: 'Signals delivered to workflow runs',
          },
          attributes: (event) =>
            definedAttributes({
              'workflow.id': event.workflowId,
              'workflow.signal.name': event.name,
            }),
        },
      }),
    ]);
  }
}
