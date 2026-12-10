/**
 * internal:ai/runtime/step — single-step execution, skill augmentation,
 * guardrails, budget reservation, and parallel tool approval/execution.
 *
 * @internal
 */
import type {
  ContentPart,
  GenerateResult,
  Model,
  ModelMessage,
  ResponseFormat,
  StopReason,
  StreamEvent,
  ToolDefinition,
  ToolUsePart,
  Usage,
} from 'fino:ai/model';
import { assembleResult, addUsage, isRecord } from 'internal:ai/shared';
import { SuspendSignal, toToolDefinition, type Tool, type ToolRunContext } from 'fino:ai/tool';
import {
  genAiChat,
  genAiTool,
  type GenAiChatMessage,
  type GenAiToolMessage,
} from 'internal:ai/telemetry-topics';
import type { SkillRegistry } from 'fino:ai/skill';
import { estimateTokens, type HistoryStrategy } from 'fino:ai/context';
import type { Budget, BudgetLease } from 'fino:ai/budget';
import { streamWithRetryAndFallback } from './retry.ts';
import {
  GuardrailError,
  asyncOf,
  modelId,
  normalizeThrown,
  providerName,
  type AgentEvent,
  type AgentRequestDefaults,
  type AgentState,
  type AgentToolChoice,
  type Guardrails,
  type RetryOptions,
  type StepResult,
  type ToolApprovalHandler,
  type ToolApprovalRequest,
} from './types.ts';

/** Cached skill payload keyed by skill name. */
export type SkillCache = Map<
  string,
  {
    instructions: string;
    tools: Record<string, Tool>;
  }
>;

/** Result of one raw step before history/cost folding. */
export type RawStepResult = StepResult & {
  turn: {
    text: string;
    toolUseParts: ToolUsePart[];
  };
  activeModel: Model;
  appendedMessages: ModelMessage[];
};

/** Context passed into {@link executeStep}. */
export interface StepExecutionEnv {
  model: Model;
  fallback: readonly Model[];
  retryOptions: RetryOptions | undefined;
  instructions: string | undefined;
  captureContent: boolean;
  skills: SkillRegistry | undefined;
  skillLoadCache: SkillCache;
  requestToolApproval: ToolApprovalHandler | undefined;
  defaults: AgentRequestDefaults;
  guardrails: Guardrails | undefined;
  historyStrategy: HistoryStrategy;
  budgetTokens: number;
  budget: Budget | undefined;
  assertBudgetPriced: () => void;
  costOf: (usage: Usage, model: Model) => number;
}

/**
 * The assistant message for a turn, in provider content order. When a
 * guardrail rewrote the text, the rewrite replaces the first text part and
 * the remaining text parts are dropped.
 */
export function replayContent(
  content: NonNullable<GenerateResult['content']>,
  rawText: string,
  text: string,
): ContentPart[] {
  if (text === rawText) return [...content];
  const out: ContentPart[] = [];
  let placed = false;
  for (const part of content) {
    if (part.type !== 'text') out.push(part);
    else if (!placed) {
      placed = true;
      if (text) out.push({ type: 'text', text });
    }
  }
  if (!placed && text) out.push({ type: 'text', text });
  return out;
}

function historyReadCtx(model: Model, budgetTokens: number, signal?: AbortSignal) {
  return {
    model,
    budgetTokens,
    ...(signal !== undefined ? { signal } : {}),
  };
}

