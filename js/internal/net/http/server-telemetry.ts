/**
 * internal:net/http/server-telemetry — the `http.server` request topics for
 * server drivers that dispatch one handler call per request.
 *
 * Every HTTP server driver describes its requests on the same three runtime
 * topics (`otel:runtime:http.server:request:{start,end,error}`), so one
 * instrumentation traces HTTP/1.1, HTTP/2, and HTTP/3 alike. The HTTP/1.1
 * driver publishes them inline around its response pipeline; the HTTP/2 and
 * HTTP/3 drivers wrap their handler call with `traceServerRequest()`.
 *
 * The start event is published through `runWithValue`, so whatever an
 * instrumentation binds to the start topic (the request span) is active for
 * the whole handler. With no subscribers the wrapper is a direct call.
 *
 * ```ts no_run
 * import { traceServerRequest } from 'internal:net/http/server-telemetry';
 *
 * const response = await traceServerRequest(request, '2', () => handler(request), (r) => r.status);
 * ```
 *
 * @internal
 */
import { topic } from '../../../context/topic.ts';
import { runtimeEvent, runtimeTopicName } from '../../diagnostics.ts';
/** The request fields server telemetry reads; satisfied by every server's request type. */
interface TracedRequest {
  readonly method: string;
  readonly url: string;
  readonly headers: { forEach(callback: (value: string, key: string) => void): void };
}

const startTopic = topic(runtimeTopicName('http.server', 'request', 'start'));
const endTopic = topic(runtimeTopicName('http.server', 'request', 'end'));
const errorTopic = topic(runtimeTopicName('http.server', 'request', 'error'));
let sequence = 0;

function routeOf(url: string): string {
  try {
    return new URL(url).pathname;
  } catch {
    return '/';
  }
}

function headerRecord(request: TracedRequest): Record<string, string> {
  const headers: Record<string, string> = {};
  request.headers.forEach((value, key) => {
    headers[key] = value;
  });
  return headers;
}
/**
 * Run `handle` as one traced server request.
 *
 * Publishes `start` (with method, route, URL, request headers for trace
 * extraction, and `protocol`), then `end` with the status `statusOf` reports
 * for the result, or `error` when `handle` throws, rethrowing unchanged.
 *
 * ```ts no_run
 * import { traceServerRequest } from 'internal:net/http/server-telemetry';
 *
 * await traceServerRequest(request, '3', () => handler(request), (r) => r.status);
 * ```
 *
 * @internal
 */
export function traceServerRequest<R>(
  request: TracedRequest,
  protocol: string,
  handle: () => Promise<R>,
  statusOf: (result: R) => number | undefined,
): Promise<R> {
  if (!startTopic.hasSubscribers && !endTopic.hasSubscribers && !errorTopic.hasSubscribers) {
    return handle();
  }
  const requestId = `http-server-${protocol}-${++sequence}`;
  const route = routeOf(request.url);
  const base = { requestId, method: request.method, route, url: request.url, protocol };
  const start = runtimeEvent('http.server', 'request', 'start', {
    ...base,
    headers: headerRecord(request),
    timeUnixNano: Date.now() * 1e6,
  });
  return startTopic.runWithValue(start, async () => {
    let result: R;
    try {
      result = await handle();
    } catch (error) {
      if (errorTopic.hasSubscribers) {
        errorTopic.publish(
          runtimeEvent('http.server', 'request', 'error', {
            ...base,
            error,
            timeUnixNano: Date.now() * 1e6,
          }),
        );
      }
      throw error;
    }
    if (endTopic.hasSubscribers) {
      const statusCode = statusOf(result);
      endTopic.publish(
        runtimeEvent('http.server', 'request', 'end', {
          ...base,
          ...(statusCode !== undefined ? { statusCode } : {}),
          timeUnixNano: Date.now() * 1e6,
        }),
      );
    }
    return result;
  });
}
