/**
 * internal:net/http/openapi — OpenAPI 3.1 metadata types, merging helpers, and
 * document generation for `fino:net/http/app`.
 *
 * Keeps OpenAPI 3.1 document assembly (`generateOpenApiDocument`), route-path
 * parameter conversion, metadata cloning/merging, and schema parameter
 * extraction independent of `App`'s request dispatch and routing machinery.
 *
 * Learn more:
 * - OpenAPI Specification 3.1.0: https://spec.openapis.org/oas/v3.1.0
 *
 * @internal
 */
import { normalizeSchema } from '../../../validate.ts';

/**
 * Static OpenAPI metadata attached to an operation, route branch, middleware,
 * or context producer.
 *
 * Later declarations merge over earlier ones: scalar fields overwrite,
 * parameters merge by `(in, name)`, tags replace, and per-status responses
 * replace outright.
 *
 * ```ts no_run
 * app.route('/users').meta({ tags: ['users'], summary: 'List users' });
 * ```
 */
export interface OperationMeta {
  /** Explicit OpenAPI operationId.
   *
   * ```ts no_run
   * route.meta({ operationId: 'getUser' });
   * ```
   */
  operationId?: string;
  /** Short OpenAPI summary.
   *
   * ```ts no_run
   * route.meta({ summary: 'Create a user' });
   * ```
   */
  summary?: string;
  /** Longer OpenAPI description.
   *
   * ```ts no_run
   * route.meta({ description: 'Creates a user account.' });
   * ```
   */
  description?: string;
  /** OpenAPI tags for grouping operations.
   *
   * ```ts no_run
   * route.meta({ tags: ['users'] });
   * ```
   */
  tags?: string[];
  /** OpenAPI security requirement object or array.
   *
   * ```ts no_run
   * route.meta({ security: [{ bearerAuth: [] }] });
   * ```
   */
  security?: unknown;
  /** Additional OpenAPI parameters.
   *
   * ```ts no_run
   * route.meta({ parameters: [{ name: 'id', in: 'path', required: true }] });
   * ```
   */
  parameters?: OpenApiParameter[];
  /** OpenAPI requestBody metadata.
   *
   * ```ts no_run
   * route.meta({ requestBody: { required: true, content: { 'application/json': { schema } } } });
   * ```
   */
  requestBody?: OpenApiRequestBody;
  /** OpenAPI responses keyed by status code.
   *
   * ```ts no_run
   * route.meta({ responses: { '200': { description: 'OK' } } });
   * ```
   */
  responses?: Record<string, OpenApiResponse>;
}

/**
 * Options passed to `App.openapi()`.
 *
 * `version` is required and becomes `info.version`. `title` defaults to the app
 * name passed to `new App()`.
 *
 * ```ts no_run
 * const doc = app.openapi({ version: '1.0.0', title: 'Admin API' });
 * ```
 */
export interface OpenApiOptions {
  /** OpenAPI info title; defaults to the app name.
   *
   * ```ts no_run
   * app.openapi({ title: 'Example API', version: '1.0.0' });
   * ```
   */
  title?: string;
  /** OpenAPI info version.
   *
   * ```ts no_run
   * app.openapi({ version: '1.0.0' });
   * ```
   */
  version: string;
  /** Optional OpenAPI servers array.
   *
   * ```ts no_run
   * app.openapi({ version: '1.0.0', servers: [{ url: 'https://api.example.com' }] });
   * ```
   */
  servers?: Array<Record<string, unknown>>;
}

/**
 * OpenAPI parameter object accepted by `OperationMeta.parameters`.
 *
 * Parameters are merged by `(in, name)` when metadata from builders,
 * middleware, and producers is combined. `schema` should be an OpenAPI 3.1 JSON
 * Schema object or a `fino:validate` schema converted through `toJSON()`.
 *
 * ```ts no_run
 * const parameter: OpenApiParameter = {
 *   name: 'id',
 *   in: 'path',
 *   required: true,
 *   schema: { type: 'string' },
 * };
 * ```
 */
export interface OpenApiParameter {
  /** Parameter name as it appears in the path, query string, header, or cookie. */
  name: string;
  /** Location of the parameter in the HTTP request. */
  in: 'path' | 'query' | 'header' | 'cookie';
  /** Whether the parameter is required. Path parameters should set this true. */
  required?: boolean;
  /** OpenAPI 3.1 schema for the parameter value. */
  schema?: unknown;
  /** Human-readable parameter description. */
  description?: string;
}

/**
 * OpenAPI request body object accepted by `OperationMeta.requestBody`.
 *
 * The `content` map is keyed by media type. Each entry carries a schema object
 * that is copied into the generated OpenAPI document.
 *
 * ```ts no_run
 * const body: OpenApiRequestBody = {
 *   required: true,
 *   content: {
 *     'application/json': { schema: { type: 'object' } },
 *   },
 * };
 * ```
 */
