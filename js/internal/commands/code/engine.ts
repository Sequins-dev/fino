/**
 * internal:commands/code/engine — turns, approvals, and sub-agents for `fino code`.
 *
 * `CodeEngine` is the coding agent without its presentation. It composes the
 * reusable AI layers rather than owning state of its own:
 *
 * - each thread is a `fino:ai/session` conversation in one `AtomicStore`, so
 *   history, runs, suspensions, and crash recovery are the session layer's;
 * - titles and seen markers are `fino:ai/threads` metadata;
 * - the tools are `fino:ai/tools` bounded to the project root, Fino's own
 *   commands from `internal:commands/code/fino-tools`, and the
 *   `fino:ai/subagents` pool opened on the same thread id.
 *
 * The agent is rebuilt for every run, so the mode decides the tool set and
 * approval policy of each run while the durable thread keeps the
 * conversation.
 *
 * ## Turns
 *
 * A turn is not one parent run. When the parent's run finishes while
 * sub-agents are still working, the engine waits for them and continues the
 * thread with a settlement message so the parent reviews every report,
 * failure, or question. The turn ends when the parent is done and no
 * sub-agent is working or awaiting its review, or after
 * `MAX_SETTLEMENT_RUNS` such continuations.
 *
 * Approvals stop a turn wherever they arise. A gated parent tool suspends its
 * run; a gated sub-agent tool parks the turn once its siblings stop working.
 * Either way the turn returns `suspended` with the pending approvals, and
 * `decide()` answers one and carries the turn on.
 *
 * ```ts no_run
 * import { CodeEngine, createCodeModel } from 'internal:commands/code/engine';
 * import { memoryStore } from 'fino:store';
 * import { env } from 'fino:process';
 *
 * const engine = await CodeEngine.open({
 *   cwd: '/repo',
 *   store: memoryStore(),
 *   model: createCodeModel({ env }),
 *   mode: 'build',
 * });
 * let turn = await engine.runTurn('Rename the helper and update its tests.');
 * while (turn.status === 'suspended' && turn.approvals.length > 0) {
 *   turn = await engine.decide(turn.approvals[0]!, { approved: true });
 * }
 * ```
 */
import { agent, type Agent } from 'fino:ai/agent';
import {
  anthropic,
  anthropicProvider,
  openai,
  openaiProvider,
  type Model,
  type ModelInfo,
  type ModelMessage,
  type ModelProvider,
} from 'fino:ai/model';
import { Budget } from 'fino:ai/budget';
import { PRICING, resolvePricing } from 'fino:ai/context';
import type { AgentEvent, ToolApprovalRequest } from 'fino:ai/runtime';
import {
  Session,
  deleteConversationThread,
  listConversationThreads,
  loadAgentRun,
  loadConversationHistory,
  loadConversationThread,
  session,
  type RunResult,
  type RunState,
  type SessionOptions,
} from 'fino:ai/session';
import {
  SubagentPool,
  deleteSubagentRecords,
  subagentTools,
  type SubagentSpec,
  type SubagentState,
} from 'fino:ai/subagents';
import {
  deleteThreadInfo,
  listThreadSummaries,
  loadThreadInfo,
  markThreadSeen,
  updateThreadInfo,
  type ThreadSummary,
} from 'fino:ai/threads';
import { createWorkspaceTools } from 'fino:ai/tools';
import { execPath } from 'fino:process';
import type { Tool } from 'fino:ai/tool';
import type { AtomicStore } from 'fino:store';
import {
  createFinoTools,
  resolveFinoToolHost,
  type FinoToolHost,
} from 'internal:commands/code/fino-tools';
import { codeSystemPrompt } from 'internal:commands/code/prompt';

/**
 * How much a session may do without asking: `plan` withholds the mutating
 * tools, `build` offers them behind approval, and `auto` runs them
 * unattended. Sub-agents follow the mode in effect when their run is driven;
 * in `plan` they are read-only whatever they asked for.
 */
export type CodeMode = 'plan' | 'build' | 'auto';

/** Upper bound on settlement continuations within one turn. */
export const MAX_SETTLEMENT_RUNS = 25;

const TITLE_LENGTH = 60;
const THREAD_PREFIX = 'code-';

