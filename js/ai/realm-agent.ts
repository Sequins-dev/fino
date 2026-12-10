/**
 * fino:ai/realm-agent — run an agent's step loop inside an isolated Realm.
 *
 * A `RealmAgent` is a drop-in `SteppableAgent`: `fino:ai/session` and
 * `fino:ai/subagents` drive it exactly like an in-process `Agent`, but every
 * model request and tool execution happens in a child Realm. The parent keeps
 * the durable state (history, checkpoints, approvals); the child holds only
 * the agent definition its entry module builds.
 *
 * The child's capabilities are whatever its import map grants, and the
 * default grants almost nothing: everything is denied except
 * `REALM_AGENT_IMPORTS`, the `fino:ai` modules an agent entry needs to build
 * an agent. Model providers are not among them: the parent passes `model`,
 * the child uses the proxy in `ctx.model`, and every request runs in the
 * parent with the parent's credentials. Grant more through `overrides`, starting from
 * `ImportMap.deny([...REALM_AGENT_IMPORTS, ...])`. Rules compose with the
 * parent's own map, so a child can never regain a module its parent was
 * denied. (Before this default, a child inherited every parent capability;
 * pass `ImportMap.inherit([])` explicitly to keep that behavior.)
 *
 * Import rules alone cannot stop a builtin from reaching the host, because
 * builtin-to-builtin imports skip `block` rules: an inherited module such as
 * `fino:ai/tool` could reach `fino:tty` and read host stdin. So every
 * `internal:io` family — host files, sockets, terminals, processes, and OS
 * policy — is replaced in the child with a fail-closed implementation, as
 * `fino:sim` does, and an inherited builtin gains no host effect whatever
 * path it takes. The same goes for the native primitives that reach past a
 * Realm without an io family: `BroadcastChannel` (whose registry spans the
 * process) and process or sandbox Realms (which spawn host processes) are
 * unavailable, and `console` output reaches the host stripped of terminal
 * control sequences. A child that genuinely needs host I/O, such as a
 * trusted coding agent, opts in with `hostIo: true`. Parent
 * functionality the child should reach without importing it directly is
 * passed as `tools`: those *host tools* execute in the parent, and the child
 * sees model-facing proxies with the same name, description, and schema.
 * The parent enforces host-tool policy itself: calls are accepted only during
 * a step it is driving, and a tool with `requiresApproval` runs only for the
 * call a human approved through the session, with the approved arguments.
 * Everything the child reports back is checked before it reaches durable
 * state: a step may only append turns to the history head it was given,
 * step indexes and usage may only grow, host tools see the parent's run id,
 * and approval prompts for host tools describe them as the parent declared.
 *
 * Every step is bounded, from waiting for the session to open until its
 * result arrives. When the driving signal aborts or `stepTimeoutMs` passes,
 * host tools and model requests running for the step are aborted and the
 * child is asked to cancel; if it has not answered within
 * `cancelGraceMs`, the Realm is terminated, which also fails any other
 * session the agent hosts.
 *
 * The entry module's default export must be `serveAgent(factory)`:
 *
 * ```ts no_run
 * // child.ts
 * import { agent } from 'fino:ai/agent';
 * import { serveAgent } from 'fino:ai/realm-agent';
 *
 * export default serveAgent((input: { task: string }, { tools, model }) =>
 *   agent({
 *     model: model!,
 *     instructions: `You are a sub-agent. Task: ${input.task}`,
 *     tools,
 *   }),
 * );
 * ```
 *
 * ```ts no_run
 * // parent.ts
 * import { anthropic } from 'fino:ai/model';
 * import { REALM_AGENT_IMPORTS, RealmAgent } from 'fino:ai/realm-agent';
 * import { session } from 'fino:ai/session';
 * import { ImportMap } from 'fino:realm';
 * import { memoryStore } from 'fino:store';
 *
 * const child = new RealmAgent({
 *   entry: new URL('./child.ts', import.meta.url).pathname,
 *   input: { task: 'Summarize the report.' },
 *   model: anthropic(),
 *   overrides: ImportMap.deny([
 *     ...REALM_AGENT_IMPORTS,
 *     { pattern: 'fino:file', directive: 'inherit' },
 *   ]),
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
import { deepEqual } from 'internal:value/equal';
import { SuspendSignal, tool, type Tool, type ToolResult } from 'fino:ai/tool';
import type {
  ContentPart,
  GenerateRequest,
  Model,
  ModelCapabilities,
  ModelMessage,
  StopReason,
  StreamEvent,
  ToolResultPart,
  Usage,
} from 'fino:ai/model';
import { ModelStreamImpl } from 'internal:ai/shared';
import { Context } from 'fino:context';
import { Facade, ImportMap, Realm, type ImportRule, type RealmOptions } from 'fino:realm';
import { mintEntryToken, releaseEntryToken } from 'internal:realm-native';
import {
  ArrayIsArray,
  ObjectCreate,
  ObjectHasOwn,
  ReflectApply,
  defineIndex,
  structuredClone as cloneValue,
} from 'internal:primordials';

const ImportMapPrototypeToRules = ImportMap.prototype.toRules;

const HOST_SPECIFIER = 'fino:ai/realm-agent/host';
const DEFAULT_STEP_TIMEOUT_MS = 10 * 60_000;
const DEFAULT_CANCEL_GRACE_MS = 1_000;

/**
 * Imports a `RealmAgent` child is granted by default: the modules an entry
 * needs to define an agent and serve it. Everything else is denied.
 *
 * `fino:ai/model` is deliberately absent. Its providers reach the network,
 * the disk, native libraries, and the parent's API keys, and builtins import
 * past a child's rules, so granting it would hand the child all of them. The
 * child gets its model from the parent instead: pass `model` to
 * `RealmAgent` and use `ctx.model` in the factory. Type-only imports of
 * `fino:ai/model` are erased and always work.
 *
 * Spread it into your own deny-based map to grant more:
 *
 * ```ts no_run
 * import { REALM_AGENT_IMPORTS } from 'fino:ai/realm-agent';
 * import { ImportMap } from 'fino:realm';
 *
 * const overrides = ImportMap.deny([
 *   ...REALM_AGENT_IMPORTS,
 *   { pattern: './helpers.ts', directive: 'inherit' },
 * ]);
 * ```
 */
