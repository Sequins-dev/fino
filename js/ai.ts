/**
 * fino:ai — first-stop exports for Fino AI applications.
 *
 * This module gathers the stable, application-facing AI APIs into one import
 * surface. Use it when building agents, tools, sessions, memory-backed
 * conversations, local or remote model calls, and evals. Specialized modules
 * such as `fino:ai/model`, `fino:ai/mcp`, and `fino:ai/context` remain
 * available when an application needs narrower imports or advanced types.
 *
 * ## Design
 *
 * The facade does not add behavior. It re-exports the same symbols from the
 * underlying modules so users can start with one import and later split imports
 * by subsystem without changing runtime semantics. Each symbol is documented
 * in its home module; this page maps which subsystems the facade covers.
 *
 * ## What's included
 *
 * - `fino:ai/agent` — `Agent`, `agent()`, and `streamText()`: the high-level
 *   model loop that drives tools and strategy-owned history.
 * - `fino:ai/model` — provider-neutral `Model` messages and streams, plus the
 *   `anthropic()`, `openai()`, and `local()` adapters, provider factories, the
 *   `ModelRegistry`, and the model error types.
 * - `fino:task` — `task()` and `Task`: shared executable operations usable
 *   from CLIs, agents, and MCP, with `toTaskToolDefinition()` for tool calling.
 * - `fino:ai/tool` — `tool()` and `Tool`: validated tool definitions, plus
 *   `SuspendSignal` for human-in-the-loop pauses.
 * - `fino:ai/runtime` — `GuardrailError`, the `maxSteps()` stop condition, and
 *   the `runContext` async context populated while an agent step runs.
 * - `fino:ai/cache` — `cachedModel()`: exact and semantic response caching
 *   wrapped around any chat model.
 * - `fino:ai/session` — `session()` and `Session`: durable agent runs with
 *   session-owned history in an in-memory or SQLite store.
 * - `fino:ai/memory` — durable cross-session semantic memory, bounded utility
 *   evidence, labels, optional reinforcement, and optional forgetting.
 * - `fino:ai/eval` — `evaluate()` with scorers (`exactMatch`, `contains`,
 *   `semanticSimilarity`, `llmJudge`, `schemaScorer`) and reporters.
 * - `fino:ai/skill` — `skill()` and `skillRegistry()`: lazily loaded
 *   instructions, resources, and tools packaged behind a manifest.
 * - `fino:ai/mcp` — Model Context Protocol client and server adapters with
 *   stdio and HTTP transports, plus `mountMcp()` for serving over HTTP apps.
 * - `fino:ai/acp` — Agent Client Protocol v1 adapter for editor-hosted agents.
 *
 * ```ts no_run
 * import { agent, openai, streamText, tool } from 'fino:ai';
 * import { v } from 'fino:validate';
 *
 * const lookup = tool({
 *   name: 'lookup',
 *   description: 'Look up a record by id.',
 *   parameters: v.object({ id: v.string() }),
 *   execute: async ({ id }: { id: string }) => `record:${id}`,
 * });
 *
 * const bot = agent({
 *   model: openai({ model: 'gpt-4o' }),
 *   tools: [lookup],
 * });
 *
 * for await (const text of streamText(bot.stream('lookup A-1'))) {
 *   console.log(text);
 * }
 * ```
 */
