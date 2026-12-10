/**
 * internal:ui/web/sse — shared Server-Sent Events streaming helpers for web UIs.
 *
 * Centralizes SSE content negotiation, JSON event encoding over
 * `formatSseEvent`, closed single-shot SSE responses, live streaming responses
 * with cancellation cleanup, and topic-backed SSE stream writers shared by
 * `fino:ui/web` and `fino:ui/slides`.
 *
 * @internal
 */
import { encodeUtf8 } from 'internal:encoding';
import { formatSseEvent } from 'fino:net/http/eventstream';

/** Content-Type value for Server-Sent Events responses. */
export const SSE_CONTENT_TYPE = 'text/event-stream';

/** Structured SSE event whose `data` payload is JSON-serialized. */
export interface SseJsonEvent {
  event: string;
  data: unknown;
  id?: string;
}

/** Minimal async writer interface exposed by `Router.sse()` handlers. */
export interface SseEventWriter {
  write(event: { event: string; data: string; id?: string }): Promise<void>;
}

/** Return true when `request` advertises `text/event-stream` in its `Accept` header. */
export function requestAcceptsSse(request: {
  readonly headers: { get(name: string): string | null };
}): boolean {
  return (request.headers.get('accept') ?? '').includes(SSE_CONTENT_TYPE);
}

/** Encode one JSON-payload SSE event to UTF-8 wire bytes. */
export function encodeSseJsonEvent(event: SseJsonEvent): Uint8Array {
  return encodeUtf8(
    formatSseEvent({
      event: event.event,
      data: JSON.stringify(event.data),
      ...(event.id === undefined ? {} : { id: event.id }),
    }),
  );
}

/** Enqueue one JSON-payload SSE event onto a byte `ReadableStream` controller. */
export function enqueueSseEvent(
  controller: ReadableStreamDefaultController<Uint8Array>,
  event: SseJsonEvent,
): void {
  controller.enqueue(encodeSseJsonEvent(event));
}

/** Build a finite SSE `Response` containing `events`, then closing the stream. */
export function createSseResponse(events: readonly SseJsonEvent[], status = 200): Response {
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const event of events) enqueueSseEvent(controller, event);
      controller.close();
    },
  });
  return new Response(stream, {
    status,
    headers: { 'content-type': SSE_CONTENT_TYPE },
  });
}

/**
 * Build a live SSE `Response` whose `setup` callback registers subscriptions
 * and returns a disposal function invoked when the client disconnects.
 */
export function createLiveSseResponse(
  setup: (send: (event: SseJsonEvent) => void) => (() => void) | Promise<() => void>,
  status = 200,
): Response {
  let cleanup: (() => void) | null = null;
  let cancelled = false;
  const dispose = (): void => {
    cancelled = true;
    const fn = cleanup;
    cleanup = null;
    fn?.();
  };
  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      const send = (event: SseJsonEvent): void => {
        if (cancelled) return;
        enqueueSseEvent(controller, event);
      };
      const teardown = await setup(send);
      if (cancelled) {
        teardown();
        return;
      }
      cleanup = teardown;
    },
    cancel: dispose,
  });
  return new Response(stream, {
    status,
    headers: { 'content-type': SSE_CONTENT_TYPE },
  });
}

/** Options for streaming an initial snapshot followed by topic updates over an `SseEventWriter`. */
export interface TopicSseStreamOptions<T> {
  ready?: Promise<void>;
  initial: () => T;
  updates: AsyncIterable<T>;
  isClosed?: (value: T) => boolean;
  format: (value: T) => SseJsonEvent;
}

/**
 * Write an initial JSON SSE event and stream subsequent topic updates until
 * the iterable ends or `isClosed(update)` returns true.
 */
export async function writeTopicSseStream<T>(
  writer: SseEventWriter,
  options: TopicSseStreamOptions<T>,
): Promise<void> {
  if (options.ready) await options.ready;
  const first = options.format(options.initial());
  await writer.write({
    event: first.event,
    data: JSON.stringify(first.data),
    ...(first.id === undefined ? {} : { id: first.id }),
  });
  for await (const update of options.updates) {
    if (options.isClosed?.(update)) break;
    const formatted = options.format(update);
    await writer.write({
      event: formatted.event,
      data: JSON.stringify(formatted.data),
      ...(formatted.id === undefined ? {} : { id: formatted.id }),
    });
  }
}
