/**
 * fino:ai/agent-workflow — drive durable agent runs from `fino:workflow`.
 *
 * Agents and workflows share one suspension model. When an agent run
 * suspends — a tool waiting for human approval, or a tool that called
 * `ctx.suspend()` for input — `runAgent()` parks the workflow on a
 * `fino:workflow` signal wait. The pending suspension is recorded in the
 * workflow's state bag (read it with `pendingAgent()`). The decision is an
 * ordinary workflow signal built by `resolveAgent()`, and resuming the
 * workflow continues the agent. Both sides are durable: the agent's history
 * and checkpoints live in the session store, and the workflow's replay log
 * records each advance and each consumed decision. A process can stop while
 * the agent is suspended and resume later through `Workflow.resume()`.
 *
 * ## Decisions
 *
 * Every suspension waits on its own signal name, which includes the
 * suspension's single-use token, so a decision always names the suspension
 * it answers. `Workflow.signal()` refuses a decision for any other
 * suspension — a stale approval can never approve a newer tool call.
 * `resolveAgent()` validates the decision before sending it. A malformed
 * decision that still arrives (sent without `resolveAgent()`) is ignored:
 * the workflow keeps waiting, and the reason is recorded on the pending
 * suspension as `ignored`.
 *
 * Each suspension also has a deadline (`timeout`, 24 hours by default). An
 * expired tool approval is rejected, so the model sees that the tool did not
 * run. An expired input request cancels the agent run and `runAgent()` throws
 * an `AgentDecisionTimeoutError`. Pass `timeout: 'unbounded'` to wait forever.
 *
 * ## Delivery guarantees
 *
 * Each advance is one checkpointed `ctx.step()` whose body is idempotent
 * against the session store. The agent's thread id derives from the workflow
 * run, so a replayed step finds the run it already started, an interrupted
 * run is re-driven from its last checkpoint, and a decision whose suspension
 * was already resolved is not applied again. Decisions are therefore applied
 * exactly once. Tools are at-least-once: a crash after a tool ran but before
 * the session checkpointed its result runs that tool again on resume, so
 * tools with side effects should be idempotent (see the "Idempotency and Side
 * Effects" section of the Complex Tools guide).
 *
 * ## Versioning
 *
 * Each run first checkpoints its checkpoint format version, and a replay
 * checks it before reading any other checkpoint, so a runtime that cannot read
 * a run's checkpoints throws an `AgentWorkflowVersionError`.
 *
 * Checkpoints also carry a fingerprint of the agent's tool names plus the
 * optional `version` string. Before new work runs against a checkpoint —
 * waiting for or applying a decision, or re-driving the agent — a fingerprint
 * that no longer matches (for example after a deploy removed the tool a
 * pending approval names) throws an `AgentWorkflowVersionError` instead of
 * applying a decision to a different agent. Replaying checkpoints that need
 * no new work, such as a run that already finished, does not check it. Bump
 * `version` when behavior changes without a tool-name change.
 *
 * ```ts no_run
 * import { agent } from 'fino:ai/agent';
 * import { anthropic } from 'fino:ai/model';
 * import { pendingAgent, resolveAgent, runAgent } from 'fino:ai/agent-workflow';
 * import { sqliteStore } from 'fino:store';
 * import { workflow } from 'fino:workflow';
 *
 * const store = await sqliteStore({ path: './app.db' });
 * const bot = agent({ model: anthropic(), tools: [deployTool] });
 *
 * const release = workflow({
 *   id: 'release',
 *   async run(ctx, input: { version: string }) {
 *     const result = await runAgent(ctx, {
 *       id: 'deployer',
 *       store,
 *       agent: bot,
 *       input: `Deploy ${input.version}`,
 *       timeout: '4h',
 *     });
 *     return result.text;
 *   },
 * });
 *
 * const run = await release.start({ version: '1.2.0' }, { store });
 * // ...later, possibly in another process:
 * const pending = await pendingAgent({ store, runId: run.runId, id: 'deployer' });
 * await release.signal(
 *   resolveAgent({ store, runId: run.runId, id: 'deployer', token: pending!.token, approved: true }),
 * );
 * await release.resume({ store, runId: run.runId });
 * ```
 */
