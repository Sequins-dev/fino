/**
 * internal:workflow/runtime — deterministic replay/checkpoint engine, workflow
 * types, errors, activities, and runtime diagnostics topics.
 *
 * Re-exported publicly by `fino:workflow`.
 *
 * @internal
 */
import { timeoutError } from 'internal:abort';
import { resolveDeadlineMs } from 'internal:duration';
import { NonRetryableError, isRetryable, retry, type BackoffOptions } from 'fino:retry';
import { SerialExecutor } from 'internal:serial-executor';
import type { Store } from 'fino:store';
import { compile } from 'fino:validate';
import { topic } from 'fino:context/topic';
import type { TraceCarriers } from 'fino:context/topic';
import { runtimeTopic, runtimeTracingTopic } from 'internal:diagnostics';
import { UUID } from 'fino:uuid';

/** Default workflow run ID generator using RFC 9562 UUIDv7. */
export function defaultWorkflowId(): string {
  return UUID.v7().toString();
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
 */
export interface WorkflowRetryOptions extends BackoffOptions {
  /**
   * Maximum number of times to run the activity or step body before surfacing
   * the last error. Values below `1` are treated as `1`.
   */
  readonly maxAttempts?: number;
  /** Return `false` to surface this error without further attempts. */
  readonly retryOn?: (error: unknown, attempt: number) => boolean;
}

/**
 * Durable wait recorded when a workflow pauses for time or an external signal.
 */
export type WorkflowWait =
  | {
      /** Timer waits resume when the clock reaches `dueAt`. */
      type: 'timer';
      /** User-supplied checkpoint id passed to `ctx.sleep()`. */
      id: string;
      /** Absolute Unix timestamp in milliseconds when the timer can complete. */
      dueAt: number;
      /** Zero-based checkpoint position of the wait in the workflow body. */
      stepIndex: number;
    }
  | {
      /** Signal waits resume after `Workflow.signal()` stores a matching signal. */
      type: 'signal';
      /** Wait id. For signal waits this matches `name`. */
      id: string;
      /** Signal name the run is currently waiting for. */
      name: string;
      /** Zero-based checkpoint position of the wait in the workflow body. */
      stepIndex: number;
      /**
       * Optional absolute Unix timestamp in milliseconds after which resuming
       * the workflow throws a timeout error instead of waiting again.
       */
      timeoutAt?: number;
    };

/**
 * One completed checkpointed call.
 */
export interface WorkflowStepState {
  /** Stable step id supplied to `ctx.step()`, activity id, sleep id, or signal name. */
  readonly id: string;
  /** Step completion marker. Only completed steps are persisted. */
  readonly status: 'done';
  /** Operation identity; legacy checkpoints without this field validate only the id. */
  readonly kind?: 'step' | 'sleep' | 'signal';
  /** Store-compatible structured-cloneable result reused when workflow code replays. */
  readonly result?: unknown;
  /** Set on a signal wait that timed out; replay throws the timeout again. */
  readonly timedOut?: true;
}

/**
 * Persisted workflow run state.
 */
export interface WorkflowState {
  /** Unique id for this workflow run. */
  runId: string;
  /** `Workflow.id` for the definition that owns the run. */
  workflowId: string;
  /** Current lifecycle state. */
  status: WorkflowStatus;
  /** First checkpoint index that has not completed contiguously. */
  cursor: number;
  /** Original input passed to `Workflow.start()`. Absent when input was `undefined`. */
  input?: unknown;
  /** Completed checkpoint records in call order. */
  steps: WorkflowStepState[];
  /** Durable key/value bag behind `ctx.state`. */
  state: Record<string, unknown>;
  /** Queued external signals delivered but not yet consumed. */
  signals: WorkflowSignal[];
  /** Unix timestamp in milliseconds when the run was first saved. */
  createdAt: number;
  /** Unix timestamp in milliseconds for the last saved update. */
  updatedAt: number;
  /** Optional caller-supplied idempotency or lookup key. */
  key?: string;
  /** Trace context captured at run start for linking later resumes. */
  traceContext?: Record<string, string>;
  /** Current timer or signal wait when `status` is `waiting`. */
  waitingOn?: WorkflowWait;
  /** Final validated output when `status` is `done`. */
  result?: unknown;
  /** Serialized failure details when `status` is `error`. */
  error?: {
    /** Error message from the thrown value. */
    message: string;
    /** Stack trace when the thrown value provided one. */
    stack?: string;
    /** Error name, when the thrown value had one other than `Error`. */
    name?: string;
    /** `false` when the thrown value carried `fino:retry`'s non-retryable marker. */
    retryable?: false;
  };
}

/**
 * Signal delivered to a waiting workflow.
 */
export interface WorkflowSignal {
  /** Signal name matched against `ctx.waitForSignal(name)`. */
  name: string;
  /** Payload returned from `ctx.waitForSignal()`. */
  payload?: unknown;
  /** Unix timestamp in milliseconds when `Workflow.signal()` stored the signal. */
  receivedAt: number;
}

/** Message shared by the `workflow.run` operation phases. */
export interface WorkflowRunMessage extends TraceCarriers {
  workflowId: string;
  runId: string;
  mode: 'start' | 'resume';
  status?: string;
}

/** Message shared by the `workflow.step` operation phases. */
export interface WorkflowStepMessage extends TraceCarriers {
  workflowId: string;
  runId: string;
  stepId: string;
  index: number;
  activity?: boolean;
}

/** Message published on the `workflow.wait` and `workflow.signal` events. */
export interface WorkflowEventMessage {
  workflowId: string;
  runId: string;
  type?: string;
  id?: string;
  name?: string;
  dueAt?: number;
  timeoutAt?: number;
}

export const runOp = runtimeTracingTopic<WorkflowRunMessage>('workflow', 'run');
export const stepOp = runtimeTracingTopic<WorkflowStepMessage>('workflow', 'step');
export const waitTopic = runtimeTopic<WorkflowEventMessage>('workflow', 'wait', 'start');
export const signalTopic = runtimeTopic<WorkflowEventMessage>('workflow', 'signal', 'deliver');

export function workflowRunTopic(runId: string) {
  return topic<{ runId: string; version: number; deleted?: boolean }>(`fino:workflow:run:${runId}`);
}

export function terminal(state: WorkflowState): boolean {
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
 * Error that prevents retries for a failed activity or step.
 *
 * A subclass of `fino:retry`'s `NonRetryableError`, so the same marker
 * also stops `retry()` loops and dead-letters a `fino:jobs` job. The
 * `NonRetryableWorkflowError` name is preserved because durable runs report
 * failures across Realm boundaries by name and message.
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
  /** Durable state associated with the failed workflow. */
  readonly state: WorkflowState;

  constructor(message: string, state: WorkflowState) {
    super(message);
    this.name = 'WorkflowError';
    this.state = state;
  }
}

/**
 * Activity definition passed to `activity()`.
 */
export interface ActivityDef<In, Out> {
  /** Stable activity id used as the checkpoint id for `ctx.call()`. */
  readonly id: string;
  /** Optional validation schema for activity inputs. */
  readonly inputSchema?: unknown;
  /** Optional validation schema for activity outputs. */
  readonly outputSchema?: unknown;
  /** Default retry policy for calls to this activity. */
  readonly retry?: WorkflowRetryOptions;
  /** Activity body. Put external side effects here so replay reuses persisted results. */
  run(input: In, ctx: WorkflowContext): Promise<Out> | Out;
}

/**
 * Reusable effectful operation called from a workflow.
 */
export class Activity<In = unknown, Out = unknown> {
  /** Stable activity id used as the checkpoint id for `ctx.call()`. */
  readonly id: string;
  /** Optional validation schema checked before `run()` is called. */
  readonly inputSchema?: unknown;
  /** Optional validation schema checked after `run()` resolves. */
  readonly outputSchema?: unknown;
  /** Default retry policy used when `ctx.call()` does not provide one. */
  readonly retry?: WorkflowRetryOptions | undefined;
  /** Activity body supplied to `activity()`. */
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
 */
export interface WorkflowStateBag {
  /** Read a durable value by key, returning `undefined` when absent. */
  get<T = unknown>(key: string): T | undefined;
  /** Set or replace a durable value by key. */
  set(key: string, value: unknown): void;
  /** Remove a durable value by key. */
  clear(key: string): void;
  /** Return a shallow copy of all durable state entries. */
  entries(): Record<string, unknown>;
}

/**
 * Context passed to a workflow body and activity.
 */
export interface WorkflowContext {
  /** Id of the run currently being executed. */
  readonly runId: string;
  /** Id of the workflow definition currently being executed. */
  readonly workflowId: string;
  /** Optional abort signal passed through start or resume options. */
  readonly signal?: AbortSignal;
  /** Durable key/value state scoped to this run. */
  readonly state: WorkflowStateBag;
  /** Execute a named checkpoint; replay reuses the persisted result without calling `fn`. */
  step<T>(
    id: string,
    fn: () => Promise<T> | T,
    opts?: {
      /** Retry policy for this step execution. */
      retry?: WorkflowRetryOptions;
    },
  ): Promise<T>;
  /** Call a reusable activity as a checkpointed operation. */
  call<In, Out>(
    activity: Activity<In, Out>,
    input: In,
    opts?: {
      /** Retry policy for this call. Overrides the activity default. */
      retry?: WorkflowRetryOptions;
    },
  ): Promise<Out>;
  /** Pause until a relative duration, duration string, or absolute date is due. */
  sleep(id: string, duration: number | string | Date): Promise<void>;
  /** Pause until a matching external signal is delivered. */
  waitForSignal<T = unknown>(
    name: string,
    opts?: {
      /** Relative duration, duration string, or absolute date after which the wait times out. */
      timeout?: number | string | Date;
    },
  ): Promise<T>;
}

/**
 * Workflow definition passed to `workflow()`.
 */
export interface WorkflowDef<In, Out> {
  /** Stable workflow definition id recorded in each run. */
  readonly id: string;
  /** Optional validation schema checked before the run is first saved. */
  readonly inputSchema?: unknown;
  /** Optional validation schema checked before a run completes as `done`. */
  readonly outputSchema?: unknown;
  /** Workflow body. Keep nondeterministic work inside `ctx.step()` or `ctx.call()`. */
  run(ctx: WorkflowContext, input: In): Promise<Out> | Out;
}

/**
 * Options for starting a workflow run.
 *
 * `store` is required. `runId` and `key` let callers supply identifiers,
 * `signal` is exposed on `ctx.signal`, `onCheckpoint` runs after each
 * checkpoint snapshot is persisted, `now` injects a deterministic clock
 * (defaulting to `Date.now`), and `generateId` injects a run-id generator
 * (defaulting to RFC 9562 UUIDv7).
 */
export interface WorkflowStartOptions {
  /** Durable store that owns the run state. */
  readonly store: Store;
  /** Optional caller-supplied run id. When omitted, `generateId()` produces one. */
  readonly runId?: string;
  /** Optional idempotency or lookup key persisted on `WorkflowState.key`. */
  readonly key?: string;
  /** Abort signal observed by workflow code through `ctx.signal`. */
  readonly signal?: AbortSignal;
  /** Called after each checkpoint is persisted. */
  readonly onCheckpoint?: (state: WorkflowState) => void;
  /** Clock function returning epoch milliseconds. Defaults to `Date.now`. */
  readonly now?: () => number;
  /** Run-id generator used when `runId` is omitted. Defaults to UUIDv7. */
  readonly generateId?: () => string;
}

/**
 * Options for resuming a workflow run.
 */
export interface WorkflowResumeOptions {
  /** Durable store that owns the run state. */
  readonly store: Store;
  /** Existing run id to load and resume. */
  readonly runId: string;
  /** Abort signal observed by workflow code through `ctx.signal`. */
  readonly signal?: AbortSignal;
  /** Called after each checkpoint is persisted. */
  readonly onCheckpoint?: (state: WorkflowState) => void;
  /** Clock function returning epoch milliseconds. Defaults to `Date.now`. */
  readonly now?: () => number;
}

/**
 * Signal delivery options.
 */
export interface WorkflowSignalOptions {
  /** Durable store that owns the target run state. */
  readonly store: Store;
  /** Existing waiting run id. */
  readonly runId: string;
  /** Signal name that must match the run's current `waitingOn.name`. */
  readonly name: string;
  /** Optional payload returned by `ctx.waitForSignal()`. */
  readonly payload?: unknown;
  /** Clock function returning epoch milliseconds. Defaults to `Date.now`. */
  readonly now?: () => number;
}

/**
 * Result returned from start and resume.
 */
export interface WorkflowResult<Out = unknown> {
  /** Run id that was started or resumed. */
  runId: string;
  /** Lifecycle state after driving the workflow. */
  status: WorkflowStatus;
  /** Full durable state snapshot after driving the workflow. */
  state: WorkflowState;
  /** Current wait details when `status` is `waiting`. */
  waitingOn?: WorkflowWait;
  /** Final workflow output when `status` is `done`. */
  result?: Out;
}

/** Internal sentinel thrown when a workflow parks on a timer or signal wait. */
export class WaitSignal extends Error {
  constructor() {
    super('Workflow is waiting');
    this.name = 'WaitSignal';
  }
}

/** Minimal store reader contract required by {@link WorkflowRuntime}. */
export interface WorkflowStateLoader {
  load(runId: string): Promise<WorkflowState | null>;
}

/** Minimal workflow identity required by {@link WorkflowRuntime}. */
export interface WorkflowIdentity {
  readonly id: string;
}

/**
 * Deterministic replay and checkpoint engine driving a single workflow run
 * invocation.
 */
export class WorkflowRuntime {
  readonly context: WorkflowContext;
  #workflow: WorkflowIdentity;
  #store: WorkflowStateLoader;
  #callIndex = 0;
  #bag: Record<string, unknown>;
  #state: WorkflowState;
  #signal: AbortSignal | undefined;
  #now: () => number;
  #checkpoint: (state: WorkflowState, consumed?: WorkflowSignal[]) => Promise<WorkflowState>;
  #consumedSignals: WorkflowSignal[] = [];
  #completionQueue = new SerialExecutor();

  constructor(
    workflow: WorkflowIdentity,
    store: WorkflowStateLoader,
    state: WorkflowState,
    signal: AbortSignal | undefined,
    checkpoint: (state: WorkflowState, consumed?: WorkflowSignal[]) => Promise<WorkflowState>,
    now: () => number = Date.now,
  ) {
    this.#workflow = workflow;
    this.#store = store;
    this.#state = state;
    this.#bag = { ...state.state };
    this.#signal = signal;
    this.#now = now;
    this.#checkpoint = checkpoint;
    this.context = {
      runId: state.runId,
      workflowId: workflow.id,
      ...(signal !== undefined ? { signal } : {}),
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
    retryOpts?: WorkflowRetryOptions,
    isActivity = false,
  ): Promise<T> {
    const index = this.#callIndex++;
    const completed = this.#replay(index, id, 'step');
    if (completed) return completed.result as T;
    this.#signal?.throwIfAborted();
    const execute = () => runWithRetry(fn, retryOpts, this.#signal);
    const result = stepOp.hasSubscribers
      ? await stepOp.trace(
          {
            workflowId: this.#workflow.id,
            runId: this.#state.runId,
            stepId: id,
            index,
            ...(isActivity ? { activity: true } : {}),
          },
          execute,
        )
      : await execute();
    await this.#complete(index, id, result);
    return result;
  }

  async #call<In2, Out2>(
    act: Activity<In2, Out2>,
    input: In2,
    retryOpts?: WorkflowRetryOptions,
  ): Promise<Out2> {
    validateValue(act.inputSchema, input, `Activity "${act.id}" input validation failed`);
    return this.#step(
      act.id,
      async () => {
        const output = await act.run(input, this.context);
        validateValue(act.outputSchema, output, `Activity "${act.id}" output validation failed`);
        return output;
      },
      retryOpts ?? act.retry,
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
        : resolveDeadlineMs(duration, this.#now());
    if (this.#now() < dueAt) {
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
          ? resolveDeadlineMs(opts.timeout, this.#now())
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
    if (timeoutAt !== undefined && this.#now() >= timeoutAt) {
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
        updatedAt: this.#now(),
      };
      if (next.waitingOn?.stepIndex === index) delete next.waitingOn;
      if (next.waitingOn) next.status = 'waiting';
      this.#state = next;
      this.#state = await this.#checkpoint(this.state, this.#consumedSignals);
      this.#consumedSignals = [];
    });
  }
}

export function runWithRetry<T>(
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

export function workflowErrorRecord(err: unknown): NonNullable<WorkflowState['error']> {
  const e = err as Error | undefined;
  const name = typeof e?.name === 'string' && e.name !== 'Error' ? e.name : undefined;
  return {
    message: e instanceof Error ? e.message : String(err),
    ...(e?.stack !== undefined ? { stack: e.stack } : {}),
    ...(name !== undefined ? { name } : {}),
    ...(isRetryable(err) ? {} : { retryable: false as const }),
  };
}

export function validateValue(schema: unknown, value: unknown, message: string): void {
  if (!schema) return;
  const validator = compile(schema);
  const result = validator.safeParse(value);
  if (!result.success) throw new Error(`${message}: ${result.error.message}`);
}

export function toResult<Out>(state: WorkflowState): WorkflowResult<Out> {
  return {
    runId: state.runId,
    status: state.status,
    state,
    ...(state.waitingOn !== undefined ? { waitingOn: state.waitingOn } : {}),
    ...(state.result !== undefined ? { result: state.result as Out } : {}),
  };
}