export interface OpenApiRequestBody {
  /** Whether the request body is required. */
  required?: boolean;
  /** Human-readable request body description. */
  description?: string;
  /** Media-type map for request body schemas. */
  content: Record<
    string,
    {
      /** OpenAPI 3.1 schema for this media type. */
      schema: unknown;
    }
  >;
}

/**
 * OpenAPI response object accepted by `OperationMeta.responses`.
 *
 * Responses are keyed by status code in `OperationMeta.responses`. `content` is
 * optional for status codes that do not return a body.
 *
 * ```ts no_run
 * const response: OpenApiResponse = {
 *   description: 'OK',
 *   content: {
 *     'application/json': { schema: { type: 'object' } },
 *   },
 * };
 * ```
 */
export interface OpenApiResponse {
  /** Required human-readable response description. */
  description: string;
  /** Optional media-type map for response body schemas. */
  content?: Record<
    string,
    {
      /** OpenAPI 3.1 schema for this media type. */
      schema: unknown;
    }
  >;
}

/** Minimal operation descriptor consumed by `generateOpenApiDocument()`. @internal */
export interface OpenApiOperationInput {
  readonly kind: 'http' | 'websocket' | 'webtransport' | 'sse';
  readonly path: string;
  readonly method?: string;
  readonly meta: OperationMeta;
  readonly stack: ReadonlyArray<{ readonly meta?: OperationMeta }>;
}

const middlewareMeta = Symbol('fino.http.app.middlewareMeta');

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** Normalize/clone a schema value for OpenAPI output. @internal */
export function cloneSchema(schema: unknown): unknown {
  return isRecord(schema) ? normalizeSchema(schema) : schema;
}

/** Deep-clone an `OpenApiRequestBody` definition. @internal */
export function cloneRequestBody(body: OpenApiRequestBody): OpenApiRequestBody {
  const content: Record<string, { schema: unknown }> = {};
  for (const type of Object.keys(body.content)) {
    content[type] = { schema: cloneSchema(body.content[type]!.schema) };
  }
  return { ...body, content };
}

/** Deep-clone a response map keyed by status code. @internal */
export function cloneResponses(
  responses: Record<string, OpenApiResponse>,
): Record<string, OpenApiResponse> {
  const out: Record<string, OpenApiResponse> = {};
  for (const status of Object.keys(responses)) {
    const response = responses[status]!;
    const content: Record<string, { schema: unknown }> = {};
    if (response.content !== undefined) {
      for (const type of Object.keys(response.content)) {
        content[type] = { schema: cloneSchema(response.content[type]!.schema) };
      }
    }
    out[status] =
      response.content === undefined
        ? { description: response.description }
        : { description: response.description, content };
  }
  return out;
}

/** Deep-clone an `OperationMeta` object. @internal */
export function cloneMeta(meta: OperationMeta): OperationMeta {
  const out: OperationMeta = { ...meta };
  if (meta.tags !== undefined) out.tags = meta.tags.slice();
  if (meta.parameters !== undefined) {
    out.parameters = meta.parameters.map((p) => ({
      ...p,
      schema: cloneSchema(p.schema),
    }));
  }
  if (meta.requestBody !== undefined) out.requestBody = cloneRequestBody(meta.requestBody);
  if (meta.responses !== undefined) out.responses = cloneResponses(meta.responses);
  return out;
}

/** Merge `next` metadata over `base`, returning a fresh `OperationMeta`. @internal */
export function mergeMeta(base: OperationMeta, next: OperationMeta): OperationMeta {
  const out = cloneMeta(base);
  if (next.operationId !== undefined) out.operationId = next.operationId;
  if (next.summary !== undefined) out.summary = next.summary;
  if (next.description !== undefined) out.description = next.description;
  if (next.security !== undefined) out.security = next.security;
  if (next.tags !== undefined) out.tags = next.tags.slice();
  if (next.parameters !== undefined) {
    out.parameters ??= [];
    for (const parameter of next.parameters) {
      out.parameters = out.parameters.filter(
        (current) => current.in !== parameter.in || current.name !== parameter.name,
      );
      out.parameters.push({
        ...parameter,
        schema: cloneSchema(parameter.schema),
      });
    }
  }
  if (next.requestBody !== undefined) out.requestBody = cloneRequestBody(next.requestBody);
  if (next.responses !== undefined) {
    out.responses ??= {};
    for (const status of Object.keys(next.responses)) {
      out.responses[status] = cloneResponses({ [status]: next.responses[status]! })[status]!;
    }
  }
  return out;
}

/** Attach cloned `OperationMeta` onto a middleware or producer function. @internal */
export function attachOperationMeta<T extends object>(fn: T, meta: OperationMeta = {}): T {
  Object.defineProperty(fn, middlewareMeta, {
    value: cloneMeta(meta),
    configurable: true,
  });
  return fn;
}