/** Options for `CodeEngine.open()`. */
export interface CodeEngineOptions {
  /** Absolute project root; every tool is bounded to it. */
  cwd: string;
  /** Store holding threads, runs, metadata, and sub-agent records. */
  store: AtomicStore;
  /** Model for the parent agent and for sub-agents that name none. */
  model: Model;
  /**
   * Build the model a sub-agent names in `subagent_spawn`. Without it a
   * sub-agent that names a model fails with an explanatory error.
   */
  resolveModel?: (id: string) => Model | Promise<Model>;
  /** Permission level; defaults to `build`. */
  mode?: CodeMode;
  /** Thread to continue; defaults to a new `code-…` thread id. */
  threadId?: string;
  /** Observer for every sub-agent's live events, tagged with its id. */
  onSubagentEvent?: (id: string, event: AgentEvent) => void;
  /**
   * Fino binary whose `doc`, `lint`, `fmt`, `test` and `bench` commands are
   * offered as tools, or `false` to omit them. Defaults to this process's
   * executable.
   */
  finoPath?: string | false;
  /**
   * Spend limit shared by the parent and every sub-agent this engine drives.
   * Each model call is checked against it before it is made.
   */
  budget?: Budget;
}

/** A gated tool call waiting for the user. */
export interface PendingApproval {
  /** `main` for the parent agent, otherwise the sub-agent id. */
  agent: string;
  /** Resume token of the suspended run. */
  token: string;
  /** Tool call awaiting the decision. */
  request: ToolApprovalRequest;
}

/** The user's answer to a `PendingApproval`. */
export type ApprovalDecision = { approved: true } | { approved: false; reason?: string };

/** How a turn ended, or why it stopped. */
export interface TurnResult {
  /** `suspended` means the turn waits on `approvals` (or on parent input). */
  status: 'done' | 'suspended' | 'error' | 'cancelled';
  /** The parent's final text when `done`. */
  text?: string;
  /** Failure message when `error`. */
  error?: string;
  /** Pending approvals when `suspended`; empty otherwise. */
  approvals: PendingApproval[];
  /** Suspension reason when the parent suspended for something else. */
  reason?: string;
}

/** Per-call hooks for driving a turn. */
export interface TurnHooks {
  /** Observer for the parent agent's live events. */
  onEvent?: ((event: AgentEvent) => void) | undefined;
  /** Aborts the parent run and any wait on sub-agents. */
  signal?: AbortSignal | undefined;
}

/** Options for `createCodeModel()`. */
export interface CodeModelOptions {
  /** Model id; defaults to `FINO_CODE_MODEL`, then the provider default. */
  model?: string | undefined;
  /** `anthropic` or `openai`; inferred from the id and credentials. */
  provider?: string | undefined;
  /**
   * Environment holding `ANTHROPIC_API_KEY`, `OPENAI_API_KEY`,
   * `OPENAI_BASE_URL`, and `FINO_CODE_MODEL`.
   */
  env: Readonly<Record<string, string | undefined>>;
}

/**
 * Construct the model `fino code` should use from explicit choices and
 * credentials.
 *
 * An explicit `provider` must be `anthropic` or `openai` and have
 * credentials. Otherwise a `claude…` id selects Anthropic, any other id
 * selects OpenAI (or an OpenAI-compatible server at `OPENAI_BASE_URL`), and
 * with no id Anthropic is preferred when its key is set. A base URL without
 * `OPENAI_API_KEY` is treated as a local server that needs no key.
 *
 * ```ts no_run
 * import { createCodeModel } from 'internal:commands/code/engine';
 *
 * const local = createCodeModel({
 *   model: 'qwen2.5-coder',
 *   env: { OPENAI_BASE_URL: 'http://127.0.0.1:8080/v1' },
 * });
 * ```
 */
