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
import { abortScope, timeoutError, type AbortScope } from 'internal:abort';
import { resolveDeadlineMs } from 'internal:duration';
import { NonRetryableError, isRetryable, retry, type BackoffOptions } from 'fino:retry';
import { SerialExecutor } from 'internal:serial-executor';
import { updateStoreValue, type Store } from 'fino:store';
import { compile } from 'fino:validate';
import { topic } from 'fino:context/topic';
import type { TraceCarriers } from 'fino:context/topic';
import { runtimeTopic, runtimeTracingTopic, sanitizeTraceCarrier } from 'internal:diagnostics';
import { lazy } from 'fino:signals';
import type { ReadonlySignal } from 'fino:signals';
let idCounter = 0;
function newId(): string {
  return `wf_${++idCounter}_${Math.random().toString(36).slice(2)}`;
}
/**
 * Status persisted for a workflow run.
 *
 * `running` means the workflow can be driven immediately. `waiting` means it
 * paused on a timer or signal and records that wait in `WorkflowState.waitingOn`.
 * `done`, `error`, and `cancelled` are terminal states.
 */
export type WorkflowStatus = 'running' | 'waiting' | 'done' | 'error' | 'cancelled';
/**
 * Retry policy used by `activity()` and `ctx.step()`.
 *
 * Retries run through `fino:retry`, so failed attempts wait with exponential
 * backoff and full jitter before the next try, on the Realm timer (virtual
 * time under `fino:sim`). The wait is cancelled, and the workflow rejects
 * with the abort reason, when the run's `signal` aborts.
 *
 * Backoff waits are in-memory and are **not checkpointed**: only a completed
 * step is persisted. If the process crashes or the drive is abandoned during
 * a wait, the resumed run replays the step from attempt 1 with a fresh
 * budget. Waits also count against whatever bounds the drive — a durable
 * job's lease and timeout, or a caller's deadline — so keep
 * `maxAttempts` × `maxDelayMs` well inside them, or use a durable
 * `ctx.sleep()` between steps for long pauses.
 *
 * ## Fields
 *
 * - `maxAttempts` caps the total number of attempts. Missing or invalid values
 *   below `1` behave as `1`, so the default is no retries.
 * - `baseDelayMs`, `factor`, `maxDelayMs`, `jitter`, and `random` shape the
 *   backoff exactly as `fino:retry`'s `BackoffOptions` (defaults `100`, `2`,
 *   `30_000`, `'full'`, `Math.random`). Set `baseDelayMs: 0` to retry
 *   immediately.
 * - `retryOn(error, attempt)` can decline a retry for a specific error.
 *
 * A thrown `NonRetryableWorkflowError` (or any `fino:retry`
 * `NonRetryableError`) stops retrying immediately.
 *
 * ```ts no_run
 * import { activity } from 'fino:workflow';
 *
 * const charge = activity({
 *   id: 'charge',
 *   retry: { maxAttempts: 5, baseDelayMs: 500, maxDelayMs: 10_000 },
 *   run: async (input: { amount: number }) => submitCharge(input.amount),
 * });
 * ```
 */
export interface WorkflowRetryOptions extends BackoffOptions {
  /**
   * Maximum number of times to run the activity or step body before surfacing
   * the last error. Values below `1` are treated as `1`.
   *
   * A thrown `NonRetryableWorkflowError` stops retrying immediately.
   */
  readonly maxAttempts?: number;
  /** Return `false` to surface this error without further attempts. */
  readonly retryOn?: (error: unknown, attempt: number) => boolean;
}
/**
 * Durable wait recorded when a workflow pauses for time or an external signal.
 *
 * Timer waits record an absolute `dueAt` timestamp. Signal waits record the
 * signal `name` and optional absolute `timeoutAt` timestamp. `stepIndex` ties
 * either wait back to the checkpoint position that created it.
 */
export type WorkflowWait =
  | {
      /**
       * Timer waits resume when `Date.now()` reaches `dueAt`.
       */
      type: 'timer';
      /**
       * User-supplied checkpoint id passed to `ctx.sleep()`.
       */
      id: string;
      /**
       * Absolute Unix timestamp in milliseconds when the timer can complete.
       */
      dueAt: number;
      /**
       * Zero-based checkpoint position of the wait in the workflow body.
       */
      stepIndex: number;
    }
  | {
      /**
       * Signal waits resume after `Workflow.signal()` stores a matching signal.
       */
      type: 'signal';
      /**
       * Wait id. For signal waits this matches `name`.
       */
      id: string;
      /**
       * Signal name the run is currently waiting for.
       */
      name: string;
      /**
       * Zero-based checkpoint position of the wait in the workflow body.
       */
      stepIndex: number;
      /**
       * Optional absolute Unix timestamp in milliseconds after which resuming the
       * workflow throws a timeout error instead of waiting again.
       */
      timeoutAt?: number;
    };
/**
 * One completed checkpointed call.
 *
 * Each record stores the checkpoint `id`, the completed `status`, and the
 * optional stored `result` that replay returns instead of rerunning the
 * step.
 */
