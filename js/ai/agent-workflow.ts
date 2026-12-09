/**
 * fino:ai/agent-workflow — drive durable agent runs from `fino:workflow`.
 *
 * Agents and workflows share one suspension model. When an agent run
 * suspends — a tool waiting for human approval, or a tool that called
 * `ctx.suspend()` for input — `runAgent()` parks the workflow on a
 * `fino:workflow` signal wait. The pending suspension is recorded in the
 * workflow's state bag. Delivering the decision is an ordinary workflow
 * signal (`resolveAgent()` builds it), and resuming the workflow continues
 * the agent. Both sides are durable: the agent's history and checkpoints live
 * in the session store, and the workflow's replay log records each advance
 * and each consumed decision. A process can therefore stop while the agent
 * is suspended and resume later through `Workflow.resume()`.
 *
 * Each advance is one checkpointed `ctx.step()`. Its body is idempotent
 * against the session store. The agent's thread id is derived from the
 * workflow run, so a replayed or re-driven step finds the run it already
 * started instead of starting a second one. An interrupted agent run is
 * re-driven from its last checkpoint, and a decision whose suspension was
 * already resolved is not applied twice.
 *
 * ```ts no_run
 * import { agent } from 'fino:ai/agent';
 * import { anthropic } from 'fino:ai/model';
 * import { resolveAgent, runAgent } from 'fino:ai/agent-workflow';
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
 *     });
 *     return result.text;
 *   },
 * });
 *
 * const run = await release.start({ version: '1.2.0' }, { store });
 * // ...later, possibly in another process:
 * await release.signal(resolveAgent({ store, runId: run.runId, id: 'deployer', approved: true }));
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
import type { WorkflowContext, WorkflowSignalOptions } from 'fino:workflow';

/** Options for `runAgent()`. */
export interface RunAgentOptions {
  /**
   * Agent id, unique within the workflow. It names the step checkpoints,
   * the signal, and the state-bag key, so keep it stable across deploys.
   */
  id: string;
  /** Session store holding the agent's history and run checkpoints. */
  store: AtomicStore;
  /** Agent to drive. It is rebuilt by the workflow code on every replay. */
  agent: SessionOptions['agent'];
  /** First user message for the agent run. */
  input: string;
  /** Observer for live agent events. Replayed steps emit nothing. */
  onEvent?: (event: AgentEvent) => void;
}

/**
 * A decision for a suspended agent, delivered as the workflow signal payload.
 *
 * For a tool-approval suspension, send `approved` (with an optional
 * `approval` value or rejection `reason`). For any other suspension, send
 * `value`, which becomes the suspended tool's result.
 */
export type AgentDecision =
  | { approved: true; approval?: unknown }
  | { approved: false; reason?: string }
  | { value: unknown };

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
}

/** JSON-safe summary each advance checkpoints into the workflow replay log. */
interface Advance {
  runId: string;
  status: RunState['status'];
  usage: Usage;
  text?: string;
  error?: string;
  suspendedOn?: SuspendReason;
}

/** Signal name a workflow waits on while agent `id` is suspended. */
export function agentSignalName(id: string): string {
  return `fino:ai/agent:${id}`;
}

/** State-bag key holding agent `id`'s pending suspension while parked. */
export function agentStateKey(id: string): string {
  return `fino:ai/agent:${id}`;
}

/**
 * Build the `Workflow.signal()` options that deliver `decision` to agent `id`
 * of workflow run `runId`.
 */
export function resolveAgent(
  opts: { store: Store; runId: string; id: string } & AgentDecision,
): WorkflowSignalOptions {
  const { store, runId, id, ...decision } = opts;
  return { store, runId, name: agentSignalName(id), payload: decision };
}

function summarize(state: RunState, text?: string): Advance {
  return {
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

function isApproval(payload: unknown): boolean {
  return (payload as { type?: unknown } | undefined)?.type === 'tool_approval';
}

/**
 * Advance the agent once: start it, re-drive an interrupted run, or apply
 * `decision` to the suspension identified by `token`. Idempotent against the
 * session store, so replaying it after a crash never duplicates work.
 */
async function advance(
  ctx: WorkflowContext,
  opts: RunAgentOptions,
  threadId: string,
  resolving?: { token: string; decision: AgentDecision },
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
    return summarize(result.state, result.text);
  }
  if (run.status === 'running') {
    const result = await Session.resume({
      ...session,
      runId: run.runId,
      ...(signal ? { signal } : {}),
    });
    return summarize(result.state, result.text);
  }
  if (run.status !== 'suspended' || !resolving || run.suspendedOn?.token !== resolving.token) {
    // Terminal, or the decision was already applied before a crash.
    return summarize(run);
  }
  const base = {
    ...session,
    runId: run.runId,
    resumeToken: resolving.token,
    ...(signal ? { signal } : {}),
  };
  const decision = resolving.decision;
  let result;
  if (isApproval(run.suspendedOn.payload)) {
    if (!('approved' in decision)) {
      throw new TypeError(`Agent ${opts.id} is waiting for a tool approval decision`);
    }
    result = decision.approved
      ? await Session.approveSuspended({ ...base, approval: decision.approval })
      : await Session.rejectSuspended({
          ...base,
          ...(decision.reason !== undefined ? { reason: decision.reason } : {}),
        });
  } else {
    if (!('value' in decision)) {
      throw new TypeError(`Agent ${opts.id} is waiting for an input value`);
    }
    result = await Session.resumeSuspended({ ...base, value: decision.value });
  }
  return summarize(result.state, result.text);
}

/**
 * Run an agent to completion inside a workflow, parking the workflow on a
 * signal wait whenever the agent suspends.
 *
 * While parked, the workflow is `waiting` on `agentSignalName(id)`, and
 * `ctx.state` holds the pending suspension under `agentStateKey(id)`: its
 * token, reason, and payload, such as a `ToolApprovalRequest`. Send the
 * decision with `Workflow.signal(resolveAgent(...))`. A decision of the wrong
 * kind fails the workflow step. A run that ends in `error` or `cancelled`
 * throws.
 */
export async function runAgent(
  ctx: WorkflowContext,
  opts: RunAgentOptions,
): Promise<AgentWorkflowResult> {
  if (typeof opts.id !== 'string' || opts.id === '') {
    throw new TypeError('runAgent id must be a non-empty string');
  }
  const threadId = `${ctx.runId}:${opts.id}`;
  const key = agentStateKey(opts.id);
  let current = await ctx.step(`${key}#0`, () => advance(ctx, opts, threadId));
  for (let round = 1; current.status === 'suspended'; round++) {
    const suspendedOn = current.suspendedOn!;
    ctx.state.set(key, { ...suspendedOn, runId: current.runId } satisfies PendingAgentSuspension);
    const decision = await ctx.waitForSignal<AgentDecision>(agentSignalName(opts.id));
    ctx.state.clear(key);
    current = await ctx.step(`${key}#${round}`, () =>
      advance(ctx, opts, threadId, { token: suspendedOn.token, decision }),
    );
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
