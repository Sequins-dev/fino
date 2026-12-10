/**
 * internal:ai/runtime/types — core types, errors, run context, and small
 * helpers shared across the AI runtime stages.
 *
 * @internal
 */
import type {
  Model,
  ModelMessage,
  StreamEvent,
  StopReason,
  ContentPart,
  Usage,
} from 'fino:ai/model';
import type { SchemaLike } from 'internal:ai/shared';
import type { ReadonlySignal } from 'fino:signals';
import type { Tool, SuspendSignal } from 'fino:ai/tool';
import { Context } from 'fino:context';
import type { SkillRegistry } from 'fino:ai/skill';
import { resolvePricing } from 'fino:ai/context';
import type { MessageHistory, HistoryStrategy, Pricing } from 'fino:ai/context';
import { BudgetPricingError } from 'fino:ai/budget';
import type { Budget } from 'fino:ai/budget';
import type { Reader } from 'internal:stream';

/**
 * Error thrown when an input or output guardrail blocks execution.
 *
 * The runtime throws this when a guardrail returns `action: 'block'`. The
 * current step is abandoned, the run span records the error, and the run
 * promise (or an in-flight stream's `result`) rejects with it.
 */
export class GuardrailError extends Error {
  /** Explanation supplied by the guardrail, when it provided one. */
  reason?: string;
  /** Creates the error with the guardrail's message and optional reason. */
  constructor(message: string, reason?: string) {
    super(message);
    this.name = 'GuardrailError';
    if (reason !== undefined) this.reason = reason;
  }
}

/**
 * Result returned by an input or output guardrail.
 */
export interface GuardrailResult {
  /** Disposition: pass through, abort the step, or substitute content. */
  action: 'allow' | 'block' | 'redact';
  /** Replacement conversation used when an input guardrail redacts. */
  messages?: ModelMessage[];
  /** Replacement assistant text used when an output guardrail redacts. */
  text?: string;
  /** Explanation surfaced on `guardrail` events and `GuardrailError.reason`. */
  reason?: string;
}

/**
 * Optional input and output guardrails for an agent.
 */
export interface Guardrails {
  /** Inspects the outgoing conversation before each model request. */
  input?: (messages: ModelMessage[]) => GuardrailResult | Promise<GuardrailResult>;
  /** Inspects each step's assistant text before it is recorded. */
  output?: (text: string) => GuardrailResult | Promise<GuardrailResult>;
}

/**
 * Async context for the active agent or workflow run.
 */
export const runContext = new Context<{
  runId: string;
  stepIndex: number;
  signal?: AbortSignal;
}>('fino:ai/run');

/**
 * Mutable state passed through one agent run.
 */
export interface AgentState {
  /** Model-facing conversation, as rendered by the history strategy. */
  messages: ModelMessage[];
  /** Number of completed model steps in this run. */
  stepIndex: number;
  /** Token usage accumulated across all steps so far. */
  usage: Usage;
  /** Running USD cost derived from usage and the pricing table, when known. */
  cost?: number;
  /** History handle backing `messages`; present once a step has run. */
  history?: MessageHistory;
  /** Abort signal observed by model requests and tool executions. */
  signal?: AbortSignal;
  /**
   * Observer for the agent events of this call — streamed model output, tool
   * starts and results, retries, and fallbacks.
   */
  onEvent?: (event: AgentEvent) => void;
}

/**
 * Result of one agent step.
 */
export interface StepResult {
  /** State after the step, including appended messages and updated usage. */
  state: AgentState;
  /** True when the model stopped without requesting tool calls. */
  done: boolean;
  /** Present when a tool paused the run; resume via a session or `approveTool()`. */
  suspend?: SuspendSignal;
  /** Why the model stopped this turn. */
  stopReason: StopReason;
}

/**
 * Persisted approval request for a tool call that suspended before execution.
 */
export interface ToolApprovalRequest {
  /** Discriminant identifying the suspend payload as a tool approval. */
  type: 'tool_approval';
  /** Id of the pending `tool_use` part awaiting a result. */
  toolCallId: string;
  /** Name of the tool the model asked to run. */
  toolName: string;
  /** Arguments the model supplied for the call. */
  args: unknown;
  /** Tool-declared risk annotation, for approval UIs. */
  risk?: string;
  /** Whether the tool declares side effects. */
  sideEffects?: boolean;
}

