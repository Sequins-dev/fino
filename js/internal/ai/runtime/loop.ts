/**
 * internal:ai/runtime/loop — `AgentRuntime` orchestration loop, history/cost
 * folding, structured-output capture, and stream handle wiring.
 *
 * Composes `internal:ai/runtime/types`, `internal:ai/runtime/events`,
 * `internal:ai/runtime/retry`, and `internal:ai/runtime/step` behind the
 * `AgentRuntime` class re-exported by `internal:ai/runtime`.
 *
 * @internal
 */
import type {
  Model,
  ModelMessage,
  ResponseFormat,
  StopReason,
  ToolDefinition,
  Usage,
} from 'fino:ai/model';
import {
  createModelStreamBuffers,
  initialModelStreamState,
  normalizeSchema,
  subUsage,
} from 'internal:ai/shared';
import { createSignal } from 'fino:signals';
import { Tool, toToolDefinition } from 'fino:ai/tool';
import { genAiAgent, type GenAiAgentMessage } from 'internal:ai/telemetry-topics';
import type { SkillRegistry } from 'fino:ai/skill';
import {
  appendOnlyHistoryStrategy,
  resolvePricing,
  usageCost,
  type HistoryStrategy,
  type MessageHistory,
  type Pricing,
} from 'fino:ai/context';
import type { Budget } from 'fino:ai/budget';
import { Channel } from 'internal:stream';
import { foldAgentEvent, initialAgentRunView } from './events.ts';
import {
  executeStep,
  hasPendingToolCall,
  invokeApprovedTool,
  type SkillCache,
  type StepExecutionEnv,
} from './step.ts';
import {
  assertBudgetPriced,
  maxSteps,
  modelId,
  newRunId,
  normalizeThrown,
  providerName,
  runContext,
  type AgentEvent,
  type AgentRequestDefaults,
  type AgentResult,
  type AgentRunView,
  type AgentRuntimeOptions,
  type AgentState,
  type AgentStream,
  type AgentToolChoice,
  type Guardrails,
  type RetryOptions,
  type RunInput,
  type StepResult,
  type StopCondition,
  type ToolApprovalHandler,
  type ToolApprovalRequest,
} from './types.ts';

/**
 * Internal implementation behind `Agent`.
 *
 * Owns the run loop: request assembly from history and skills, per-model
 * retry and cross-model fallback, guardrails, parallel tool execution,
 * structured-output capture and repair, approval suspension, cost accounting,
 * and GenAI telemetry.
 */
export class AgentRuntime {
  #model: Model;
  #agentName: string | undefined;
  #instructions: string | undefined;
  #captureContent: boolean;
  #tools: Map<string, Tool>;
  #baseToolDefs: ToolDefinition[];
  #requestToolApproval: ToolApprovalHandler | undefined;
  #stopWhen: StopCondition[];
  #toolChoice: AgentToolChoice | undefined;
  #defaults: AgentRequestDefaults;
  #output: Record<string, unknown> | undefined;
  #structuredOutputMode: 'tool' | 'native';
  #skills: SkillRegistry | undefined;
  #skillLoadCache: SkillCache = new Map();
  #retry: RetryOptions | undefined;
  #fallback: Model[];
  #guardrails: Guardrails | undefined;
  #historyStrategy: HistoryStrategy;
  #budgetTokens: number;
  #budget: Budget | undefined;
  #pricing: Record<string, Pricing> | undefined;