export interface WorkflowStepState {
  /**
   * Stable step id supplied to `ctx.step()`, the called activity id, the sleep
   * id, or the signal name.
   */
  readonly id: string;
  /**
   * Step completion marker. Only completed steps are persisted.
   */
  readonly status: 'done';
  /** Operation identity; legacy checkpoints without this field validate only the id. */
  readonly kind?: 'step' | 'sleep' | 'signal';
  /**
   * Store-compatible structured-cloneable result reused when workflow code replays.
   */
  readonly result?: unknown;
  /** Set on a signal wait that timed out; replay throws the timeout again. */
  readonly timedOut?: true;
}
/**
 * Persisted workflow run state.
 *
 * ## Fields
 *
 * - `runId` uniquely identifies the run.
 * - `workflowId` identifies the workflow definition that owns the run.
 * - `status` tracks lifecycle state.
 * - `cursor` is the first contiguous checkpoint index not yet complete.
 * - `input` is the original `start()` input when it is not `undefined`.
 * - `steps` stores completed checkpoints in call order.
 * - `state` stores the durable `ctx.state` bag.
 * - `signals` queues delivered signals until `ctx.waitForSignal()` consumes
 *   them.
 * - `createdAt` and `updatedAt` are Unix timestamps in milliseconds.
 * - `key` is an optional caller-supplied lookup or idempotency key.
 * - `waitingOn` describes the current timer or signal wait.
 * - `result` holds the final output for `done` runs.
 * - `error` holds serialized failure details for `error` runs.
 */
export interface WorkflowState {
  /**
   * Unique id for this workflow run.
   */
  runId: string;
  /**
   * `Workflow.id` for the definition that owns the run.
   */
  workflowId: string;
  /**
   * Current lifecycle state. `waiting` runs have `waitingOn`; `done` runs have
   * `result`; `error` runs have `error`.
   */
  status: WorkflowStatus;
  /**
   * First checkpoint index that has not completed contiguously.
   */
  cursor: number;
  /**
   * Original input passed to `Workflow.start()`. Absent when the input was
   * `undefined`.
   */
  input?: unknown;
  /**
   * Completed checkpoint records in call order. Sparse positions can appear
   * while parallel steps finish out of order.
   */
  steps: WorkflowStepState[];
  /**
   * Durable key/value bag behind `ctx.state`.
   */
  state: Record<string, unknown>;
  /**
   * Queued external signals that have been delivered but not yet consumed by a
   * matching `ctx.waitForSignal()` call.
   */
  signals: WorkflowSignal[];
  /**
   * Unix timestamp in milliseconds when the run was first saved.
   */
  createdAt: number;
  /**
   * Unix timestamp in milliseconds for the last saved update.
   */
  updatedAt: number;
  /**
   * Optional caller-supplied idempotency or lookup key.
   */
  key?: string;
  /**
   * Trace context of the operation that started the run, recorded only when a
   * telemetry subscriber was listening. Later resumes link their spans to it,
   * so a run that spans many processes stays one causal story.
   */
  traceContext?: Record<string, string>;
  /**
   * Current timer or signal wait when `status` is `waiting`.
   */
  waitingOn?: WorkflowWait;
  /**
   * Final validated output when `status` is `done`.
   */
  result?: unknown;
  /**
   * Serialized failure details when `status` is `error`.
   */
  error?: {
    /**
     * Error message from the thrown value.
     */
    message: string;
    /**
     * Stack trace when the thrown value provided one.
     */
    stack?: string;
    /**
     * Error name, when the thrown value had one other than `Error`.
     */
    name?: string;
    /**
     * `false` when the thrown value carried `fino:retry`'s non-retryable
     * marker. Recorded so a durable job runner in another Realm can stop
     * retrying without the original error object.
     */
    retryable?: false;
  };
}
/**
 * Signal delivered to a waiting workflow.
 *
 * `name` is matched against `ctx.waitForSignal(name)`, `payload` is returned
 * from that wait, and `receivedAt` records when `Workflow.signal()` stored it.
 */
export interface WorkflowSignal {
  /**
   * Signal name matched against `ctx.waitForSignal(name)`.
   */
  name: string;
  /**
   * Payload returned from `ctx.waitForSignal()`.
   */
  payload?: unknown;
  /**
   * Unix timestamp in milliseconds when `Workflow.signal()` stored the signal.
   */
  receivedAt: number;
}
/** Message shared by the `workflow.run` operation phases. */
interface WorkflowRunMessage extends TraceCarriers {
  workflowId: string;
  runId: string;
  mode: 'start' | 'resume';
  status?: string;
}
/** Message shared by the `workflow.step` operation phases. */
interface WorkflowStepMessage extends TraceCarriers {
  workflowId: string;
  runId: string;
  stepId: string;
  index: number;
  activity?: boolean;
}
/** Message published on the `workflow.wait` and `workflow.signal` events. */
interface WorkflowEventMessage {
  workflowId: string;
  runId: string;
  type?: string;
  id?: string;
  name?: string;
  dueAt?: number;
  timeoutAt?: number;
}
const runOp = runtimeTracingTopic<WorkflowRunMessage>('workflow', 'run');
const stepOp = runtimeTracingTopic<WorkflowStepMessage>('workflow', 'step');
const waitTopic = runtimeTopic<WorkflowEventMessage>('workflow', 'wait', 'start');
const signalTopic = runtimeTopic<WorkflowEventMessage>('workflow', 'signal', 'deliver');
function workflowRunTopic(runId: string) {
  return topic<{ runId: string; version: number; deleted?: boolean }>(`fino:workflow:run:${runId}`);
}
function terminal(state: WorkflowState): boolean {
  return state.status === 'cancelled' || state.status === 'done' || state.status === 'error';
}

/**
 * Filter accepted by `WorkflowStore.list()` and `listWorkflowRuns()`.
 */
export interface WorkflowRunFilter {
  /** Return only runs belonging to this workflow definition id. */
  workflowId?: string;
  /** Return only runs currently in this lifecycle state. */
  status?: WorkflowStatus;
}

/**
 * Typed snapshot persistence view over a generic `fino:store` `Store` for
 * workflow runs.
 *
 * Wraps `store.namespace('fino:workflow:v1')`, clones values at the boundary
 * so callers cannot alias in-memory store entries, uses optimistic CAS via
 * `updateStoreValue()` when the backing store exposes `atomic` (falling back
 * to a plain read/write otherwise), and notifies local `watch()` subscribers
 * whenever a run is saved, updated, or deleted.
 *
 * ```ts no_run
 * import { memoryStore } from 'fino:store';
 * import { WorkflowStore } from 'fino:workflow';
 *
 * const runs = new WorkflowStore(memoryStore());
 * const active = await runs.list({ status: 'waiting' });
 * const signal = runs.watch('order-42');
 * console.log(active.length, signal.get());
 * ```
 */