/** Read `OperationMeta` previously attached via `attachOperationMeta()`. @internal */
export function metadataOf(fn: unknown): OperationMeta | undefined {
  return (fn as Record<symbol, OperationMeta | undefined>)[middlewareMeta];
}

/** Convert a colon-parameterized route path (`/users/:id`) to OpenAPI syntax (`/users/{id}`). @internal */
export function routePathToOpenApi(path: string): string {
  return path.replace(/:([A-Za-z0-9_]+)/g, '{$1}');
}

/** Derive a deterministic camelCase `operationId` from HTTP method and route path. @internal */
export function generatedOperationId(method: string, path: string): string {
  const parts = path
    .split('/')
    .filter(Boolean)
    .map((part) => {
      const clean = part.startsWith(':') ? `by-${part.slice(1)}` : part;
      return clean
        .split(/[^A-Za-z0-9]+/)
        .filter(Boolean)
        .map((segment) => segment[0]!.toUpperCase() + segment.slice(1))
        .join('');
    });
  return method.toLowerCase() + parts.join('');
}

function objectSchemaProperties(schema: unknown): Record<string, unknown> {
  const actual = cloneSchema(schema);
  return isRecord(actual) && isRecord(actual.properties) ? actual.properties : {};
}

function objectSchemaRequired(schema: unknown): Set<string> {
  const actual = cloneSchema(schema);
  return new Set(
    isRecord(actual) && Array.isArray(actual.required) ? actual.required.map(String) : [],
  );
}

/** Extract OpenAPI parameter descriptors from an object JSON schema. @internal */
export function parametersFromObject(
  schemaValue: unknown,
  location: 'path' | 'query' | 'header',
): OpenApiParameter[] {
  const properties = objectSchemaProperties(schemaValue);
  const required = objectSchemaRequired(schemaValue);
  return Object.keys(properties).map((name) => ({
    name: location === 'header' ? name.toLowerCase() : name,
    in: location,
    required: location === 'path' ? true : required.has(name),
    schema: cloneSchema(properties[name]),
  }));
}

/**
 * Generate an OpenAPI 3.1.0 document from registered HTTP and SSE operations.
 *
 * Throws if two operations produce the same `operationId`. WebSocket and
 * WebTransport operations are omitted.
 *
 * @internal
 */
export function generateOpenApiDocument(
  operations: ReadonlyArray<OpenApiOperationInput>,
  defaultTitle: string,
  options: OpenApiOptions,
): Record<string, unknown> {
  const paths: Record<string, Record<string, unknown>> = {};
  const operationIds = new Set<string>();
  const emit = (op: OpenApiOperationInput, method: string, baseline?: OperationMeta): void => {
    let meta = baseline === undefined ? {} : cloneMeta(baseline);
    meta = mergeMeta(meta, op.meta);
    for (const item of op.stack) {
      if (item.meta !== undefined) meta = mergeMeta(meta, item.meta);
    }
    if (op.kind === 'sse') meta.operationId = generatedOperationId(method, op.path);
    meta.operationId ??= generatedOperationId(method, op.path);
    if (operationIds.has(meta.operationId)) {
      throw new Error(`Duplicate OpenAPI operationId "${meta.operationId}"`);
    }
    operationIds.add(meta.operationId);
    const openPath = routePathToOpenApi(op.path);
    paths[openPath] ??= {};
    const operation: Record<string, unknown> = { operationId: meta.operationId };
    if (meta.summary !== undefined) operation.summary = meta.summary;
    if (meta.description !== undefined) operation.description = meta.description;
    if (meta.tags !== undefined) operation.tags = meta.tags;
    if (meta.security !== undefined) operation.security = meta.security;
    if (meta.parameters !== undefined && meta.parameters.length > 0) {
      operation.parameters = meta.parameters;
    }
    if (meta.requestBody !== undefined) operation.requestBody = meta.requestBody;
    operation.responses = meta.responses ?? { '200': { description: 'OK' } };
    paths[openPath]![method.toLowerCase()] = operation;
  };
  const sseBaseline: OperationMeta = {
    responses: {
      '200': {
        description: 'Server-sent event stream',
        content: { 'text/event-stream': { schema: { type: 'string' } } },
      },
    },
  };
  for (const op of operations) {
    if (op.kind === 'http') {
      emit(op, op.method!);
    } else if (op.kind === 'sse') {
      emit(op, 'GET', sseBaseline);
      emit(op, 'POST', sseBaseline);
    }
  }
  const doc: Record<string, unknown> = {
    openapi: '3.1.0',
    info: {
      title: options.title ?? defaultTitle,
      version: options.version,
    },
    paths,
  };
  if (options.servers !== undefined) doc.servers = options.servers;
  return doc;
}
