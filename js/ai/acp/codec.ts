/**
 * internal:ai/acp/codec — ACP v1 param schemas and model-conversion helpers.
 *
 * The functions in this module are stateless protocol-boundary codecs shared
 * by the client and server implementations.
 *
 * @internal
 */
import { INTERNAL_ERROR, INVALID_PARAMS, JsonRpcError } from 'fino:jsonrpc';
import { v } from 'fino:validate';
import type { SchemaBuilder, ValidationIssue } from 'fino:validate';
import type { ContentPart, ModelMessage, StopReason } from 'fino:ai/model';
import type {
  AcpClientCapabilities,
  AcpContentBlock,
  AcpMcpServer,
  AcpMeta,
  AcpSessionConfigOption,
  AcpToolKind,
} from 'internal:ai/acp/schema';

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
function invalidParams(message: string): never {
  throw new JsonRpcError(message, INVALID_PARAMS);
}

// ---------------------------------------------------------------------------
// Param schemas
// ---------------------------------------------------------------------------
// Inbound method params are validated by `JsonRpcService.params()` with these
// `fino:validate` schemas before a handler runs. Objects keep unknown members
// so `_meta` and future spec fields pass through. Builders are created by
// factories because `.optional()` marks the builder it is called on.

/** INVALID_PARAMS message naming the first failing path, e.g. `cwd must be an absolute path`. */
function paramsMessage(issues: ValidationIssue[]): string {
  const issue = issues.find((candidate) => candidate.keyword !== 'anyOf') ?? issues[0];
  if (!issue) return 'Invalid params';
  return `${issue.path || 'params'} ${issue.message}`;
}
/** `.params()` options shared by every ACP method. */
const paramsOptions = { message: paramsMessage };
/** Validate an outbound argument with the same schemas and error shape as inbound params. */
function checkParams<T>(schema: SchemaBuilder, value: unknown): T {
  const result = schema.safeParse(value);
  if (!result.success) {
    // Match JsonRpcService: report capped issues without echoing the values.
    const data = result.issues
      .slice(0, 10)
      .map(({ path, keyword, message }) => ({ path, keyword, message }));
    throw new JsonRpcError(paramsMessage(result.issues), INVALID_PARAMS, data);
  }
  return result.value as T;
}
const meta = () => v.object({}).optional();
const absolutePath = () =>
  v.string().refine((path) => path.startsWith('/'), 'must be an absolute path');
const httpUrl = () =>
  v.string().refine((url) => {
    try {
      const { protocol } = new URL(url);
      return protocol === 'http:' || protocol === 'https:';
    } catch {
      return false;
    }
  }, 'must be an absolute HTTP or HTTPS URL');
const absolutePaths = () => v.array(absolutePath()).nullable().optional();
const namedPairs = () =>
  v.array(v.object({ name: v.string(), value: v.string(), _meta: meta() })).refine((pairs) => {
    const names = pairs.map((pair) => (pair as { name?: unknown }).name);
    return new Set(names).size === names.length;
  }, 'contains duplicate names');
function hasString(value: Record<string, unknown>, key: string): boolean {
  return typeof value[key] === 'string';
}
const mcpServer = () =>
  v
    .object({
      type: v.enum(['http', 'sse']).optional(),
      name: v.string(),
      url: httpUrl().optional(),
      headers: namedPairs().optional(),
      command: absolutePath().optional(),
      args: v.array(v.string()).optional(),
      env: namedPairs().optional(),
      _meta: meta(),
    })
    .refine(
      (server) =>
        server.type === undefined || (hasString(server, 'url') && Array.isArray(server.headers)),
      'http and sse servers require url and headers',
    )
    .refine(
      (server) =>
        server.type !== undefined || (hasString(server, 'command') && Array.isArray(server.args)),
      'stdio servers require command and args',
    );
const contentBlock = () =>
  v
    .object({
      type: v.enum(['text', 'image', 'audio', 'resource', 'resource_link']),
      text: v.string().optional(),
      data: v.string().optional(),
      mimeType: v.string().optional(),
      name: v.string().optional(),
      uri: v.string().optional(),
      resource: v
        .object({ uri: v.string(), text: v.string().optional(), blob: v.string().optional() })
        .refine(
          (resource) => hasString(resource, 'text') !== hasString(resource, 'blob'),
          'must contain exactly one of text or blob',
        )
        .optional(),
    })
    .refine((block) => block.type !== 'text' || hasString(block, 'text'), 'text requires text')
    .refine(
      (block) =>
        (block.type !== 'image' && block.type !== 'audio') ||
        (hasString(block, 'data') && hasString(block, 'mimeType')),
      'image and audio require data and mimeType',
    )
    .refine(
      (block) => block.type !== 'resource' || isRecord(block.resource),
      'resource requires resource',
    )
    .refine(
      (block) =>
        block.type !== 'resource_link' || (hasString(block, 'name') && hasString(block, 'uri')),
      'resource_link requires name and uri',
    );