export function createCodeModel(opts: CodeModelOptions): Model {
  const { env } = opts;
  const id = opts.model ?? env.FINO_CODE_MODEL;
  const hasAnthropic = Boolean(env.ANTHROPIC_API_KEY);
  const hasOpenAI = Boolean(env.OPENAI_API_KEY || env.OPENAI_BASE_URL);
  let provider = opts.provider;
  if (provider !== undefined && provider !== 'anthropic' && provider !== 'openai') {
    throw new TypeError(`fino code: unknown provider "${provider}" (use anthropic or openai)`);
  }
  if (provider === undefined) {
    if (id !== undefined) provider = id.startsWith('claude') ? 'anthropic' : 'openai';
    else if (hasAnthropic) provider = 'anthropic';
    else if (hasOpenAI) provider = 'openai';
    else {
      throw new Error(
        'fino code: no model provider configured; set ANTHROPIC_API_KEY, OPENAI_API_KEY, or OPENAI_BASE_URL',
      );
    }
  }
  if (provider === 'anthropic') {
    if (!hasAnthropic) throw new Error('fino code: ANTHROPIC_API_KEY is not set');
    return anthropic({
      apiKey: env.ANTHROPIC_API_KEY!,
      ...(id ? { model: id } : {}),
    });
  }
  if (!hasOpenAI) throw new Error('fino code: OPENAI_API_KEY or OPENAI_BASE_URL is not set');
  return openai({
    apiKey: env.OPENAI_API_KEY || 'local',
    ...(env.OPENAI_BASE_URL ? { baseUrl: env.OPENAI_BASE_URL } : {}),
    ...(id ? { model: id } : {}),
  });
}

/** Models `fino code` can switch between, from the configured providers. */
export interface CodeModelCatalog {
  /**
   * Available models from every configured provider, cached after the first
   * call unless `refresh` is set. A provider whose listing fails is reported
   * in `errors` rather than failing the others.
   */
  list(refresh?: boolean): Promise<{ models: ModelInfo[]; errors: string[] }>;
  /**
   * Build the model for `id`. A listed id uses its provider; an unlisted one
   * is resolved the way `--model` is. Refuses an unpriced model under a
   * spend limit.
   */
  create(id: string, provider?: string): Promise<Model>;
}

/**
 * The model catalog for a `fino code` run: Anthropic when `ANTHROPIC_API_KEY`
 * is set, and OpenAI (or the server at `OPENAI_BASE_URL`) when that or
 * `OPENAI_API_KEY` is.
 *
 * ```ts no_run
 * import { createCodeModelCatalog } from 'internal:commands/code/engine';
 * import { env } from 'fino:process';
 *
 * const catalog = createCodeModelCatalog({ env });
 * const { models } = await catalog.list();
 * const model = await catalog.create(models[0]!.id, models[0]!.provider);
 * ```
 */
export function createCodeModelCatalog(opts: {
  env: Readonly<Record<string, string | undefined>>;
  /** Set when a spend limit applies, so only priced models are offered. */
  priced?: boolean;
}): CodeModelCatalog {
  const { env } = opts;
  const providers: ModelProvider[] = [];
  if (env.ANTHROPIC_API_KEY) providers.push(anthropicProvider({ apiKey: env.ANTHROPIC_API_KEY }));
  if (env.OPENAI_API_KEY || env.OPENAI_BASE_URL) {
    providers.push(
      openaiProvider({
        apiKey: env.OPENAI_API_KEY || 'local',
        ...(env.OPENAI_BASE_URL ? { baseUrl: env.OPENAI_BASE_URL } : {}),
      }),
    );
  }
  let cached: { models: ModelInfo[]; errors: string[] } | undefined;
  const check = (model: Model) => (opts.priced ? requirePricedModel(model) : model);
  return {
    async list(refresh = false) {
      if (cached && !refresh) return cached;
      const settled = await Promise.allSettled(providers.map((p) => p.listModels()));
      const models: ModelInfo[] = [];
      const errors: string[] = [];
      settled.forEach((result, index) => {
        if (result.status === 'fulfilled') models.push(...result.value);
        else {
          const reason = result.reason instanceof Error ? result.reason.message : result.reason;
          errors.push(`${providers[index]!.provider}: ${String(reason)}`);
        }
      });
      cached = {
        models: opts.priced
          ? models.filter((info) => info.pricing || Object.hasOwn(PRICING, info.id))
          : models,
        errors,
      };
      return cached;
    },
    async create(id, provider) {
      const listed = cached?.models.find(
        (info) => info.id === id && (provider === undefined || info.provider === provider),
      );
      if (listed) return check(await listed.create());
      return check(createCodeModel({ model: id, provider, env }));
    },
  };
}

