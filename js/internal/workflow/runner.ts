/**
 * internal:workflow/runner — `WorkflowStore` snapshot persistence, `Workflow`
 * definition, `WorkflowRun` lifecycle driver, and store convenience functions.
 *
 * Re-exported publicly by `fino:workflow`.
 *
 * @internal
 */
import { abortScope, timeoutError, type AbortScope } from 'internal:abort';
import { sanitizeTraceCarrier } from 'internal:diagnostics';
import { reactiveQuery } from 'internal:signals/reactive-query';
import { updateStoreValue, type Store } from 'fino:store';
import type { ReadonlySignal } from 'fino:signals';
import {
  WorkflowRuntime,
  defaultWorkflowId,
  runOp,
  signalTopic,
  terminal,
  toResult,
  validateValue,
  workflowErrorRecord,
  workflowRunTopic,
  type WorkflowContext,
  type WorkflowDef,
  type WorkflowResult,
  type WorkflowResumeOptions,
  type WorkflowRunFilter,
  type WorkflowRunMessage,
  type WorkflowSignal,
  type WorkflowSignalOptions,
  type WorkflowStartOptions,
  type WorkflowState,
} from 'internal:workflow/runtime';

/** Options for {@link WorkflowStore}. */
export interface WorkflowStoreOptions {
  /** Clock function returning epoch milliseconds. Defaults to `Date.now`. */
  readonly now?: () => number;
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
  #now: () => number;

  /** Create a workflow run store scoped to `store.namespace('fino:workflow:v1')`. */
  constructor(store: Store, options: WorkflowStoreOptions = {}) {
    this.#store = store.namespace('fino:workflow:v1');
    this.#now = options.now ?? Date.now;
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
    workflowRunTopic(runId).publish({ runId, version: this.#now(), deleted: true });
  }

  /**
   * Watch one workflow run in this store.
   *
   * The returned signal starts as `null`, loads the current state
   * asynchronously, and refreshes whenever this runtime saves, updates, or
   * deletes the same run id.
   */
  watch(runId: string): ReadonlySignal<WorkflowState | null> {
    return reactiveQuery<WorkflowState | null>({
      initial: null,
      read: () => this.load(runId),
      subscribe: (refresh) => workflowRunTopic(runId).subscribe(refresh),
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
 * Durable workflow definition.
 */
export class Workflow<In = unknown, Out = unknown> {
  /** Stable workflow definition id recorded in every run. */
  readonly id: string;
  /** Optional schema used to validate `start()` input before the run is saved. */
  readonly inputSchema?: unknown;
  /** Optional schema used to validate the final workflow result. */
  readonly outputSchema?: unknown;
  #run: (ctx: WorkflowContext, input: In) => Promise<Out> | Out;

  /** Create a workflow definition from `WorkflowDef`. */
  constructor(def: WorkflowDef<In, Out>) {
    this.id = def.id;
    this.inputSchema = def.inputSchema;
    this.outputSchema = def.outputSchema;
    this.#run = def.run;
  }

  /** Start a new durable run and drive it until it completes, fails, or waits. */
  start(input: In, opts: WorkflowStartOptions): Promise<WorkflowResult<Out>> {
    return new WorkflowRun(this, opts).start(input);
  }

  /** Resume a persisted run from its last checkpoint. */
  resume(opts: WorkflowResumeOptions): Promise<WorkflowResult<Out>> {
    return new WorkflowRun(this, opts).resume();
  }

  /** Deliver an external signal to a run waiting in `ctx.waitForSignal()`. */
  async signal(opts: WorkflowSignalOptions): Promise<void> {
    const nowFn = opts.now ?? Date.now;
    await new WorkflowStore(opts.store, { now: nowFn }).update(opts.runId, (state) => {
      if (!state) throw new Error(`Workflow run ${opts.runId} not found`);
      if (state.status !== 'waiting' || state.waitingOn?.type !== 'signal') {
        throw new Error(`Workflow run ${opts.runId} is not waiting for a signal`);
      }
      if (state.waitingOn.name !== opts.name) {
        throw new Error(
          `Workflow run ${opts.runId} is waiting for signal "${state.waitingOn.name}"`,
        );
      }
      const now = nowFn();
      const timeoutAt = state.waitingOn.timeoutAt;
      if (timeoutAt !== undefined && now >= timeoutAt) {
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
            receivedAt: now,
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
  #runId: string | undefined;
  #key: string | undefined;
  #signal: AbortSignal | undefined;
  #scope: AbortScope | undefined;
  #onCheckpoint: ((state: WorkflowState) => void) | undefined;
  #now: () => number;
  #generateId: () => string;
  #state: WorkflowState | undefined;

  /** Create a handle for starting or resuming one workflow run. */
  constructor(wf: Workflow<In, Out>, opts: WorkflowStartOptions | WorkflowResumeOptions) {
    this.#workflow = wf;
    this.#now = opts.now ?? Date.now;
    this.#generateId =
      'generateId' in opts && opts.generateId ? opts.generateId : defaultWorkflowId;
    this.#store = new WorkflowStore(opts.store, { now: this.#now });
    this.#runId = 'runId' in opts ? opts.runId : undefined;
    this.#key = 'key' in opts ? opts.key : undefined;
    this.#signal = opts.signal;
    this.#onCheckpoint = opts.onCheckpoint;
  }

  /** Last loaded state for this handle, if it has started or resumed a run. */
  get state(): WorkflowState | undefined {
    return this.#state ? structuredClone(this.#state) : undefined;
  }

  /** Start this run with `input`. */
  async start(input: In): Promise<WorkflowResult<Out>> {
    validateValue(this.#workflow.inputSchema, input, 'Workflow input validation failed');
    const now = this.#now();
    const state: WorkflowState = {
      runId: this.#runId ?? this.#generateId(),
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

  #finishRun(message: WorkflowRunMessage, result: WorkflowResult<Out>): WorkflowResult<Out> {
    message.status = result.status;
    return result;
  }

  /** Resume this run from durable state. */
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
    if (resumed.status === 'cancelled') {
      throw new Error(`Workflow run ${this.#runId} is cancelled`);
    }
    if (resumed.status !== 'running') {
      return toResult<Out>(resumed);
    }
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
      this.#now,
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
      const errorName =
        err !== null && typeof err === 'object' && 'name' in err
          ? (err as { name?: unknown }).name
          : undefined;
      if (errorName === 'WaitSignal') {
        state = runtime.state;
        this.#state = state;
        await this.#save(state);
        return toResult<Out>(state);
      }
      if (scope.signal.aborted || errorName === 'AbortError') {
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
        updatedAt: this.#now(),
      };
    });
  }
}
