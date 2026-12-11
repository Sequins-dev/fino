/**
 * fino:net/http/eventstream — transport-agnostic SSE parser and formatter.
 *
 * Provides the wire-level primitives for Server-Sent Events independently of
 * any specific HTTP transport. `EventSource` layers its GET-only reconnecting
 * client on top; AI model providers use `parseEventStream` directly for
 * POST-body SSE streams.
 *
 * Wire rules: https://html.spec.whatwg.org/multipage/server-sent-events.html#parsing-an-event-stream
 * Incomplete events are discarded at EOF; dispatch requires a blank line.
 *
 * ```ts no_run
 * import { parseEventStream } from 'fino:net/http/eventstream';
 * import { HttpClient } from 'fino:net/http/client';
 *
 * const client = new HttpClient();
 * const res = await client.request(url, {
 *   method: 'POST',
 *   body: JSON.stringify({ stream: true }),
 *   headers: { 'content-type': 'application/json', accept: 'text/event-stream' },
 * });
 * for await (const event of parseEventStream(res.body)) {
 *   console.log(event.type, event.data);
 * }
 * ```
 */
import { Reader, type ReadResult, Writer } from '../../internal/stream.ts';
import type { BytesWriter } from '../../internal/stream.ts';
import { encodeUtf8 } from 'internal:encoding';
import { readLines } from 'internal:stream/text';
// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------
/**
 * Parsed server-sent event yielded by `EventSourceReader`.
 *
 * Events without `data:` fields are not yielded. `id` and `retry` are `null`
 * when the event did not include those fields.
 *
 * ```ts no_run
 * for await (const event of new EventSourceReader(body)) console.log(event.type, event.data);
 * ```
 */
export interface SseEvent {
  /** Event type; defaults to `"message"` when the stream omits `event:`. */
  type: string;
  /** Event payload with multiple `data:` lines joined by newline. */
  data: string;
  /** Event ID from `id:`, or `null` when absent. */
  id: string | null;
  /** Retry interval from `retry:`, or `null` when absent or invalid. */
  retry: number | null;
}
/**
 * Options accepted by `EventSourceWriter.write()` / `.event()`.
 *
 * Only `data` is required; all other fields are optional.
 *
 * ```ts no_run
 * await writer.write({ event: 'update', data: 'payload', id: '1' });
 * ```
 */
export interface SseEventOptions {
  /** Event payload. Multi-line strings are split into one `data:` line each. */
  data: string;
  /** Event type written as an `event:` field; the client's `message` handler fires when omitted. */
  event?: string;
  /** Event ID written as an `id:` field; the client echoes it back as `Last-Event-ID` on reconnect. */
  id?: string;
  /** Reconnection interval in milliseconds, floored to an integer and written as a `retry:` field. */
  retry?: number;
}
// ---------------------------------------------------------------------------
// EventSourceReader — SSE parser
// ---------------------------------------------------------------------------
const READ_DONE: ReadResult<never> = Object.freeze({ done: true, value: undefined });
/**
 * Parses an SSE byte stream into discrete `SseEvent` objects.
 *
 * Extends `Reader<SseEvent>` so it inherits `for await`, `close()`, `closed`,
 * and `[Symbol.asyncDispose]()`. Accepts any async iterable of byte chunks.
 *
 * ```ts no_run
 * const reader = new EventSourceReader(response.body);
 * for await (const event of reader) {
 *   console.log(event.type, event.data);
 * }
 * console.log(reader.lastEventId);
 * ```
 */