/**
 * Refuse a model whose spend `resolvePricing()` cannot price (neither the
 * model's own `pricing` nor the built-in table), since a cost limit would
 * otherwise reject it on the first call.
 */
export function requirePricedModel(model: Model): Model {
  if (!resolvePricing(model)) {
    throw new TypeError(
      `fino code: --max-cost cannot price model "${model.name}"; ` +
        `priced models: ${Object.keys(PRICING).join(', ')}`,
    );
  }
  return model;
}

/**
 * Build the spend limit for `--max-cost`: `maxUsd` across the parent and its
 * sub-agents for this engine, failing the model call that would exceed it.
 *
 * ```ts no_run
 * import { createCodeModel, createCostBudget } from 'internal:commands/code/engine';
 * import { env } from 'fino:process';
 *
 * const model = createCodeModel({ env });
 * const budget = createCostBudget(2.5, model);
 * ```
 */
export function createCostBudget(maxUsd: number, model: Model): Budget {
  if (typeof maxUsd !== 'number' || !Number.isFinite(maxUsd) || maxUsd <= 0) {
    throw new TypeError('fino code: --max-cost must be a positive number of US dollars');
  }
  requirePricedModel(model);
  return new Budget({ usd: maxUsd, onExhausted: 'error' });
}

/** Whether `threadId` names a `fino code` parent thread rather than a child. */
export function isCodeThread(threadId: string): boolean {
  return threadId.startsWith(THREAD_PREFIX) && !threadId.includes(':');
}

/**
 * Bound handle for listing, reading, renaming, archiving, and deleting
 * `fino code` sessions stored in one `AtomicStore`.
 *
 * ```ts no_run
 * const sessions = new CodeSessionStore(store);
 * const active = await sessions.list({ archived: false });
 * ```
 */
export class CodeSessionStore {
  readonly #store: AtomicStore;

  /** Bind to an `AtomicStore` holding `fino code` threads and metadata. */
  constructor(store: AtomicStore) {
    this.#store = store;
  }