  /**
   * Builds the runtime from resolved options.
   *
   * When a skill registry is supplied, the constructor appends the skill
   * manifest to the instructions and registers the registry's `load_skill`
   * loader tool alongside the configured tools.
   */
  constructor(opts: AgentRuntimeOptions) {
    this.#model = opts.model;
    this.#agentName = opts.name;
    this.#captureContent = opts.captureContent ?? false;
    this.#skills = opts.skills;
    this.#requestToolApproval = opts.requestToolApproval;
    this.#retry = opts.retry;
    this.#fallback = opts.fallback ?? [];
    this.#guardrails = opts.guardrails;
    this.#historyStrategy = opts.history ?? appendOnlyHistoryStrategy();
    this.#budgetTokens = opts.budgetTokens ?? 2e5;
    this.#budget = opts.budget;
    this.#pricing = opts.pricing;
    this.#assertBudgetPriced();
    let baseInstructions = opts.instructions;
    const baseTools = [...(opts.tools ?? [])];
    if (opts.skills) {
      const manifest = opts.skills.manifest();
      if (manifest.length > 0) {
        const manifestBlock =
          '\n\n## Available skills\n' +
          manifest.map((s) => `- **${s.name}**: ${s.description}`).join('\n') +
          "\n\nCall the `load_skill` tool to load a skill's instructions and tools before using its capabilities.";
        baseInstructions = (baseInstructions ?? '') + manifestBlock;
      }
      baseTools.push(opts.skills.asLoaderTool());
    }
    this.#instructions = baseInstructions;
    this.#tools = new Map(baseTools.map((t) => [t.name, t]));
    this.#baseToolDefs = baseTools.map(toToolDefinition);
    this.#stopWhen = opts.stopWhen
      ? Array.isArray(opts.stopWhen)
        ? opts.stopWhen
        : [opts.stopWhen]
      : [maxSteps(8)];
    this.#toolChoice = opts.toolChoice;
    this.#defaults = opts.defaults ?? {};
    this.#output = opts.output ? normalizeSchema(opts.output) : undefined;
    this.#structuredOutputMode = opts.structuredOutputMode ?? 'tool';
  }

  /** Current immutable history owned by this runtime instance. */
  get history(): MessageHistory {
    return this.#historyStrategy.history;
  }