export class WorkflowStore {
  #store: Store;

  /** Create a workflow run store scoped to `store.namespace('fino:workflow:v1')`. */
  constructor(store: Store) {
    this.#store = store.namespace('fino:workflow:v1');
  }

  /** Load one detached workflow snapshot, or `null` when absent. */
  async load(runId: string): Promise<WorkflowState | null> {
    const state = await this.#store.get<WorkflowState>(runId);
    return state ? structuredClone(state) : null;
  }

  /** Save one detached workflow snapshot and notify local watchers. */
  async save(state: WorkflowState): Promise<void> {
    await this.#store.set(state.runId, structuredClone(state));
    workflowRunTopic(state.runId).publish({ runId: state.runId, version: state.updatedAt });
  }

  /**
   * Read-modify-write one workflow run snapshot and notify local watchers.
   *
   * Re-evaluates `updater` on optimistic version conflicts when the backing
   * store exposes `atomic` so concurrent signals and cancellations survive;
   * falls back to a single read/write on non-atomic stores.
   */
  async update(
    runId: string,
    updater: (latest: WorkflowState | null) => WorkflowState,
  ): Promise<WorkflowState> {
    const next = await updateStoreValue<WorkflowState>(
      this.#store,
      runId,
      (latest) => structuredClone(updater(latest ? structuredClone(latest) : null)),
      { allowNonAtomic: true },
    );
    workflowRunTopic(runId).publish({ runId, version: next.updatedAt });
    return structuredClone(next);
  }

  /** List detached workflow snapshots, newest first. */
  async list(filter: WorkflowRunFilter = {}): Promise<WorkflowState[]> {
    return (await this.#store.list<WorkflowState>())
      .map((entry) => structuredClone(entry.value))
      .filter((state) => filter.workflowId === undefined || state.workflowId === filter.workflowId)
      .filter((state) => filter.status === undefined || state.status === filter.status)
      .sort((a, b) => b.updatedAt - a.updatedAt || a.runId.localeCompare(b.runId));
  }

  /** Delete one workflow snapshot and notify local watchers. */
  async delete(runId: string): Promise<void> {
    await this.#store.delete(runId);
    workflowRunTopic(runId).publish({ runId, version: Date.now(), deleted: true });
  }

  /**
   * Watch one workflow run in this store.
   *
   * The returned signal starts as `null`, loads the current state
   * asynchronously, and refreshes whenever this runtime saves, updates, or
   * deletes the same run id.
   */
  watch(runId: string): ReadonlySignal<WorkflowState | null> {
    return lazy<WorkflowState | null>(null, (set) => {
      let active = true;
      const refresh = () => {
        void this.load(runId).then((next) => {
          if (active) set(next);
        });
      };
      refresh();
      const handle = workflowRunTopic(runId).subscribe(refresh);
      return () => {
        active = false;
        handle.dispose();
      };
    });
  }
}

/** Load one detached workflow snapshot from a generic store. */
export function loadWorkflowRun(store: Store, runId: string): Promise<WorkflowState | null> {
  return new WorkflowStore(store).load(runId);
}

/** Save one detached workflow snapshot to a generic store. */
export function saveWorkflowRun(store: Store, state: WorkflowState): Promise<void> {
  return new WorkflowStore(store).save(state);
}

/** List workflow snapshots from a generic store, newest first. */
export function listWorkflowRuns(
  store: Store,
  filter: WorkflowRunFilter = {},
): Promise<WorkflowState[]> {
  return new WorkflowStore(store).list(filter);
}

/** Delete one workflow snapshot and notify local watchers. */
export function deleteWorkflowRun(store: Store, runId: string): Promise<void> {
  return new WorkflowStore(store).delete(runId);
}

/**
 * Watch one workflow run in a store.
 *
 * The returned signal starts as `null`, loads the current state asynchronously,
 * and refreshes whenever this runtime saves the same run id.
 */
export function watchRun(store: Store, runId: string): ReadonlySignal<WorkflowState | null> {
  return new WorkflowStore(store).watch(runId);
}
/**
 * Error that prevents retries for a failed activity or step.
 *
 * A subclass of `fino:retry`'s `NonRetryableError`, so the same marker
 * also stops `retry()` loops and dead-letters a `fino:jobs` job. The
 * `NonRetryableWorkflowError` name is preserved because durable runs report
 * failures across Realm boundaries by name and message.
 *
 * ```ts no_run
 * import { NonRetryableWorkflowError } from 'fino:workflow';
 *
 * throw new NonRetryableWorkflowError('order already refunded');
 * ```
 */
export class NonRetryableWorkflowError extends NonRetryableError {
  /** Construct the error with a reason and optional `cause`. */
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'NonRetryableWorkflowError';
  }
}
/**
 * Error used when workflow execution fails.
 */
export class WorkflowError extends Error {
  /**
   * Durable state associated with the failed workflow.
   */
  readonly state: WorkflowState;
  constructor(message: string, state: WorkflowState) {
    super(message);
    this.name = 'WorkflowError';
    this.state = state;
  }
}
/**
 * Activity definition passed to `activity()`.
 *
 * ## Fields
 *
 * - `id` is the stable checkpoint id used by `ctx.call()`.
 * - `inputSchema` and `outputSchema` optionally validate activity boundaries.
 * - `retry` supplies the default retry policy.
 * - `run` performs the side effect or expensive work that should not repeat on
 *   workflow replay.
 */