/** Internal parser callbacks used by `EventSource` to observe HTML §9.2.6 field updates on data-less blocks. @internal */
export interface EventSourceReaderHooks {
  onLastEventId?: (id: string) => void;
  onRetry?: (ms: number) => void;
}
export class EventSourceReader extends Reader<SseEvent> {
  #source: AsyncIterable<Uint8Array | ArrayBuffer>;
  #lastEventId: string;
  #retry: number | null;
  #hooks: EventSourceReaderHooks | undefined;
  #gen: AsyncGenerator<SseEvent> | null = null;
  /**
   * Create an SSE parser over a byte stream.
   *
   * The parser is single-use; it consumes the source iterator as it yields events.
   *
   * ```ts no_run
   * const reader = new EventSourceReader(response.body);
   * ```
   */
  constructor(source: AsyncIterable<Uint8Array | ArrayBuffer>, hooks?: EventSourceReaderHooks) {
    super(async () => {
      const gen = this.#gen;
      this.#gen = null;
      if (gen !== null) await gen.return(undefined);
    });
    this.#source = source;
    this.#lastEventId = '';
    this.#retry = null;
    this.#hooks = hooks;
  }
  /**
   * The last event ID seen in the stream. Reflects the `id:` field of the
   * most recently dispatched block, including blocks without a `data:` field
   * per HTML §9.2.6. Persists across all events in the stream.
   *
   * ```ts no_run
   * console.log(reader.lastEventId);
   * ```
   */
  get lastEventId(): string {
    return this.#lastEventId;
  }
  /**
   * The most recent valid `retry:` interval (in milliseconds) seen in the
   * stream, or `null` if no valid `retry:` field has been parsed.
   *
   * ```ts no_run
   * console.log(reader.retry);
   * ```
   */
  get retry(): number | null {
    return this.#retry;
  }
  /**
   * Pull the next parsed event as an explicit iterator result.
   *
   * This is the pull-based counterpart to `for await`; the inherited async
   * iterator calls it under the hood. Events with no `data:` field are skipped
   * rather than yielded, so each resolved value always carries a payload. The
   * parser reads and buffers as many source chunks as needed to complete one
   * event before resolving.
   *
   * ```ts no_run
   * const reader = new EventSourceReader(response.body);
   * while (true) {
   *   const result = await reader.read();
   *   if (result.done) break;
   *   console.log(result.value.type, result.value.data);
   * }
   * ```
   */
  async read(): Promise<ReadResult<SseEvent>> {
    if (this.closed) return READ_DONE;
    if (this.#gen === null) this.#gen = this.#parse();
    const result = await this.#gen.next();
    if (this.closed || result.done) return READ_DONE;
    return { done: false, value: result.value };
  }
  async *#parse(): AsyncGenerator<SseEvent> {
    let eventType = '';
    let data: string[] = [];
    let eventId: string | null = null;
    let hasData = false;
    let retry: number | null = null;
    for await (const line of readLines(this.#source, {
      terminators: 'universal',
      finalLine: 'discard',
    })) {
      if (line === '') {
        // HTML §9.2.6 step 1: commit last event ID buffer on dispatch even when
        // the data buffer is empty.
        if (eventId !== null) {
          this.#lastEventId = eventId;
          this.#hooks?.onLastEventId?.(eventId);
        }
        if (hasData) {
          yield {
            type: eventType || 'message',
            data: data.join('\n'),
            id: eventId,
            retry,
          };
        }
        eventType = '';
        data = [];
        eventId = null;
        hasData = false;
        retry = null;
        continue;
      }
      if (line.charCodeAt(0) === 58) continue;
      const colonIdx = line.indexOf(':');
      let field: string;
      let value: string;
      if (colonIdx === -1) {
        field = line;
        value = '';
      } else {
        field = line.substring(0, colonIdx);
        const vStart = colonIdx + 1;
        value =
          vStart < line.length && line.charCodeAt(vStart) === 32
            ? line.substring(vStart + 1)
            : line.substring(vStart);
      }
      if (field === 'data') {
        data.push(value);
        hasData = true;
      } else if (field === 'event') {
        eventType = value;
      } else if (field === 'id') {
        if (!value.includes('\0')) eventId = value;
      } else if (field === 'retry') {
        // HTML §9.2.6: retry updates reconnection time immediately on field processing.
        if (/^\d+$/.test(value)) {
          retry = parseInt(value, 10);
          this.#retry = retry;
          this.#hooks?.onRetry?.(retry);
        }
      }
    }
  }
}
/**
 * Format one server-sent event as an SSE wire frame string.
 *
 * Emits optional `event:`, one `data:` line per line of `event.data`
 * (splitting on `\r\n`, `\n`, or `\r`), optional `id:`, and optional
 * integer-floored `retry:`, terminated by a blank line (`\n\n`). Field values
 * are not escaped; `event` and `id` should be single-line strings.
 *
 * Use this when formatting SSE frames directly for a `ReadableStream`
 * controller or byte buffer without constructing an `EventSourceWriter`.
 *
 * ```ts no_run
 * import { formatSseEvent } from 'fino:net/http/eventstream';
 *
 * const frame = formatSseEvent({
 *   event: 'update',
 *   data: 'line 1\nline 2',
 *   id: '42',
 * });
 * // "event: update\ndata: line 1\ndata: line 2\nid: 42\n\n"
 * ```
 */
