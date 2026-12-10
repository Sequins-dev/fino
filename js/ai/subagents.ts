/**
 * fino:ai/subagents — durable child agents a parent agent can fan work out to.
 *
 * A `SubagentPool` lets one parent conversation delegate focused tasks to
 * child agents that run concurrently. Each child is an ordinary
 * `fino:ai/session` thread in the parent's `AtomicStore`. The parent plays the
 * user role in it — the task prompt and every follow-up are user messages —
 * and the child is the assistant. `subagentTools()` hands the pool to a parent
 * model as tools: spawn (returns at once), status, send, a blocking wait,
 * finalize, and cancel.
 *
 * ## Lifecycle
 *
 * - `working` — a run is being driven by this pool.
 * - `awaiting_approval` — a gated tool call suspended the child. Human
 *   approval passes through unchanged: the application calls `approve()` or
 *   `reject()`; the parent model cannot.
 * - `awaiting_input` — the child suspended for input; `send()` answers it.
 * - `awaiting_review` — the child's run finished. The parent either accepts
 *   it with `finalize()` or keeps iterating with `send()`.
 * - `done`, `failed`, `cancelled` — finalized, errored, or cancelled.
 *   `send()` revives any of them with a new run on the same thread, so a
 *   child keeps its whole conversation across parent turns.
 *
 * Children report completion through the `subagent_complete` tool handed to
 * `buildAgent` as `ctx.completeTool`; the report is shown to the parent when
 * the run that made it is reviewed.
 *
 * ## Isolation
 *
 * Pass `realm` instead of `buildAgent` to run every child's agent loop in its
 * own Realm through `fino:ai/realm-agent`. Its import rules narrow what the
 * child may load, `subagent_complete` runs in the parent as a host tool, and
 * all durable state — threads, approvals, reports — stays in the parent.
 *
 * ## Storage model
 *
 * The pool stores one small record per child — spec, name, thread id, the
 * latest completion report, and a close marker — in its own namespace of the
 * store. Everything else is read from the child's session data: status comes
 * from the run that committed the thread head (`ThreadState.runId`), and
 * reports and close markers apply only while that same run is the head, so a
 * revived child never shows a stale report or a stale `done`.
 *
 * `SubagentPool.open()` rebuilds a pool from those records after a restart:
 * runs whose checkpoint says `running` are re-driven with `Session.resume()`,
 * children that never reached a first checkpoint are started again from
 * their task, and suspended children surface their original resume tokens.
 * Failed runs are not retried automatically; `send()` revives them.
 *
 * ## Limits
 *
 * - One live pool per pool id. Two processes opening the same pool would both
 *   re-drive interrupted runs; the session layer rejects the second commit,
 *   which then fails that child.
 * - `send()` to a `working` child is refused rather than steering it
 *   mid-run; wait for it to settle or cancel it first.
 *
 * ```ts no_run
 * import { agent } from 'fino:ai/agent';
 * import { anthropic } from 'fino:ai/model';
 * import { sqliteStore } from 'fino:store';
 * import { session } from 'fino:ai/session';
 * import { SubagentPool, subagentTools } from 'fino:ai/subagents';
 *
 * const store = await sqliteStore({ path: '.fino/sessions.db' });
 * const pool = await SubagentPool.open({
 *   id: 'parent-thread',
 *   store,
 *   buildAgent: (spec, ctx) =>
 *     agent({
 *       model: anthropic({ model: spec.model ?? 'claude-sonnet-4-5' }),
 *       instructions: `You are a sub-agent. Task: ${spec.task}`,
 *       tools: [ctx.completeTool],
 *     }),
 * });
 * const parent = session({
 *   store,
 *   threadId: 'parent-thread',
 *   agent: agent({ model: anthropic(), tools: subagentTools(pool) }),
 * });
 * await parent.start('Split the audit across two sub-agents and merge their findings.');
 * ```
 */
import type { SteppableAgent } from 'fino:ai/agent';
import { RealmAgent, type RealmAgentOptions } from 'fino:ai/realm-agent';
import { ObjectCreate, ObjectHasOwn, defineIndex } from 'internal:primordials';
import type { ImportMap, ImportRule } from 'fino:realm';
import type { AgentEvent, ToolApprovalRequest } from 'fino:ai/runtime';
import type { Model, ModelMessage, Usage } from 'fino:ai/model';
import type { Tool } from 'fino:ai/tool';
import type { AtomicStore } from 'fino:store';
import type { ReadonlySignal } from 'fino:signals';
import {
  Session,
  loadAgentRun,
  loadConversationHistory,
  loadConversationThread,
  session,
  type RunResult,
  type RunState,
  type SessionOptions,
} from 'fino:ai/session';
import { createSignal } from 'fino:signals';
import { v } from 'fino:validate';
import { defineTool } from 'internal:ai/define-tool';

