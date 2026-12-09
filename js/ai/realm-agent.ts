/**
 * fino:ai/realm-agent — run an agent's step loop inside an isolated Realm.
 *
 * A `RealmAgent` is a drop-in `SteppableAgent`: `fino:ai/session` and
 * `fino:ai/subagents` drive it exactly like an in-process `Agent`, but every
 * model request and tool execution happens in a child Realm. The parent keeps
 * the durable state (history, checkpoints, approvals); the child holds only
 * the agent definition its entry module builds.
 *
 * The child's capabilities are whatever its import map grants. Pass
 * `overrides` to narrow them — typically `ImportMap.deny([...])` re-allowing
 * just the modules the agent needs. Rules compose with the parent's own map,
 * so a child can never regain a module its parent was denied. Parent
 * functionality the child should reach without importing it directly is
 * passed as `tools`: those *host tools* execute in the parent, and the child
 * sees model-facing proxies with the same name, description, and schema.
 * The parent enforces host-tool policy itself: calls are accepted only during
 * a step it is driving, and a tool with `requiresApproval` runs only for the
 * call a human approved through the session, with the approved arguments.
 *
 * The entry module's default export must be `serveAgent(factory)`:
 *
 * ```ts no_run
 * // child.ts
 * import { agent } from 'fino:ai/agent';
 * import { anthropic } from 'fino:ai/model';
 * import { serveAgent } from 'fino:ai/realm-agent';
 *
 * export default serveAgent((input: { task: string }, { tools }) =>
 *   agent({
 *     model: anthropic(),
 *     instructions: `You are a sub-agent. Task: ${input.task}`,
 *     tools,
 *   }),
 * );
 * ```
 *
 * ```ts no_run
 * // parent.ts
 * import { RealmAgent } from 'fino:ai/realm-agent';
 * import { session } from 'fino:ai/session';
 * import { ImportMap } from 'fino:realm';
 * import { memoryStore } from 'fino:store';
 *
 * const child = new RealmAgent({
 *   entry: new URL('./child.ts', import.meta.url).pathname,
 *   input: { task: 'Summarize the report.' },
 *   overrides: ImportMap.deny([{ pattern: 'fino:ai/*', directive: 'inherit' }]),
 * });
 * const run = await session({ store: memoryStore(), agent: child }).start('Begin.');
 * await child.close();
 * ```
 *
 * The Realm starts with the first session and stops when the last open
 * session closes, so a `RealmAgent` handed to a durable session holds no
 * isolate between runs. Agent events stream to the driving session's
 * `onEvent` as they happen. Values that cross the boundary — inputs, tool
 * arguments and results, events, and suspension payloads — must be
 * serializable by the Realm transport.
 */
import { MessageHistory } from 'fino:ai/context';
import type { MessageHistorySnapshot } from 'fino:ai/context';
import type { Agent, SteppableAgent, SteppableSession, AgentSession } from 'fino:ai/agent';
import { runContext } from 'fino:ai/runtime';
import type { AgentEvent, AgentState, StepResult, ToolApprovalRequest } from 'fino:ai/runtime';
import { SuspendSignal, tool, type Tool, type ToolResult } from 'fino:ai/tool';
import type { Usage, ModelMessage, StopReason } from 'fino:ai/model';
import { Context } from 'fino:context';
import { Facade, ImportMap, Realm, type ImportRule } from 'fino:realm';

const HOST_SPECIFIER = 'fino:ai/realm-agent/host';

/** Options for a Realm-hosted agent. */
export interface RealmAgentOptions {
  /** Absolute path of a module whose default export is `serveAgent(factory)`. */
  entry: string;
  /** Structured-cloneable value passed to the child's factory. */
  input?: unknown;
  /**
   * Import rules for the child. Defaults to inheriting the parent's map.
   * Use `ImportMap.deny([...])` to grant only what the agent needs.
   */
  overrides?: ImportMap | ImportRule[];
  /** Parent-side tools exposed to the child agent as proxies. */
  tools?: Tool[];
  /** Run the child in a separate OS process instead of the reactor pool. */
  process?: boolean;
}

/** Context passed to the factory given to `serveAgent()`. */
export interface ServeAgentContext {
  /** Proxies for the parent's host tools; include them in the agent's tools. */
  tools: Tool[];
}

