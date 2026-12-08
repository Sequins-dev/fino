/**
 * internal:opentelemetry/instrumentations/quic — spans and metrics for the
 * QUIC transport and the HTTP/3 client.
 *
 * The QUIC stack publishes `quic.*` topics and the HTTP/3 session publishes
 * `http3.*` topics (see `internal:net/quic/core`). This instrumentation maps
 * them as follows:
 *
 * | Topics | Telemetry |
 * |---|---|
 * | `quic.session.created.{client,server}` → `quic.session.closed` | `QUIC session` span (`client`/`server`) for the connection's lifetime; `ERROR` when it closed with an error. `fino.quic.session.duration` histogram. |
 * | `quic.session.{open,received}.stream` → `quic.stream.closed` | `QUIC stream` span per stream (`fino.quic.stream.direction`). |
 * | `quic.session.handshake` | Instant `QUIC handshake` span and `fino.quic.handshakes` counter (by ALPN). |
 * | `quic.session.error`, `quic.endpoint.error`, `quic.stream.reset` | Instant spans with `ERROR` status and `fino.quic.errors` counter (by kind). |
 * | other `quic.session.*` / `quic.endpoint.*` / `quic.stream.blocked` | `fino.quic.events` counter (by event name). |
 * | `http3.client.request.start` → `http3.client.request.end` / `.error` | `<METHOD> <url>` client span with `http.response.status_code` from `http3.client.response.headers`, `network.protocol.version` `3`, and `http.client.request.duration`. |
 * | `http3.client.goaway`, `http3.*.settings` | `fino.quic.events` counter. |
 *
 * HTTP/3 *server* requests are traced by `HttpServerInstrumentation`, because
 * the HTTP/3 driver publishes the shared `http.server` request topics;
 * `http3.server.*` topics only count here, so no request is traced twice.
 *
 * ```ts no_run
 * import { QuicInstrumentation } from 'internal:opentelemetry/instrumentations/quic';
 *
 * const handle = new QuicInstrumentation().enable(sdk);
 * handle.dispose();
 * ```
 *
 * @internal
 */
import type { Disposable, OtelSdkLike } from '../common.ts';
import {
  definedAttributes,
  disposeAll,
  errorTypeAttributes,
  instrumentEvents,
  instrumentSpans,
} from './_topic-spans.ts';

interface QuicMessage {
  connection?: object;
  stream?: object & { id?: unknown };
  endpoint?: object;
  direction?: string;
  error?: unknown;
  alpnProtocol?: string;
  streamId?: bigint | number;
  method?: string;
  url?: string;
  status?: number;
}

const SPAN_EVENT_TOPICS = new Set([
  'quic.session.handshake',
  'quic.session.error',
  'quic.endpoint.error',
  'quic.stream.reset',
]);

function counted(name: string): boolean {
  if (SPAN_EVENT_TOPICS.has(name)) return false;
  if (name.startsWith('quic.session.created.')) return false;
  if (name === 'quic.session.closed' || name === 'quic.stream.closed') return false;
  if (name === 'quic.session.open.stream' || name === 'quic.session.received.stream') return false;
  if (name.startsWith('http3.client.request.') || name === 'http3.client.response.headers') {
    return false;
  }
  return name.startsWith('quic.') || name.startsWith('http3.');
}

function errorText(error: unknown): string | undefined {
  return error === undefined || error === null
    ? undefined
    : String((error as Error)?.message ?? error);
}

/**
 * Instrumentation for QUIC sessions, streams, and HTTP/3 client requests.
 * See the module overview.
 *
 * ```ts no_run
 * import { QuicInstrumentation } from 'internal:opentelemetry/instrumentations/quic';
 *
 * const instrumentation = new QuicInstrumentation();
 * ```
 *
 * @internal
 */