export const REALM_AGENT_IMPORTS: readonly ImportRule[] = Object.freeze(
  [
    'fino:ai/realm-agent',
    'fino:ai/agent',
    'fino:ai/tool',
    'fino:ai/runtime',
    'fino:ai/context',
    'fino:validate',
  ].map((pattern) => Object.freeze({ pattern, directive: 'inherit' as const })),
);

/** Options for a Realm-hosted agent. */
export interface RealmAgentOptions {
  /** Absolute path of a module whose default export is `serveAgent(factory)`. */
  entry: string;
  /** Structured-cloneable value passed to the child's factory. */
  input?: unknown;
  /**
   * Import rules for the child. Defaults to `ImportMap.deny(REALM_AGENT_IMPORTS)`:
   * every import outside `REALM_AGENT_IMPORTS` is blocked. Pass
   * `ImportMap.inherit([])` to give the child every module the parent has
   * (with `hostIo: true` if those modules should reach the host).
   */
  overrides?: ImportMap | ImportRule[];
  /**
   * Let the child's modules reach host files, sockets, terminals, processes,
   * and OS policy. Defaults to `false`: every `internal:io` family is replaced
   * with one whose operations throw, `BroadcastChannel` and process or
   * sandbox Realms are unavailable, and console output is stripped of
   * terminal control sequences, all applied after `overrides` so no import
   * rule can restore them. Only enable this for a child you trust with the
   * capabilities its `overrides` grant.
   */
  hostIo?: boolean;
  /**
   * Longest a single step may run before it is cancelled, in milliseconds.
   * Defaults to ten minutes; `Infinity` disables the deadline.
   */
  stepTimeoutMs?: number;
  /**
   * How long a cancelled step may take to stop before the Realm is
   * terminated, in milliseconds. Defaults to one second.
   */
  cancelGraceMs?: number;
  /** Parent-side tools exposed to the child agent as proxies. */
  tools?: Tool[];
  /**
   * Parent-side model the child agent uses through `ctx.model`. Requests run
   * in the parent, so provider credentials, endpoints, and native libraries
   * never enter the child. The child's `providerOptions` are dropped.
   */
  model?: Model;
  /** Run the child in a separate OS process instead of the reactor pool. */
  process?: boolean;
}