export function formatSseEvent(event: SseEventOptions): string {
  let frame = '';
  if (event.event !== undefined && event.event !== null) {
    frame += 'event: ' + String(event.event) + '\n';
  }
  const lines = String(event.data).split(/\r\n|\r|\n/);
  for (const line of lines) {
    frame += 'data: ' + line + '\n';
  }
  if (event.id !== undefined && event.id !== null) {
    frame += 'id: ' + String(event.id) + '\n';
  }
  if (event.retry !== undefined && event.retry !== null) {
    frame += 'retry: ' + Math.floor(Number(event.retry)) + '\n';
  }
  frame += '\n';
  return frame;
}
// ---------------------------------------------------------------------------
// EventSourceWriter — SSE formatter
// ---------------------------------------------------------------------------
/**
 * Formats and writes SSE events to a `BytesWriter`.
 *
 * Extends `Writer<SseEventOptions>` so it inherits `pipe()`, `close()`,
 * `closed`, and `[Symbol.asyncDispose]()`.
 *
 * The underlying `BytesWriter` is not closed when this writer is closed.
 * Callers are responsible for flushing and closing the byte sink.
 *
 * ```ts no_run
 * const esw = new EventSourceWriter(writer);
 * await esw.write({ data: 'hello' });
 * await esw.write({ event: 'update', data: 'line1\nline2', id: '42' });
 * await esw.comment('keep-alive');
 * await esw.retry(5000);
 * ```
 */
export class EventSourceWriter extends Writer<SseEventOptions> {
  #writer: Writer<Uint8Array>;
  /**
   * Create an SSE writer around any byte-accepting writer, such as a
   * `BytesWriter` or the writer end of a `Channel<Uint8Array>`.
   *
   * ```ts no_run
   * const events = new EventSourceWriter(writer);
   * ```
   */
  constructor(writer: Writer<Uint8Array> | BytesWriter) {
    super();
    this.#writer = writer;
  }
  /**
   * Write an SSE event.
   *
   * Multi-line `data` strings are split into separate `data:` lines.
   * `retry` is floored to an integer. Field values are not escaped.
   *
   * ```ts no_run
   * await events.write({ event: 'update', data: 'line 1\nline 2', id: '42' });
   * ```
   */
  async write(opts: SseEventOptions): Promise<void> {
    await this.#writer.write(encodeUtf8(formatSseEvent(opts)));
  }
  /**
   * Alias for `write()`. Provided for compatibility and readability in
   * server-side SSE handlers.
   *
   * ```ts no_run
   * await events.event({ event: 'update', data: 'payload' });
   * ```
   */
  event(opts: SseEventOptions): Promise<void> {
    return this.write(opts);
  }
  /**
   * Write a comment line. Useful for keep-alive heartbeats.
   *
   * Multi-line comments are emitted as multiple comment lines.
   *
   * ```ts no_run
   * await events.comment('heartbeat');
   * ```
   */
  async comment(text: string = ''): Promise<void> {
    let frame = '';
    const lines = String(text).split('\n');
    for (const line of lines) {
      frame += ': ' + line + '\n';
    }
    frame += '\n';
    await this.#writer.write(encodeUtf8(frame));
  }
  /**
   * Write a standalone `retry:` field to update the client's reconnection
   * interval without dispatching an event.
   *
   * ```ts no_run
   * await events.retry(5000);
   * ```
   */
  async retry(ms: number): Promise<void> {
    await this.#writer.write(encodeUtf8('retry: ' + Math.floor(Number(ms)) + '\n\n'));
  }
}
// ---------------------------------------------------------------------------
// parseEventStream — convenience factory
// ---------------------------------------------------------------------------
/**
 * Parse an async byte stream as SSE events.
 *
 * Returns an `EventSourceReader` which is both `AsyncIterable<SseEvent>` and
 * a `Reader<SseEvent>` with `close()`, `closed`, `lastEventId`, and
 * `[Symbol.asyncDispose]()`.
 *
 * ```ts no_run
 * import { parseEventStream } from 'fino:net/http/eventstream';
 *
 * for await (const event of parseEventStream(res.body)) {
 *   console.log(event.type, event.data);
 * }
 * ```
 */
export function parseEventStream(
  source: AsyncIterable<Uint8Array | ArrayBuffer>,
): EventSourceReader {
  return new EventSourceReader(source);
}