import {
  Session,
  listAgentRuns,
  loadAgentRun,
  loadConversationThread,
  session as createSession,
  type RunState,
  type SessionOptions,
  type SuspendReason,
} from 'fino:ai/session';
import type { AgentEvent } from 'fino:ai/runtime';
import type { Usage } from 'fino:ai/model';
import type { AtomicStore, Store } from 'fino:store';
import { parseDurationMs } from 'internal:duration';
import { loadWorkflowRun, type WorkflowContext, type WorkflowSignalOptions } from 'fino:workflow';

/**
 * Checkpoint format version; bump when `Advance` or step naming changes. Only
 * the `#format` step's name must never change, so a replay always reaches it.
 */
const FORMAT = 1;
const DEFAULT_TIMEOUT_MS = 24 * 60 * 60 * 1000;

/** Options for `runAgent()`. */
export interface RunAgentOptions {
  /**
   * Agent id, unique within the workflow run. It names the step checkpoints,
   * the signals, and the state-bag key, so keep it stable across deploys.
   */
  id: string;
  /** Session store holding the agent's history and run checkpoints. */
  store: AtomicStore;
  /** Agent to drive. It is rebuilt by the workflow code on every replay. */
  agent: SessionOptions['agent'];
  /** First user message for the agent run. */
  input: string;
  /**
   * How long each suspension may wait for its decision: milliseconds, a
   * duration string such as `'4h'`, or `'unbounded'`. Defaults to 24 hours.
   */
  timeout?: number | string;
  /**
   * Application version of the agent's behavior, folded into the checkpoint
   * fingerprint alongside its tool names.
   */
  version?: string;
  /** Observer for live agent events. Replayed steps emit nothing. */
  onEvent?: (event: AgentEvent) => void;
}

/**
 * A decision for a suspended agent. `token` names the suspension it answers.
 *
 * For a tool-approval suspension, send a boolean `approved` (with an optional
 * `approval` value or rejection `reason`). For any other suspension, send
 * `value`, which becomes the suspended tool's result.
 */
export type AgentDecision = { token: string } & (
  | { approved: true; approval?: unknown }
  | { approved: false; reason?: string }
  | { value: unknown }
);

/** Settled result of `runAgent()`. */
export interface AgentWorkflowResult {
  /** The agent run id in the session store. */
  runId: string;
  /** The agent thread id, derived from the workflow run and agent id. */
  threadId: string;
  /** Final assistant text, when the run produced text. */
  text?: string;
  /** Token usage of the run. */
  usage: Usage;
}

/** Pending suspension recorded in the workflow state bag while parked. */
export interface PendingAgentSuspension extends SuspendReason {
  /** The agent run that is suspended. */
  runId: string;
  /** What kind of decision the suspension needs. */
  kind: 'approval' | 'input';
  /** Absolute deadline in Unix milliseconds, absent when unbounded. */
  deadline?: number;
  /** Why the last delivered decision was ignored, when one was. */
  ignored?: string;
}

/** Raised when a suspension's deadline passes for an input request. */
export class AgentDecisionTimeoutError extends Error {
  /** The agent id. */
  readonly agentId: string;
  /** The suspension token that expired. */
  readonly token: string;
  /** Create the timeout error. */
  constructor(agentId: string, token: string) {
    super(`Agent ${agentId} input request ${token} timed out`);
    this.name = 'AgentDecisionTimeoutError';
    this.agentId = agentId;
    this.token = token;
  }
}

/** Raised when persisted checkpoints do not match the current agent. */
export class AgentWorkflowVersionError extends Error {
  /** Create the version error. */
  constructor(message: string) {
    super(message);
    this.name = 'AgentWorkflowVersionError';
  }
}