/** Factory run once inside the child Realm to build its agent. */
export type ServeAgentFactory<I = unknown> = (
  input: I,
  ctx: ServeAgentContext,
) => Agent | Promise<Agent>;

interface HostToolDescriptor {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
  requiresApproval: boolean;
  risk?: string;
  sideEffects: boolean;
}

interface WireState {
  messages: ModelMessage[];
  stepIndex: number;
  usage: Usage;
  cost?: number;
  /** Run id of the driving parent run, so tools see the same run identity. */
  runId?: string;
  /** Revision the child already holds, sent instead of a snapshot. */
  revisionId?: string;
  history?: MessageHistorySnapshot;
}

interface WireStep {
  state: Omit<WireState, 'history' | 'revisionId'> & { history?: MessageHistorySnapshot };
  done: boolean;
  stopReason: StopReason;
  suspend?: { message: string; payload?: unknown };
}

type HostToolOutcome = { result: ToolResult } | { suspend: { message: string; payload?: unknown } };

type ChildOp =
  | { op: 'open'; sessionId: string; history?: MessageHistorySnapshot }
  | { op: 'step'; sessionId: string; state: WireState }
  | {
      op: 'approve';
      sessionId: string;
      state: WireState;
      request: ToolApprovalRequest;
      approval: unknown;
    }
  | { op: 'cancel'; sessionId: string; reason?: string }
  | { op: 'close'; sessionId: string };

/** One queued operation for the child's work loop. */
interface WorkItem {
  id: number;
  message: ChildOp;
}

type WorkOutcome =
  | { ok: true; value: unknown }
  | { ok: false; error: { name: string; message: string; stack?: string } };

/**
 * The child entry's default export. One `Realm.call()` starts a work loop that
 * pulls operations from the parent through the host Facade until told to stop.
 */
type Serve = (input: unknown, hostTools: HostToolDescriptor[]) => Promise<void>;

function serializeError(error: unknown): { name: string; message: string; stack?: string } {
  if (error instanceof Error) {
    return {
      name: error.name,
      message: error.message,
      ...(error.stack !== undefined ? { stack: error.stack } : {}),
    };
  }
  return { name: 'Error', message: String(error) };
}

function reviveError(error: { name: string; message: string; stack?: string }): Error {
  const revived = new Error(error.message);
  revived.name = error.name;
  if (error.stack !== undefined) revived.stack = error.stack;
  return revived;
}

function abortError(reason: unknown): Error {
  if (reason instanceof Error) return reason;
  const error = new Error(reason === undefined ? 'Aborted' : String(reason));
  error.name = 'AbortError';
  return error;
}

/** Merge a delta returned by the child onto the history the step started from. */
function mergeHistory(
  base: MessageHistory | undefined,
  delta: MessageHistorySnapshot,
): MessageHistory {
  if (!base) return MessageHistory.fromSnapshot(delta);
  const snapshot = base.toSnapshot();
  const entries = new Map(snapshot.entries.map((entry) => [entry.id, entry]));
  for (const entry of delta.entries) entries.set(entry.id, entry);
  const revisions = new Map(snapshot.revisions.map((revision) => [revision.id, revision]));
  for (const revision of delta.revisions) revisions.set(revision.id, revision);
  return MessageHistory.fromSnapshot({
    entries: [...entries.values()],
    revisions: [...revisions.values()],
    head: delta.head,
  });
}

/**
 * Agent whose step loop runs inside a child Realm.
 *
 * Implements `SteppableAgent`, so it can be passed anywhere a durable session
 * accepts an agent. Close it with `close()` or `await using` to stop the
 * Realm early; otherwise it stops when its last session closes.
 */
export class RealmAgent implements SteppableAgent {
  readonly #opts: RealmAgentOptions;
  readonly #hostTools: Map<string, Tool>;
  readonly #descriptors: HostToolDescriptor[];
  readonly #sessions = new Map<string, RealmAgentSession>();
  #realm: Realm<Serve> | null = null;
  /** Operations waiting for the child's next `next()` call. */
  #queue: WorkItem[] = [];
  /** The child's pending `next()` call, when the queue is empty. */
  #waiter: ((item: WorkItem | null) => void) | null = null;
  #pending = new Map<
    number,
    { resolve: (value: unknown) => void; reject: (error: Error) => void }
  >();
  #nextOp = 0;
  #nextSession = 0;
  #closed = false;