export {
  Agent,
  AgentSession,
  AgentSessionBusyError,
  AgentSessionClosedError,
  agent,
  streamText,
} from 'fino:ai/agent';
export type {
  AgentOptions,
  AgentEvent,
  AgentResult,
  AgentSessionOptions,
  AgentState,
  AgentStream,
  HistoryStrategyFactory,
  RunInput,
  StepResult,
} from 'fino:ai/agent';
export {
  anthropic,
  anthropicProvider,
  assembleResult,
  hasLlamaCpp,
  local,
  LocalModelLibraryError,
  LocalModelUnsupportedError,
  localProvider,
  ModelError,
  ModelListingUnsupportedError,
  ModelRegistry,
  modelRegistry,
  openai,
  openaiProvider,
} from 'fino:ai/model';
export type {
  ContentPart,
  DocumentPart,
  ChatModel,
  EmbeddingModel,
  GenerateRequest,
  GenerateResult,
  AudioPart,
  ImagePart,
  LocalModelOptions,
  LocalModelProviderEntry,
  LocalModelSource,
  LocalProviderOptions,
  Model,
  ModelCapabilities,
  ModelCreateOptions,
  ModelInfo,
  ModelMessage,
  ModelProvider,
  ModelStream,
  ProviderOptions,
  ResponseFormat,
  Role,
  StopReason,
  StreamEvent,
  TextPart,
  ToolCall,
  ToolDefinition,
  ToolResultPart,
  ToolUsePart,
  Usage,
  EmbeddingCapabilities,
} from 'fino:ai/model';
export { task, Task, toTaskToolDefinition } from 'fino:task';
export type {
  TaskCliOption,
  TaskCliPositional,
  TaskCliSpec,
  TaskContext,
  TaskEffect,
  TaskHandler,
  TaskJsonValue,
  TaskOptions,
  TaskOutputMode,
  TaskOutputWriter,
  TaskParseOptions,
  TaskRequestedOutputMode,
  TaskRunContext,
  TaskRunOptions,
  TaskToolResult,
} from 'fino:task';
export { SuspendSignal, tool, Tool, toToolDefinition } from 'fino:ai/tool';
export type { ToolOptions, ToolResult, ToolRunContext } from 'fino:ai/tool';
export { GuardrailError, maxSteps, runContext } from 'fino:ai/runtime';
export type {
  GuardrailResult,
  Guardrails,
  RetryOptions,
  StopCondition,
  StrategyMemorySink,
  ToolApprovalRequest,
  ToolApprovalHandler,
} from 'fino:ai/runtime';
export { Budget, BudgetExceededError, BudgetLease, BudgetPricingError } from 'fino:ai/budget';
export type { BudgetGrant, BudgetLimits, BudgetOptions, BudgetSnapshot } from 'fino:ai/budget';
export { GatewayPolicy, GatewayRateLimitError, gatewayModel, modelFacade } from 'fino:ai/gateway';
export type {
  GatewayModelOptions,
  GatewayPolicyOptions,
  ModelFacadeOptions,
} from 'fino:ai/gateway';
export { AISandbox, SandboxDeniedError } from 'fino:ai/sandbox';
export type {
  AISandboxOptions,
  SandboxAuditEvent,
  SandboxFilesystemGrant,
  SandboxNetworkGrant,
  SandboxResourceGrant,
  SandboxSubprocessGrant,
} from 'fino:ai/sandbox';
export { cachedModel } from 'fino:ai/cache';
export type { CachedModelOptions, SemanticCacheOptions } from 'fino:ai/cache';
export {
  commitAgentSession,
  commitConversationThread,
  ConversationConflictError,
  deleteAgentRun,
  deleteConversationThread,
  listAgentRuns,
  listConversationThreads,
  loadAgentRun,
  loadConversationHistory,
  loadConversationThread,
  session,
  Session,
  SessionConflictError,
} from 'fino:ai/session';
export type {
  AgentSessionCommitOptions,
  ConversationCommitOptions,
  RunResult,
  RunState,
  RunStatus,
  SessionOptions,
  SuspendReason,
  ThreadState,
  ToolApprovalDecision,
} from 'fino:ai/session';
export {
  agentMemory,
  AgentMemoryController,
  memory,
  memoryTool,
  retriever,
  SqliteMemory,
} from 'fino:ai/memory';
export type {
  AgentMemoryOptions,
  ContextualMemoryUtility,
  Embedder,
  MemoryCandidate,
  MemoryForgettingOptions,
  MemoryLabeler,
  MemoryLabelInput,
  MemoryLabelRules,
  MemoryLabels,
  MemoryOptions,
  MemoryQuery,
  MemoryRecord,
  MemoryRememberScope,
  MemoryScope,
  MemorySelection,
  MemorySelectionReceipt,
  MemoryStore,
  MemoryStoreInput,
  MemoryToolOptions,
  MemoryUtility,
  RememberMemoryInput,
  RecallHit,
  Retriever,
  SqliteMemoryOptions,
} from 'fino:ai/memory';
export {
  contains,
  EvalReporter,
  evaluate,
  exactMatch,
  JsonEvalReporter,
  llmJudge,
  OpenTelemetryReporter,
  schemaScorer,
  semanticSimilarity,
} from 'fino:ai/eval';
export type {
  EvalCase,
  EvalCaseReport,
  EvalOptions,
  EvalSummary,
  JsonEvalReport,
  JsonEvalReporterOptions,
  OpenTelemetryReporterOptions,
  ScoreResult,
  Scorer,
} from 'fino:ai/eval';
export { skill, skillRegistry } from 'fino:ai/skill';
export type {
  LocalSkillDefinition,
  RemoteSkillDefinition,
  Skill,
  SkillRegistry,
  SkillResource,
  SkillsMdOptions,
} from 'fino:ai/skill';
export {
  httpTransport,
  MCPClient,
  mcpClient,
  MCPServer,
  mcpServer,
  mountMcp,
  sseTransport,
  stdioTransport,
  streamTransport,
} from 'fino:ai/mcp';
export type {
  MCPClientOptions,
  MCPRouteTarget,
  MCPServerContext,
  MCPServerOptions,
  McpPrompt,
  McpPromptArgument,
  McpPromptMessage,
  McpPromptResult,
  McpContent,
  McpElicitationRequest,
  McpElicitationResult,
  McpResource,
  McpResourceContent,
  McpResourceTemplate,
  McpRoot,
  McpSamplingRequest,
  McpSamplingResult,
  McpListPage,
  McpListParams,
  StdioTransportOptions,
  StreamTransportOptions,
  TransportByteSink,
  HttpTransportOptions,
  SseTransportOptions,
  SseHttpRequest,
  SseHttpResponse,
  Transport,
} from 'fino:ai/mcp';
export {
  AcpClient,
  AcpServer,
  acpServer,
  acpStdioTransport,
  ACP_AUTH_REQUIRED,
  ACP_PROTOCOL_VERSION,
  ACP_RESOURCE_NOT_FOUND,
} from 'fino:ai/acp';
export type {
  AcpAgentContext,
  AcpAnnotations,
  AcpAudioContent,
  AcpAuthenticationOptions,
  AcpAuthMethod,
  AcpAuthMethodAgent,
  AcpAuthMethodTerminal,
  AcpAvailableCommand,
  AcpBlobResource,
  AcpClientCapabilities,
  AcpContentBlock,
  AcpCreateTerminalOptions,
  AcpCustomElicitationRequest,
  AcpElicitationRequest,
  AcpElicitationResponse,
  AcpEmbeddedResource,
  AcpEnvVariable,
  AcpHttpHeader,
  AcpImageContent,
  AcpImplementation,
  AcpMcpServer,
  AcpMcpServerHttp,
  AcpMcpServerPolicyContext,
  AcpMcpServerSse,
  AcpMcpServerStdio,
  AcpMeta,
  AcpPlanEntry,
  AcpPromptContent,
  AcpResourceLink,
  AcpServerOptions,
  AcpSessionConfigBoolean,
  AcpSessionConfigOption,
  AcpSessionConfigSelect,
  AcpSessionConfigSelectGroup,
  AcpSessionConfigSelectOption,
  AcpSessionMode,
  AcpSessionModeState,
  AcpSessionUpdate,
  AcpTerminalOutput,
  AcpTextContent,
  AcpTextResource,
  AcpToolKind,
  AcpToolCallContent,
  AcpToolCallLocation,
} from 'fino:ai/acp';