/** JSON-safe summary each advance checkpoints into the workflow replay log. */
interface Advance {
  format: number;
  fingerprint: string;
  runId: string;
  status: RunState['status'];
  usage: Usage;
  text?: string;
  error?: string;
  suspendedOn?: SuspendReason;
}

/** Signal name a workflow waits on for suspension `token` of agent `id`. */
export function agentSignalName(id: string, token: string): string {
  return `fino:ai/agent:${id}:${token}`;
}

/** State-bag key holding agent `id`'s pending suspension while parked. */
export function agentStateKey(id: string): string {
  return `fino:ai/agent:${id}`;
}

/** Read agent `id`'s pending suspension from workflow run `runId`, if parked. */
export async function pendingAgent(opts: {
  store: Store;
  runId: string;
  id: string;
}): Promise<PendingAgentSuspension | null> {
  const run = await loadWorkflowRun(opts.store, opts.runId);
  const pending = run?.state[agentStateKey(opts.id)];
  return pending ? (structuredClone(pending) as PendingAgentSuspension) : null;
}

/** Why `decision` cannot answer a suspension of `kind`, or `null` if it can. */
function decisionProblem(decision: unknown, kind: 'approval' | 'input'): string | null {
  if (decision === null || typeof decision !== 'object') return 'decision must be an object';
  const record = decision as Record<string, unknown>;
  if (typeof record.token !== 'string' || record.token === '') return 'decision needs a token';
  if (kind === 'approval') {
    if (typeof record.approved !== 'boolean') return 'approval decisions need a boolean approved';
    if (record.reason !== undefined && typeof record.reason !== 'string') {
      return 'reason must be a string';
    }
    return null;
  }
  if (!Object.hasOwn(record, 'value')) return 'input decisions need a value';
  return null;
}

/**
 * Build the `Workflow.signal()` options that deliver a decision to agent `id`
 * of workflow run `runId`. Throws `TypeError` for a malformed decision.
 * `Workflow.signal()` then refuses it unless the run is waiting on exactly
 * that suspension.
 */
export function resolveAgent(
  opts: { store: Store; runId: string; id: string } & AgentDecision,
): WorkflowSignalOptions {
  const { store, runId, id, ...decision } = opts;
  const kind = 'value' in decision ? 'input' : 'approval';
  const problem = decisionProblem(decision, kind);
  if (problem) throw new TypeError(`Invalid agent decision: ${problem}`);
  return { store, runId, name: agentSignalName(id, decision.token), payload: decision };
}

function timeoutMs(timeout: RunAgentOptions['timeout']): number | null {
  if (timeout === undefined) return DEFAULT_TIMEOUT_MS;
  if (timeout === 'unbounded') return null;
  const ms = typeof timeout === 'number' ? timeout : parseDurationMs(timeout);
  if (ms === undefined || !Number.isFinite(ms) || ms <= 0) {
    throw new RangeError(`runAgent timeout must be a positive duration or 'unbounded'`);
  }
  return ms;
}

function fingerprint(opts: RunAgentOptions): string {
  const tools = [...opts.agent.toolNames].sort().join(',');
  return `${opts.version ?? ''}|${tools}`;
}

function summarize(state: RunState, print: string, text?: string): Advance {
  return {
    format: FORMAT,
    fingerprint: print,
    runId: state.runId,
    status: state.status,
    usage: structuredClone(state.usage),
    ...(text !== undefined
      ? { text }
      : typeof state.result === 'string'
        ? { text: state.result }
        : {}),
    ...(state.error ? { error: state.error.message } : {}),
    ...(state.suspendedOn ? { suspendedOn: structuredClone(state.suspendedOn) } : {}),
  };
}