export interface ActivityDef<In, Out> {
  /**
   * Stable activity id used as the checkpoint id for `ctx.call()`.
   */
  readonly id: string;
  /**
   * Optional validation schema for activity inputs.
   */
  readonly inputSchema?: unknown;
  /**
   * Optional validation schema for activity outputs.
   */
  readonly outputSchema?: unknown;
  /**
   * Default retry policy for calls to this activity.
   */
  readonly retry?: WorkflowRetryOptions;
  /**
   * Activity body. Put external side effects here so workflow replay reuses the
   * persisted result instead of repeating the effect.
   */
  run(input: In, ctx: WorkflowContext): Promise<Out> | Out;
}
/**
 * Reusable effectful operation called from a workflow.
 */
export class Activity<In = unknown, Out = unknown> {
  /**
   * Stable activity id used as the checkpoint id for `ctx.call()`.
   */
  readonly id: string;
  /**
   * Optional validation schema checked before `run()` is called.
   */
  readonly inputSchema?: unknown;
  /**
   * Optional validation schema checked after `run()` resolves.
   */
  readonly outputSchema?: unknown;
  /**
   * Default retry policy used when `ctx.call()` does not provide one.
   */
  readonly retry?: WorkflowRetryOptions;
  /**
   * Activity body supplied to `activity()`.
   */
  readonly run: (input: In, ctx: WorkflowContext) => Promise<Out> | Out;
  constructor(def: ActivityDef<In, Out>) {
    this.id = def.id;
    this.inputSchema = def.inputSchema;
    this.outputSchema = def.outputSchema;
    this.retry = def.retry;
    this.run = def.run;
  }
}
/**
 * Create a reusable workflow activity.
 */
export function activity<In = unknown, Out = unknown>(
  def: ActivityDef<In, Out>,
): Activity<In, Out> {
  return new Activity(def);
}
/**
 * Mutable durable state helper exposed on `WorkflowContext`.
 *
 * `get()`, `set()`, and `clear()` update the run's persisted `state` object.
 * `entries()` returns a shallow copy so callers can inspect the bag without
 * mutating it directly.
 */
export interface WorkflowStateBag {
  /**
   * Read a durable value by key, returning `undefined` when the key is absent.
   */
  get<T = unknown>(key: string): T | undefined;
  /**
   * Set or replace a durable value by key.
   */
  set(key: string, value: unknown): void;
  /**
   * Remove a durable value by key.
   */
  clear(key: string): void;
  /**
   * Return a shallow copy of all durable state entries.
   */
  entries(): Record<string, unknown>;
}
/**
 * Context passed to a workflow body and activity.
 *
 * ## Properties
 *
 * - `runId` and `workflowId` identify the current execution.
 * - `signal` is the optional abort signal passed to `start()` or `resume()`.
 * - `state` is the run-scoped durable key/value bag.
 *
 * ## Checkpoints
 *
 * `step()` and `call()` persist results and reuse them on replay. `sleep()` and
 * `waitForSignal()` persist waits and return a `waiting` run result until the
 * wait can complete.
 */
export interface WorkflowContext {
  /**
   * Id of the run currently being executed.
   */
  readonly runId: string;
  /**
   * Id of the workflow definition currently being executed.
   */
  readonly workflowId: string;
  /**
   * Optional abort signal passed through start or resume options.
   */
  readonly signal?: AbortSignal;
  /**
   * Durable key/value state scoped to this run.
   */
  readonly state: WorkflowStateBag;
  /**
   * Execute a named checkpoint. On replay, a completed checkpoint with the same
   * id returns its persisted result without calling `fn`.
   */
  step<T>(
    id: string,
    fn: () => Promise<T> | T,
    opts?: {
      /**
       * Retry policy for this step execution.
       */
      retry?: WorkflowRetryOptions;
    },
  ): Promise<T>;
  /**
   * Call a reusable activity as a checkpointed operation.
   */
  call<In, Out>(
    activity: Activity<In, Out>,
    input: In,
    opts?: {
      /**
       * Retry policy for this call. Overrides the activity default.
       */
      retry?: WorkflowRetryOptions;
    },
  ): Promise<Out>;
  /**
   * Pause until a relative duration, duration string, or absolute date is due.
   *
   * Numeric durations are milliseconds. String durations accept `ms`, `s`, `m`,
   * `h`, and `d` units.
   */
  sleep(id: string, duration: number | string | Date): Promise<void>;
  /**
   * Pause until a matching external signal is delivered.
   *
   * The resolved value is the signal payload. When `timeout` is provided and is
   * already expired during resume, the workflow throws a timeout error.
   */
  waitForSignal<T = unknown>(
    name: string,
    opts?: {
      /**
       * Relative duration, duration string, or absolute date after which the wait
       * times out.
       */
      timeout?: number | string | Date;
    },
  ): Promise<T>;
}
/**
 * Workflow definition passed to `workflow()`.
 *
 * ## Fields
 *
 * - `id` is the stable workflow definition id persisted with every run.
 * - `inputSchema` and `outputSchema` optionally validate run boundaries.
 * - `run` contains the workflow body. Use `ctx.step()` and `ctx.call()` around
 *   nondeterministic work so resume can replay deterministically.
 */
export interface WorkflowDef<In, Out> {
  /**
   * Stable workflow definition id recorded in each run.
   */
  readonly id: string;
  /**
   * Optional validation schema checked before the run is first saved.
   */
  readonly inputSchema?: unknown;
  /**
   * Optional validation schema checked before a run completes as `done`.
   */
  readonly outputSchema?: unknown;
  /**
   * Workflow body. Keep nondeterministic work inside `ctx.step()` or
   * `ctx.call()` so replay can reuse durable checkpoints.
   */
  run(ctx: WorkflowContext, input: In): Promise<Out> | Out;
}
/**
 * Options for starting a workflow run.
 *
 * `store` is required. `runId` and `key` let callers supply identifiers,
 * `signal` is exposed on `ctx.signal`, and `onCheckpoint` runs after each
 * checkpoint snapshot is persisted.
 */