/**
 * What to spawn. Stored verbatim and passed to `buildAgent` again when the
 * pool reopens, so it must be structured-cloneable and `buildAgent` must give
 * the same agent for the same spec.
 */
export interface SubagentSpec {
  /** Task prompt delivered to the child as its first user message. */
  task: string;
  /** Display name; defaults to `agent-<n>`. */
  name?: string;
  /** Model id for the child; `buildAgent` decides what omission means. */
  model?: string;
  /** Request read-only capabilities; `buildAgent` decides what that means. */
  readOnly?: boolean;
}

/** Context passed to `buildAgent` alongside the spec. */
export interface SubagentBuildContext {
  /** Pool-assigned child id. */
  id: string;
  /** The child's `subagent_complete` tool; include it in the child's tools. */
  completeTool: Tool;
}

/** Lifecycle status of a child; see the module's lifecycle section. */
export type SubagentStatus =
  | 'working'
  | 'awaiting_approval'
  | 'awaiting_input'
  | 'awaiting_review'
  | 'done'
  | 'failed'
  | 'cancelled';

/** Snapshot of one child. */
export interface SubagentState {
  /** Pool-assigned id, echoed by every subagent tool. */
  id: string;
  /** Display name. */
  name: string;
  /** Spec the child was spawned from, with its resolved name. */
  spec: SubagentSpec;
  /** Current lifecycle status. */
  status: SubagentStatus;
  /** Durable thread id of the child conversation. */
  threadId: string;
  /** Run that committed the child's thread head, once one has. */
  runId?: string;
  /** Summary reported through `subagent_complete` during that run. */
  report?: string;
  /** Final assistant text of that run when it finished. */
  text?: string;
  /** Failure message while `failed`. */
  error?: string;
  /** Pending tool approval while `awaiting_approval`. */
  approval?: { token: string; request: ToolApprovalRequest };
  /** Pending suspension while `awaiting_input`. */
  input?: { token: string; reason?: string };
  /** Token usage of that run. */
  usage: Usage;
}

/** Options for `SubagentPool.open()`. */
export interface SubagentPoolOptions {
  /**
   * Stable pool identity, conventionally the parent's thread id. Children
   * use `<id>:<childId>` as their thread ids.
   */
  id: string;
  /** Store shared with the parent session. */
  store: AtomicStore;
  /**
   * Build a child agent; called on spawn and again whenever a run is driven.
   * Return an in-process `Agent`, or a `RealmAgent` to isolate the child.
   * Exactly one of `buildAgent` and `realm` is required.
   */
  buildAgent?: (
    spec: SubagentSpec,
    ctx: SubagentBuildContext,
  ) => SteppableAgent | Promise<SteppableAgent>;
  /**
   * Run every child's agent loop in its own Realm instead of in-process.
   *
   * `entry` must default-export `serveAgent(factory)` from
   * `fino:ai/realm-agent`. The factory receives `{ id, spec }` as its input
   * and the `subagent_complete` proxy in `ctx.tools`; the completion report
   * still records in the parent. Children are denied every import outside
   * `REALM_AGENT_IMPORTS` unless `overrides` grants more, can never
   * regain a module the parent was denied, and reach no host I/O unless
   * `hostIo` is set.
   */
  realm?: SubagentRealmOptions;
  /**
   * Observer for each child's live agent events — streamed output and tool
   * activity — tagged with the child id. Events are not persisted; a child
   * resumed by `open()` reports only what happens from then on.
   */
  onEvent?: (id: string, event: AgentEvent) => void;
}