export class QuicInstrumentation {
  /**
   * Subscribe to the QUIC and HTTP/3 topics and record telemetry on `sdk`.
   * The returned disposable removes every subscription.
   *
   * ```ts no_run
   * import { QuicInstrumentation } from 'internal:opentelemetry/instrumentations/quic';
   *
   * const handle = new QuicInstrumentation().enable(sdk);
   * handle.dispose();
   * ```
   */
  enable(sdk: OtelSdkLike): Disposable {
    // HTTP/3 requests are identified by (connection, stream id); connections
    // get a small per-instrumentation number so the pair forms a Map key.
    const connectionIds = new WeakMap<object, number>();
    let nextConnectionId = 0;
    const requestKey = (event: QuicMessage): string | undefined => {
      if (!event.connection || event.streamId === undefined) return undefined;
      let id = connectionIds.get(event.connection);
      if (id === undefined) connectionIds.set(event.connection, (id = ++nextConnectionId));
      return `${id}:${String(event.streamId)}`;
    };
    const statuses = new Map<string, number>();
    const sessionSpans = (role: 'client' | 'server') =>
      instrumentSpans<QuicMessage>(sdk, {
        scope: 'fino.quic',
        topics: { start: `quic.session.created.${role}`, end: 'quic.session.closed' },
        key: (event) => event.connection,
        kind: role,
        name: () => 'QUIC session',
        activate: false,
        attributes: () => ({ 'network.transport': 'quic', 'fino.quic.role': role }),
        status: (end) =>
          end.error ? { code: 'ERROR', message: errorText(end.error) ?? 'error' } : { code: 'OK' },
        endAttributes: (end) => definedAttributes({ 'error.message': errorText(end.error) }),
        metrics: {
          duration: { name: 'fino.quic.session.duration', description: 'QUIC connection lifetime' },
          attributes: (_start, end) =>
            definedAttributes({
              'fino.quic.role': role,
              'error.type': end?.error ? 'error' : undefined,
            }),
        },
      });
    const streamSpans = (topic: string) =>
      instrumentSpans<QuicMessage>(sdk, {
        scope: 'fino.quic',
        topics: { start: topic, end: 'quic.stream.closed' },
        key: (event) => event.stream,
        name: () => 'QUIC stream',
        activate: false,
        attributes: (start) =>
          definedAttributes({
            'fino.quic.stream.direction': start.direction,
            'fino.quic.stream.initiator':
              topic === 'quic.session.received.stream' ? 'remote' : 'local',
          }),
        status: (end) =>
          end.error ? { code: 'ERROR', message: errorText(end.error) ?? 'error' } : { code: 'OK' },
      });
    return disposeAll([
      sessionSpans('client'),
      sessionSpans('server'),
      streamSpans('quic.session.open.stream'),
      streamSpans('quic.session.received.stream'),
      instrumentEvents<QuicMessage>(sdk, {
        scope: 'fino.quic',
        topic: (name) => SPAN_EVENT_TOPICS.has(name),
        span: {
          name: (_event, topic) =>
            topic === 'quic.session.handshake'
              ? 'QUIC handshake'
              : topic === 'quic.stream.reset'
                ? 'QUIC stream reset'
                : 'QUIC error',
          attributes: (event, topic) =>
            definedAttributes({
              'fino.quic.event': topic,
              'tls.protocol.alpn': event.alpnProtocol,
              'error.message': errorText(event.error),
            }),
          status: (event, topic) =>
            topic === 'quic.session.handshake'
              ? { code: 'OK' }
              : { code: 'ERROR', message: errorText(event.error) ?? topic },
        },
        metrics: {
          attributes: (event, topic) => definedAttributes({ 'fino.quic.event': topic }),
          extra: (event, topic) => [
            topic === 'quic.session.handshake'
              ? {
                  name: 'fino.quic.handshakes',
                  unit: '{handshake}',
                  description: 'Completed QUIC handshakes',
                  kind: 'counter',
                  value: 1,
                  attributes: definedAttributes({ 'tls.protocol.alpn': event.alpnProtocol }),
                }
              : {
                  name: 'fino.quic.errors',
                  unit: '{error}',
                  description: 'QUIC session, endpoint, and stream errors',
                  kind: 'counter',
                  value: 1,
                  attributes: { 'fino.quic.event': topic },
                },
          ],
        },
      }),
      instrumentEvents<QuicMessage>(sdk, {
        scope: 'fino.quic',
        topic: counted,
        metrics: {
          count: {
            name: 'fino.quic.events',
            unit: '{event}',
            description: 'QUIC and HTTP/3 transport events',
          },
          attributes: (_event, topic) => ({ 'fino.quic.event': topic }),
        },
      }),
      instrumentEvents<QuicMessage>(sdk, {
        scope: 'fino.quic',
        topic: 'http3.client.response.headers',
        onEvent: (event) => {
          const key = requestKey(event);
          if (key !== undefined && typeof event.status === 'number')
            statuses.set(key, event.status);
        },
      }),
      instrumentSpans<QuicMessage>(sdk, {
        scope: 'fino.quic',
        topics: {
          start: 'http3.client.request.start',
          end: 'http3.client.request.end',
          error: 'http3.client.request.error',
        },
        key: requestKey,
        kind: 'client',
        name: (start) => `${start.method ?? 'HTTP'} ${start.url ?? ''}`.trim(),
        activate: false,
        attributes: (start) =>
          definedAttributes({
            'http.request.method': start.method,
            'url.full': start.url,
            'network.protocol.name': 'http',
            'network.protocol.version': '3',
          }),
        endAttributes: (end) => {
          const status = statuses.get(requestKey(end) ?? '');
          return definedAttributes({ 'http.response.status_code': status });
        },
        status: (end) => {
          const status = statuses.get(requestKey(end) ?? '') ?? 0;
          return status >= 500 ? { code: 'ERROR', message: String(status) } : { code: 'OK' };
        },
        recordException: true,
        metrics: {
          duration: {
            name: 'http.client.request.duration',
            description: 'Duration of HTTP client requests',
          },
          attributes: (start, end, failed) => {
            const key = requestKey(end ?? start) ?? '';
            const status = statuses.get(key);
            statuses.delete(key);
            return definedAttributes({
              'http.request.method': start.method,
              'http.response.status_code': status,
              'network.protocol.version': '3',
              ...errorTypeAttributes(end, failed),
            });
          },
        },
      }),
    ]);
  }
}