export interface WorkflowStartOptions {
  /**
   * Durable store that owns the run state.
   */
  readonly store: Store;
  /**
   * Optional caller-supplied run id. When omitted, Fino generates one.
   */
  readonly runId?: string;
  /**
   * Optional idempotency or lookup key persisted on `WorkflowState.key`.
   */
  readonly key?: string;
  /**
   * Abort signal observed by workflow code through `ctx.signal`.
   */
  readonly signal?: AbortSignal;
  /**
   * Called after each checkpoint is persisted.
   */
  readonly onCheckpoint?: (state: WorkflowState) => void;
}
/**
 * Options for resuming a workflow run.
 *
 * `store` and `runId` select the persisted run. `signal` is exposed on
 * `ctx.signal`, and `onCheckpoint` runs after each new checkpoint snapshot is
 * persisted.
 */
export interface WorkflowResumeOptions {
  /**
   * Durable store that owns the run state.
   */
  readonly store: Store;
  /**
   * Existing run id to load and resume.
   */
  readonly runId: string;
  /**
   * Abort signal observed by workflow code through `ctx.signal`.
   */
  readonly signal?: AbortSignal;
  /**
   * Called after each checkpoint is persisted.
   */
  readonly onCheckpoint?: (state: WorkflowState) => void;
}
/**
 * Signal delivery options.
 *
 * `store` and `runId` select a waiting run. `name` must match the run's current
 * signal wait, and `payload` becomes the value returned by
 * `ctx.waitForSignal()`.
 */
export interface WorkflowSignalOptions {
  /**
   * Durable store that owns the target run state.
   */
  readonly store: Store;
  /**
   * Existing waiting run id.
   */
  readonly runId: string;
  /**
   * Signal name that must match the run's current `waitingOn.name`.
   */
  readonly name: string;
  /**
   * Optional payload returned by `ctx.waitForSignal()`.
   */
  readonly payload?: unknown;
}
/**
 * Result returned from start and resume.
 *
 * `runId`, `status`, and `state` are always present. `waitingOn` is present for
 * waits, and `result` is populated when the workflow reaches `done`.
 */
export interface WorkflowResult<Out = unknown> {
  /**
   * Run id that was started or resumed.
   */
  runId: string;
  /**
   * Lifecycle state after driving the workflow.
   */
  status: WorkflowStatus;
  /**
   * Full durable state snapshot after driving the workflow.
   */
  state: WorkflowState;
  /**
   * Current wait details when `status` is `waiting`.
   */
  waitingOn?: WorkflowWait;
  /**
   * Final workflow output when `status` is `done`.
   */
  result?: Out;
}
class WaitSignal extends Error {
  constructor() {
    super('Workflow is waiting');
    this.name = 'WaitSignal';
  }
}
/**
 * Durable workflow definition.
 */
export class Workflow<In = unknown, Out = unknown> {
  /**
   * Stable workflow definition id recorded in every run.
   */
  readonly id: string;
  /**
   * Optional schema used to validate `start()` input before the run is saved.
   */
  readonly inputSchema?: unknown;
  /**
   * Optional schema used to validate the final workflow result.
   */
  readonly outputSchema?: unknown;
  #run: (ctx: WorkflowContext, input: In) => Promise<Out> | Out;
  /**
   * Create a workflow definition from `WorkflowDef`.
   */
  constructor(def: WorkflowDef<In, Out>) {
    this.id = def.id;
    this.inputSchema = def.inputSchema;
    this.outputSchema = def.outputSchema;
    this.#run = def.run;
  }
  /**
   * Start a new durable run and drive it until it completes, fails, or waits.
   */
  start(input: In, opts: WorkflowStartOptions): Promise<WorkflowResult<Out>> {
    return new WorkflowRun(this, opts).start(input);
  }
  /**
   * Resume a persisted run from its last checkpoint.
   */
  resume(opts: WorkflowResumeOptions): Promise<WorkflowResult<Out>> {
    return new WorkflowRun(this, opts).resume();
  }
  /**
   * Deliver an external signal to a run waiting in `ctx.waitForSignal()`.
   */
  async signal(opts: WorkflowSignalOptions): Promise<void> {
    await new WorkflowStore(opts.store).update(opts.runId, (state) => {
      if (!state) throw new Error(`Workflow run ${opts.runId} not found`);
      if (state.status !== 'waiting' || state.waitingOn?.type !== 'signal') {
        throw new Error(`Workflow run ${opts.runId} is not waiting for a signal`);
      }
      if (state.waitingOn.name !== opts.name) {
        throw new Error(
          `Workflow run ${opts.runId} is waiting for signal "${state.waitingOn.name}"`,
        );
      }
      const timeoutAt = state.waitingOn.timeoutAt;
      if (timeoutAt !== undefined && Date.now() >= timeoutAt) {
        throw timeoutError(`Workflow run ${opts.runId} signal "${opts.name}" timed out`);
      }
      const next: WorkflowState = {
        ...state,
        status: 'running',
        signals: [
          ...state.signals,
          {
            name: opts.name,
            ...(opts.payload !== undefined ? { payload: opts.payload } : {}),
            receivedAt: Date.now(),
          },
        ],
      };
      delete next.waitingOn;
      return next;
    });
    if (signalTopic.hasSubscribers) {
      signalTopic.publish({ workflowId: this.id, runId: opts.runId, name: opts.name });
    }
  }
  /**
   * Drive the user-supplied workflow body.
   *
   * @internal
   */
  async _execute(ctx: WorkflowContext, input: In): Promise<Out> {
    return this.#run(ctx, input);
  }
}
/**
 * Create a durable workflow.
 */