/** Host callback that resolves an approval-required tool without suspending the run. */
export type ToolApprovalHandler = (
  request: ToolApprovalRequest,
  context: {
    /** Signal for the active agent turn. */
    signal: AbortSignal;
  },
) => unknown | Promise<unknown>;

/**
 * Agent-level streaming event.
 */
export type AgentEvent =
  | {
      type: 'model_event';
      event: StreamEvent;
    }
  | {
      type: 'step_start';
      stepIndex: number;
      model: string;
      provider: string;
    }
  | {
      type: 'step_end';
      stepIndex: number;
      stopReason: StopReason;
      model: string;
      provider: string;
    }
  | {
      type: 'tool_start';
      stepIndex: number;
      id: string;
      name: string;
      /** Parsed arguments supplied by the model. */
      args: unknown;
      /** Whether execution is waiting for the host approval callback. */
      awaitingApproval?: boolean;
    }
  | {
      type: 'tool_result';
      stepIndex: number;
      id: string;
      name: string;
      /** Tool output after Fino result normalization. */
      result: string | ContentPart[];
      isError?: boolean;
    }
  | {
      type: 'tool_error';
      stepIndex: number;
      id: string;
      name: string;
      message: string;
    }
  | {
      type: 'retry';
      attempt: number;
      model: string;
      provider: string;
      delayMs: number;
    }
  | {
      type: 'fallback';
      model: string;
      provider: string;
    }
  | {
      type: 'guardrail';
      stage: 'input' | 'output';
      action: GuardrailResult['action'];
      reason?: string;
    }
  | {
      type: 'suspend';
      stepIndex: number;
      reason?: string;
      payload?: unknown;
    }
  | {
      type: 'final';
      result: AgentResult;
    };

/**
 * Predicate that decides whether an agent run should stop.
 */
export type StopCondition = (
  state: AgentState,
  info: {
    stopReason: StopReason;
  },
) => boolean;

/**
 * Stop after `n` model steps.
 */
export function maxSteps(n: number): StopCondition {
  return (state) => state.stepIndex >= n;
}

/**
 * Input accepted by `Agent.generate()` and `Agent.stream()`.
 */
export interface RunInput {
  /** Conversation to append before the first model request. */
  messages: ModelMessage[];
  /** Cancels the run: model streaming and tool calls observe this signal. */
  signal?: AbortSignal;
}

/**
 * Final result of an agent run.
 */
export interface AgentResult {
  /** Assistant text from the final step. */
  text: string;
  /** Parsed structured output; present only when an output schema was set. */
  object?: unknown;
  /** Full conversation, including tool calls and results. */
  messages: ModelMessage[];
  /** Per-step state snapshots, in order. */
  steps: AgentState[];
  /** Token usage summed across all steps. */
  usage: Usage;
  /** Estimated USD cost when pricing for the models used is known. */
  cost?: number;
  /** Stop reason from the final model turn. */
  stopReason: StopReason;
}

/**
 * Retry policy for provider failures.
 */
export interface RetryOptions {
  /** Additional attempts per model after the first failure. Default 0. */
  maxRetries?: number;
  /** Base backoff delay in milliseconds. Default 500. */
  baseDelayMs?: number;
  /** Upper bound on any backoff delay, in milliseconds. Default 30000. */
  maxDelayMs?: number;
  /** Overrides which errors are retryable. */
  retryOn?: (error: Error) => boolean;
}

/**
 * Minimal sink a history strategy can use to emit durable memory.
 */
export interface StrategyMemorySink {
  /** Stores the given documents durably. */
  ingest(
    docs: {
      text: string;
      metadata?: Record<string, unknown>;
    }[],
  ): Promise<void>;
}

/** Request parameter defaults merged into every model request. */
export interface AgentRequestDefaults {
  temperature?: number;
  topP?: number;
  seed?: number;
  maxTokens?: number;
  stopSequences?: string[];
  providerOptions?: Record<string, unknown>;
}