/** The run this agent's thread already has, if any. */
async function existingRun(store: AtomicStore, threadId: string): Promise<RunState | null> {
  const thread = await loadConversationThread(store, threadId);
  if (thread?.runId) return loadAgentRun(store, thread.runId);
  const runs = await listAgentRuns(store, { threadId });
  return runs[0] ?? null;
}

function kindOf(suspendedOn: SuspendReason): 'approval' | 'input' {
  return (suspendedOn.payload as { type?: unknown } | undefined)?.type === 'tool_approval'
    ? 'approval'
    : 'input';
}

type Resolution = { token: string; decision: AgentDecision } | { token: string; expired: true };

/**
 * Advance the agent once: start it, re-drive an interrupted run, or apply a
 * resolution to the suspension identified by its token. Idempotent against
 * the session store, so replaying it after a crash never re-applies a
 * decision.
 */
async function advance(
  ctx: WorkflowContext,
  opts: RunAgentOptions,
  threadId: string,
  print: string,
  resolving?: Resolution,
): Promise<Advance> {
  const session: SessionOptions = {
    store: opts.store,
    agent: opts.agent,
    threadId,
    ...(opts.onEvent ? { onEvent: opts.onEvent } : {}),
  };
  const signal = ctx.signal;
  const run = await existingRun(opts.store, threadId);
  if (!run) {
    const result = await createSession(session).start(opts.input, signal ? { signal } : {});
    return summarize(result.state, print, result.text);
  }
  if (run.status === 'running') {
    const result = await Session.resume({
      ...session,
      runId: run.runId,
      ...(signal ? { signal } : {}),
    });
    return summarize(result.state, print, result.text);
  }
  if (run.status !== 'suspended' || !resolving || run.suspendedOn?.token !== resolving.token) {
    // Terminal, or the resolution was already applied before a crash.
    return summarize(run, print);
  }
  const base = {
    ...session,
    runId: run.runId,
    resumeToken: resolving.token,
    ...(signal ? { signal } : {}),
  };
  const kind = kindOf(run.suspendedOn);
  if ('expired' in resolving) {
    if (kind === 'approval') {
      const result = await Session.rejectSuspended({
        ...base,
        reason: 'approval timed out',
      });
      return summarize(result.state, print, result.text);
    }
    return summarize(await Session.cancelSuspended(base), print);
  }
  const decision = resolving.decision;
  let result;
  if (kind === 'approval' && 'approved' in decision) {
    result = decision.approved
      ? await Session.approveSuspended({ ...base, approval: decision.approval })
      : await Session.rejectSuspended({
          ...base,
          ...(decision.reason !== undefined ? { reason: decision.reason } : {}),
        });
  } else if (kind === 'input' && 'value' in decision) {
    result = await Session.resumeSuspended({ ...base, value: decision.value });
  } else {
    throw new TypeError(`Agent ${opts.id} decision does not match its suspension`);
  }
  return summarize(result.state, print, result.text);
}

/** Agent ids already driven by each workflow drive, to reject duplicates. */
const driven = new WeakMap<WorkflowContext, Set<string>>();

function checkFormat(opts: RunAgentOptions, format: unknown): void {
  if (format !== FORMAT) {
    throw new AgentWorkflowVersionError(
      `Agent ${opts.id} checkpoint has format ${String(format)}; this runtime reads ${FORMAT}`,
    );
  }
}

/** Refuse new work against a checkpoint made by a different agent. */
function checkFingerprint(opts: RunAgentOptions, step: Advance, print: string): void {
  if (step.fingerprint !== print) {
    throw new AgentWorkflowVersionError(
      `Agent ${opts.id} changed since this run was checkpointed ` +
        `(was "${step.fingerprint}", now "${print}"); finish or cancel the run on the old version`,
    );
  }
}