/** Realm placement for `SubagentPoolOptions.realm`. */
export interface SubagentRealmOptions {
  /** Absolute path of the child entry module. */
  entry: string;
  /**
   * Import rules for every child Realm. Defaults to
   * `ImportMap.deny(REALM_AGENT_IMPORTS)` from `fino:ai/realm-agent`; pass
   * `ImportMap.inherit([])` to give children every parent module.
   */
  overrides?: ImportMap | ImportRule[];
  /** Let children reach host I/O. See `RealmAgentOptions.hostIo`. */
  hostIo?: boolean;
  /** Per-step deadline for each child, in milliseconds. See `RealmAgentOptions`. */
  stepTimeoutMs?: number;
  /**
   * How long a cancelled child step may take to stop before its Realm is
   * terminated, in milliseconds. See `RealmAgentOptions`.
   */
  cancelGraceMs?: number;
  /** Run each child in a separate OS process. */
  process?: boolean;
  /** Parent-side model every child uses through `ctx.model`. See `RealmAgentOptions`. */
  model?: Model;
}

/** Input the `serveAgent` factory receives for a pool child. */
export interface SubagentRealmInput {
  /** Pool-assigned child id. */
  id: string;
  /** The child's spec. */
  spec: SubagentSpec;
}

interface SubagentRecord {
  id: string;
  index: number;
  name: string;
  spec: SubagentSpec;
  threadId: string;
  report?: { runId: string; summary: string };
  closed?: { runId: string; as: 'done' | 'cancelled' };
}

interface Child {
  record: SubagentRecord;
  run: RunState | null;
  live: boolean;
  abort?: AbortController;
  /** Failure that left no checkpoint, such as `buildAgent` throwing. */
  failure?: string;
}

const SETTLED: ReadonlySet<SubagentStatus> = new Set([
  'awaiting_input',
  'awaiting_review',
  'done',
  'failed',
  'cancelled',
]);

const NO_USAGE: Usage = { inputTokens: 0, outputTokens: 0 };