/** Augment tools and instructions for every skill previously loaded in `messages`. */
export async function buildSkillAugmentation(
  messages: ModelMessage[],
  toolsMap: Map<string, Tool>,
  toolDefs: ToolDefinition[],
  skills: SkillRegistry,
  skillLoadCache: SkillCache,
): Promise<{
  toolsMap: Map<string, Tool>;
  toolDefs: ToolDefinition[];
  extraInstructions: string;
}> {
  const loadedNames = new Set<string>();
  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i]!;
    if (msg.role !== 'assistant') continue;
    const content = Array.isArray(msg.content)
      ? (msg.content as unknown as Array<Record<string, unknown>>)
      : [];
    const loadCalls = content.filter((p) => p['type'] === 'tool_use' && p['name'] === 'load_skill');
    if (!loadCalls.length) continue;
    const next = messages[i + 1];
    if (!next || next.role !== 'user') continue;
    const nextContent = Array.isArray(next.content)
      ? (next.content as unknown as Array<Record<string, unknown>>)
      : [];
    for (const call of loadCalls) {
      const result = nextContent.find(
        (p) => p['type'] === 'tool_result' && p['toolCallId'] === call['id'],
      );
      if (result && !result['isError']) {
        const args = call['args'] as Record<string, unknown> | undefined;
        if (typeof args?.['name'] === 'string') {
          loadedNames.add(args['name']);
        }
      }
    }
  }
  if (loadedNames.size === 0) {
    return {
      toolsMap,
      toolDefs,
      extraInstructions: '',
    };
  }
  const augToolsMap = new Map(toolsMap);
  const augToolDefs = [...toolDefs];
  let extraInstructions = '';
  for (const name of loadedNames) {
    let loaded = skillLoadCache.get(name);
    if (!loaded) {
      loaded = await skills.load(name);
      skillLoadCache.set(name, loaded);
    }
    for (const [k, v] of Object.entries(loaded.tools)) {
      if (!augToolsMap.has(k)) {
        augToolsMap.set(k, v);
        augToolDefs.push(toToolDefinition(v));
      }
    }
    extraInstructions += '\n\n' + loaded.instructions;
  }
  return {
    toolsMap: augToolsMap,
    toolDefs: augToolDefs,
    extraInstructions,
  };
}