/**
 * Run an agent to completion inside a workflow, parking the workflow on a
 * signal wait whenever the agent suspends.
 *
 * While parked, the workflow waits on `agentSignalName(id, token)` and
 * `ctx.state` holds the pending suspension under `agentStateKey(id)`. Send
 * the decision with `Workflow.signal(resolveAgent(...))`. A run that ends in
 * `error` or `cancelled` throws. Calling `runAgent()` twice with the same
 * `id` in one workflow run throws a `TypeError`.
 */
export async function runAgent(
  ctx: WorkflowContext,
  opts: RunAgentOptions,
): Promise<AgentWorkflowResult> {
  if (typeof opts.id !== 'string' || opts.id === '') {
    throw new TypeError('runAgent id must be a non-empty string');
  }
  const ids = driven.get(ctx) ?? new Set<string>();
  driven.set(ctx, ids);
  if (ids.has(opts.id)) {
    throw new TypeError(`runAgent id "${opts.id}" is already used in this workflow run`);
  }
  ids.add(opts.id);
  const waitMs = timeoutMs(opts.timeout);
  const print = fingerprint(opts);
  const threadId = `${ctx.runId}:${opts.id}`;
  const key = agentStateKey(opts.id);
  checkFormat(opts, await ctx.step(`${key}#format`, () => FORMAT));
  // Step bodies run only when not replayed, so the fingerprint is checked
  // exactly when new work would build on `from`.
  const step = async (name: string, from?: Advance, resolving?: Resolution) => {
    const result = await ctx.step(`${key}#${name}`, () => {
      if (from) checkFingerprint(opts, from, print);
      return advance(ctx, opts, threadId, print, resolving);
    });
    checkFormat(opts, result?.format);
    return result;
  };
  let current = await step('0');
  for (let round = 1; current.status === 'suspended'; round++) {
    const suspendedOn = current.suspendedOn!;
    const kind = kindOf(suspendedOn);
    const parked = current;
    // Recorded even when unbounded, so switching `timeout` modes between
    // deploys never shifts the position of later checkpoints.
    const recorded = await ctx.step(`${key}#${round}:deadline`, () => {
      checkFingerprint(opts, parked, print);
      return waitMs === null ? null : Date.now() + waitMs;
    });
    const deadline = recorded ?? undefined;
    const pending: PendingAgentSuspension = {
      ...suspendedOn,
      runId: current.runId,
      kind,
      ...(deadline !== undefined ? { deadline } : {}),
    };
    let resolving: Resolution | undefined;
    while (!resolving) {
      ctx.state.set(key, pending);
      let decision: unknown;
      try {
        decision = await ctx.waitForSignal(
          agentSignalName(opts.id, suspendedOn.token),
          deadline !== undefined ? { timeout: new Date(deadline) } : {},
        );
      } catch (error) {
        const name = (error as Error)?.name;
        // Parking (fino:workflow's WaitSignal) keeps waiting on this
        // checkpoint, which is new work for the current agent.
        if (name === 'WaitSignal') checkFingerprint(opts, parked, print);
        if (name !== 'TimeoutError') throw error;
        resolving = { token: suspendedOn.token, expired: true };
        break;
      }
      const problem =
        decisionProblem(decision, kind) ??
        ((decision as { token: string }).token === suspendedOn.token
          ? null
          : 'decision token does not match');
      if (problem) {
        pending.ignored = problem;
        continue;
      }
      resolving = { token: suspendedOn.token, decision: decision as AgentDecision };
    }
    ctx.state.clear(key);
    current = await step(String(round), parked, resolving);
    if ('expired' in resolving && kind === 'input') {
      throw new AgentDecisionTimeoutError(opts.id, suspendedOn.token);
    }
  }
  if (current.status !== 'done') {
    throw new Error(
      `Agent ${opts.id} run ${current.runId} ended ${current.status}` +
        (current.error ? `: ${current.error}` : ''),
    );
  }
  return {
    runId: current.runId,
    threadId,
    usage: current.usage,
    ...(current.text !== undefined ? { text: current.text } : {}),
  };
}
