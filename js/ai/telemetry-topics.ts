/**
 * internal:ai/telemetry-topics — the `gen_ai` runtime topics published by
 * `fino:ai` agents and `fino:ai/eval`.
 *
 * Agent runs, model calls, tool executions, and evaluation scores are
 * described here as telemetry-neutral topic messages. `fino:ai` never calls a
 * tracing, metrics, or logging API: the OpenTelemetry `GenAiInstrumentation`
 * subscribes to these topics and produces the GenAI semantic-convention spans
 * (`invoke_agent`, `chat <model>`, `execute_tool <name>`), the
 * `gen_ai.client.operation.duration` and `gen_ai.client.token.usage`
 * histograms, and the `gen_ai.client.inference.operation.details` and
 * `gen_ai.evaluation.result` log events. Other subscribers (cost dashboards,
 * test probes) can consume the same topics.
 *
 * Operations use `TracingTopic` semantics: one mutable message object flows
 * through `start` and then `end` or `error`. Producers fill outcome fields
 * (usage, finish reason, failure markers) on the message before the traced
 * callback returns.
 *
 * ```ts no_run
 * import { genAiChat } from 'internal:ai/telemetry-topics';
 *
 * genAiChat.start.subscribe((message) => console.log('model call', message.requestModel));
 * ```
 *
 * @see https://opentelemetry.io/docs/specs/semconv/gen-ai/
 * @internal
 */
import { runtimeTopic, runtimeTracingTopic } from '../internal/diagnostics.ts';

/**
 * Token usage reported for a model call or accumulated over an agent run.
 *
 * @internal
 */
export interface GenAiUsage {
  /** Prompt tokens. */
  inputTokens: number;
  /** Completion tokens. */
  outputTokens: number;
  /** Completion tokens spent on reasoning (a subset of `outputTokens`), when reported. */
  reasoningTokens?: number;
  /** Provider cache reads, when reported. */
  cacheReadInputTokens?: number;
  /** Provider cache writes, when reported. */
  cacheCreationInputTokens?: number;
  /** Local (on-device) cache reads of input tokens, when reported. */
  localCacheReadInputTokens?: number;
  /** Local (on-device) cache reads of output tokens, when reported. */
  localCacheReadOutputTokens?: number;
}

/**
 * Message for one `invoke_agent` run (`gen_ai.invoke_agent` operation).
 *
 * @internal
 */
export interface GenAiAgentMessage {
  /** Provider of the agent's configured model. */
  provider: string;
  /** Configured model id. */
  requestModel: string;
  /** Run id, exported as `gen_ai.conversation.id`. */
  conversationId: string;
  /** Agent name, when configured. */
  agentName?: string;
  /** Final stop reason, set on success. */
  finishReason?: string;
  /** Accumulated usage, set on success. */
  usage?: GenAiUsage;
}

/**
 * Message for one model call (`gen_ai.chat` operation).
 *
 * @internal
 */
export interface GenAiChatMessage {
  /** Provider of the configured model. */
  provider: string;
  /** Configured model id. */
  requestModel: string;
  /** Requested sampling temperature, when set. */
  temperature?: number;
  /** Requested output token ceiling, when set. */
  maxTokens?: number;
  /** Provider that actually answered (differs after a fallback). */
  activeProvider?: string;
  /** Model that actually answered (differs after a fallback). */
  activeModel?: string;
  /** Stop reason, set when the model returned. */
  finishReason?: string;
  /** Usage for this call, set when the model returned. */
  usage?: GenAiUsage;
  /** Request messages; only present when the agent captures content. */
  inputMessages?: unknown;
  /** System instructions; only present when the agent captures content. */
  systemInstructions?: string;
}

/**
 * Message for one tool execution (`gen_ai.execute_tool` operation).
 *
 * A tool that "fails softly" (unknown tool, rejected approval, `isError`
 * result) returns normally with `errorType` set; a thrown error ends the
 * operation on the `error` topic instead.
 *
 * @internal
 */
export interface GenAiToolMessage {
  /** Tool name. */
  toolName: string;
  /** Model-assigned tool call id. */
  callId: string;
  /** Failure class for soft failures (`UnknownToolError`, `ToolRejectedError`, `ToolError`). */
  errorType?: string;
  /** Failure detail for soft failures, recorded as an exception event. */
  errorMessage?: string;
}

/**
 * Message for one evaluation score (`gen_ai.evaluation.result` event).
 *
 * @internal
 */
export interface GenAiEvaluationMessage {
  /** Scorer name, exported as `gen_ai.evaluation.name`. */
  name: string;
  /** Score value in `[0, 1]`. */
  value: number;
  /** Whether the score met the scorer's threshold. */
  pass: boolean;
  /** Optional scorer explanation. */
  explanation?: string;
  /** Case conversation id, when reported. */
  conversationId?: string;
  /** Case response id, when reported. */
  responseId?: string;
}

/** `gen_ai.invoke_agent` operation topics. @internal */
export const genAiAgent = runtimeTracingTopic<GenAiAgentMessage>('gen_ai', 'invoke_agent');
/** `gen_ai.chat` operation topics. @internal */
export const genAiChat = runtimeTracingTopic<GenAiChatMessage>('gen_ai', 'chat');
/** `gen_ai.execute_tool` operation topics. @internal */
export const genAiTool = runtimeTracingTopic<GenAiToolMessage>('gen_ai', 'execute_tool');
/** `gen_ai.evaluation.result` event topic. @internal */
export const genAiEvaluation = runtimeTopic<GenAiEvaluationMessage>(
  'gen_ai',
  'evaluation',
  'result',
);