  /** List `fino code` threads newest first, excluding sub-agent threads. */
  async list(opts: { archived?: boolean } = {}): Promise<ThreadSummary[]> {
    const summaries = await listThreadSummaries(this.#store, { archived: opts.archived ?? false });
    return summaries.filter((summary) => isCodeThread(summary.thread.threadId));
  }

  /**
   * The stored conversation of `threadId` as the model sees it; empty when the
   * thread is unknown or has no history yet.
   */
  async loadHistory(threadId: string): Promise<ModelMessage[]> {
    const thread = await loadConversationThread(this.#store, threadId);
    if (thread?.historyRevisionId === undefined) return [];
    const history = await loadConversationHistory(this.#store, thread.historyRevisionId);
    return history?.render() ?? [];
  }

  /**
   * The sub-agent threads of a `fino code` session, oldest first. A sub-agent's
   * thread id is its session's id, a colon, and its pool id.
   */
  async listSubagentThreads(threadId: string): Promise<string[]> {
    const prefix = `${threadId}:`;
    return (await listConversationThreads(this.#store))
      .filter((thread) => thread.threadId.startsWith(prefix))
      .sort((a, b) => a.createdAt - b.createdAt || a.threadId.localeCompare(b.threadId))
      .map((thread) => thread.threadId);
  }

  /** Set a session's title; an empty title clears it. */
  async rename(threadId: string, title: string): Promise<void> {
    requireCodeThread(threadId);
    const trimmed = title.trim();
    await updateThreadInfo(this.#store, threadId, { title: trimmed === '' ? null : trimmed });
  }

  /** Archive a session, or restore it with `archived` false. */
  async archive(threadId: string, archived: boolean): Promise<void> {
    requireCodeThread(threadId);
    await updateThreadInfo(this.#store, threadId, { archived });
  }

  /**
   * Delete a session from every list: its thread, its metadata, its sub-agent
   * records, and each sub-agent's thread and metadata. Returns whether the
   * session existed.
   */
  async delete(threadId: string): Promise<boolean> {
    requireCodeThread(threadId);
    const children = new Set([
      ...(await deleteSubagentRecords(this.#store, threadId)),
      ...(await this.listSubagentThreads(threadId)),
    ]);
    for (const child of children) {
      await deleteConversationThread(this.#store, child);
      await deleteThreadInfo(this.#store, child);
    }
    const existed = await deleteConversationThread(this.#store, threadId);
    await deleteThreadInfo(this.#store, threadId);
    return existed;
  }
}

/**
 * List `fino code` threads newest first, excluding sub-agent threads.
 *
 * ```ts no_run
 * const sessions = await listCodeSessions(store, { archived: false });
 * ```
 */
export function listCodeSessions(
  store: AtomicStore,
  opts: { archived?: boolean } = {},
): Promise<ThreadSummary[]> {
  return new CodeSessionStore(store).list(opts);
}

/**
 * The stored conversation of `threadId` as the model sees it; empty when the
 * thread is unknown or has no history yet.
 *
 * ```ts no_run
 * const messages = await loadCodeHistory(store, 'code-abc');
 * ```
 */
export function loadCodeHistory(store: AtomicStore, threadId: string): Promise<ModelMessage[]> {
  return new CodeSessionStore(store).loadHistory(threadId);
}

/**
 * The sub-agent threads of a `fino code` session, oldest first. A sub-agent's
 * thread id is its session's id, a colon, and its pool id.
 *
 * ```ts no_run
 * const children = await listSubagentThreads(store, 'code-abc'); // ['code-abc:sa_1']
 * ```
 */
export function listSubagentThreads(store: AtomicStore, threadId: string): Promise<string[]> {
  return new CodeSessionStore(store).listSubagentThreads(threadId);
}

function requireCodeThread(threadId: string): void {
  if (!isCodeThread(threadId)) {
    throw new TypeError(`fino code: "${threadId}" is not a fino code session id`);
  }
}

/**
 * Set a session's title; an empty title clears it.
 *
 * ```ts no_run
 * await renameCodeSession(store, 'code-abc', 'Loader rewrite');
 * ```
 */
export function renameCodeSession(
  store: AtomicStore,
  threadId: string,
  title: string,
): Promise<void> {
  return new CodeSessionStore(store).rename(threadId, title);
}

/**
 * Archive a session, or restore it with `archived` false. Archived sessions
 * are listed only by `listCodeSessions(store, { archived: true })`.
 *
 * ```ts no_run
 * await archiveCodeSession(store, 'code-abc', true);
 * ```
 */
export function archiveCodeSession(
  store: AtomicStore,
  threadId: string,
  archived: boolean,
): Promise<void> {
  return new CodeSessionStore(store).archive(threadId, archived);
}

/**
 * Delete a session from every list: its thread, its metadata, its sub-agent
 * records, and each sub-agent's thread and metadata. Returns whether the
 * session existed.
 *
 * The stored runs and history the threads pointed at are not reclaimed. Do
 * not delete a session open in an engine or running elsewhere; the caller
 * checks that.
 *
 * ```ts no_run
 * await deleteCodeSession(store, 'code-abc');
 * ```
 */
export function deleteCodeSession(store: AtomicStore, threadId: string): Promise<boolean> {
  return new CodeSessionStore(store).delete(threadId);
}

function newThreadId(): string {
  return `${THREAD_PREFIX}${Date.now().toString(36)}-${crypto.randomUUID().slice(0, 8)}`;
}

function titleFrom(input: string): string | undefined {
  const line = input.trim().split('\n', 1)[0]!.trim();
  if (line === '') return undefined;
  return line.length > TITLE_LENGTH ? `${line.slice(0, TITLE_LENGTH - 1)}…` : line;
}

function signalOf(hooks: TurnHooks): { signal?: AbortSignal } {
  return hooks.signal ? { signal: hooks.signal } : {};
}

function isApprovalRequest(payload: unknown): payload is ToolApprovalRequest {
  return (
    typeof payload === 'object' &&
    payload !== null &&
    (payload as { type?: unknown }).type === 'tool_approval'
  );
}

const NEEDS_REVIEW = new Set(['awaiting_review', 'awaiting_input', 'failed']);

/**
 * One `fino code` conversation: a durable parent thread and its sub-agents.
 * Open it with `CodeEngine.open()`; the constructor is private.
 */
export class CodeEngine {
  #opts: CodeEngineOptions;
  #threadId: string;
  #mode: CodeMode;
  #pool!: SubagentPool;
  #finoHost: FinoToolHost | null = null;
  /** Parent run that suspended for approval, answered by `decide()`. */
  #suspendedRunId: string | undefined;
  /** Finished parent run whose turn waits on sub-agent approvals. */
  #parked: RunResult | undefined;
  /** Sub-agent states the parent has already been asked to review. */
  #reviewed = new Set<string>();
  #settlementRuns = 0;
  #model: Model;

  private constructor(opts: CodeEngineOptions) {
    this.#opts = opts;
    this.#threadId = opts.threadId ?? newThreadId();
    this.#mode = opts.mode ?? 'build';
    this.#model = opts.model;
  }

  /**
   * Open the engine on `opts.threadId` (or a new thread) and restore its
   * sub-agent pool, which resumes any sub-agent runs a restart interrupted.
   */
  static async open(opts: CodeEngineOptions): Promise<CodeEngine> {
    if (opts.threadId !== undefined && !isCodeThread(opts.threadId)) {
      throw new TypeError(`fino code: "${opts.threadId}" is not a fino code session id`);
    }
    const engine = new CodeEngine(opts);
    if (opts.finoPath !== false) {
      engine.#finoHost = await resolveFinoToolHost(opts.finoPath ?? execPath);
    }
    engine.#pool = await SubagentPool.open({
      id: engine.#threadId,
      store: opts.store,
      buildAgent: (spec, ctx) => engine.#buildChild(spec, ctx.completeTool),
      ...(opts.onSubagentEvent ? { onEvent: opts.onSubagentEvent } : {}),
    });
    return engine;
  }

  /** Durable thread id of this conversation. */
  get threadId(): string {
    return this.#threadId;
  }

  /** Permission level used for the next run. */
  get mode(): CodeMode {
    return this.#mode;
  }

  /**
   * Change the permission level. It applies from the next run the engine
   * starts, including settlement runs and the sub-agent runs it drives.
   */
  setMode(mode: CodeMode): void {
    if (mode !== 'plan' && mode !== 'build' && mode !== 'auto') {
      throw new TypeError(`fino code: unknown mode "${String(mode)}"`);
    }
    this.#mode = mode;
  }

  /** Model for the parent agent and for sub-agents that name none. */
  get model(): Model {
    return this.#model;
  }

  /**
   * Change the model. Like `setMode()`, it applies from the next run the
   * engine starts: a run already in progress keeps the model it began with,
   * and a resumed approval continues on the new one. The conversation is
   * stored independently of any model, so it carries over unchanged.
   */
  setModel(model: Model): void {
    if (model === null || typeof model !== 'object' || typeof model.name !== 'string') {
      throw new TypeError('fino code: setModel() needs a model');
    }
    this.#model = model;
  }

  /** The conversation so far, as the model sees it; empty for a new thread. */
  messages(): Promise<ModelMessage[]> {
    return loadCodeHistory(this.#opts.store, this.#threadId);
  }

  /** Snapshot of every sub-agent on this thread. */
  subagents(): SubagentState[] {
    return this.#pool.status() as SubagentState[];
  }

  /**
   * Run one turn: the parent run for `input`, then any settlement runs its
   * sub-agents need. Refused while an earlier turn waits on an approval.
   * A run that fails or is aborted ends the turn as `error` or `cancelled`.
   */
  async runTurn(input: string, hooks: TurnHooks = {}): Promise<TurnResult> {
    if (this.#suspendedRunId !== undefined || this.#parked !== undefined) {
      throw new Error('fino code: the previous turn is waiting on an approval');
    }
    this.#settlementRuns = 0;
    return this.#guard(async () => {
      let result: RunResult;
      try {
        result = await this.#startParent(input, hooks);
      } finally {
        await this.#ensureTitle(input);
      }
      return this.#settle(result, hooks);
    });
  }

  /** Answer one pending approval and carry the turn on. */
  async decide(
    approval: PendingApproval,
    decision: ApprovalDecision,
    hooks: TurnHooks = {},
  ): Promise<TurnResult> {
    if (approval.agent === 'main') {
      const runId = this.#suspendedRunId;
      if (runId === undefined) throw new Error('fino code: no parent approval is pending');
      this.#suspendedRunId = undefined;
      const opts = { ...this.#parentOptions(hooks), runId, resumeToken: approval.token };
      return this.#guard(async () =>
        this.#settle(
          decision.approved
            ? await Session.approveSuspended({ ...opts, ...signalOf(hooks) })
            : await Session.rejectSuspended({
                ...opts,
                ...(decision.reason !== undefined ? { reason: decision.reason } : {}),
                ...signalOf(hooks),
              }),
          hooks,
        ),
      );
    }
    const parked = this.#parked;
    if (parked === undefined) throw new Error('fino code: no sub-agent approval is pending');
    this.#parked = undefined;
    if (decision.approved) this.#pool.approve(approval.agent);
    else this.#pool.reject(approval.agent, decision.reason);
    return this.#guard(() => this.#settle(parked, hooks));
  }

  /**
   * Carry on whatever a previous process left unfinished on this thread, or
   * return `null` when there is nothing to recover. A parent run
   * checkpointed `running` is re-driven, a suspended one re-surfaces its
   * approval, and a finished one whose sub-agents still need it resumes the
   * settlement loop. Failed runs are left alone; the next turn moves on.
   */
  async recover(hooks: TurnHooks = {}): Promise<TurnResult | null> {
    this.#settlementRuns = 0;
    const thread = await loadConversationThread(this.#opts.store, this.#threadId);
    const run = thread?.runId ? await loadAgentRun(this.#opts.store, thread.runId) : null;
    if (run?.status === 'running') {
      const opts = { ...this.#parentOptions(hooks), runId: run.runId };
      return this.#guard(async () => this.#settle(await Session.resume(opts), hooks));
    }
    const unfinished =
      run?.status === 'suspended' ||
      (run?.status === 'done' && (this.#pool.active || this.#needsReview().length > 0));
    if (!run || !unfinished) return null;
    return this.#guard(() => this.#settle(this.#resultOf(run), hooks));
  }

  async #guard(work: () => Promise<TurnResult>): Promise<TurnResult> {
    try {
      return await work();
    } catch (error) {
      if (error instanceof Error && error.name === 'AbortError') {
        return this.#finish({ status: 'cancelled', approvals: [] });
      }
      return this.#finish({
        status: 'error',
        approvals: [],
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  #resultOf(run: RunState): RunResult {
    return {
      runId: run.runId,
      status: run.status,
      state: run,
      ...(typeof run.result === 'string' ? { text: run.result } : {}),
    };
  }

  #parentOptions(hooks: TurnHooks): SessionOptions {
    return {
      store: this.#opts.store,
      agent: this.#buildParent(),
      threadId: this.#threadId,
      ...(hooks.onEvent ? { onEvent: hooks.onEvent } : {}),
    };
  }

  #startParent(input: string, hooks: TurnHooks): Promise<RunResult> {
    return session(this.#parentOptions(hooks)).start(input, signalOf(hooks));
  }

  #tools(readOnly: boolean): Tool[] {
    const approval = this.#mode === 'auto' ? 'never' : 'mutations';
    const cwd = this.#opts.cwd;
    const tools = createWorkspaceTools({ cwd, writes: !readOnly, approval });
    if (this.#finoHost === null) return tools;
    return [...tools, ...createFinoTools({ ...this.#finoHost, cwd, readOnly, approval })];
  }

  #budget(): { budget?: Budget } {
    return this.#opts.budget === undefined ? {} : { budget: this.#opts.budget };
  }

  #buildParent(): Agent {
    return agent({
      name: 'fino-code',
      model: this.#model,
      ...this.#budget(),
      instructions: codeSystemPrompt({
        cwd: this.#opts.cwd,
        planMode: this.#mode === 'plan',
        subagents: true,
        finoTools: this.#finoHost !== null,
      }),
      tools: [...this.#tools(this.#mode === 'plan'), ...subagentTools(this.#pool)],
    });
  }

  async #buildChild(spec: SubagentSpec, completeTool: Tool): Promise<Agent> {
    const readOnly = this.#mode === 'plan' || spec.readOnly === true;
    let model = this.#model;
    if (spec.model !== undefined) {
      if (!this.#opts.resolveModel) {
        throw new Error(`fino code: cannot resolve sub-agent model "${spec.model}"`);
      }
      model = await this.#opts.resolveModel(spec.model);
    }
    return agent({
      name: `fino-code:${spec.name ?? 'subagent'}`,
      model,
      ...this.#budget(),
      instructions: codeSystemPrompt({
        cwd: this.#opts.cwd,
        role: 'subagent',
        planMode: readOnly,
        finoTools: this.#finoHost !== null,
      }),
      tools: [...this.#tools(readOnly), completeTool],
    });
  }

  async #ensureTitle(input: string): Promise<void> {
    const title = titleFrom(input);
    if (title === undefined) return;
    if (!(await loadConversationThread(this.#opts.store, this.#threadId))) return;
    const info = await loadThreadInfo(this.#opts.store, this.#threadId);
    if (info.title === undefined)
      await updateThreadInfo(this.#opts.store, this.#threadId, { title });
  }

  #reviewKey(state: SubagentState): string {
    return `${state.id}:${state.runId ?? ''}:${state.status}`;
  }

  #needsReview(): SubagentState[] {
    return this.subagents().filter(
      (state) => NEEDS_REVIEW.has(state.status) && !this.#reviewed.has(this.#reviewKey(state)),
    );
  }

  #childApprovals(): PendingApproval[] {
    const out: PendingApproval[] = [];
    for (const state of this.subagents()) {
      if (state.status === 'awaiting_approval' && state.approval) {
        out.push({ agent: state.id, token: state.approval.token, request: state.approval.request });
      }
    }
    return out;
  }

  #settlementMessage(states: SubagentState[]): string {
    const lines = states.map((state) => {
      this.#reviewed.add(this.#reviewKey(state));
      const detail =
        state.status === 'awaiting_input'
          ? `asks: ${state.input?.reason ?? 'for input'}`
          : (state.report ?? state.error ?? state.text ?? '');
      return `- ${state.id} (${state.name}) [${state.status}] ${detail}`.trimEnd();
    });
    return [
      '[subagent settlement] These sub-agents settled and need your attention.',
      'Accept a report with subagent_finalize, answer or iterate with subagent_send, or report a failure to the user.',
      ...lines,
    ].join('\n');
  }

  async #markSeen(): Promise<void> {
    if (await loadConversationThread(this.#opts.store, this.#threadId)) {
      await markThreadSeen(this.#opts.store, this.#threadId);
    }
  }

  async #finish(turn: TurnResult): Promise<TurnResult> {
    await this.#markSeen();
    return turn;
  }

  async #settle(initial: RunResult, hooks: TurnHooks): Promise<TurnResult> {
    let result = initial;
    for (;;) {
      if (result.status === 'suspended') {
        const suspended = result.state.suspendedOn;
        if (suspended && isApprovalRequest(suspended.payload)) {
          this.#suspendedRunId = result.runId;
          return {
            status: 'suspended',
            approvals: [{ agent: 'main', token: suspended.token, request: suspended.payload }],
          };
        }
        // Nothing here can answer another kind of suspension, so it ends the
        // turn without blocking the next one.
        return this.#finish({
          status: 'suspended',
          approvals: [],
          ...(suspended?.reason !== undefined ? { reason: suspended.reason } : {}),
        });
      }
      if (result.status !== 'done') {
        return this.#finish({
          status: result.status === 'running' ? 'error' : result.status,
          approvals: [],
          ...(result.state.error ? { error: result.state.error.message } : {}),
        });
      }
      for (;;) {
        const approvals = this.#childApprovals();
        if (approvals.length > 0) {
          this.#parked = result;
          return { status: 'suspended', approvals };
        }
        const working = this.subagents()
          .filter((state) => state.status === 'working')
          .map((state) => state.id);
        if (working.length === 0) break;
        await this.#pool.waitForSettled({
          ids: working,
          mode: 'any',
          includeApprovals: true,
          ...signalOf(hooks),
        });
      }
      const review = this.#needsReview();
      if (review.length === 0 || this.#settlementRuns >= MAX_SETTLEMENT_RUNS) {
        return this.#finish({
          status: 'done',
          approvals: [],
          ...(result.text !== undefined ? { text: result.text } : {}),
        });
      }
      this.#settlementRuns += 1;
      result = await this.#startParent(this.#settlementMessage(review), hooks);
    }
  }
}