/** Execute one model turn plus any resulting parallel tool calls. */
export async function executeStep(
  env: StepExecutionEnv,
  state: AgentState,
  toolsMap: Map<string, Tool>,
  toolDefs: ToolDefinition[],
  toolChoice: AgentToolChoice | undefined,
  onEvent: ((ev: AgentEvent) => void) | undefined,
  runId: string,
  responseFormat?: ResponseFormat,
): Promise<RawStepResult> {
  let activeToolsMap = toolsMap;
  let activeToolDefs = toolDefs;
  let system = env.instructions;
  if (env.skills) {
    const aug = await buildSkillAugmentation(
      state.messages,
      toolsMap,
      toolDefs,
      env.skills,
      env.skillLoadCache,
    );
    activeToolsMap = aug.toolsMap;
    activeToolDefs = aug.toolDefs;
    if (aug.extraInstructions) {
      system = (system ?? '') + aug.extraInstructions;
    }
  }
  let effectiveMessages = state.messages;
  const view = await env.historyStrategy.onRead(
    historyReadCtx(env.model, env.budgetTokens, state.signal),
  );
  env.historyStrategy.history = view.history;
  effectiveMessages = view.messages;
  if (env.guardrails?.input) {
    const gr = await env.guardrails.input(effectiveMessages);
    onEvent?.({
      type: 'guardrail',
      stage: 'input',
      action: gr.action,
      ...(gr.reason !== undefined ? { reason: gr.reason } : {}),
    });
    if (gr.action === 'block')
      throw new GuardrailError(gr.reason ?? 'Input blocked by guardrail', gr.reason);
    if (gr.action === 'redact') effectiveMessages = gr.messages ?? effectiveMessages;
  }
  const req = {
    messages: effectiveMessages,
    ...(system ? { system } : {}),
    ...(activeToolDefs.length > 0 ? { tools: activeToolDefs } : {}),
    ...(toolChoice !== undefined ? { toolChoice } : {}),
    ...env.defaults,
    ...(responseFormat ? { responseFormat } : {}),
    ...(state.signal ? { signal: state.signal } : {}),
  };
  let budgetLease: BudgetLease | undefined;
  if (env.budget) {
    // Re-checked per call: a grant can add a usd limit after construction.
    env.assertBudgetPriced();
    const predictedUsage = {
      inputTokens: estimateTokens(effectiveMessages),
      outputTokens: env.defaults.maxTokens ?? 4096,
    };
    try {
      budgetLease = env.budget.reserve({
        tokens: predictedUsage.inputTokens + predictedUsage.outputTokens,
        usd: env.costOf(predictedUsage, env.model),
      });
    } catch (error) {
      if (error instanceof SuspendSignal) {
        return {
          state,
          done: false,
          suspend: error,
          stopReason: 'error',
          turn: {
            text: '',
            toolUseParts: [],
          },
          activeModel: env.model,
          appendedMessages: [],
        };
      }
      throw error;
    }
  }
  const provider = providerName(env.model);
  const requestModel = modelId(env.model);
  const chat: GenAiChatMessage = {
    provider,
    requestModel,
    ...(env.defaults.temperature != null ? { temperature: env.defaults.temperature } : {}),
    ...(env.defaults.maxTokens != null ? { maxTokens: env.defaults.maxTokens } : {}),
  };
  return genAiChat.trace(chat, async () => {
    if (state.signal?.aborted) throw state.signal.reason;
    let streamed: {
      events: StreamEvent[];
      activeModel: Model;
    };
    try {
      streamed = await streamWithRetryAndFallback({
        model: env.model,
        fallback: env.fallback,
        ...(env.retryOptions !== undefined ? { retryOptions: env.retryOptions } : {}),
        req,
        ...(onEvent !== undefined ? { onEvent } : {}),
      });
    } catch (error) {
      budgetLease?.release();
      throw error;
    }
    const { events: buf, activeModel } = streamed;
    let rawTurn: GenerateResult;
    try {
      rawTurn = await assembleResult(asyncOf(buf));
    } catch (error) {
      budgetLease?.release();
      throw error;
    }
    budgetLease?.commit(rawTurn.usage, env.costOf(rawTurn.usage, activeModel));
    let turnText = rawTurn.text;
    if (env.guardrails?.output && turnText) {
      const gr = await env.guardrails.output(turnText);
      onEvent?.({
        type: 'guardrail',
        stage: 'output',
        action: gr.action,
        ...(gr.reason !== undefined ? { reason: gr.reason } : {}),
      });
      if (gr.action === 'block')
        throw new GuardrailError(gr.reason ?? 'Output blocked by guardrail', gr.reason);
      if (gr.action === 'redact') turnText = gr.text ?? turnText;
    }
    const turn = {
      ...rawTurn,
      text: turnText,
    };
    chat.activeProvider = providerName(activeModel);
    chat.activeModel = modelId(activeModel);
    chat.finishReason = turn.stopReason;
    chat.usage = turn.usage;
    if (env.captureContent) {
      chat.inputMessages = req.messages;
      if (system) chat.systemInstructions = system;
    }
    const toolUseParts: ToolUsePart[] = turn.toolCalls.map((tc) => ({
      type: 'tool_use',
      id: tc.id,
      name: tc.name,
      args: tc.args,
    }));
    // Providers that sign reasoning (Anthropic extended thinking) reject a
    // replayed turn whose parts moved, so keep the provider's order.
    const assistantContent: ContentPart[] = turn.content
      ? replayContent(turn.content, rawTurn.text, turnText)
      : [...(turn.text ? [{ type: 'text' as const, text: turn.text }] : []), ...toolUseParts];
    const newMessages: ModelMessage[] = [
      ...effectiveMessages,
      {
        role: 'assistant',
        content:
          assistantContent.length === 1 && turnText && !toolUseParts.length
            ? turnText
            : assistantContent,
      },
    ];
    const newUsage = addUsage(state.usage, turn.usage);
    const stepIndex = state.stepIndex + 1;
    const stopReason: StopReason = turn.stopReason;
    if (stopReason !== 'tool_use') {
      const nextState: AgentState = {
        messages: newMessages,
        stepIndex,
        usage: newUsage,
        ...(state.signal !== undefined ? { signal: state.signal } : {}),
      };
      return {
        state: nextState,
        done: true,
        stopReason,
        turn: {
          text: turn.text,
          toolUseParts: [],
        },
        activeModel,
        appendedMessages: [newMessages[newMessages.length - 1]!],
      };
    }
    const { toolResults, suspend } = await runTools(
      toolUseParts,
      newMessages,
      state,
      runId,
      activeToolsMap,
      env.requestToolApproval,
      onEvent,
    );
    const toolResultParts: ContentPart[] = toolResults.map(({ part, result }) => ({
      type: 'tool_result',
      toolCallId: part.id,
      content: result.content,
      ...(result.isError ? { isError: true } : {}),
    }));
    const messagesWithResults: ModelMessage[] = [
      ...newMessages,
      ...(toolResultParts.length > 0
        ? [
            {
              role: 'user' as const,
              content: toolResultParts,
            },
          ]
        : []),
    ];
    const nextState: AgentState = {
      messages: messagesWithResults,
      stepIndex,
      usage: newUsage,
      ...(state.signal !== undefined ? { signal: state.signal } : {}),
    };
    if (suspend) {
      onEvent?.({
        type: 'suspend',
        stepIndex: state.stepIndex,
        reason: suspend.message,
        payload: suspend.payload,
      });
      return {
        state: nextState,
        done: false,
        suspend,
        stopReason,
        turn: {
          text: turn.text,
          toolUseParts,
        },
        activeModel,
        appendedMessages: messagesWithResults.slice(newMessages.length - 1),
      };
    }
    return {
      state: nextState,
      done: false,
      stopReason,
      turn: {
        text: turn.text,
        toolUseParts,
      },
      activeModel,
      appendedMessages: messagesWithResults.slice(newMessages.length - 1),
    };
  });
}