/** Context passed to the factory given to `serveAgent()`. */
export interface ServeAgentContext {
  /** Proxies for the parent's host tools; include them in the agent's tools. */
  tools: Tool[];
  /** Proxy for the parent's `model` option; undefined when none was given. */
  model?: Model;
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

/** What the child learns about the parent's model. */
interface HostModelDescriptor {
  id?: string;
  name: string;
  provider?: string;
  capabilities?: ModelCapabilities;
}

/** One proxied model stream, buffered in the parent until the child pulls. */
interface HostStream {
  token: string;
  controller: AbortController;
  events: StreamEvent[];
  done: boolean;
  error: Error | undefined;
  wake: (() => void) | undefined;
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
  | { op: 'step'; sessionId: string; token: string; state: WireState }
  | {
      op: 'approve';
      sessionId: string;
      token: string;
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
type Serve = (
  input: unknown,
  hostTools: HostToolDescriptor[],
  hostModel: HostModelDescriptor | null,
) => Promise<void>;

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

function durationOption(name: string, value: number | undefined, fallback: number): number {
  if (value === undefined) return fallback;
  if (typeof value !== 'number' || Number.isNaN(value) || value < 0) {
    throw new TypeError(`RealmAgent ${name} must be a non-negative number`);
  }
  return value;
}

function isCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

/**
 * Reject state that would let the child slip a parent budget: step indexes
 * may advance by at most one per step, and usage and cost may only grow.
 */
function checkProgress(before: AgentState, after: WireStep['state']): void {
  if (
    !Number.isInteger(after.stepIndex) ||
    after.stepIndex < before.stepIndex ||
    after.stepIndex > before.stepIndex + 1
  ) {
    throw invalidState(`step index ${after.stepIndex} after step ${before.stepIndex}`);
  }
  const usage = (after.usage ?? {}) as unknown as Record<string, unknown>;
  const previous = before.usage as unknown as Record<string, unknown>;
  for (const key of new Set([...Object.keys(previous), ...Object.keys(usage)])) {
    const value = usage[key];
    const prior = previous[key];
    if (value === undefined && prior === undefined) continue;
    if (!isCount(value) || (isCount(prior) && value < prior)) {
      throw invalidState(`usage.${key} ${String(value)} after ${String(prior)}`);
    }
  }
  if (before.cost !== undefined || after.cost !== undefined) {
    if (!isCount(after.cost) || (before.cost !== undefined && after.cost < before.cost)) {
      throw invalidState(`cost ${String(after.cost)} after ${String(before.cost)}`);
    }
  }
}

function abortError(reason: unknown): Error {
  if (reason instanceof Error) return reason;
  const error = new Error(reason === undefined ? 'Aborted' : String(reason));
  error.name = 'AbortError';
  return error;
}

/** The reason the agent loop records when a human declines a tool call. */
function rejectionReason(approval: unknown): string {
  const reason = (approval as { reason?: unknown } | null)?.reason;
  return typeof reason === 'string' ? reason : 'not approved';
}

function invalidState(detail: string): Error {
  return new Error(`RealmAgent child returned invalid state: ${detail}`);
}

/** The result the parent itself produced for one host-tool call. */
interface HostCallOutcome {
  /** Host tool the call named. */
  name: string;
  /** Exactly the `tool_result` content the step must record. */
  content: string | ContentPart[];
  /** Whether that result is an error. */
  isError: boolean;
}

/** What the parent knows about a step, to judge the history the child records. */
interface RecordPolicy {
  /** The messages the parent sent for the step. */
  messages: ModelMessage[];
  /** Names of the parent's host tools. */
  hostTools: ReadonlySet<string>;
  /** Outcomes of the host-tool calls the parent handled during the step, by call id. */
  hostCalls: ReadonlyMap<string, HostCallOutcome>;
  /** The host-tool call a human declined for this step, with the parent's rejection. */
  declined?: { toolCallId: string } & HostCallOutcome;
}

/**
 * Judges, in append order, whether the child may record each new history
 * message:
 * - an assistant turn is the step's own output;
 * - a message of only tool results must answer known tool calls (from this
 *   step's assistant turns or the messages the parent sent), and a result
 *   for a host tool must repeat, once, exactly what the parent produced for
 *   that call id and tool name during the step (or the parent's rejection of
 *   the call a human declined), so the child cannot put words in a host
 *   tool's mouth;
 * - a new assistant turn may not reuse a known tool call id, which would
 *   rebind the id to another tool;
 * - any other user or system message must be the trailing user turn the
 *   parent supplied, at most once, so earlier history cannot be replayed.
 */
class RecordChecker {
  readonly #policy: RecordPolicy;
  /** Known tool calls: id → tool name. */
  readonly #calls = new Map<string, string>();
  /** Host-tool call ids whose result the step already recorded. */
  readonly #answered = new Set<string>();
  readonly #supplied: ModelMessage | undefined;
  #suppliedUsed = false;

  constructor(policy: RecordPolicy) {
    this.#policy = policy;
    for (const message of policy.messages) {
      for (const part of toolUses(message)) {
        if (!this.#calls.has(part.id)) this.#calls.set(part.id, part.name);
      }
    }
    const last = policy.messages.at(-1);
    this.#supplied = last?.role === 'user' && !toolResultsOnly(last) ? last : undefined;
  }

  allows(message: ModelMessage): boolean {
    if (message?.role === 'assistant') return this.#learn(message);
    if (toolResultsOnly(message)) {
      return (message.content as ToolResultPart[]).every((part) => this.#answers(part));
    }
    if (this.#suppliedUsed || this.#supplied === undefined) return false;
    if (!deepEqual(message, this.#supplied)) return false;
    this.#suppliedUsed = true;
    return true;
  }

  #answers(part: ToolResultPart): boolean {
    const name = this.#calls.get(part.toolCallId);
    if (name === undefined) return false;
    if (!this.#policy.hostTools.has(name)) return true;
    const { declined } = this.#policy;
    const outcome =
      this.#policy.hostCalls.get(part.toolCallId) ??
      (declined?.toolCallId === part.toolCallId ? declined : undefined);
    if (outcome === undefined || outcome.name !== name || this.#answered.has(part.toolCallId)) {
      return false;
    }
    if ((part.isError === true) !== outcome.isError || !deepEqual(part.content, outcome.content)) {
      return false;
    }
    this.#answered.add(part.toolCallId);
    return true;
  }

  /** Learn a new assistant turn's tool calls; a reused id is refused. */
  #learn(message: ModelMessage): boolean {
    const parts = toolUses(message);
    const ids = new Set(parts.map((part) => part.id));
    if (ids.size !== parts.length || parts.some((part) => this.#calls.has(part.id))) return false;
    for (const part of parts) this.#calls.set(part.id, part.name);
    return true;
  }
}

function toolUses(message: ModelMessage): { id: string; name: string }[] {
  if (message?.role !== 'assistant' || !Array.isArray(message.content)) return [];
  return message.content.filter((part) => part.type === 'tool_use') as {
    id: string;
    name: string;
  }[];
}

function toolResultsOnly(message: ModelMessage): boolean {
  return (
    message?.role === 'user' &&
    Array.isArray(message.content) &&
    message.content.length > 0 &&
    message.content.every((part) => part.type === 'tool_result')
  );
}

/**
 * Merge a delta returned by the child onto the history the step started from.
 *
 * The child is untrusted, so a step may only append to the head it was given:
 * new revisions form one chain from that head, each keeps its parent's
 * entries in order and adds new `turn` entries after them, and each added
 * message must be one the step could produce (see `RecordChecker`).
 * Ids already in the parent's graph must carry identical content.
 */
function mergeHistory(
  base: MessageHistory | undefined,
  delta: MessageHistorySnapshot,
  policy: RecordPolicy,
): MessageHistory {
  const checker = new RecordChecker(policy);
  // Without a parent history the child's own empty root is the base.
  const root = delta.revisions.find((revision) => revision.parent === undefined);
  const snapshot: MessageHistorySnapshot = base
    ? base.toSnapshot()
    : root && root.entryIds.length === 0
      ? { entries: [], revisions: [root], head: root.id }
      : new MessageHistory().toSnapshot();
  const entries = new Map(snapshot.entries.map((entry) => [entry.id, entry]));
  const revisions = new Map(snapshot.revisions.map((revision) => [revision.id, revision]));
  const added = new Map<string, MessageHistorySnapshot['entries'][number]>();
  for (const entry of delta.entries) {
    const existing = entries.get(entry.id);
    if (existing) {
      if (!deepEqual(existing, entry)) {
        throw invalidState(`history entry ${entry.id} rewrites an existing entry`);
      }
      continue;
    }
    if (entry.kind !== 'turn') {
      throw invalidState(`history entry ${entry.id} records a message the step cannot add`);
    }
    added.set(entry.id, entry);
  }
  // changesSince() lists revisions newest first; walk them oldest first.
  let head = revisions.get(snapshot.head)!;
  for (const revision of [...delta.revisions].reverse()) {
    const existing = revisions.get(revision.id);
    if (existing) {
      if (!deepEqual(existing, revision)) {
        throw invalidState(`history revision ${revision.id} rewrites an existing revision`);
      }
      continue;
    }
    if (revision.parent !== head.id) {
      throw invalidState(`history revision ${revision.id} does not extend the head`);
    }
    const kept = revision.entryIds.slice(0, head.entryIds.length);
    const appended = revision.entryIds.slice(head.entryIds.length);
    if (
      !deepEqual(kept, head.entryIds) ||
      appended.length === 0 ||
      appended.some((id) => !added.has(id)) ||
      (revision.operation !== undefined && revision.operation.type !== 'append')
    ) {
      throw invalidState(`history revision ${revision.id} is not an append to the head`);
    }
    for (const id of appended) {
      if (!checker.allows(added.get(id)!.message)) {
        throw invalidState(`history entry ${id} records a message the step cannot add`);
      }
      entries.set(id, added.get(id)!);
      added.delete(id);
    }
    revisions.set(revision.id, revision);
    head = revision;
  }
  if (delta.head !== head.id)
    throw invalidState(`history head ${delta.head} is not the appended head`);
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
  /** Sessions with a step in flight, by the unguessable token sent with it. */
  readonly #steps = new Map<string, RealmAgentSession>();
  readonly #stepTimeoutMs: number;
  readonly #cancelGraceMs: number;
  readonly #model: HostModelDescriptor | null;
  /** Proxied model streams by id; each belongs to one step token. */
  readonly #streams = new Map<number, HostStream>();
  #nextStream = 0;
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
    if (opts === null || typeof opts !== 'object') {
      throw new TypeError('RealmAgent options must be an object');
    }
    // Snapshot every own option into a null-prototype object so prototype
    // pollution (e.g. `Object.prototype.hostIo = true` or
    // `Object.prototype.overrides = ImportMap.inherit([])`) cannot alter
    // isolation or defaults.
    const snap = ObjectCreate(null) as RealmAgentOptions;
    const entry = ObjectHasOwn(opts, 'entry') ? opts.entry : undefined;
    if (typeof entry !== 'string' || entry.length === 0) {
      throw new TypeError('RealmAgent entry must be a non-empty module path');
    }
    snap.entry = entry;
    if (ObjectHasOwn(opts, 'input')) snap.input = opts.input;
    if (ObjectHasOwn(opts, 'overrides') && opts.overrides !== undefined) {
      snap.overrides = opts.overrides;
    }
    snap.hostIo = ObjectHasOwn(opts, 'hostIo') && opts.hostIo === true;
    snap.process = ObjectHasOwn(opts, 'process') && opts.process === true;
    const rawStepTimeout = ObjectHasOwn(opts, 'stepTimeoutMs') ? opts.stepTimeoutMs : undefined;
    const rawCancelGrace = ObjectHasOwn(opts, 'cancelGraceMs') ? opts.cancelGraceMs : undefined;
    const rawTools = ObjectHasOwn(opts, 'tools') ? opts.tools : undefined;
    const rawModel = ObjectHasOwn(opts, 'model') ? opts.model : undefined;
    if (rawStepTimeout !== undefined) snap.stepTimeoutMs = rawStepTimeout;
    if (rawCancelGrace !== undefined) snap.cancelGraceMs = rawCancelGrace;
    if (rawModel !== undefined) snap.model = rawModel;
    this.#opts = snap;
    this.#stepTimeoutMs = durationOption('stepTimeoutMs', rawStepTimeout, DEFAULT_STEP_TIMEOUT_MS);
    this.#cancelGraceMs = durationOption('cancelGraceMs', rawCancelGrace, DEFAULT_CANCEL_GRACE_MS);
    this.#hostTools = new Map();
    const descriptors: HostToolDescriptor[] = [];
    if (rawTools !== undefined && ArrayIsArray(rawTools)) {
      for (let i = 0; i < rawTools.length; i++) {
        const hostTool = rawTools[i]!;
        if (this.#hostTools.has(hostTool.name)) {
          throw new Error(`Duplicate host tool: ${hostTool.name}`);
        }
        this.#hostTools.set(hostTool.name, hostTool);
        defineIndex(descriptors, descriptors.length, {
          name: hostTool.name,
          description: hostTool.description ?? '',
          parameters: cloneValue(hostTool.parameters),
          requiresApproval: hostTool.requiresApproval,
          ...(hostTool.risk !== undefined ? { risk: hostTool.risk } : {}),
          sideEffects: hostTool.sideEffects,
        });
      }
    }
    this.#descriptors = descriptors;
    this.#model = rawModel
      ? {
          ...(rawModel.id !== undefined ? { id: rawModel.id } : {}),
          name: rawModel.name,
          ...(rawModel.provider !== undefined ? { provider: rawModel.provider } : {}),
          ...(rawModel.capabilities !== undefined
            ? { capabilities: cloneValue(rawModel.capabilities) }
            : {}),
        }
      : null;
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

  /**
   * Names of the parent's host tools, in declaration order. Tools the child
   * defines for itself are invisible to the parent, so durable drivers
   * fingerprint only these.
   */
  get toolNames(): readonly string[] {
    return [...this.#hostTools.keys()];
  }

  /** @internal Names of the parent's host tools, for history checks. */
  get hostToolNames(): ReadonlySet<string> {
    return new Set(this.#hostTools.keys());
  }

  /** @internal Look up a host tool's parent-side descriptor. */
  descriptor(name: string): HostToolDescriptor | undefined {
    return this.#descriptors.find((descriptor) => descriptor.name === name);
  }

  /**
   * @internal Run one step, bounded by `signal` and the step deadline from
   * the moment it is requested, including waiting for the session to open.
   * On either, `step` (the signal host tools and model streams see) aborts,
   * the child is asked to cancel, and if the operation has not settled within
   * the grace period the Realm is terminated.
   */
  async runStep(
    session: RealmAgentSession,
    token: string,
    operation: Promise<unknown>,
    signal: AbortSignal,
    step: AbortController,
  ): Promise<unknown> {
    this.#steps.set(token, session);
    // Callers create the operation before calling; never leave it unhandled.
    operation.catch(() => {});
    let interrupt!: (error: Error) => void;
    const interrupted = new Promise<Error>((resolve) => (interrupt = resolve));
    const onAbort = () => interrupt(abortError(signal.reason));
    if (signal.aborted) onAbort();
    else signal.addEventListener('abort', onAbort, { once: true });
    const deadline = Number.isFinite(this.#stepTimeoutMs)
      ? setTimeout(() => {
          const error = new Error(`RealmAgent step exceeded ${this.#stepTimeoutMs}ms`);
          error.name = 'TimeoutError';
          interrupt(error);
        }, this.#stepTimeoutMs)
      : undefined;
    try {
      const first = await Promise.race([
        operation.then((value) => ({ value })),
        interrupted.then((error) => ({ error })),
      ]);
      if ('value' in first) return first.value;
      step.abort(first.error);
      void this.call({
        op: 'cancel',
        sessionId: session.id,
        reason: first.error.message,
      }).catch(() => {});
      let grace: ReturnType<typeof setTimeout> | undefined;
      const stopped = await Promise.race([
        operation.then(
          () => true,
          () => true,
        ),
        new Promise<false>(
          (resolve) => (grace = setTimeout(() => resolve(false), this.#cancelGraceMs)),
        ),
      ]);
      clearTimeout(grace);
      // A child that ignores cancellation (a hung tool, a busy loop) is killed.
      if (!stopped) this.#stopRealm(first.error);
      throw first.error;
    } finally {
      this.#steps.delete(token);
      clearTimeout(deadline);
      signal.removeEventListener('abort', onAbort);
      // Nothing the step started may outlive it.
      step.abort(new Error('RealmAgent step finished'));
      for (const [id, stream] of this.#streams) {
        if (stream.token === token) this.#closeStream(id);
      }
    }
  }

  #openStream(token: string, request: unknown): number {
    const session = this.#steps.get(token);
    const signal = session?.signal;
    if (!session || !signal) throw new Error('Model called outside an active step');
    const model = this.#opts.model;
    if (!model) throw new Error('RealmAgent has no model');
    const {
      signal: _signal,
      providerOptions: _providerOptions,
      ...rest
    } = (request ?? {}) as GenerateRequest;
    const controller = new AbortController();
    const onAbort = () => controller.abort(signal.reason);
    if (signal.aborted) onAbort();
    else signal.addEventListener('abort', onAbort, { once: true });
    const stream: HostStream = {
      token,
      controller,
      events: [],
      done: false,
      error: undefined,
      wake: undefined,
    };
    const id = this.#nextStream++;
    this.#streams.set(id, stream);
    const settle = (error?: Error) => {
      stream.done = true;
      stream.error ??= error;
      signal.removeEventListener('abort', onAbort);
      stream.wake?.();
    };
    void (async () => {
      try {
        for await (const event of model.stream({ ...rest, signal: controller.signal })) {
          stream.events.push(event);
          stream.wake?.();
        }
        settle();
      } catch (error) {
        settle(error instanceof Error ? error : new Error(String(error)));
      }
    })();
    return id;
  }

  async #pullStream(token: string, id: number): Promise<{ events: StreamEvent[]; done: boolean }> {
    const stream = this.#streams.get(id);
    if (!stream || stream.token !== token) throw new Error('Unknown model stream');
    if (stream.wake !== undefined) {
      throw new Error('RealmAgent child already has a pending modelNext()');
    }
    while (stream.events.length === 0 && !stream.done) {
      await new Promise<void>((resolve) => (stream.wake = resolve));
      stream.wake = undefined;
    }
    const events = stream.events.splice(0);
    // Completion (or failure) is reported by the pull after the last events.
    if (events.length > 0) return { events, done: false };
    this.#streams.delete(id);
    if (stream.error) throw stream.error;
    return { events, done: true };
  }

  #closeStream(id: number): void {
    const stream = this.#streams.get(id);
    if (!stream) return;
    this.#streams.delete(id);
    stream.controller.abort(new Error('RealmAgent model stream closed'));
    stream.done = true;
    stream.error ??= abortError('RealmAgent model stream closed');
    stream.wake?.();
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
    // Each Realm gets its own Facade, and calls from a Realm that has since
    // stopped are stale: a stopped child's in-flight next() must not take an
    // operation queued for its replacement, nor its replies or tool calls
    // reach the new Realm's steps.
    const stale = () => this.#realm !== realm;
    const live = () => {
      if (stale()) throw new Error('RealmAgent child Realm stopped');
    };
    const host = new Facade(HOST_SPECIFIER, [
      'next',
      'reply',
      'callTool',
      'emit',
      'modelOpen',
      'modelNext',
      'modelClose',
    ])
      .handle('next', async () => {
        if (stale()) return null;
        const item = this.#queue.shift();
        if (item) return item;
        // One pull at a time: a second waiter would orphan the first.
        if (this.#waiter) throw new Error('RealmAgent child already has a pending next()');
        return new Promise<WorkItem | null>((resolve) => (this.#waiter = resolve));
      })
      .handle('reply', async (id, outcome) => {
        if (stale()) return;
        const pending = this.#pending.get(Number(id));
        if (!pending) return;
        this.#pending.delete(Number(id));
        const result = outcome as WorkOutcome;
        if (result.ok) pending.resolve(result.value);
        else pending.reject(reviveError(result.error));
      })
      .handle('callTool', async (token, name, args, context) => {
        live();
        return this.#callHostTool(String(token), String(name), args, context);
      })
      .handle('emit', async (token, event) => {
        if (stale()) return;
        this.#steps.get(String(token))?.deliver(event as AgentEvent);
      })
      .handle('modelOpen', async (token, request) => {
        live();
        return this.#openStream(String(token), request);
      })
      .handle('modelNext', async (token, id) => {
        live();
        return this.#pullStream(String(token), Number(id));
      })
      .handle('modelClose', async (token, id) => {
        if (stale()) return;
        if (this.#streams.get(Number(id))?.token === String(token)) this.#closeStream(Number(id));
      });
    // Build the rule array with indexed loops and `defineIndex` so tampered
    // `Array.prototype[Symbol.iterator]` or `Array.prototype[0]` setters cannot
    // inject or drop import rules.
    const rules: ImportRule[] = [];
    const base = this.#opts.overrides;
    if (base === undefined) {
      const denyAll = ObjectCreate(null) as ImportRule;
      denyAll.pattern = '*';
      denyAll.directive = 'block';
      defineIndex(rules, rules.length, denyAll);
      for (let i = 0; i < REALM_AGENT_IMPORTS.length; i++) {
        defineIndex(rules, rules.length, REALM_AGENT_IMPORTS[i]!);
      }
    } else if (ArrayIsArray(base)) {
      for (let i = 0; i < base.length; i++) {
        if (ObjectHasOwn(base, i)) defineIndex(rules, rules.length, base[i]!);
      }
    } else {
      const mapRules = ReflectApply(ImportMapPrototypeToRules, base, []);
      for (let i = 0; i < mapRules.length; i++) {
        if (ObjectHasOwn(mapRules, i)) defineIndex(rules, rules.length, mapRules[i]!);
      }
    }
    const hostRule = ObjectCreate(null) as ImportRule;
    hostRule.pattern = HOST_SPECIFIER;
    hostRule.directive = host;
    defineIndex(rules, rules.length, hostRule);
    // Build a null-prototype RealmOptions object before minting the entry
    // token so prototype pollution cannot supply Realm mode flags.
    const realmOptions = ObjectCreate(null) as RealmOptions;
    realmOptions.entry = this.#opts.entry;
    realmOptions.overrides = rules;
    realmOptions.process = this.#opts.process === true;
    realmOptions.remote = false;
    realmOptions.watch = false;
    realmOptions.repl = false;
    realmOptions.otlpEndpoint = false;
    // When hostIo is not opted in, select the runtime's `denied-host` recipe so
    // Rust installs the fail-closed host I/O, broadcast, process/sandbox Realm,
    // and untrusted-libc remaps ahead of caller overrides and keeps them even
    // across `ImportMap.inherit(...)`.
    const entryToken =
      this.#opts.hostIo === true ? undefined : mintEntryToken('denied-host', this.#opts.entry);
    if (entryToken !== undefined) realmOptions.entryToken = entryToken;
    const realm = (() => {
      try {
        return new Realm<Serve>(realmOptions);
      } catch (error) {
        if (entryToken !== undefined) releaseEntryToken(entryToken);
        throw error;
      }
    })();
    const exited = (error: unknown) => {
      if (this.#realm !== realm) return;
      this.#stopRealm(
        error instanceof Error ? error : new Error('RealmAgent child Realm exited unexpectedly'),
      );
    };
    // Queue the start so `this.#realm` is assigned before an early exit is observed.
    queueMicrotask(() => {
      realm
        .call(this.#opts.input, this.#descriptors, this.#model)
        .then(() => exited(undefined), exited);
    });
    return realm;
  }

  async #callHostTool(
    token: string,
    name: string,
    args: unknown,
    context: unknown,
  ): Promise<HostToolOutcome> {
    const hostTool = this.#hostTools.get(name);
    if (!hostTool) throw new Error(`Unknown host tool: ${name}`);
    const ctx = (context ?? {}) as { toolCallId?: unknown };
    const toolCallId = typeof ctx.toolCallId === 'string' ? ctx.toolCallId : undefined;
    // The child is not trusted to enforce policy or identity: host tools run
    // only during a parent-driven step, named by the token the parent issued
    // for it; run id and step come from that step, and gated tools run only
    // for the call a human approved, with the approved arguments.
    const session = this.#steps.get(token);
    const signal = session?.signal;
    if (!session || !signal) throw new Error(`Host tool ${name} called outside an active step`);
    session.claimHostCall(toolCallId);
    const step = session.activeStep;
    try {
      if (hostTool.requiresApproval) {
        const approved = session.takeApproval(name, toolCallId);
        if (!approved) throw new Error(`Host tool ${name} requires parent approval`);
        args = approved.args;
      }
      // invoke() is the agent's own tool path: errors become error results
      // unless the tool opts into throwing, and suspension propagates.
      const result = await hostTool.invoke(args, {
        signal,
        toolCallId: toolCallId ?? '',
        step: step?.stepIndex ?? 0,
        runId: step?.runId ?? '',
        messages: step?.messages ?? [],
        ...(step?.history ? { history: step.history } : {}),
        suspend(opts = {}): never {
          throw new SuspendSignal(opts.reason, opts.payload);
        },
      });
      // The step may record this call's result only as the parent produced it.
      session.noteHostCall(toolCallId, {
        name,
        content: result.content,
        isError: result.isError === true,
      });
      return { result };
    } catch (error) {
      if (
        !(error instanceof SuspendSignal) &&
        !(error instanceof Error && error.name === 'AbortError')
      ) {
        // The child's tool turns a thrown host error into an error result
        // carrying the message, which is then the only result it may record.
        session.noteHostCall(toolCallId, {
          name,
          content: error instanceof Error ? error.message : String(error),
          isError: true,
        });
      }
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

/** What the parent itself recorded about the step in flight. */
interface ActiveStep {
  runId?: string;
  stepIndex: number;
  messages: ModelMessage[];
  history?: MessageHistory;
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
  /** Parent-recorded identity of the step in flight. */
  #step: ActiveStep | undefined;
  /** Call ids already claimed during the step in flight (guards concurrent RPCs). */
  #claimedCalls = new Set<string>();
  /** What the parent produced for each host-tool call during the step in flight. */
  #hostCalls = new Map<string, HostCallOutcome>();
  #closed = false;

  constructor(agent: RealmAgent, id: string) {
    this.#agent = agent;
    this.id = id;
    this.childRevision = undefined;
  }

  get signal(): AbortSignal | undefined {
    return this.#active;
  }

  /** Run id and step index the parent recorded for the step in flight. */
  get activeStep(): ActiveStep | undefined {
    return this.#step;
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

  /** Refuse a second host-tool call under a call id already claimed or handled in this step. */
  claimHostCall(toolCallId: string | undefined): void {
    if (toolCallId === undefined) return;
    if (this.#claimedCalls.has(toolCallId) || this.#hostCalls.has(toolCallId)) {
      throw new Error(`Host tool call ${toolCallId} was already handled`);
    }
    this.#claimedCalls.add(toolCallId);
  }

  /** Record what the parent produced for a host-tool call, the only result the step may record. */
  noteHostCall(toolCallId: string | undefined, outcome: HostCallOutcome): void {
    if (toolCallId !== undefined) this.#hostCalls.set(toolCallId, outcome);
  }

  step(state: AgentState): Promise<StepResult> {
    return this.#run(
      state,
      (wire, token) => ({ op: 'step', sessionId: this.id, token, state: wire }),
      undefined,
      undefined,
    );
  }

  approveTool(
    state: AgentState,
    request: ToolApprovalRequest,
    approval: unknown,
  ): Promise<StepResult> {
    const granted =
      approval === true || (approval as { approved?: unknown } | null)?.approved === true;
    return this.#run(
      state,
      (wire, token) => ({
        op: 'approve',
        sessionId: this.id,
        token,
        state: wire,
        request,
        approval,
      }),
      granted ? request : undefined,
      granted
        ? undefined
        : {
            toolCallId: request.toolCallId,
            name: request.toolName,
            content: `Tool call rejected: ${rejectionReason(approval)}`,
            isError: true,
          },
    );
  }

  /**
   * An approval prompt for a host tool describes the tool as the parent
   * declared it — risk, side effects, and description — never as the child
   * claims. Child-local tools keep what the child gave.
   */
  #hostApproval(payload: unknown): unknown {
    const request = payload as (Partial<ToolApprovalRequest> & { description?: unknown }) | null;
    if (request?.type !== 'tool_approval' || typeof request.toolName !== 'string') return payload;
    const descriptor = this.#agent.descriptor(request.toolName);
    if (!descriptor) return payload;
    const { risk: _risk, sideEffects: _sideEffects, description: _description, ...rest } = request;
    return {
      ...rest,
      ...(descriptor.risk !== undefined ? { risk: descriptor.risk } : {}),
      sideEffects: descriptor.sideEffects,
      ...(descriptor.description ? { description: descriptor.description } : {}),
    };
  }

  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#agent.release(this);
  }

  async #run(
    state: AgentState,
    message: (wire: WireState, token: string) => ChildOp,
    approved: ToolApprovalRequest | undefined,
    declined: RecordPolicy['declined'],
  ): Promise<StepResult> {
    if (this.#closed) throw new Error('RealmAgent session is closed');
    if (this.#active) throw new Error('RealmAgent session already has an active step');
    const signal = state.signal ?? new AbortController().signal;
    signal.throwIfAborted();
    // Host tools and model streams see this signal; the step's own deadline
    // aborts it too, not just the caller's signal.
    const stepScope = new AbortController();
    this.#active = stepScope.signal;
    this.#approved = approved;
    this.#claimedCalls = new Set();
    this.#hostCalls = new Map();
    this.#onEvent = state.onEvent;
    const history = state.history;
    const runId = runContext.get()?.runId;
    this.#step = {
      ...(runId !== undefined ? { runId } : {}),
      stepIndex: state.stepIndex,
      messages: state.messages,
      ...(history ? { history } : {}),
    };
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
    const token = crypto.randomUUID();
    try {
      // The open is part of the step: a child that never answers it is
      // bounded by the same signal and deadline.
      const operation = this.opened.then(() => this.#agent.call(message(wire, token)));
      const result = (await this.#agent.runStep(
        this,
        token,
        operation,
        signal,
        stepScope,
      )) as WireStep;
      signal.throwIfAborted();
      checkProgress(state, result.state);
      const nextHistory = result.state.history
        ? mergeHistory(history, result.state.history, {
            messages: state.messages,
            hostTools: this.#agent.hostToolNames,
            hostCalls: this.#hostCalls,
            ...(declined !== undefined ? { declined } : {}),
          })
        : history;
      this.childRevision = nextHistory?.revisionId;
      const next: AgentState = {
        messages: nextHistory ? nextHistory.render() : result.state.messages,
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
          ? {
              suspend: new SuspendSignal(
                result.suspend.message,
                this.#hostApproval(result.suspend.payload),
              ),
            }
          : {}),
      };
    } catch (error) {
      if (signal.aborted) throw abortError(signal.reason);
      throw error;
    } finally {
      this.#step = undefined;
      this.#active = undefined;
      this.#approved = undefined;
      this.#claimedCalls = new Set();
      this.#hostCalls = new Map();
      this.#onEvent = undefined;
    }
  }
}

interface HostModule {
  next(): Promise<WorkItem | null>;
  reply(id: number, outcome: WorkOutcome): Promise<void>;
  callTool(
    token: string,
    name: string,
    args: unknown,
    context: { toolCallId: string },
  ): Promise<HostToolOutcome>;
  emit(token: string, event: AgentEvent): Promise<void>;
  modelOpen(token: string, request: Omit<GenerateRequest, 'signal'>): Promise<number>;
  modelNext(token: string, id: number): Promise<{ events: StreamEvent[]; done: boolean }>;
  modelClose(token: string, id: number): Promise<void>;
}

/** Child-side proxy that runs every request on the parent's model. */
function proxyModel(host: HostModule, descriptor: HostModelDescriptor, token: () => string): Model {
  async function* events(req: GenerateRequest): AsyncGenerator<StreamEvent> {
    const { signal, ...request } = req;
    signal?.throwIfAborted();
    const step = token();
    const id = await host.modelOpen(step, request);
    const close = () => void host.modelClose(step, id).catch(() => {});
    signal?.addEventListener('abort', close, { once: true });
    try {
      while (true) {
        const batch = await host.modelNext(step, id);
        signal?.throwIfAborted();
        yield* batch.events;
        if (batch.done) return;
      }
    } finally {
      signal?.removeEventListener('abort', close);
      close();
    }
  }
  return {
    ...descriptor,
    stream: (req) => new ModelStreamImpl(events(req)),
    generate(req) {
      return this.stream(req).result();
    },
  };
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
  // to the parent step running it, by the token the parent issued.
  const activeStep = new Context<string>('fino:ai/realm-agent/step');

  const setup = (
    input: unknown,
    descriptors: HostToolDescriptor[],
    hostModel: HostModelDescriptor | null,
  ) =>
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
            const outcome = await host.callTool(activeStep.get() ?? '', descriptor.name, args, {
              toolCallId: ctx.toolCallId,
            });
            if ('suspend' in outcome) {
              throw new SuspendSignal(outcome.suspend.message, outcome.suspend.payload);
            }
            return outcome.result;
          },
        }),
      );
      const model = hostModel
        ? proxyModel(host, hostModel, () => activeStep.get() ?? '')
        : undefined;
      const agent = await factory(input as I, { tools, ...(model ? { model } : {}) });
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
          pending.push(host.emit(message.token, event).catch(() => {}));
        };
        const state = childState(entry, message.state, controller.signal, emit);
        const base = state.history?.revisionId;
        const run = () =>
          message.op === 'step'
            ? entry.session.step(state)
            : entry.session.approveTool(state, message.request, message.approval);
        try {
          using _scope = activeStep.withValue(message.token);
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

  return async (input, descriptors, hostModel) => {
    const { agent, host } = await setup(input, descriptors, hostModel ?? null);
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