const sessionId = () => v.string();
const listCursor = () =>
  v
    .string()
    .refine(
      (cursor) => /^(0|[1-9][0-9]*)$/.test(cursor) && Number.isSafeInteger(Number(cursor)),
      'is not a valid session list cursor',
    );
const schemas = {
  initialize: () =>
    v.object({
      protocolVersion: v.integer(),
      clientCapabilities: v.any().optional(),
      clientInfo: v.any().optional(),
    }),
  authenticate: () => v.object({ methodId: v.string(), _meta: meta() }),
  logout: () => v.object({ _meta: meta() }).default({}),
  sessionNew: () =>
    v.object({
      cwd: absolutePath(),
      additionalDirectories: absolutePaths(),
      mcpServers: v.array(mcpServer()),
      _meta: meta(),
    }),
  sessionLoad: () =>
    v.object({
      sessionId: sessionId(),
      cwd: absolutePath(),
      additionalDirectories: absolutePaths(),
      mcpServers: v.array(mcpServer()).optional(),
      _meta: meta(),
    }),
  sessionList: () =>
    v
      .object({
        cwd: absolutePath().nullable().optional(),
        cursor: listCursor().nullable().optional(),
        _meta: meta(),
      })
      .default({}),
  sessionRef: () => v.object({ sessionId: sessionId(), _meta: meta() }),
  setMode: () => v.object({ sessionId: sessionId(), modeId: v.string(), _meta: meta() }),
  setConfigOption: () =>
    v.object({
      sessionId: sessionId(),
      configId: v.string(),
      type: v.string().optional(),
      value: v.union([v.string(), v.boolean()]),
      _meta: meta(),
    }),
  prompt: () =>
    v.object({ sessionId: sessionId(), prompt: v.array(contentBlock()), _meta: meta() }),
};
/** Normalize a validated MCP server declaration into the ACP schema shape. */
function toMcpServer(server: Record<string, unknown>): AcpMcpServer {
  const extra = isRecord(server._meta) ? { _meta: server._meta } : {};
  if (server.type === 'http' || server.type === 'sse') {
    return {
      type: server.type,
      name: server.name as string,
      url: server.url as string,
      headers: structuredClone(server.headers) as Array<{ name: string; value: string }>,
      ...extra,
    };
  }
  return {
    name: server.name as string,
    command: server.command as string,
    args: [...(server.args as string[])],
    env: structuredClone(server.env ?? []) as Array<{ name: string; value: string }>,
    ...extra,
  };
}
function promptMessage(blocks: AcpContentBlock[]): ModelMessage {
  const content: ContentPart[] = blocks.map((block) => {
    switch (block.type) {
      case 'text':
        return { type: 'text', text: block.text };
      case 'image':
        return { type: 'image', mediaType: block.mimeType, data: block.data };
      case 'audio':
        return { type: 'audio', mediaType: block.mimeType, data: block.data };
      case 'resource':
        if ('text' in block.resource) {
          return {
            type: 'text',
            text: `<resource uri="${block.resource.uri}">\n${block.resource.text}\n</resource>`,
          };
        }
        return {
          type: 'document',
          mediaType: block.resource.mimeType ?? 'application/octet-stream',
          data: block.resource.blob,
          name: block.resource.uri,
        };
      case 'resource_link': {
        const label = block.title ?? block.name;
        const description = block.description ? ` — ${block.description}` : '';
        return { type: 'text', text: `[${label}](${block.uri})${description}` };
      }
    }
  });
  return { role: 'user', content };
}
function modelPartToAcp(part: ContentPart): AcpContentBlock {
  switch (part.type) {
    case 'text':
    case 'reasoning':
      return { type: 'text', text: part.text };
    case 'image':
      return { type: 'image', data: part.data, mimeType: part.mediaType };
    case 'audio':
      return { type: 'audio', data: part.data, mimeType: part.mediaType };
    case 'document':
      return {
        type: 'resource',
        resource: {
          uri: part.name ? `file://${part.name}` : 'document://inline',
          mimeType: part.mediaType,
          blob: part.data,
        },
      };
    case 'tool_use':
    case 'tool_result':
      return { type: 'text', text: JSON.stringify(part) };
  }
}
function modelContentToAcp(content: string | ContentPart[]): AcpContentBlock[] {
  return typeof content === 'string'
    ? [{ type: 'text', text: content }]
    : content.filter((part) => part.type !== 'reasoning').map(modelPartToAcp);
}
function acpStopReason(
  reason: StopReason,
): 'end_turn' | 'max_tokens' | 'max_turn_requests' | 'refusal' {
  switch (reason) {
    case 'max_tokens':
      return 'max_tokens';
    case 'tool_use':
      return 'max_turn_requests';
    case 'refusal':
    case 'content_filter':
      return 'refusal';
    case 'end_turn':
    case 'stop_sequence':
      return 'end_turn';
    case 'error':
      throw new JsonRpcError('Agent stopped with an error', INTERNAL_ERROR);
  }
}
function normalizeClientCapabilities(value: unknown): AcpClientCapabilities {
  const input = isRecord(value) ? value : {};
  const fs = isRecord(input.fs) ? input.fs : {};
  const auth = isRecord(input.auth) ? input.auth : {};
  const elicitation = isRecord(input.elicitation) ? input.elicitation : null;
  const session = isRecord(input.session) ? input.session : null;
  const configOptions = session && isRecord(session.configOptions) ? session.configOptions : null;
  return {
    fs: {
      readTextFile: fs.readTextFile === true,
      writeTextFile: fs.writeTextFile === true,
      ...(isRecord(fs._meta) ? { _meta: fs._meta } : {}),
    },
    terminal: input.terminal === true,
    auth: {
      terminal: auth.terminal === true,
      ...(isRecord(auth._meta) ? { _meta: auth._meta } : {}),
    },
    ...(elicitation
      ? {
          elicitation: {
            ...(isRecord(elicitation.form) ? { form: elicitation.form } : {}),
            ...(isRecord(elicitation.url) ? { url: elicitation.url } : {}),
            ...(isRecord(elicitation._meta) ? { _meta: elicitation._meta } : {}),
          },
        }
      : {}),
    ...(session
      ? {
          session: {
            ...(configOptions
              ? {
                  configOptions: {
                    ...(isRecord(configOptions.boolean) ? { boolean: configOptions.boolean } : {}),
                    ...(isRecord(configOptions._meta) ? { _meta: configOptions._meta } : {}),
                  },
                }
              : {}),
            ...(isRecord(session._meta) ? { _meta: session._meta } : {}),
          },
        }
      : {}),
    ...(isRecord(input._meta) ? { _meta: input._meta } : {}),
  };
}
function supportsBooleanConfig(capabilities: AcpClientCapabilities): boolean {
  return isRecord(capabilities.session?.configOptions?.boolean);
}
function filterConfigOptions(
  options: AcpSessionConfigOption[],
  capabilities: AcpClientCapabilities,
): AcpSessionConfigOption[] {
  return structuredClone(
    options.filter((option) => option.type !== 'boolean' || supportsBooleanConfig(capabilities)),
  );
}
function inferToolKind(name: string): AcpToolKind {
  const lower = name.toLowerCase();
  if (lower.includes('read')) return 'read';
  if (lower.includes('write') || lower.includes('edit')) return 'edit';
  if (lower.includes('delete') || lower.includes('remove')) return 'delete';
  if (lower.includes('move') || lower.includes('rename')) return 'move';
  if (lower.includes('search') || lower.includes('find')) return 'search';
  if (lower.includes('terminal') || lower.includes('exec') || lower.includes('run'))
    return 'execute';
  if (lower.includes('fetch') || lower.includes('http')) return 'fetch';
  if (lower.includes('think') || lower.includes('plan')) return 'think';
  return 'other';
}
function hasSensitiveFormField(schema: Record<string, unknown>): boolean {
  const seen = new Set<object>();
  const visit = (value: unknown): boolean => {
    if (!isRecord(value) || seen.has(value)) return false;
    seen.add(value);
    if (
      isRecord(value.properties) &&
      Object.keys(value.properties).some((name) =>
        /password|passcode|secret|token|api.?key|private.?key|recovery|payment|card/i.test(name),
      )
    ) {
      return true;
    }
    return Object.values(value).some((child) =>
      Array.isArray(child) ? child.some(visit) : visit(child),
    );
  };
  return visit(schema);
}
function connectionClosed(): JsonRpcError {
  return new JsonRpcError('ACP connection is closed', INTERNAL_ERROR);
}
function abortError(message: string): Error {
  const error = new Error(message);
  error.name = 'AbortError';
  return error;
}

export {
  abortError,
  acpStopReason,
  connectionClosed,
  filterConfigOptions,
  hasSensitiveFormField,
  inferToolKind,
  absolutePath,
  checkParams,
  httpUrl,
  invalidParams,
  isRecord,
  modelContentToAcp,
  modelPartToAcp,
  normalizeClientCapabilities,
  paramsMessage,
  paramsOptions,
  promptMessage,
  schemas,
  supportsBooleanConfig,
  toMcpServer,
};
