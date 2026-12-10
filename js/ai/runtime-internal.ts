/**
 * internal:ai/runtime — implementation entrypoint for the agent model loop.
 *
 * Re-exports the modular runtime stages from `internal:ai/runtime/*`:
 * - `types.ts`: shared state, event, option, guardrail, and context types
 * - `events.ts`: `foldAgentEvent()` and `streamText()`
 * - `retry.ts`: per-model retry and cross-model fallback streaming
 * - `step.ts`: skill augmentation, single-step execution, and tool approval/invocation
 * - `loop.ts`: `AgentRuntime` orchestration loop, cost/history folding, and streaming
 *
 * Public application code should import `Agent` from `fino:ai/agent` and
 * integration helpers from `fino:ai/runtime` rather than importing this module
 * directly.
 *
 * GenAI semantic conventions:
 * https://opentelemetry.io/docs/specs/semconv/gen-ai/
 *
 * @internal
 */
export { MessageHistory, appendOnlyHistoryStrategy } from 'fino:ai/context';
export type { HistoryStrategy } from 'fino:ai/context';
export { SuspendSignal } from 'fino:ai/tool';
export {
  GuardrailError,
  assertBudgetPriced,
  maxSteps,
  runContext,
  type AgentEvent,
  type AgentResult,
  type AgentRunView,
  type AgentRuntimeOptions,
  type AgentState,
  type AgentStream,
  type GuardrailResult,
  type Guardrails,
  type RetryOptions,
  type RunInput,
  type StepResult,
  type StopCondition,
  type StrategyMemorySink,
  type ToolApprovalHandler,
  type ToolApprovalRequest,
} from 'internal:ai/runtime/types';
export { streamText } from 'internal:ai/runtime/events';
export { AgentRuntime } from 'internal:ai/runtime/loop';