export function workflow<In = unknown, Out = unknown>(
  def: WorkflowDef<In, Out>,
): Workflow<In, Out> {
  return new Workflow(def);
}
/**
 * Stateful workflow run handle.
 */
export class WorkflowRun<In = unknown, Out = unknown> {
  #workflow: Workflow<In, Out>;
  #store: WorkflowStore;
  #runId?: string;
  #key?: string;
  #signal?: AbortSignal;
  #scope: AbortScope | undefined;
  #onCheckpoint?: (state: WorkflowState) => void;
  #state?: WorkflowState;
  /**
   * Create a handle for starting or resuming one workflow run.
   */
  constructor(workflow: Workflow<In, Out>, opts: WorkflowStartOptions | WorkflowResumeOptions) {
    this.#workflow = workflow;
    this.#store = new WorkflowStore(opts.store);
    this.#runId = 'runId' in opts ? opts.runId : undefined;
    this.#key = 'key' in opts ? opts.key : undefined;
    this.#signal = opts.signal;
    this.#onCheckpoint = opts.onCheckpoint;
  }
  /**
   * Last loaded state for this handle, if it has started or resumed a run.
   */
  get state(): WorkflowState | undefined {
    return this.#state ? structuredClone(this.#state) : undefined;
  }
  /**
   * Start this run with `input`.
   */
  async start(input: In): Promise<WorkflowResult<Out>> {
    validateValue(this.#workflow.inputSchema, input, 'Workflow input validation failed');
    const now = Date.now();
    const state: WorkflowState = {
      runId: this.#runId ?? newId(),
      workflowId: this.#workflow.id,
      status: 'running',
      cursor: 0,
      ...(input !== undefined ? { input } : {}),
      steps: [],
      state: {},
      signals: [],
      createdAt: now,
      updatedAt: now,
      ...(this.#key !== undefined ? { key: this.#key } : {}),
    };
    this.#state = state;
    if (!runOp.hasSubscribers) {
      await this.#save(state);
      return this.#drive(state);
    }
    const message: WorkflowRunMessage = {
      workflowId: state.workflowId,
      runId: state.runId,
      mode: 'start',
      carrier: {},
    };
    return runOp.trace(message, async () => {
      const carrier = message.carrier;
      if (carrier && Object.keys(carrier).length > 0) state.traceContext = carrier;
      await this.#save(state);
      return this.#finishRun(message, await this.#drive(state));
    });
  }
  /** Record a traced run's outcome on its message. @internal */
  #finishRun(message: WorkflowRunMessage, result: WorkflowResult<Out>): WorkflowResult<Out> {
    message.status = result.status;
    return result;
  }
  /**
   * Resume this run from durable state.
   */
  async resume(): Promise<WorkflowResult<Out>> {
    if (!this.#runId) throw new Error('Workflow run id is required');
    const loaded = await this.#store.load(this.#runId);
    if (!loaded) throw new Error(`Workflow run ${this.#runId} not found`);
    if (loaded.status === 'cancelled') throw new Error(`Workflow run ${this.#runId} is cancelled`);
    if (loaded.status === 'done') {
      this.#state = loaded;
      return toResult<Out>(loaded);
    }
    this.#state = await this.#store.update(loaded.runId, (latest) => {
      const current = latest ?? loaded;
      if (current.status === 'cancelled' || current.status === 'done') return current;
      return { ...current, status: 'running' };
    });
    const resumed = this.#state;
    if (!runOp.hasSubscribers) return this.#drive(resumed);
    const message: WorkflowRunMessage = {
      workflowId: resumed.workflowId,
      runId: resumed.runId,
      mode: 'resume',
      // Run state comes back from a store, so only a validated context links.
      ...(sanitizeTraceCarrier(resumed.traceContext)
        ? { links: [sanitizeTraceCarrier(resumed.traceContext)!] }
        : {}),
    };
    return runOp.trace(message, async () => this.#finishRun(message, await this.#drive(resumed)));
  }
  /**
   * Mark an active run as cancelled and clear its pending wait.
   * Already terminal runs retain their status. The active context owned by this
   * handle is aborted cooperatively; effects must honor its signal themselves.
   */
  async cancel(): Promise<void> {
    const runId = this.#state?.runId ?? this.#runId;
    if (!runId) return;
    const loaded = await this.#store.load(runId);
    if (!loaded) return;
    this.#state = await this.#store.update(runId, (latest) => {
      const state = latest ?? loaded;
      if (terminal(state)) return state;
      const next = { ...state, status: 'cancelled' as const };
      delete next.waitingOn;
      return next;
    });
    if (this.#state.status === 'cancelled') this.#scope?.abort();
  }

