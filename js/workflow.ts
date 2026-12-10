/**
 * fino:workflow — local-first durable workflows for ordinary TypeScript code.
 *
 * Workflows are async functions that can checkpoint named steps, call reusable
 * activities, wait for timers, and wait for external signals. Use this module
 * when an operation must survive process restarts or span request boundaries,
 * without adopting a distributed worker platform.
 *
 * ## Execution model
 *
 * Workflow code may run more than once. Put external side effects,
 * nondeterministic values, and expensive operations inside `ctx.step()` or
 * `ctx.call()` so their results are saved and reused on resume. Ordinary
 * TypeScript control flow (`if`, loops, `Promise.all`) remains the workflow
 * structure.
 *
 * State-bag writes and clears are saved with the next checkpoint, wait, or
 * final completion. Relative signal timeouts become absolute deadlines at the
 * first park and survive resumes. `Workflow.signal()` refuses a signal once
 * the wait's deadline has passed. A matching signal delivered before the
 * deadline is consumed even when the driver resumes after it; one received at
 * or after the deadline never is. A wait that times out is checkpointed as
 * timed out, so a replay throws the same timeout instead of waiting again.
 * Replay validates call position, id, and operation kind; legacy checkpoints
 * without a kind can validate only their id.
 *
 * Use one active driver per run. Stores exposing `atomic` protect checkpoint,
 * signal, and cancellation updates against concurrent handles; other stores
 * require external serialization of all run operations. This is not a lease or
 * fencing protocol for concurrent drivers.
 *
 * The first persisted terminal state wins over late work. Explicit resume may
 * retry an error; done and cancelled runs cannot be revived by a drive. Cancel
 * aborts the active context on that handle. Other handles observe cancellation
 * at persistence boundaries, without interrupting an active effect. Cancellation
 * is cooperative: it cannot undo effects or force user promises to settle.
 * A crash after an effect but before its checkpoint can repeat the effect;
 * use downstream idempotency keys or transactions when repetition matters.
 *
 * Agents participate through `runAgent()` from `fino:ai/agent-workflow`: an agent
 * suspension (tool approval or requested input) parks the workflow on a
 * signal wait, so agent and workflow waits are one durable model.
 *
 * ```ts no_run
 * import { sqliteStore } from 'fino:store';
 * import { activity, workflow } from 'fino:workflow';
 *
 * const createTicket = activity({
 *   id: 'create-ticket',
 *   async run(input: { title: string }) {
 *     return { id: `ticket:${input.title}` };
 *   },
 * });
 *
 * const routeTicket = workflow({
 *   id: 'route-ticket',
 *   async run(ctx, input: { title: string }) {
 *     const ticket = await ctx.call(createTicket, input);
 *     const approved = await ctx.waitForSignal<boolean>('approval');
 *     return { ticketId: ticket.id, approved };
 *   },
 * });
 *
 * const store = await sqliteStore({ path: './application.db' });
 * const run = await routeTicket.start({ title: 'refund request' }, { store });
 * await routeTicket.signal({ store, runId: run.runId, name: 'approval', payload: true });
 * ```
 */
export {
  Activity,
  NonRetryableWorkflowError,
  WorkflowError,
  activity,
  type ActivityDef,
  type WorkflowContext,
  type WorkflowDef,
  type WorkflowResult,
  type WorkflowResumeOptions,
  type WorkflowRetryOptions,
  type WorkflowRunFilter,
  type WorkflowSignal,
  type WorkflowSignalOptions,
  type WorkflowStartOptions,
  type WorkflowState,
  type WorkflowStateBag,
  type WorkflowStatus,
  type WorkflowStepState,
  type WorkflowWait,
} from 'internal:workflow/runtime';
export {
  Workflow,
  WorkflowRun,
  WorkflowStore,
  deleteWorkflowRun,
  listWorkflowRuns,
  loadWorkflowRun,
  saveWorkflowRun,
  watchRun,
  workflow,
} from 'internal:workflow/runner';