function isApprovalRequest(payload: unknown): payload is ToolApprovalRequest {
  return (
    typeof payload === 'object' &&
    payload !== null &&
    (payload as { type?: unknown }).type === 'tool_approval'
  );
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function statusOf(child: Child): SubagentStatus {
  const { record, run } = child;
  if (child.live) return 'working';
  if (child.failure !== undefined) return 'failed';
  if (!run) return 'working';
  if (record.closed?.runId === run.runId) return record.closed.as;
  switch (run.status) {
    case 'running':
      return 'working';
    case 'suspended':
      return isApprovalRequest(run.suspendedOn?.payload) ? 'awaiting_approval' : 'awaiting_input';
    case 'done':
      return 'awaiting_review';
    case 'error':
      return 'failed';
    case 'cancelled':
      return 'cancelled';
  }
}

function snapshot(child: Child): SubagentState {
  const { record, run } = child;
  const status = statusOf(child);
  const state: SubagentState = {
    id: record.id,
    name: record.name,
    spec: structuredClone(record.spec),
    status,
    threadId: record.threadId,
    usage: structuredClone(run?.usage ?? NO_USAGE),
  };
  if (!run) {
    if (child.failure !== undefined) state.error = child.failure;
    return state;
  }
  state.runId = run.runId;
  if (record.report?.runId === run.runId) state.report = record.report.summary;
  if (run.status === 'done' && typeof run.result === 'string') state.text = run.result;
  if (status === 'failed') state.error = child.failure ?? run.error?.message ?? 'failed';
  const suspended = run.suspendedOn;
  if (status === 'awaiting_approval' && suspended && isApprovalRequest(suspended.payload)) {
    state.approval = { token: suspended.token, request: structuredClone(suspended.payload) };
  } else if (status === 'awaiting_input' && suspended) {
    state.input = {
      token: suspended.token,
      ...(suspended.reason !== undefined ? { reason: suspended.reason } : {}),
    };
  }
  return state;
}

/**
 * A parent conversation's durable set of child agents.
 *
 * Open one with `SubagentPool.open()`; the constructor is private. Children
 * run independently and concurrently. Every method that starts work
 * (`spawn`, `send`, `approve`, `reject`) returns once the work has started;
 * use `waitForSettled()` or `watch()` to follow it.
 */
export class SubagentPool {
  #opts: SubagentPoolOptions;
  #children = new Map<string, Child>();
  #nextIndex = 1;
  #signal = createSignal<SubagentState[]>([]);
  #waiters = new Set<() => void>();

  private constructor(opts: SubagentPoolOptions) {
    this.#opts = opts;
  }

  /**
   * Open the pool `opts.id` in `opts.store`, restoring its children and
   * resuming interrupted work as described in the module's storage model.
   * Resolves once every child's state is loaded; resumed runs continue in the
   * background.
   *
   * ```ts no_run
   * const pool = await SubagentPool.open({ id: threadId, store, buildAgent });
   * console.log(pool.status().map((child) => `${child.name}: ${child.status}`));
   * ```
   */
  static async open(opts: SubagentPoolOptions): Promise<SubagentPool> {
    if (typeof opts.id !== 'string' || opts.id === '') {
      throw new TypeError('subagent pool id must be a non-empty string');
    }
    if ((opts.buildAgent === undefined) === (opts.realm === undefined)) {
      throw new TypeError('subagent pool needs exactly one of buildAgent and realm');
    }
    const pool = new SubagentPool(opts);
    const entries = await pool.#records().list<SubagentRecord>({ prefix: pool.#prefix() });
    const records = entries.map((entry) => entry.value).sort((a, b) => a.index - b.index);
    for (const record of records) {
      const run = await pool.#latestRun(record.threadId);
      pool.#children.set(record.id, { record: structuredClone(record), run, live: false });
      pool.#nextIndex = Math.max(pool.#nextIndex, record.index + 1);
    }
    for (const child of pool.#children.values()) {
      const { run, record } = child;
      if (!run) {
        pool.#drive(child, (opts) =>
          session(opts).start(record.spec.task, { signal: opts.signal }),
        );
      } else if (run.status === 'running') {
        pool.#drive(child, (opts) => Session.resume({ ...opts, runId: run.runId }));
      }
    }
    pool.#publish();
    return pool;
  }

  #records(): AtomicStore {
    return recordStore(this.#opts.store);
  }

  #prefix(): string {
    return poolPrefix(this.#opts.id);
  }

  #key(id: string): string {
    return `${this.#prefix()}${id}`;
  }

  async #latestRun(threadId: string): Promise<RunState | null> {
    const thread = await loadConversationThread(this.#opts.store, threadId);
    return thread?.runId ? loadAgentRun(this.#opts.store, thread.runId) : null;
  }

  async #updateRecord(id: string, change: (record: SubagentRecord) => void): Promise<void> {
    const values = this.#records();
    const key = this.#key(id);
    for (;;) {
      const current = await values.atomic.getEntry<SubagentRecord>(key);
      if (!current) throw new Error(`Subagent ${id} record missing`);
      const next = structuredClone(current.value);
      change(next);
      const saved = await values.atomic.commit({
        checks: [{ key, ifVersion: current.version }],
        writes: [{ key, value: next }],
      });
      if (saved) {
        const child = this.#children.get(id);
        if (child) child.record = next;
        return;
      }
    }
  }

  #completeTool(id: string): Tool {
    return defineTool<{ summary: string }>({
      name: 'subagent_complete',
      description:
        'Report that you believe your assigned task is complete. Give a concise summary of ' +
        'what you did and found, then stop. The parent agent reviews it and either accepts ' +
        'or sends follow-up instructions.',
      parameters: v.object({
        summary: v.string().describe('Concise completion summary for the parent agent'),
      }),
      execute: async ({ summary }, ctx) => {
        await this.#updateRecord(id, (record) => {
          record.report = { runId: ctx.runId, summary };
        });
        return 'Completion report recorded. Stop when you have nothing further to add.';
      },
    });
  }

  #require(id: string): Child {
    const child = this.#children.get(id);
    if (!child) throw new Error(`Unknown subagent: ${id}`);
    return child;
  }

  #publish(): void {
    this.#signal.set(this.status());
    const waiters = [...this.#waiters];
    this.#waiters.clear();
    for (const wake of waiters) wake();
  }

  /**
   * Drive one run for `child` in the background. `action` receives session
   * options carrying the abort signal and checkpoint observer.
   */
  #drive(
    child: Child,
    action: (opts: SessionOptions & { signal: AbortSignal }) => Promise<RunResult>,
  ): void {
    const abort = new AbortController();
    const before = child.run;
    child.live = true;
    child.abort = abort;
    delete child.failure;
    this.#publish();
    void (async () => {
      let realmAgent: RealmAgent | undefined;
      try {
        const agent = await this.#buildAgent(child, (built) => (realmAgent = built));
        const result = await action({
          store: this.#opts.store,
          agent,
          threadId: child.record.threadId,
          signal: abort.signal,
          ...(this.#opts.onEvent
            ? { onEvent: (event: AgentEvent) => this.#opts.onEvent!(child.record.id, event) }
            : {}),
          onCheckpoint: (state) => {
            child.run = structuredClone(state);
            this.#publish();
          },
        });
        child.run = structuredClone(result.state);
      } catch (error) {
        // Failed and aborted runs commit their own checkpoint. A failure before
        // any commit (building the agent, a conflicting owner) leaves the head
        // where it was, so the error is only known here.
        const run = await this.#latestRun(child.record.threadId).catch(() => null);
        if (run) child.run = run;
        const committed =
          run !== null && (run.runId !== before?.runId || run.status !== before?.status);
        if (!committed) child.failure = message(error);
      } finally {
        await realmAgent?.close();
        child.live = false;
        delete child.abort;
        this.#publish();
      }
    })();
  }

  #buildAgent(
    child: Child,
    onRealm: (agent: RealmAgent) => void,
  ): SteppableAgent | Promise<SteppableAgent> {
    const completeTool = this.#completeTool(child.record.id);
    const realm = this.#opts.realm;
    if (!realm) {
      return this.#opts.buildAgent!(structuredClone(child.record.spec), {
        id: child.record.id,
        completeTool,
      });
    }
    const agentOpts = ObjectCreate(null) as RealmAgentOptions;
    agentOpts.entry = ObjectHasOwn(realm, 'entry') ? realm.entry : '';
    agentOpts.input = {
      id: child.record.id,
      spec: structuredClone(child.record.spec),
    } satisfies SubagentRealmInput;
    const tools: Tool[] = [];
    defineIndex(tools, 0, completeTool);
    agentOpts.tools = tools;
    if (ObjectHasOwn(realm, 'overrides') && realm.overrides !== undefined) {
      agentOpts.overrides = realm.overrides;
    }
    agentOpts.process = ObjectHasOwn(realm, 'process') && realm.process === true;
    agentOpts.hostIo = ObjectHasOwn(realm, 'hostIo') && realm.hostIo === true;
    if (ObjectHasOwn(realm, 'stepTimeoutMs') && realm.stepTimeoutMs !== undefined) {
      agentOpts.stepTimeoutMs = realm.stepTimeoutMs;
    }
    if (ObjectHasOwn(realm, 'cancelGraceMs') && realm.cancelGraceMs !== undefined) {
      agentOpts.cancelGraceMs = realm.cancelGraceMs;
    }
    if (ObjectHasOwn(realm, 'model') && realm.model !== undefined) {
      agentOpts.model = realm.model;
    }
    const agent = new RealmAgent(agentOpts);
    onRealm(agent);
    return agent;
  }

  /**
   * Spawn a child and return its initial state; its first run starts at once.
   * Throws a `TypeError` for an empty task or a non-string name.
   *
   * ```ts no_run
   * const child = await pool.spawn({ task: 'List every caller of loadConfig()', name: 'callers' });
   * ```
   */
  async spawn(spec: SubagentSpec): Promise<SubagentState> {
    if (typeof spec?.task !== 'string' || spec.task.trim() === '') {
      throw new TypeError('subagent task must be a non-empty string');
    }
    if (spec.name !== undefined && typeof spec.name !== 'string') {
      throw new TypeError('subagent name must be a string');
    }
    const index = this.#nextIndex++;
    const id = `sa_${index}`;
    const name = spec.name?.trim() || `agent-${index}`;
    const record: SubagentRecord = {
      id,
      index,
      name,
      spec: { ...structuredClone(spec), name },
      threadId: `${this.#opts.id}:${id}`,
    };
    const key = this.#key(id);
    const saved = await this.#records().atomic.commit({
      checks: [{ key, ifVersion: null }],
      writes: [{ key, value: record }],
    });
    if (!saved) throw new Error(`Subagent ${id} already exists in pool ${this.#opts.id}`);
    const child: Child = { record, run: null, live: false };
    this.#children.set(id, child);
    this.#drive(child, (opts) => session(opts).start(record.spec.task, { signal: opts.signal }));
    return snapshot(child);
  }

  /**
   * Snapshot every child in spawn order.
   *
   * ```ts no_run
   * for (const child of pool.status()) console.log(child.id, child.status);
   * ```
   */
  status(): SubagentState[];
  /** Snapshot one child; throws for an unknown id. */
  status(id: string): SubagentState;
  status(id?: string): SubagentState | SubagentState[] {
    if (id !== undefined) return snapshot(this.#require(id));
    return [...this.#children.values()].map(snapshot);
  }

  /**
   * Signal holding `status()`, updated on every checkpoint and transition.
   *
   * ```ts no_run
   * pool.watch().subscribe((children) => render(children));
   * ```
   */
  watch(): ReadonlySignal<SubagentState[]> {
    return this.#signal;
  }

  /** Whether any child is working or waiting on an approval decision. */
  get active(): boolean {
    return this.status().some((s) => s.status === 'working' || s.status === 'awaiting_approval');
  }

  /**
   * Send a message from the parent. An `awaiting_input` child is resumed
   * with it; any other settled child starts a new run on its thread with
   * the message as the user turn. Throws while the child is `working`
   * (no mid-run steering) or `awaiting_approval` (use `approve()` /
   * `reject()`).
   *
   * ```ts no_run
   * pool.send('sa_1', 'Also check the test helpers.');
   * ```
   */
  send(id: string, text: string): void {
    const child = this.#require(id);
    if (typeof text !== 'string' || text === '') {
      throw new TypeError('subagent message must be a non-empty string');
    }
    const state = snapshot(child);
    if (state.status === 'working') {
      throw new Error(`Subagent ${id} is working; wait for it to settle or cancel it first`);
    }
    if (state.status === 'awaiting_approval') {
      throw new Error(`Subagent ${id} is waiting for a tool approval; approve or reject it first`);
    }
    if (state.status === 'awaiting_input') {
      const { runId, input } = state;
      this.#drive(child, (opts) =>
        Session.resumeSuspended({
          ...opts,
          runId: runId!,
          resumeToken: input!.token,
          value: text,
        }),
      );
      return;
    }
    this.#drive(child, (opts) => session(opts).start(text, { signal: opts.signal }));
  }

  #pendingApproval(id: string): { child: Child; runId: string; token: string } {
    const child = this.#require(id);
    const state = snapshot(child);
    if (state.status !== 'awaiting_approval') {
      throw new Error(`Subagent ${id} has no pending approval`);
    }
    return { child, runId: state.runId!, token: state.approval!.token };
  }

  /**
   * Approve a child's pending gated tool call and continue its run.
   * `opts.approval` is forwarded to the tool's execution context.
   */
  approve(id: string, opts: { approval?: unknown } = {}): void {
    const { child, runId, token } = this.#pendingApproval(id);
    this.#drive(child, (session) =>
      Session.approveSuspended({
        ...session,
        runId,
        resumeToken: token,
        ...(opts.approval !== undefined ? { approval: opts.approval } : {}),
      }),
    );
  }

  /** Reject a child's pending gated tool call with a model-visible reason. */
  reject(id: string, reason?: string): void {
    const { child, runId, token } = this.#pendingApproval(id);
    this.#drive(child, (session) =>
      Session.rejectSuspended({
        ...session,
        runId,
        resumeToken: token,
        ...(reason !== undefined ? { reason } : {}),
      }),
    );
  }

  /**
   * Accept a child's finished run. Only valid while `awaiting_review`; the
   * child shows `done` until a later `send()` revives it.
   */
  async finalize(id: string): Promise<SubagentState> {
    const child = this.#require(id);
    const state = snapshot(child);
    if (state.status !== 'awaiting_review') {
      throw new Error(`Subagent ${id} is ${state.status}; only awaiting_review can be finalized`);
    }
    await this.#updateRecord(id, (record) => {
      record.closed = { runId: state.runId!, as: 'done' };
    });
    this.#publish();
    return snapshot(child);
  }

  /**
   * Cancel a child. A working run is aborted and commits a `cancelled`
   * checkpoint; a child waiting on approval, input, or review is closed as
   * `cancelled` without touching its run. Finished and failed children are
   * left as they are. Resolves once the child is no longer working.
   */
  async cancel(id: string): Promise<SubagentState> {
    const child = this.#require(id);
    if (child.live) {
      child.abort!.abort();
      await this.waitForSettled({ ids: [id], includeApprovals: true });
      return snapshot(child);
    }
    const state = snapshot(child);
    const waiting =
      state.status === 'awaiting_approval' ||
      state.status === 'awaiting_input' ||
      state.status === 'awaiting_review';
    if (waiting) {
      await this.#updateRecord(id, (record) => {
        record.closed = { runId: state.runId!, as: 'cancelled' };
      });
      this.#publish();
    }
    return snapshot(child);
  }

  /**
   * Wait until children settle: `awaiting_input`, `awaiting_review`, `done`,
   * `failed`, or `cancelled`. A pending approval counts as unsettled — a
   * human decision is part of the work — unless `includeApprovals` is set.
   *
   * `mode: 'all'` (the default) resolves when every targeted child has
   * settled, `'any'` when one has. Resolves immediately with no targets and
   * rejects when `signal` aborts. Resolves with the settled targets.
   */
  async waitForSettled(
    opts: {
      ids?: string[];
      mode?: 'all' | 'any';
      includeApprovals?: boolean;
      signal?: AbortSignal;
    } = {},
  ): Promise<SubagentState[]> {
    const ids = opts.ids ?? [...this.#children.keys()];
    for (const id of ids) this.#require(id);
    const isSettled = (state: SubagentState) =>
      SETTLED.has(state.status) ||
      (opts.includeApprovals === true && state.status === 'awaiting_approval');
    for (;;) {
      opts.signal?.throwIfAborted();
      const states = ids.map((id) => this.status(id));
      const settled = states.filter(isSettled);
      const complete =
        states.length === 0 ||
        (opts.mode === 'any' ? settled.length > 0 : settled.length === states.length);
      if (complete) return settled;
      await new Promise<void>((resolve) => {
        const wake = () => {
          opts.signal?.removeEventListener('abort', wake);
          this.#waiters.delete(wake);
          resolve();
        };
        this.#waiters.add(wake);
        opts.signal?.addEventListener('abort', wake, { once: true });
      });
    }
  }

  /** Render a child's committed conversation; empty before its first checkpoint. */
  async history(id: string): Promise<ModelMessage[]> {
    const child = this.#require(id);
    const thread = await loadConversationThread(this.#opts.store, child.record.threadId);
    if (!thread?.historyRevisionId) return [];
    const history = await loadConversationHistory(this.#opts.store, thread.historyRevisionId);
    return history?.render() ?? [];
  }
}

/** The records namespace shared by every pool in a store. */
function recordStore(store: AtomicStore): AtomicStore {
  return store.namespace('fino:ai/subagents:v1');
}

/** Key prefix of one pool's records. */
function poolPrefix(id: string): string {
  return `${encodeURIComponent(id)}/`;
}

/**
 * Delete every sub-agent record of pool `id` and return the children's thread
 * ids, oldest first, so the caller can delete those threads too.
 *
 * Use it when the pool's owner is being deleted. Without the records, a later
 * `SubagentPool.open()` with the same id starts empty instead of re-driving
 * those children. The children's conversation threads and runs are not
 * touched. Do not call it while a pool with this id is open.
 *
 * ```ts no_run
 * import { deleteSubagentRecords } from 'fino:ai/subagents';
 * import { deleteConversationThread } from 'fino:ai/session';
 *
 * for (const threadId of await deleteSubagentRecords(store, 'ticket-42')) {
 *   await deleteConversationThread(store, threadId);
 * }
 * ```
 */
export async function deleteSubagentRecords(store: AtomicStore, id: string): Promise<string[]> {
  if (typeof id !== 'string' || id === '') {
    throw new TypeError('subagent pool id must be a non-empty string');
  }
  const records = recordStore(store);
  const entries = await records.list<SubagentRecord>({ prefix: poolPrefix(id) });
  entries.sort((a, b) => a.value.index - b.value.index);
  for (const entry of entries) await records.delete(entry.key);
  return entries.map((entry) => entry.value.threadId);
}

function describeState(state: SubagentState): string {
  const parts = [`${state.id} (${state.name}) [${state.status}]`];
  if (state.report !== undefined) parts.push(`report: ${state.report}`);
  else if (state.text) parts.push(`last: ${state.text.slice(0, 200)}`);
  if (state.input?.reason !== undefined) parts.push(`needs: ${state.input.reason}`);
  if (state.approval) parts.push(`awaiting approval of ${state.approval.request.toolName}`);
  if (state.error !== undefined) parts.push(`error: ${state.error}`);
  return parts.join(' | ');
}

/**
 * The parent-side tool set for a pool.
 *
 * `subagent_spawn` returns an id at once; `subagent_wait` blocks inside the
 * tool call, which keeps the parent's turn active while children work;
 * `subagent_send` answers or revives a child; `subagent_finalize` accepts a
 * finished child; `subagent_cancel` stops one; `subagent_status` reads state.
 * Misuse — an unknown id, sending to a working child — returns an error
 * result the model can recover from rather than failing the parent run.
 *
 * ```ts no_run
 * const parent = agent({ model, tools: [...workspaceTools, ...subagentTools(pool)] });
 * ```
 */
export function subagentTools(pool: SubagentPool): Tool[] {
  const attempt = async (work: () => Promise<string> | string) => {
    try {
      return await work();
    } catch (error) {
      return { content: message(error), isError: true };
    }
  };
  return [
    defineTool<{ task: string; name?: string; model?: string; readOnly?: boolean }>({
      name: 'subagent_spawn',
      description:
        'Spawn a sub-agent to work on one focused task concurrently. Returns its id at once; ' +
        'it starts working right away. Give it a complete, self-contained task prompt. Omit ' +
        'model to use your own model.',
      parameters: v.object({
        task: v.string().describe('Complete task prompt for the sub-agent'),
        name: v.string().optional().describe('Short display name, e.g. "research-http"'),
        model: v.string().optional().describe('Model id override; defaults to your model'),
        readOnly: v.boolean().optional().describe('Restrict the sub-agent to read-only tools'),
      }),
      execute: (args) => attempt(async () => (await pool.spawn(args)).id),
    }),
    defineTool<{ id?: string }>({
      name: 'subagent_status',
      description:
        'Check sub-agent progress. Without an id, lists every sub-agent with its status and ' +
        'latest report or reply.',
      parameters: v.object({ id: v.string().optional().describe('Sub-agent id; omit for all') }),
      execute: ({ id }) =>
        attempt(() => {
          const states = id === undefined ? pool.status() : [pool.status(id)];
          return states.length === 0 ? 'No subagents.' : states.map(describeState).join('\n');
        }),
    }),
    defineTool<{ id: string; message: string }>({
      name: 'subagent_send',
      description:
        'Send a message to a sub-agent that is not working: answers its question, or starts ' +
        'a new run on its existing conversation when it is awaiting review, finalized, ' +
        'failed, or cancelled. Prefer this over spawning a fresh sub-agent without context.',
      parameters: v.object({
        id: v.string().describe('Sub-agent id'),
        message: v.string().describe('Instruction, answer, or feedback for the sub-agent'),
      }),
      execute: ({ id, message: text }) =>
        attempt(() => {
          pool.send(id, text);
          return `Sent to ${id}.`;
        }),
    }),
    defineTool<{ ids?: string[]; mode?: 'all' | 'any' }>({
      name: 'subagent_wait',
      description:
        'Block until sub-agents settle (finish, fail, ask a question, or are cancelled). Mode ' +
        '"all" (default) waits for every listed (or every) sub-agent; "any" returns on the ' +
        'first. Review each result, then subagent_finalize it or subagent_send follow-ups.',
      parameters: v.object({
        ids: v.array(v.string()).optional().describe('Sub-agent ids; omit for all'),
        mode: v.enum(['all', 'any']).optional().describe('Wait for all (default) or any'),
      }),
      execute: ({ ids, mode }, ctx) =>
        attempt(async () => {
          const settled = await pool.waitForSettled({
            ...(ids !== undefined ? { ids } : {}),
            ...(mode !== undefined ? { mode } : {}),
            signal: ctx.signal,
          });
          return settled.length === 0
            ? 'No subagents to wait for.'
            : settled.map(describeState).join('\n');
        }),
    }),
    defineTool<{ id: string }>({
      name: 'subagent_finalize',
      description:
        "Accept a sub-agent's finished run. Only valid while it is awaiting review; it can " +
        'still be revived later with subagent_send.',
      parameters: v.object({ id: v.string().describe('Sub-agent id') }),
      execute: ({ id }) =>
        attempt(async () => {
          await pool.finalize(id);
          return `Finalized ${id}.`;
        }),
    }),
    defineTool<{ id: string }>({
      name: 'subagent_cancel',
      description: "Cancel a sub-agent's current run or pending question. Its transcript is kept.",
      parameters: v.object({ id: v.string().describe('Sub-agent id') }),
      execute: ({ id }) => attempt(async () => describeState(await pool.cancel(id))),
    }),
  ];
}