  /** Validate options. The Realm starts lazily with the first session. */
  constructor(opts: RealmAgentOptions) {
    if (typeof opts.entry !== 'string' || opts.entry.length === 0) {
      throw new TypeError('RealmAgent entry must be a non-empty module path');
    }
    this.#opts = { ...opts };
    this.#hostTools = new Map();
    for (const hostTool of opts.tools ?? []) {
      if (this.#hostTools.has(hostTool.name)) {
        throw new Error(`Duplicate host tool: ${hostTool.name}`);
      }
      this.#hostTools.set(hostTool.name, hostTool);
    }
    this.#descriptors = [...this.#hostTools.values()].map((hostTool) => ({
      name: hostTool.name,
      description: hostTool.description ?? '',
      parameters: structuredClone(hostTool.parameters),
      requiresApproval: hostTool.requiresApproval,
      ...(hostTool.risk !== undefined ? { risk: hostTool.risk } : {}),
      sideEffects: hostTool.sideEffects,
    }));
  }

  /** Whether a child Realm is currently running. */
  get running(): boolean {
    return this.#realm !== null;
  }

  /** Open a session in the child Realm, starting the Realm if needed. */
  createSession(opts: { history?: MessageHistory } = {}): SteppableSession {
    if (this.#closed) throw new Error('RealmAgent is closed');
    const id = `s${this.#nextSession++}`;
    const realm = (this.#realm ??= this.#startRealm());
    const session = new RealmAgentSession(this, id);
    this.#sessions.set(id, session);
    void realm;
    session.opened = this.call({
      op: 'open',
      sessionId: id,
      ...(opts.history ? { history: opts.history.toSnapshot() } : {}),
    }).then(() => {
      if (opts.history) session.childRevision = opts.history.revisionId;
    });
    // Surface open failures through the first step, not as unhandled rejections.
    session.opened.catch(() => {});
    return session;
  }

  /** Stop the child Realm and close every session. Repeated calls are harmless. */
  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    for (const session of [...this.#sessions.values()]) session.close();
    this.#stopRealm();
  }

  /** Equivalent to `close()`. */
  async [Symbol.asyncDispose](): Promise<void> {
    await this.close();
  }

  /** @internal */
  call(message: ChildOp): Promise<unknown> {
    if (!this.#realm) return Promise.reject(new Error('RealmAgent child Realm is not running'));
    const id = this.#nextOp++;
    return new Promise((resolve, reject) => {
      this.#pending.set(id, { resolve, reject });
      const item = { id, message };
      const waiter = this.#waiter;
      if (waiter) {
        this.#waiter = null;
        waiter(item);
      } else {
        this.#queue.push(item);
      }
    });
  }

  /** @internal */
  release(session: RealmAgentSession): void {
    if (!this.#sessions.delete(session.id)) return;
    if (this.#sessions.size === 0) this.#stopRealm();
    else void this.call({ op: 'close', sessionId: session.id }).catch(() => {});
  }

  #stopRealm(reason: Error = new Error('RealmAgent child Realm stopped')): void {
    const realm = this.#realm;
    if (!realm) return;
    this.#realm = null;
    this.#queue = [];
    const waiter = this.#waiter;
    this.#waiter = null;
    waiter?.(null);
    const pending = [...this.#pending.values()];
    this.#pending.clear();
    for (const { reject } of pending) reject(reason);
    realm.terminate({ force: true });
  }

  #startRealm(): Realm<Serve> {
    const host = new Facade(HOST_SPECIFIER, ['next', 'reply', 'callTool', 'emit'])
      .handle('next', async () => {
        const item = this.#queue.shift();
        if (item) return item;
        return new Promise<WorkItem | null>((resolve) => (this.#waiter = resolve));
      })
      .handle('reply', async (id, outcome) => {
        const pending = this.#pending.get(Number(id));
        if (!pending) return;
        this.#pending.delete(Number(id));
        const result = outcome as WorkOutcome;
        if (result.ok) pending.resolve(result.value);
        else pending.reject(reviveError(result.error));
      })
      .handle('callTool', (sessionId, name, args, context) =>
        this.#callHostTool(String(sessionId), String(name), args, context),
      )
      .handle('emit', async (sessionId, event) => {
        this.#sessions.get(String(sessionId))?.deliver(event as AgentEvent);
      });
    const base = this.#opts.overrides ?? ImportMap.inherit([]);
    const rules = Array.isArray(base) ? base : base.toRules();
    const realm = new Realm<Serve>({
      entry: this.#opts.entry,
      overrides: new ImportMap([...rules, { pattern: HOST_SPECIFIER, directive: host }]),
      ...(this.#opts.process ? { process: true } : {}),
    });
    const exited = (error: unknown) => {
      if (this.#realm !== realm) return;
      this.#stopRealm(
        error instanceof Error ? error : new Error('RealmAgent child Realm exited unexpectedly'),
      );
    };
    // Queue the start so `this.#realm` is assigned before an early exit is observed.
    queueMicrotask(() => {
      realm.call(this.#opts.input, this.#descriptors).then(() => exited(undefined), exited);
    });
    return realm;
  }

  async #callHostTool(
    sessionId: string,
    name: string,
    args: unknown,
    context: unknown,
  ): Promise<HostToolOutcome> {
    const hostTool = this.#hostTools.get(name);
    if (!hostTool) throw new Error(`Unknown host tool: ${name}`);
    const ctx = (context ?? {}) as { toolCallId?: string; step?: number; runId?: string };
    const session = this.#sessions.get(sessionId);
    const signal = session?.signal;
    // The child is not trusted to enforce policy: host tools run only during a
    // parent-driven step, and gated tools only for the call a human approved,
    // with the approved arguments rather than whatever the child sends.
    if (!session || !signal) throw new Error(`Host tool ${name} called outside an active step`);
    if (hostTool.requiresApproval) {
      const approved = session.takeApproval(name, ctx.toolCallId);
      if (!approved) throw new Error(`Host tool ${name} requires parent approval`);
      args = approved.args;
    }
    try {
      const result = await hostTool.run(args, {
        ...(signal ? { signal } : {}),
        ...(ctx.toolCallId !== undefined ? { toolCallId: ctx.toolCallId } : {}),
        ...(ctx.step !== undefined ? { step: ctx.step } : {}),
        ...(ctx.runId !== undefined ? { runId: ctx.runId } : {}),
      } as Parameters<Tool['run']>[1]);
      return { result };
    } catch (error) {
      if (error instanceof SuspendSignal) {
        return {
          suspend: {
            message: error.message,
            ...(error.payload !== undefined ? { payload: error.payload } : {}),
          },
        };
      }
      throw error;
    }
  }
}

/** Parent-side handle for one session hosted in the child Realm. */
class RealmAgentSession implements SteppableSession {
  readonly id: string;
  readonly #agent: RealmAgent;
  opened: Promise<void> = Promise.resolve();
  /** Revision of the history object the child currently holds. */
  childRevision: string | undefined;
  #onEvent: ((event: AgentEvent) => void) | undefined;
  #active: AbortSignal | undefined;
  /** The tool call a human approved for the step in flight, if any. */
  #approved: ToolApprovalRequest | undefined;
  #closed = false;

  constructor(agent: RealmAgent, id: string) {
    this.#agent = agent;
    this.id = id;
    this.childRevision = undefined;
  }

  get signal(): AbortSignal | undefined {
    return this.#active;
  }

  /** Consume the approval recorded for the active `approveTool()` step. */
  takeApproval(toolName: string, toolCallId: string | undefined): ToolApprovalRequest | undefined {
    const approved = this.#approved;
    if (!approved || approved.toolName !== toolName || approved.toolCallId !== toolCallId) {
      return undefined;
    }
    this.#approved = undefined;
    return approved;
  }

  deliver(event: AgentEvent): void {
    this.#onEvent?.(event);
  }

  step(state: AgentState): Promise<StepResult> {
    return this.#run(state, (wire) => ({ op: 'step', sessionId: this.id, state: wire }), undefined);
  }

  approveTool(
    state: AgentState,
    request: ToolApprovalRequest,
    approval: unknown,
  ): Promise<StepResult> {
    const granted = (approval as { approved?: unknown } | null)?.approved === true;
    return this.#run(
      state,
      (wire) => ({
        op: 'approve',
        sessionId: this.id,
        state: wire,
        request,
        approval,
      }),
      granted ? request : undefined,
    );
  }

  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#agent.release(this);
  }

  async #run(
    state: AgentState,
    message: (wire: WireState) => ChildOp,
    approved: ToolApprovalRequest | undefined,
  ): Promise<StepResult> {
    if (this.#closed) throw new Error('RealmAgent session is closed');
    if (this.#active) throw new Error('RealmAgent session already has an active step');
    await this.opened;
    const signal = state.signal ?? new AbortController().signal;
    signal.throwIfAborted();
    this.#active = signal;
    this.#approved = approved;
    this.#onEvent = state.onEvent;
    const history = state.history;
    const runId = runContext.get()?.runId;
    const wire: WireState = {
      ...(runId !== undefined ? { runId } : {}),
      messages: state.messages,
      stepIndex: state.stepIndex,
      usage: state.usage,
      ...(state.cost !== undefined ? { cost: state.cost } : {}),
      ...(history && history.revisionId === this.childRevision
        ? { revisionId: history.revisionId }
        : history
          ? { history: history.toSnapshot() }
          : {}),
    };
    const onAbort = () => {
      void this.#agent
        .call({ op: 'cancel', sessionId: this.id, reason: String(signal.reason) })
        .catch(() => {});
    };
    signal.addEventListener('abort', onAbort, { once: true });
    try {
      const result = (await this.#agent.call(message(wire))) as WireStep;
      signal.throwIfAborted();
      const nextHistory = result.state.history
        ? mergeHistory(history, result.state.history)
        : history;
      this.childRevision = nextHistory?.revisionId;
      const next: AgentState = {
        messages: result.state.messages,
        stepIndex: result.state.stepIndex,
        usage: result.state.usage,
        ...(result.state.cost !== undefined ? { cost: result.state.cost } : {}),
        ...(nextHistory ? { history: nextHistory } : {}),
        ...(state.signal ? { signal: state.signal } : {}),
        ...(state.onEvent ? { onEvent: state.onEvent } : {}),
      };
      return {
        state: next,
        done: result.done,
        stopReason: result.stopReason,
        ...(result.suspend
          ? { suspend: new SuspendSignal(result.suspend.message, result.suspend.payload) }
          : {}),
      };
    } catch (error) {
      if (signal.aborted) throw abortError(signal.reason);
      throw error;
    } finally {
      signal.removeEventListener('abort', onAbort);
      this.#active = undefined;
      this.#approved = undefined;
      this.#onEvent = undefined;
    }
  }
}

interface HostModule {
  next(): Promise<WorkItem | null>;
  reply(id: number, outcome: WorkOutcome): Promise<void>;
  callTool(
    sessionId: string,
    name: string,
    args: unknown,
    context: { toolCallId: string; step: number; runId: string },
  ): Promise<HostToolOutcome>;
  emit(sessionId: string, event: AgentEvent): Promise<void>;
}

interface ChildSession {
  session: AgentSession;
  history: MessageHistory | undefined;
  controller: AbortController | undefined;
}

/**
 * Build the default export of a `RealmAgent` entry module.
 *
 * `factory` runs once per Realm, on the first session, with the parent's
 * `input` and proxies for the parent's host tools. Calling the returned
 * function directly outside a `RealmAgent` child is not supported.
 */
export function serveAgent<I = unknown>(factory: ServeAgentFactory<I>): Serve {
  let ready: Promise<{ agent: Agent; host: HostModule }> | undefined;
  const sessions = new Map<string, ChildSession>();
  // Host tool proxies are shared by every session; this routes each call back
  // to the parent session whose step is running it.
  const activeSession = new Context<string>('fino:ai/realm-agent/session');

  const setup = (input: unknown, descriptors: HostToolDescriptor[]) =>
    (ready ??= (async () => {
      const host = (await import(HOST_SPECIFIER)) as HostModule;
      const tools = descriptors.map((descriptor) =>
        tool<unknown>({
          name: descriptor.name,
          description: descriptor.description,
          parameters: descriptor.parameters,
          requiresApproval: descriptor.requiresApproval,
          ...(descriptor.risk !== undefined ? { risk: descriptor.risk } : {}),
          sideEffects: descriptor.sideEffects,
          execute: async (args, ctx) => {
            const outcome = await host.callTool(activeSession.get() ?? '', descriptor.name, args, {
              toolCallId: ctx.toolCallId,
              step: ctx.step,
              runId: ctx.runId,
            });
            if ('suspend' in outcome) {
              throw new SuspendSignal(outcome.suspend.message, outcome.suspend.payload);
            }
            return outcome.result;
          },
        }),
      );
      const agent = await factory(input as I, { tools });
      return { agent, host };
    })());

  const childState = (
    entry: ChildSession,
    wire: WireState,
    signal: AbortSignal,
    emit: (event: AgentEvent) => void,
  ): AgentState => {
    let history = entry.history;
    if (wire.history) history = MessageHistory.fromSnapshot(wire.history);
    else if (wire.revisionId !== undefined && history?.revisionId !== wire.revisionId) {
      throw new Error('RealmAgent child history is out of sync');
    }
    return {
      messages: wire.messages,
      stepIndex: wire.stepIndex,
      usage: wire.usage,
      ...(wire.cost !== undefined ? { cost: wire.cost } : {}),
      ...(history ? { history } : {}),
      signal,
      onEvent: emit,
    };
  };

  const toWire = (entry: ChildSession, base: string | undefined, result: StepResult): WireStep => {
    const history = result.state.history;
    entry.history = history;
    return {
      state: {
        messages: result.state.messages,
        stepIndex: result.state.stepIndex,
        usage: result.state.usage,
        ...(result.state.cost !== undefined ? { cost: result.state.cost } : {}),
        ...(history ? { history: history.changesSince(base) } : {}),
      },
      done: result.done,
      stopReason: result.stopReason,
      ...(result.suspend
        ? {
            suspend: {
              message: result.suspend.message,
              ...(result.suspend.payload !== undefined ? { payload: result.suspend.payload } : {}),
            },
          }
        : {}),
    };
  };

  const handle = async (agent: Agent, host: HostModule, message: ChildOp): Promise<unknown> => {
    switch (message.op) {
      case 'open': {
        const history = message.history ? MessageHistory.fromSnapshot(message.history) : undefined;
        sessions.get(message.sessionId)?.session.close();
        sessions.set(message.sessionId, {
          session: agent.createSession(history ? { history } : {}),
          history,
          controller: undefined,
        });
        return;
      }
      case 'cancel': {
        sessions.get(message.sessionId)?.controller?.abort(abortError(message.reason));
        return;
      }
      case 'close': {
        const entry = sessions.get(message.sessionId);
        sessions.delete(message.sessionId);
        entry?.controller?.abort(abortError('RealmAgent session closed'));
        entry?.session.close();
        return;
      }
      case 'step':
      case 'approve': {
        const entry = sessions.get(message.sessionId);
        if (!entry) throw new Error(`Unknown RealmAgent session: ${message.sessionId}`);
        const controller = new AbortController();
        entry.controller = controller;
        const pending: Promise<void>[] = [];
        const emit = (event: AgentEvent) => {
          pending.push(host.emit(message.sessionId, event).catch(() => {}));
        };
        const state = childState(entry, message.state, controller.signal, emit);
        const base = state.history?.revisionId;
        const run = () =>
          message.op === 'step'
            ? entry.session.step(state)
            : entry.session.approveTool(state, message.request, message.approval);
        try {
          using _scope = activeSession.withValue(message.sessionId);
          const runId = message.state.runId;
          const result = await (runId === undefined
            ? run()
            : runContext.runWithValue(
                { runId, stepIndex: state.stepIndex, signal: controller.signal },
                run,
              ));
          await Promise.all(pending);
          return toWire(entry, base, result);
        } finally {
          entry.controller = undefined;
        }
      }
    }
  };

  return async (input, descriptors) => {
    const { agent, host } = await setup(input, descriptors);
    while (true) {
      const item = await host.next();
      if (item === null) return;
      // Operations run concurrently: a cancel must reach a step still running.
      void handle(agent, host, item.message).then(
        (value) => host.reply(item.id, { ok: true, value }),
        (error) => host.reply(item.id, { ok: false, error: serializeError(error) }),
      );
    }
  };
}
