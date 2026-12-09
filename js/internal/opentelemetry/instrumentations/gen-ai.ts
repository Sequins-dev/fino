/**
 * internal:opentelemetry/instrumentations/gen-ai — GenAI semantic-convention
 * telemetry from the `gen_ai` runtime topics.
 *
 * `fino:ai` agents and `fino:ai/eval` publish their activity on the topics in
 * `internal:ai/telemetry-topics` and never call the OpenTelemetry API. This
 * instrumentation is the only place those topics become telemetry:
 *
 * - `gen_ai.invoke_agent` → an `invoke_agent` span with `gen_ai.operation.name`,
 *   `gen_ai.provider.name`, `gen_ai.request.model`, `gen_ai.conversation.id`,
 *   `gen_ai.agent.name`, and on success `gen_ai.response.finish_reasons` and
 *   the accumulated `gen_ai.usage.*` token counts.
 * - `gen_ai.chat` → a `chat <model>` span per model call (a child of the run)
 *   with request parameters, the model that actually answered after any
 *   fallback, finish reason, and `gen_ai.usage.*`; plus
 *   `gen_ai.client.token.usage` histogram points (input and output) and a
 *   `gen_ai.client.inference.operation.details` log event, which carries the
 *   request messages and system instructions only when the agent captures
 *   content.
 * - `gen_ai.execute_tool` → an `execute_tool <name>` span per tool call (a
 *   child of the model call that requested it) with `gen_ai.tool.*`
 *   attributes; soft failures set `error.type` and `ERROR` status.
 * - `gen_ai.evaluation.result` → an instant `evaluation <name>` span, a
 *   `gen_ai.client.evaluation.score` histogram point, and a
 *   `gen_ai.evaluation.result` log event.
 *
 * Every operation also records `gen_ai.client.operation.duration` (seconds).
 * Thrown failures set `error.type` to the error's class name and append an
 * `exception` span event. Spans for nested operations are activated while the
 * operation runs, so fetches to the model provider nest under `chat` spans.
 *
 * ```ts no_run
 * import { OtelSDK, GenAiInstrumentation } from 'fino:opentelemetry/sdk';
 *
 * const sdk = new OtelSDK({ instrumentations: [new GenAiInstrumentation()] }).start();
 * ```
 *
 * @see https://opentelemetry.io/docs/specs/semconv/gen-ai/
 * @internal
 */
import type {
  GenAiAgentMessage,
  GenAiChatMessage,
  GenAiEvaluationMessage,
  GenAiToolMessage,
  GenAiUsage,
} from '../../../ai/telemetry-topics.ts';
import { nowUnixNano } from '../common.ts';
import type { Attributes, Disposable, OtelSdkLike, SpanRecord } from '../common.ts';
import { DEFAULT_HISTOGRAM_BOUNDARIES } from '../metrics.ts';
import { runtimeTopicName } from '../../diagnostics.ts';
import {
  definedAttributes,
  disposeAll,
  errorTypeAttributes,
  instrumentEvents,
  instrumentSpans,
  runtimeTopics,
} from './_topic-spans.ts';

const SCOPE = 'fino.ai';
const DURATION = {
  name: 'gen_ai.client.operation.duration',
  description: 'GenAI operation duration',
};
const TOKEN_USAGE = {
  name: 'gen_ai.client.token.usage',
  unit: '{token}',
  description: 'Measures number of input and output tokens used',
};

type Failable = { error?: unknown };

function errorType(event: Failable): Attributes {
  return { 'error.type': (event.error as Error)?.name ?? 'Error' };
}

function usageAttributes(usage: GenAiUsage | undefined, includeProviderCache: boolean): Attributes {
  if (!usage) return {};
  return definedAttributes({
    'gen_ai.usage.input_tokens': usage.inputTokens,
    'gen_ai.usage.output_tokens': usage.outputTokens,
    'gen_ai.usage.reasoning.output_tokens': usage.reasoningTokens,
    ...(includeProviderCache
      ? {
          'gen_ai.usage.cache_read.input_tokens': usage.cacheReadInputTokens,
          'gen_ai.usage.cache_creation.input_tokens': usage.cacheCreationInputTokens,
        }
      : {}),
    'gen_ai.usage.local_cache_read.input_tokens': usage.localCacheReadInputTokens,
    'gen_ai.usage.local_cache_read.output_tokens': usage.localCacheReadOutputTokens,
  });
}