/** Run requested tool calls in parallel, checking inline approvals or suspending. */
export async function runTools(
  toolUseParts: ToolUsePart[],
  newMessages: ModelMessage[],
  state: AgentState,
  runId: string,
  toolsMap: Map<string, Tool>,
  requestToolApproval: ToolApprovalHandler | undefined,
  onEvent: ((ev: AgentEvent) => void) | undefined,
): Promise<{
  toolResults: Array<{
    part: ToolUsePart;
    result: {
      content: string | ContentPart[];
      isError?: boolean;
    };
  }>;
  suspend?: SuspendSignal;
}> {
  const sig = state.signal ?? new AbortController().signal;
  const settled = await Promise.allSettled(
    toolUseParts.map((part) => {
      const toolMessage: GenAiToolMessage = { toolName: part.name, callId: part.id };
      return genAiTool.trace(toolMessage, async () => {
        const t = toolsMap.get(part.name);
        if (!t) {
          toolMessage.errorType = 'UnknownToolError';
          return {
            part,
            result: {
              content: `Unknown tool: ${part.name}`,
              isError: true as const,
            },
          };
        }
        onEvent?.({
          type: 'tool_start',
          stepIndex: state.stepIndex,
          id: part.id,
          name: part.name,
          args: part.args,
          ...(t.requiresApproval ? { awaitingApproval: true } : {}),
        });
        if (t.requiresApproval && !requestToolApproval) {
          throw new SuspendSignal(`Approval required for tool: ${part.name}`, {
            type: 'tool_approval',
            toolCallId: part.id,
            toolName: part.name,
            args: part.args,
            ...(t.risk !== undefined ? { risk: t.risk } : {}),
            ...(t.sideEffects !== undefined ? { sideEffects: t.sideEffects } : {}),
          });
        }
        if (t.requiresApproval) {
          const request: ToolApprovalRequest = {
            type: 'tool_approval',
            toolCallId: part.id,
            toolName: part.name,
            args: part.args,
            ...(t.risk !== undefined ? { risk: t.risk } : {}),
            ...(t.sideEffects !== undefined ? { sideEffects: t.sideEffects } : {}),
          };
          const approval = await requestToolApproval!(request, { signal: sig });
          const approved = approval === true || (isRecord(approval) && approval.approved === true);
          if (!approved) {
            const reason =
              isRecord(approval) && typeof approval.reason === 'string'
                ? approval.reason
                : 'not approved';
            const result = {
              content: `Tool call rejected: ${reason}`,
              isError: true as const,
            };
            toolMessage.errorType = 'ToolRejectedError';
            onEvent?.({
              type: 'tool_result',
              stepIndex: state.stepIndex,
              id: part.id,
              name: part.name,
              result: result.content,
              isError: true,
            });
            return { part, result };
          }
        }
        const ctx: ToolRunContext = {
          signal: sig,
          toolCallId: part.id,
          step: state.stepIndex,
          runId,
          messages: newMessages,
          ...(state.history !== undefined ? { history: state.history } : {}),
          suspend: (sOpts?) => {
            throw new SuspendSignal(sOpts?.reason, sOpts?.payload);
          },
        };
        try {
          const result = await t.invoke(part.args, ctx);
          if (result.isError) {
            toolMessage.errorType = 'ToolError';
            toolMessage.errorMessage =
              typeof result.content === 'string' ? result.content : 'tool error';
          }
          onEvent?.({
            type: 'tool_result',
            stepIndex: state.stepIndex,
            id: part.id,
            name: part.name,
            result: result.content,
            ...(result.isError ? { isError: true } : {}),
          });
          return {
            part,
            result,
          };
        } catch (thrown) {
          const error = normalizeThrown(thrown);
          if (error.name !== 'SuspendSignal') {
            onEvent?.({
              type: 'tool_error',
              stepIndex: state.stepIndex,
              id: part.id,
              name: part.name,
              message: error.message,
            });
          }
          throw error;
        }
      });
    }),
  );
  let suspend: SuspendSignal | undefined;
  const toolResults: Array<{
    part: ToolUsePart;
    result: {
      content: string | ContentPart[];
      isError?: boolean;
    };
  }> = [];
  for (const s of settled) {
    if (s.status === 'rejected') {
      const err = s.reason as Error;
      if (err.name === 'SuspendSignal') {
        if (!suspend) suspend = s.reason as SuspendSignal;
      } else {
        throw err;
      }
    } else {
      toolResults.push(s.value);
    }
  }
  return {
    toolResults,
    ...(suspend !== undefined ? { suspend } : {}),
  };
}