/** Tool-choice constraint accepted by the model runtime. */
export type AgentToolChoice =
  | 'auto'
  | 'any'
  | 'none'
  | {
      name: string;
    };

/**
 * Internal options consumed by the runtime implementation.
 */
export interface AgentRuntimeOptions {
  /** Primary model used for every step until fallback engages. */
  model: Model;
  /** Agent name recorded as `gen_ai.agent.name` on run spans. */
  name?: string;
  /** System prompt. When `skills` is set, a skill manifest section is appended. */
  instructions?: string;
  /** Tools offered to the model on every step. */
  tools?: Tool[];
  /** Inline host approval callback for tools marked `requiresApproval`. */
  requestToolApproval?: ToolApprovalHandler;
  /** Skill registry. */
  skills?: SkillRegistry;
  /** Stop condition(s) checked after each step. Defaults to `maxSteps(8)`. */
  stopWhen?: StopCondition | StopCondition[];
  /** Constrains model tool selection on every request. */
  toolChoice?: AgentToolChoice;
  /** Request parameter defaults merged into every model request. */
  defaults?: AgentRequestDefaults;
  /** Structured output schema used to produce `AgentResult.object`. */
  output?: SchemaLike;
  /** Structured output transport. */
  structuredOutputMode?: 'tool' | 'native';
  /** Record full prompt content on inference log records. */
  captureContent?: boolean;
  /** Per-model retry policy for provider failures. */
  retry?: RetryOptions;
  /** Models tried in order after the primary exhausts its retries or refuses. */
  fallback?: Model[];
  /** Input/output guardrails applied around each step. */
  guardrails?: Guardrails;
  /** History strategy owning append and read-time curation of the conversation. */
  history?: HistoryStrategy;
  /** Token budget passed to the history strategy. Default 200000. */
  budgetTokens?: number;
  /** Enforceable spend capability checked before every model call. */
  budget?: Budget;
  /** Per-model USD pricing keyed by model name. */
  pricing?: Record<string, Pricing>;
}

/**
 * Stream handle returned by `Agent.stream()`.
 */
export interface AgentStream {
  /** Ordered stream of every agent event; closes when the run finishes. */
  reader: Reader<AgentEvent>;
  /** Settles with the final result; rejects if the run throws. */
  result: Promise<AgentResult>;
  /** Retained coarse view of the run, updated as events arrive. */
  state: ReadonlySignal<AgentRunView>;
}

/**
 * Retained current view of an agent stream.
 */
export interface AgentRunView {
  /** Coarse run phase. */
  status: 'streaming' | 'tool' | 'suspended' | 'done' | 'error';
  /** Assistant text accumulated for the current turn. */
  text: string;
  /** Tool currently executing, or null between tool calls. */
  currentTool: {
    id: string;
    name: string;
  } | null;
  /** Token usage observed so far. */
  usage: Usage;
  /** Estimated USD cost, populated when the run completes. */
  cost?: number;
  /** Index of the step currently in flight. */
  stepIndex: number;
}

/**
 * Throw `BudgetPricingError` when `opts.budget` enforces a `usd` limit and
 * the primary or a fallback model has no resolvable pricing.
 */
export function assertBudgetPriced(opts: {
  model: Model;
  fallback?: Model[] | undefined;
  budget?: Budget | undefined;
  pricing?: Record<string, Pricing> | undefined;
}): void {
  const budget = opts.budget;
  if (!budget?.hasUsdLimit) return;
  for (const model of [opts.model, ...(opts.fallback ?? [])]) {
    if (!resolvePricing(model, opts.pricing, budget.pricing)) {
      throw new BudgetPricingError(model.name);
    }
  }
}

let runCounter = 0;

export function newRunId(): string {
  return `run_${++runCounter}_${Math.random().toString(36).slice(2, 7)}`;
}

export function providerName(model: Model): string {
  return model.provider ?? 'unknown';
}

export function modelId(model: Model): string {
  return model.id ?? model.name;
}

export function normalizeThrown(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error));
}

export async function* asyncOf<T>(items: T[]): AsyncGenerator<T> {
  for (const item of items) yield item;
}