  #stepEnv(): StepExecutionEnv {
    return {
      model: this.#model,
      fallback: this.#fallback,
      retryOptions: this.#retry,
      instructions: this.#instructions,
      captureContent: this.#captureContent,
      skills: this.#skills,
      skillLoadCache: this.#skillLoadCache,
      requestToolApproval: this.#requestToolApproval,
      defaults: this.#defaults,
      guardrails: this.#guardrails,
      historyStrategy: this.#historyStrategy,
      budgetTokens: this.#budgetTokens,
      budget: this.#budget,
      assertBudgetPriced: () => this.#assertBudgetPriced(),
      costOf: (usage, model) => this.#costOf(usage, model),
    };
  }

  #pricingFor(model: Model): Pricing | undefined {
    return resolvePricing(model, this.#pricing, this.#budget?.pricing);
  }

  #costOf(usage: Usage, model: Model): number {
    const pricing = this.#pricingFor(model);
    return pricing ? usageCost(usage, pricing) : 0;
  }

  #assertBudgetPriced(): void {
    if (!this.#budget?.hasUsdLimit) return;
    assertBudgetPriced({
      model: this.#model,
      fallback: this.#fallback,
      budget: this.#budget,
      pricing: this.#pricing,
    });
  }

  async #foldStep(
    raw: {
      state: AgentState;
      activeModel: Model;
      appendedMessages?: ModelMessage[];
    },
    prevState: AgentState,
    _history: MessageHistory,
    runningCost: number,
  ): Promise<{
    state: AgentState;
    history: MessageHistory;
    cost: number;
  }> {
    const delta = subUsage(raw.state.usage, prevState.usage);
    const newCost = runningCost + this.#costOf(delta, raw.activeModel);
    const newMessages = raw.appendedMessages ?? raw.state.messages.slice(prevState.messages.length);
    for (const msg of newMessages) {
      await this.#historyStrategy.onAppend(msg, {
        model: raw.activeModel,
        budgetTokens: this.#budgetTokens,
        ...(raw.state.signal !== undefined ? { signal: raw.state.signal } : {}),
        stepIndex: raw.state.stepIndex,
      });
    }
    const nextHistory = this.#historyStrategy.history;
    return {
      state: {
        ...raw.state,
        messages: nextHistory.render(),
        cost: newCost,
        history: nextHistory,
      },
      history: nextHistory,
      cost: newCost,
    };
  }

  async #runLoop(
    initialState: AgentState,
    onEvent: ((ev: AgentEvent) => void) | undefined,
    toolsMap: Map<string, Tool>,
    toolDefs: ToolDefinition[],
    toolChoice: AgentToolChoice | undefined,
    responseFormat?: ResponseFormat,
    outputSchema?: Record<string, unknown>,
  ): Promise<AgentResult> {
    const runId = newRunId();
    const provider = providerName(this.#model);
    const requestModel = modelId(this.#model);
    const run: GenAiAgentMessage = {
      provider,
      requestModel,
      conversationId: runId,
      ...(this.#agentName ? { agentName: this.#agentName } : {}),
    };
    let activeToolsMap = toolsMap;
    let activeToolDefs = toolDefs;
    let activeToolChoice = toolChoice;
    const capture =
      outputSchema !== undefined
        ? {
            captured: false,
            args: undefined as unknown,
            retried: false,
          }
        : null;
    if (capture && outputSchema !== undefined) {
      const respondTool = new Tool({
        name: 'respond',
        description: 'Provide the final structured response.',
        parameters: outputSchema,
        execute: (args) => {
          capture.captured = true;
          capture.args = args;
          return 'OK';
        },
      });
      activeToolsMap = new Map([...toolsMap, ['respond', respondTool]]);
      activeToolDefs = [...toolDefs, toToolDefinition(respondTool)];
      activeToolChoice = { name: 'respond' };
    }
    let history = initialState.history ?? this.#historyStrategy.history;
    this.#historyStrategy.history = history;
    for (const msg of initialState.messages) {
      await this.#historyStrategy.onAppend(msg, {
        model: this.#model,
        budgetTokens: this.#budgetTokens,
        ...(initialState.signal !== undefined ? { signal: initialState.signal } : {}),
        stepIndex: initialState.stepIndex,
      });
    }
    history = this.#historyStrategy.history;
    let runningCost = initialState.cost ?? 0;
    const stepEnv = this.#stepEnv();
    return genAiAgent.trace(run, async () => {
      const runState = {
        runId,
        stepIndex: 0,
        ...(initialState.signal !== undefined ? { signal: initialState.signal } : {}),
      };
      return runContext.runWithValue(runState, async () => {
        let state: AgentState = {
          ...initialState,
          history,
        };
        const steps: AgentState[] = [];
        let finalText = '';
        let finalStopReason: StopReason = 'end_turn';
        while (true) {
          runState.stepIndex = state.stepIndex;
          const prevState = state;
          onEvent?.({
            type: 'step_start',
            stepIndex: state.stepIndex,
            model: requestModel,
            provider,
          });
          const r = await executeStep(
            stepEnv,
            state,
            activeToolsMap,
            activeToolDefs,
            activeToolChoice,
            onEvent,
            runId,
            responseFormat,
          );
          onEvent?.({
            type: 'step_end',
            stepIndex: state.stepIndex,
            stopReason: r.stopReason,
            model: modelId(r.activeModel),
            provider: providerName(r.activeModel),
          });
          steps.push(r.state);
          const folded = await this.#foldStep(r, prevState, history, runningCost);
          runningCost = folded.cost;
          history = folded.history;
          state = folded.state;
          finalStopReason = r.stopReason;
          finalText = r.turn.text;
          if (capture) {
            if (capture.captured) break;
            if (r.done) throw new Error('Model did not call respond tool for structured output');
            if (r.suspend)
              throw new Error('Structured output run suspended before respond was called');
            if (capture.retried)
              throw new Error('Structured output validation failed after repair');
            capture.retried = true;
          } else if (
            r.suspend ||
            r.done ||
            this.#stopWhen.some((c) => c(state, { stopReason: r.stopReason }))
          ) {
            break;
          }
        }
        run.finishReason = finalStopReason;
        run.usage = state.usage;
        const result: AgentResult = {
          text: finalText,
          messages: state.messages,
          steps,
          usage: state.usage,
          cost: runningCost,
          stopReason: finalStopReason,
        };
        if (capture) result.object = capture.args;
        onEvent?.({
          type: 'final',
          result,
        });
        return result;
      });
    });
  }

  /** Run one model/tool step from an existing state. */
  step(state: AgentState): Promise<StepResult> {
    const existing = runContext.get();
    const runId = existing?.runId ?? newRunId();
    const doStep = async (): Promise<StepResult> => {
      if (state.history) {
        this.#historyStrategy.history = state.history;
        const baseLen = state.history.render().length;
        for (const msg of state.messages.slice(baseLen)) {
          await this.#historyStrategy.onAppend(msg, {
            model: this.#model,
            budgetTokens: this.#budgetTokens,
            ...(state.signal !== undefined ? { signal: state.signal } : {}),
            stepIndex: state.stepIndex,
            runId,
          });
        }
      } else if (this.#historyStrategy.history.size === 0) {
        for (const msg of state.messages) {
          await this.#historyStrategy.onAppend(msg, {
            model: this.#model,
            budgetTokens: this.#budgetTokens,
            ...(state.signal !== undefined ? { signal: state.signal } : {}),
            stepIndex: state.stepIndex,
            runId,
          });
        }
      }
      const onEvent = state.onEvent;
      onEvent?.({
        type: 'step_start',
        stepIndex: state.stepIndex,
        model: modelId(this.#model),
        provider: providerName(this.#model),
      });
      const raw = await executeStep(
        this.#stepEnv(),
        state,
        this.#tools,
        this.#baseToolDefs,
        this.#toolChoice,
        onEvent,
        runId,
      );
      onEvent?.({
        type: 'step_end',
        stepIndex: state.stepIndex,
        stopReason: raw.stopReason,
        model: modelId(raw.activeModel),
        provider: providerName(raw.activeModel),
      });
      const { state: foldedState } = await this.#foldStep(
        raw,
        state,
        this.#historyStrategy.history,
        state.cost ?? 0,
      );
      return {
        state: onEvent ? { ...foldedState, onEvent } : foldedState,
        done: raw.done,
        ...(raw.suspend !== undefined ? { suspend: raw.suspend } : {}),
        stopReason: raw.stopReason,
      };
    };
    if (existing) return doStep();
    const runState = {
      runId,
      stepIndex: state.stepIndex,
      ...(state.signal !== undefined ? { signal: state.signal } : {}),
    };
    return runContext.runWithValue(runState, doStep);
  }

  /** Execute or reject a pending approval-required tool call. */
  async approveTool(
    state: AgentState,
    request: ToolApprovalRequest,
    approval: unknown,
  ): Promise<StepResult> {
    const existing = runContext.get();
    const runId = existing?.runId ?? newRunId();
    const doApprove = async (): Promise<StepResult> => {
      const history = state.history ?? this.#historyStrategy.history;
      this.#historyStrategy.history = history;
      const messages = history.render();
      if (!hasPendingToolCall(messages, request)) {
        throw new Error(`Pending tool call ${request.toolCallId} was not found`);
      }
      const { part, result } = await invokeApprovedTool(
        this.#tools,
        request,
        approval,
        {
          ...state,
          messages,
          history,
        },
        runId,
      );
      state.onEvent?.({
        type: 'tool_result',
        stepIndex: state.stepIndex,
        id: part.id,
        name: part.name,
        result: result.content,
        ...(result.isError ? { isError: true } : {}),
      });
      const toolResultMessage: ModelMessage = {
        role: 'user',
        content: [
          {
            type: 'tool_result',
            toolCallId: part.id,
            content: result.content,
            ...(result.isError ? { isError: true } : {}),
          },
        ],
      };
      await this.#historyStrategy.onAppend(toolResultMessage, {
        model: this.#model,
        budgetTokens: this.#budgetTokens,
        ...(state.signal !== undefined ? { signal: state.signal } : {}),
        stepIndex: state.stepIndex,
        runId,
      });
      const nextHistory = this.#historyStrategy.history;
      return {
        state: {
          ...state,
          messages: nextHistory.render(),
          history: nextHistory,
        },
        done: false,
        stopReason: 'tool_use',
      };
    };
    if (existing) return doApprove();
    const runState = {
      runId,
      stepIndex: state.stepIndex,
      ...(state.signal !== undefined ? { signal: state.signal } : {}),
    };
    return runContext.runWithValue(runState, doApprove);
  }

  async #runWithOutput(
    state: AgentState,
    onEvent: ((ev: AgentEvent) => void) | undefined,
  ): Promise<AgentResult> {
    try {
      if (!this.#output) {
        return await this.#runLoop(
          state,
          onEvent,
          this.#tools,
          this.#baseToolDefs,
          this.#toolChoice,
        );
      }
      const supportsNative = this.#model.capabilities?.structuredOutput?.native === true;
      if (this.#structuredOutputMode === 'native' && supportsNative) {
        const responseFormat: ResponseFormat = {
          type: 'json_schema',
          name: 'response',
          schema: this.#output,
        };
        const result = await this.#runLoop(state, onEvent, new Map(), [], 'none', responseFormat);
        try {
          return {
            ...result,
            object: JSON.parse(result.text),
          };
        } catch {
          throw new Error('Model returned invalid JSON for native structured output');
        }
      }
      return await this.#runLoop(
        state,
        onEvent,
        this.#tools,
        this.#baseToolDefs,
        this.#toolChoice,
        undefined,
        this.#output,
      );
    } catch (error) {
      throw normalizeThrown(error);
    }
  }

  /** Run the loop to completion and return the final result. */
  generate(input: RunInput): Promise<AgentResult> {
    return this.#runWithOutput(
      {
        messages: input.messages,
        stepIndex: 0,
        usage: {
          inputTokens: 0,
          outputTokens: 0,
        },
        ...(input.signal !== undefined ? { signal: input.signal } : {}),
      },
      undefined,
    );
  }

  /** Start a streamed run. */
  stream(input: RunInput): AgentStream {
    const ch = new Channel<AgentEvent>();
    const w = ch.writer;
    const state = createSignal<AgentRunView>(initialAgentRunView());
    const modelState = initialModelStreamState();
    const buffers = createModelStreamBuffers();
    const onEvent = (ev: AgentEvent) => {
      state.set((current) => foldAgentEvent(current, modelState, ev, buffers));
      void w.write(ev);
    };
    const result = this.#runWithOutput(
      {
        messages: input.messages,
        stepIndex: 0,
        usage: {
          inputTokens: 0,
          outputTokens: 0,
        },
        ...(input.signal !== undefined ? { signal: input.signal } : {}),
      },
      onEvent,
    ).then(
      (r) => {
        state.set((current) =>
          current.status === 'done'
            ? current
            : {
                ...current,
                status: 'done',
                currentTool: null,
                text: r.text,
                usage: r.usage,
                ...(r.cost !== undefined ? { cost: r.cost } : {}),
                stepIndex: r.steps.length,
              },
        );
        void w.close();
        return r;
      },
      (err: Error) => {
        state.set((current) => ({
          ...current,
          status: 'error',
          currentTool: null,
        }));
        void w.close(err);
        throw err;
      },
    );
    return {
      reader: ch.reader,
      result,
      state,
    };
  }
}