/** Invoke or reject a previously suspended tool-approval request. */
export async function invokeApprovedTool(
  toolsMap: Map<string, Tool>,
  request: ToolApprovalRequest,
  approval: unknown,
  state: AgentState,
  runId: string,
): Promise<{
  part: ToolUsePart;
  result: {
    content: string | ContentPart[];
    isError?: boolean;
  };
}> {
  const approved = approval === true || (isRecord(approval) && approval.approved === true);
  const reason =
    isRecord(approval) && typeof approval.reason === 'string' ? approval.reason : 'not approved';
  const part: ToolUsePart = {
    type: 'tool_use',
    id: request.toolCallId,
    name: request.toolName,
    args: request.args,
  };
  if (!approved) {
    return {
      part,
      result: {
        content: `Tool call rejected: ${reason}`,
        isError: true,
      },
    };
  }
  const tool = toolsMap.get(request.toolName);
  if (!tool) {
    return {
      part,
      result: {
        content: `Unknown tool: ${request.toolName}`,
        isError: true,
      },
    };
  }
  state.onEvent?.({
    type: 'tool_start',
    stepIndex: state.stepIndex,
    id: part.id,
    name: part.name,
    args: part.args,
  });
  const signal = state.signal ?? new AbortController().signal;
  const ctx: ToolRunContext = {
    signal,
    toolCallId: request.toolCallId,
    step: state.stepIndex,
    runId,
    messages: state.messages,
    ...(state.history !== undefined ? { history: state.history } : {}),
    suspend: (sOpts?) => {
      throw new SuspendSignal(sOpts?.reason, sOpts?.payload);
    },
  };
  return {
    part,
    result: await tool.invoke(request.args, ctx),
  };
}

/** Check whether `request` corresponds to an unanswered `tool_use` in `messages`. */
export function hasPendingToolCall(
  messages: ModelMessage[],
  request: ToolApprovalRequest,
): boolean {
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i]!;
    if (msg.role !== 'assistant' || !Array.isArray(msg.content)) continue;
    if (
      msg.content.some(
        (part) =>
          part.type === 'tool_use' &&
          part.id === request.toolCallId &&
          part.name === request.toolName,
      )
    ) {
      const next = messages[i + 1];
      if (!next || next.role !== 'user' || !Array.isArray(next.content)) return true;
      return !next.content.some(
        (part) => part.type === 'tool_result' && part.toolCallId === request.toolCallId,
      );
    }
  }
  return false;
}