  async #drive(initial: WorkflowState): Promise<WorkflowResult<Out>> {
    let state = initial;
    if (state.workflowId !== this.#workflow.id) {
      throw new Error(`Workflow run ${state.runId} belongs to workflow "${state.workflowId}"`);
    }
    const scope = abortScope(this.#signal ? { signal: this.#signal } : {});
    this.#scope = scope;
    const runtime = new WorkflowRuntime(
      this.#workflow,
      this.#store,
      state,
      scope.signal,
      async (next, consumed) => {
        state = next;
        this.#state = next;
        await this.#save(next, consumed);
        this.#onCheckpoint?.(this.#state!);
        return this.#state!;
      },
    );
    try {
      const output = await this.#workflow._execute(runtime.context, state.input as In);
      validateValue(this.#workflow.outputSchema, output, 'Workflow output validation failed');
      state = {
        ...runtime.state,
        status: 'done',
        ...(output !== undefined ? { result: output } : {}),
      };
      if (output === undefined) delete state.result;
      delete state.waitingOn;
      delete state.error;
      this.#state = state;
      await this.#save(state);
      return toResult<Out>(this.#state!);
    } catch (err) {
      const e = err as Error;
      if (e.name === 'WaitSignal') {
        state = runtime.state;
        this.#state = state;
        await this.#save(state);
        return toResult<Out>(state);
      }
      if (e.name === 'AbortError') {
        state = {
          ...runtime.state,
          status: 'cancelled',
        };
        delete state.waitingOn;
        this.#state = state;
        await this.#save(state);
        throw err;
      }
      state = {
        ...runtime.state,
        status: 'error',
        error: workflowErrorRecord(err),
      };
      delete state.waitingOn;
      this.#state = state;
      await this.#save(state);
      throw err;
    } finally {
      scope.dispose();
      this.#scope = undefined;
    }
  }
  async #save(state: WorkflowState, consumed: WorkflowSignal[] = []): Promise<void> {
    this.#state = await this.#store.update(state.runId, (latest) => {
      if (latest && terminal(latest)) return latest;
      const steps = latest?.steps.slice() ?? [];
      state.steps.forEach((step, index) => {
        if (step) steps[index] = step;
      });
      let cursor = 0;
      while (steps[cursor]?.status === 'done') cursor++;
      return {
        ...state,
        steps,
        cursor,
        signals: (latest?.signals ?? state.signals).filter(
          (signal) =>
            !consumed.some(
              (item) => item.name === signal.name && item.receivedAt === signal.receivedAt,
            ),
        ),
        updatedAt: Date.now(),
      };
    });
  }
}
class WorkflowRuntime<In, Out> {
  readonly context: WorkflowContext;
  #workflow: Workflow<In, Out>;
  #store: WorkflowStore;
  #callIndex = 0;
  #bag: Record<string, unknown>;
  #state: WorkflowState;
  #signal?: AbortSignal;
  #checkpoint: (state: WorkflowState, consumed?: WorkflowSignal[]) => Promise<WorkflowState>;
  #consumedSignals: WorkflowSignal[] = [];
  #completionQueue = new SerialExecutor();
  constructor(
    workflow: Workflow<In, Out>,
    store: WorkflowStore,
    state: WorkflowState,
    signal: AbortSignal | undefined,
    checkpoint: (state: WorkflowState, consumed?: WorkflowSignal[]) => Promise<WorkflowState>,
  ) {
    this.#workflow = workflow;
    this.#store = store;
    this.#state = state;
    this.#bag = { ...state.state };
    this.#signal = signal;
    this.#checkpoint = checkpoint;
    this.context = {
      runId: state.runId,
      workflowId: workflow.id,
      signal,
      state: this.#stateBag(),
      step: (id, fn, opts) => this.#step(id, fn, opts?.retry),
      call: (a, input, opts) => this.#call(a, input, opts?.retry),
      sleep: (id, duration) => this.#sleep(id, duration),
      waitForSignal: (name, opts) => this.#waitForSignal(name, opts),
    };
  }
  get state(): WorkflowState {
    return { ...this.#state, state: { ...this.#bag } };
  }
  #stateBag(): WorkflowStateBag {
    return {
      get: (key) => this.#bag[key] as never,
      set: (key, value) => {
        this.#bag[key] = value;
      },
      clear: (key) => {
        delete this.#bag[key];
      },
      entries: () => ({ ...this.#bag }),
    };
  }
  #replay(
    index: number,
    id: string,
    kind: 'step' | 'sleep' | 'signal',
  ): WorkflowStepState | undefined {
    const completed = this.#state.steps[index];
    const wait = this.#state.waitingOn;
    if (
      completed &&
      (completed.id !== id || (completed.kind !== undefined && completed.kind !== kind))
    )
      throw new Error(`Workflow step mismatch at index ${index}`);
    if (
      !completed &&
      wait?.stepIndex === index &&
      (wait.id !== id || (wait.type === 'timer' ? 'sleep' : 'signal') !== kind)
    )
      throw new Error(`Workflow wait mismatch at index ${index}`);
    return completed;
  }
  async #step<T>(
    id: string,
    fn: () => Promise<T> | T,
    retry?: WorkflowRetryOptions,
    activity = false,
  ): Promise<T> {
    const index = this.#callIndex++;
    const completed = this.#replay(index, id, 'step');
    if (completed) return completed.result as T;
    this.#signal?.throwIfAborted();
    const execute = () => runWithRetry(fn, retry, this.#signal);
    const result = stepOp.hasSubscribers
      ? await stepOp.trace(
          {
            workflowId: this.#workflow.id,
            runId: this.#state.runId,
            stepId: id,
            index,
            ...(activity ? { activity: true } : {}),
          },
          execute,
        )
      : await execute();
    await this.#complete(index, id, result);
    return result;
  }
  async #call<In2, Out2>(
    activity: Activity<In2, Out2>,
    input: In2,
    retry?: WorkflowRetryOptions,
  ): Promise<Out2> {
    validateValue(activity.inputSchema, input, `Activity "${activity.id}" input validation failed`);
    return this.#step(
      activity.id,
      async () => {
        const output = await activity.run(input, this.context);
        validateValue(
          activity.outputSchema,
          output,
          `Activity "${activity.id}" output validation failed`,
        );
        return output;
      },
      retry ?? activity.retry,
      true,
    );
  }
  async #sleep(id: string, duration: number | string | Date): Promise<void> {
    const index = this.#callIndex++;
    if (this.#replay(index, id, 'sleep')) return;
    const existing = this.#state.waitingOn;
    const dueAt =
      existing?.type === 'timer' && existing.stepIndex === index
        ? existing.dueAt
        : resolveDeadlineMs(duration);
    if (Date.now() < dueAt) {
      this.#state = {
        ...this.#state,
        status: 'waiting',
        waitingOn: {
          type: 'timer',
          id,
          dueAt,
          stepIndex: index,
        },
      };
      this.#publishWait({ type: 'timer', id, dueAt });
      this.#state = await this.#checkpoint(this.state, this.#consumedSignals);
      throw new WaitSignal();
    }
    await this.#complete(index, id, undefined, 'sleep');
  }
  async #waitForSignal<T>(
    name: string,
    opts?: {
      timeout?: number | string | Date;
    },
  ): Promise<T> {
    const index = this.#callIndex++;
    const completed = this.#replay(index, name, 'signal');
    if (completed?.timedOut) throw timeoutError(`Workflow signal "${name}" timed out`);
    if (completed) return completed.result as T;
    const existing = this.#state.waitingOn;
    const timeoutAt =
      existing?.type === 'signal' && existing.stepIndex === index
        ? existing.timeoutAt
        : opts?.timeout !== undefined
          ? resolveDeadlineMs(opts.timeout)
          : undefined;
    const signalIndex = this.#state.signals.findIndex(
      (signal) =>
        signal.name === name && (timeoutAt === undefined || signal.receivedAt < timeoutAt),
    );
    if (signalIndex >= 0) {
      const signal = this.#state.signals[signalIndex]!;
      this.#consumedSignals.push(signal);
      const signals = this.#state.signals.slice();
      signals.splice(signalIndex, 1);
      this.#state = {
        ...this.#state,
        signals,
      };
      await this.#complete(index, name, signal.payload, 'signal');
      return signal.payload as T;
    }
    if (timeoutAt !== undefined && Date.now() >= timeoutAt) {
      // Checkpointed so the wait no longer appears pending and a replay of
      // this position throws the same timeout rather than waiting again.
      await this.#complete(index, name, undefined, 'signal', true);
      throw timeoutError(`Workflow signal "${name}" timed out`);
    }
    this.#state = {
      ...this.#state,
      status: 'waiting',
      waitingOn: {
        type: 'signal',
        id: name,
        name,
        stepIndex: index,
        ...(timeoutAt !== undefined ? { timeoutAt } : {}),
      },
    };
    this.#publishWait({
      type: 'signal',
      id: name,
      name,
      ...(timeoutAt !== undefined ? { timeoutAt } : {}),
    });
    this.#state = await this.#checkpoint(this.state, this.#consumedSignals);
    throw new WaitSignal();
  }
  /** Announce that the run is parking on a timer or signal. @internal */
  #publishWait(wait: Omit<WorkflowEventMessage, 'workflowId' | 'runId'>): void {
    if (!waitTopic.hasSubscribers) return;
    waitTopic.publish({ workflowId: this.#workflow.id, runId: this.#state.runId, ...wait });
  }
  async #complete(
    index: number,
    id: string,
    result: unknown,
    kind: 'step' | 'sleep' | 'signal' = 'step',
    timedOut = false,
  ): Promise<void> {
    await this.#completionQueue.run(async () => {
      const latest = await this.#store.load(this.#state.runId);
      const base = latest && latest.workflowId === this.#workflow.id ? latest : this.#state;
      if (terminal(base)) throw new DOMException('Workflow run is no longer active', 'AbortError');
      this.#signal?.throwIfAborted();
      const steps = base.steps.slice();
      steps[index] = {
        id,
        kind,
        status: 'done',
        ...(result !== undefined ? { result } : {}),
        ...(timedOut ? { timedOut: true as const } : {}),
      };
      let cursor = base.cursor;
      while (steps[cursor]?.status === 'done') cursor++;
      const next: WorkflowState = {
        ...base,
        status: 'running',
        state: { ...this.#bag },
        cursor,
        steps,
        updatedAt: Date.now(),
      };
      if (next.waitingOn?.stepIndex === index) delete next.waitingOn;
      if (next.waitingOn) next.status = 'waiting';
      this.#state = next;
      this.#state = await this.#checkpoint(this.state, this.#consumedSignals);
      this.#consumedSignals = [];
    });
  }
}
function runWithRetry<T>(
  fn: () => Promise<T> | T,
  options: WorkflowRetryOptions = {},
  signal?: AbortSignal,
): Promise<T> {
  const requested = Number(options.maxAttempts ?? 1);
  // Pick fields explicitly so an option added to WorkflowRetryOptions never
  // leaks into the shared core by accident (or overrides signal and name).
  return retry(() => fn(), {
    maxAttempts: Number.isFinite(requested) ? requested : 1,
    baseDelayMs: options.baseDelayMs,
    factor: options.factor,
    maxDelayMs: options.maxDelayMs,
    jitter: options.jitter,
    random: options.random,
    retryOn: options.retryOn,
    signal,
    name: 'fino:workflow',
  });
}
function workflowErrorRecord(err: unknown): NonNullable<WorkflowState['error']> {
  const e = err as Error | undefined;
  const name = typeof e?.name === 'string' && e.name !== 'Error' ? e.name : undefined;
  return {
    message: e instanceof Error ? e.message : String(err),
    ...(e?.stack !== undefined ? { stack: e.stack } : {}),
    ...(name !== undefined ? { name } : {}),
    ...(isRetryable(err) ? {} : { retryable: false as const }),
  };
}
function validateValue(schema: unknown, value: unknown, message: string): void {
  if (!schema) return;
  const validator = compile(schema);
  const result = validator.safeParse(value);
  if (!result.success) throw new Error(`${message}: ${result.error.message}`);
}
function toResult<Out>(state: WorkflowState): WorkflowResult<Out> {
  return {
    runId: state.runId,
    status: state.status,
    state,
    waitingOn: state.waitingOn,
    result: state.result as Out,
  };
}