/** Provider and model that answered a chat call, after any fallback. */
function answered(message: GenAiChatMessage): { provider: string; model: string } {
  return {
    provider: message.activeProvider ?? message.provider,
    model: message.activeModel ?? message.requestModel,
  };
}

function emitLog(
  sdk: OtelSdkLike,
  scope: string,
  eventName: string,
  attributes: Attributes,
  span?: SpanRecord,
): void {
  const time = nowUnixNano();
  sdk.recordLog({
    eventName,
    severityText: 'INFO',
    severityNumber: 9,
    timeUnixNano: time,
    observedTimeUnixNano: time,
    attributes,
    scope: { name: scope },
    ...(span ? { traceId: span.traceId, spanId: span.spanId, traceFlags: 1 } : {}),
  });
}

/**
 * Instrumentation turning the `gen_ai` runtime topics into GenAI
 * semantic-convention spans, metrics, and log events. See the module overview
 * for the exact mapping.
 *
 * ```ts no_run
 * import { GenAiInstrumentation } from 'internal:opentelemetry/instrumentations/gen-ai';
 *
 * const handle = new GenAiInstrumentation().enable(sdk);
 * handle.dispose();
 * ```
 *
 * @internal
 */
export class GenAiInstrumentation {
  /**
   * Subscribe to the `gen_ai` topics and start producing telemetry on `sdk`.
   * The returned disposable removes every subscription.
   *
   * ```ts no_run
   * import { GenAiInstrumentation } from 'internal:opentelemetry/instrumentations/gen-ai';
   *
   * const handle = new GenAiInstrumentation().enable(sdk);
   * handle.dispose();
   * ```
   *
   * @internal
   */
  enable(sdk: OtelSdkLike): Disposable {
    return disposeAll([
      instrumentSpans<GenAiAgentMessage & Failable>(sdk, {
        scope: SCOPE,
        topics: runtimeTopics('gen_ai', 'invoke_agent'),
        name: () => 'invoke_agent',
        attributes: (start) =>
          definedAttributes({
            'gen_ai.operation.name': 'invoke_agent',
            'gen_ai.provider.name': start.provider,
            'gen_ai.request.model': start.requestModel,
            'gen_ai.conversation.id': start.conversationId,
            'gen_ai.agent.name': start.agentName,
          }),
        endAttributes: (end) => ({
          ...(end.finishReason !== undefined
            ? { 'gen_ai.response.finish_reasons': [end.finishReason] }
            : {}),
          ...usageAttributes(end.usage, false),
        }),
        errorAttributes: errorType,
        errorStatus: (event) => ({ code: 'ERROR', message: String(event.error) }),
        recordException: true,
        metrics: {
          duration: DURATION,
          attributes: (start, end, failed) => ({
            'gen_ai.operation.name': 'invoke_agent',
            'gen_ai.provider.name': start.provider,
            'gen_ai.request.model': start.requestModel,
            ...(failed && end ? errorType(end) : {}),
          }),
        },
      }),
      instrumentSpans<GenAiChatMessage & Failable>(sdk, {
        scope: SCOPE,
        topics: runtimeTopics('gen_ai', 'chat'),
        name: (start) => `chat ${start.requestModel}`,
        attributes: (start) =>
          definedAttributes({
            'gen_ai.operation.name': 'chat',
            'gen_ai.provider.name': start.provider,
            'gen_ai.request.model': start.requestModel,
            'gen_ai.request.stream': true,
            'gen_ai.request.temperature': start.temperature,
            'gen_ai.request.max_tokens': start.maxTokens,
          }),
        endAttributes: (end) => {
          const { provider, model } = answered(end);
          return {
            'gen_ai.request.model': model,
            'gen_ai.provider.name': provider,
            ...(end.finishReason !== undefined
              ? { 'gen_ai.response.finish_reasons': [end.finishReason] }
              : {}),
            ...usageAttributes(end.usage, true),
          };
        },
        errorAttributes: errorType,
        errorStatus: (event) => ({ code: 'ERROR', message: String(event.error) }),
        recordException: true,
        metrics: {
          duration: DURATION,
          attributes: (start, end, failed) => {
            const { provider, model } = end ? answered(end) : answered(start);
            return {
              'gen_ai.operation.name': 'chat',
              'gen_ai.provider.name': provider,
              'gen_ai.request.model': model,
              ...(failed && end ? errorType(end) : {}),
            };
          },
          extra: (_start, end, failed) => {
            if (failed || !end?.usage) return [];
            const { provider, model } = answered(end);
            const attributes = {
              'gen_ai.operation.name': 'chat',
              'gen_ai.provider.name': provider,
              'gen_ai.request.model': model,
            };
            return [
              {
                ...TOKEN_USAGE,
                kind: 'histogram' as const,
                value: end.usage.inputTokens,
                attributes: { ...attributes, 'gen_ai.token.type': 'input' },
                boundaries: DEFAULT_HISTOGRAM_BOUNDARIES,
              },
              {
                ...TOKEN_USAGE,
                kind: 'histogram' as const,
                value: end.usage.outputTokens,
                attributes: { ...attributes, 'gen_ai.token.type': 'output' },
                boundaries: DEFAULT_HISTOGRAM_BOUNDARIES,
              },
            ];
          },
        },
        onFinish: (span, _start, end, failed, target) => {
          if (failed || !end) return;
          const { provider, model } = answered(end);
          emitLog(
            target,
            SCOPE,
            'gen_ai.client.inference.operation.details',
            definedAttributes({
              'gen_ai.operation.name': 'chat',
              'gen_ai.provider.name': provider,
              'gen_ai.request.model': model,
              'gen_ai.response.finish_reasons':
                end.finishReason !== undefined ? [end.finishReason] : undefined,
              'gen_ai.input.messages': end.inputMessages,
              'gen_ai.system_instructions': end.systemInstructions,
            }),
            span,
          );
        },
      }),
      instrumentSpans<GenAiToolMessage & Failable>(sdk, {
        scope: SCOPE,
        topics: runtimeTopics('gen_ai', 'execute_tool'),
        name: (start) => `execute_tool ${start.toolName}`,
        attributes: (start) => ({
          'gen_ai.operation.name': 'execute_tool',
          'gen_ai.tool.name': start.toolName,
          'gen_ai.tool.call.id': start.callId,
          'gen_ai.tool.type': 'function',
        }),
        endAttributes: (end) => (end.errorType ? { 'error.type': end.errorType } : {}),
        status: (end) => (end.errorType ? { code: 'ERROR' } : { code: 'OK' }),
        endEvents: (end) =>
          end.errorMessage !== undefined
            ? [
                {
                  name: 'exception',
                  timeUnixNano: nowUnixNano(),
                  attributes: { 'exception.type': 'Error', 'exception.message': end.errorMessage },
                },
              ]
            : [],
        errorAttributes: errorType,
        errorStatus: (event) => ({
          code: 'ERROR',
          message: String((event.error as Error)?.message ?? event.error),
        }),
        recordException: true,
        metrics: {
          duration: DURATION,
          attributes: (start, end, failed) => ({
            'gen_ai.operation.name': 'execute_tool',
            'gen_ai.tool.name': start.toolName,
            ...errorTypeAttributes(end, failed),
          }),
        },
      }),
      instrumentEvents<GenAiEvaluationMessage>(sdk, {
        scope: 'fino.ai.eval',
        topic: runtimeTopicName('gen_ai', 'evaluation', 'result'),
        span: {
          name: (event) => `evaluation ${event.name}`,
          attributes: (event) => evaluationAttributes(event, true),
        },
        metrics: {
          extra: (event) => [
            {
              name: 'gen_ai.client.evaluation.score',
              unit: '1',
              description: 'GenAI evaluation score',
              kind: 'histogram',
              value: event.value,
              attributes: evaluationAttributes(event, false),
              boundaries: DEFAULT_HISTOGRAM_BOUNDARIES,
            },
          ],
        },
        onEvent: (event, target) =>
          emitLog(
            target,
            'fino.ai.eval',
            'gen_ai.evaluation.result',
            evaluationAttributes(event, true),
          ),
      }),
    ]);
  }
}

function evaluationAttributes(event: GenAiEvaluationMessage, withScore: boolean): Attributes {
  return definedAttributes({
    'gen_ai.evaluation.name': event.name,
    'gen_ai.conversation.id': event.conversationId,
    'gen_ai.response.id': event.responseId,
    ...(withScore
      ? {
          'gen_ai.evaluation.score.value': event.value,
          'gen_ai.evaluation.score.label': event.pass ? 'pass' : 'fail',
          'gen_ai.evaluation.explanation': event.explanation,
        }
      : {}),
  });
}
