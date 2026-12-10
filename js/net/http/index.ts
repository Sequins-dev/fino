/**
 * internal:net/http/wire — incremental HTTP/1.1 parser, serializer, and
 * Fetch-compatible `Headers`, `Request`, and `Response` primitives.
 *
 * The implementation is decomposed across three focused internal modules:
 * - `internal:net/http/headers` — `Headers` map, guard rules, and header line /
 *   token-list parsing (`_parseHeaders`, `_headerTokenList`).
 * - `internal:net/http/message` — `Request`, `Response`, shared body-mixin
 *   helpers, `isResponse`, `buildWireRequest`, and `buildWireResponse`.
 * - `internal:net/http/h1-wire` — HTTP/1.1 wire parsing, serialization,
 *   `connectionParser`, and the H1-local `Arena` scratch allocator.
 *
 * This module re-exports their combined surface so `internal:net/http/wire`,
 * `fino:net/http`, and global `Headers`/`Request`/`Response` bindings retain
 * identical exports and module identity.
 *
 * Learn more:
 * - Fetch API objects: https://fetch.spec.whatwg.org/
 * - HTTP/1.1 messaging: https://www.rfc-editor.org/rfc/rfc9112
 * - HTTP semantics: https://www.rfc-editor.org/rfc/rfc9110
 *
 * @example
 * ```ts no_run
 * import { Request, Response, parseRequest, serializeResponse } from 'internal:net/http/wire';
 *
 * const request = new Request('https://example.test/', { method: 'POST', body: 'hello' });
 * const response = new Response(await request.text(), {
 *   status: 201,
 *   headers: { 'content-type': 'text/plain' },
 * });
 * for await (const chunk of serializeResponse(response)) {
 *   await writer.write(chunk);
 * }
 * ```
 *
 * @internal
 */
export {
  Headers,
  _headerTokenList,
  _parseHeaders,
  type HeadersGuard,
  type HeadersInit,
  type HeadersIteratorKind,
} from '../../internal/net/http/headers.ts';
export {
  Request,
  Response,
  buildWireRequest,
  buildWireResponse,
  isResponse,
  type AsyncByteIterable,
  type AsyncByteSource,
  type BodyInit,
  type OutTrailers,
  type RequestInit,
  type ResponseInit,
  type WireRequestInit,
  type WireResponseInit,
} from '../../internal/net/http/message.ts';
export {
  Arena,
  _buildResponseHead,
  _concat,
  _parseResponseLine,
  connectionParser,
  parseRequest,
  parseResponse,
  serializeRequest,
  serializeResponse,
} from '../../internal/net/http/h1-wire.ts';
export { bytesIterable as _iterableFromBytes } from 'internal:stream';
