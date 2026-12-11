/**
 * fino:log — topic-based structured logging.
 *
 * This module provides the application-facing logging API for fino backend
 * code. Loggers publish structured `LogRecord` objects onto `fino:context/topic`
 * channels; output is deliberately sink-driven. Creating a logger does not
 * install global stdout/stderr behavior, so libraries can safely log without
 * surprising their host application.
 *
 * The default transport topic is `"fino:log"`. Additional per-level and
 * per-logger topics are also published for callers that want narrower
 * subscriptions:
 *
 *   - `fino:log`
 *   - `fino:log:<level>`
 *   - `fino:log:<logger-name>`
 *
 * Context is propagated with `fino:context`, so request IDs and similar fields
 * survive `await` boundaries. If an OpenTelemetry span is active, trace/span
 * identifiers are copied onto the record and can be forwarded with
 * `createOtelSink()`.
 *
 * ```ts no_run
 * import { createJsonSink, createLogger, withLogContext } from 'fino:log';
 *
 * const sink = createJsonSink();
 * const log = createLogger({ name: 'api', level: 'info' });
 *
 * {
 *   using scope = withLogContext({ requestId: 'req-1' });
 *   log.info('request started', { route: '/health' });
 * }
 *
 * sink.dispose();
 * ```
 */
import { Context, type ContextScope } from './context/index.ts';
import { Topic, topic } from './context/topic.ts';
import { writeLine } from 'internal:runtime/libc';
import { emitLogRecord, getActiveTraceContext } from './internal/diagnostics.ts';
/**
 * Normalized severity level accepted by loggers and sinks.
 *
 * Levels are ordered from most verbose to most severe. Logger thresholds and
 * sink thresholds both use this ordering when deciding whether to emit or
 * forward a record.
 *
 * ```ts no_run
 * import type { LogLevel } from 'fino:log';
 *
 * const level: LogLevel = 'info';
 * ```
 */
export type LogLevel = 'trace' | 'debug' | 'info' | 'warn' | 'error' | 'fatal';
/**
 * Structured fields attached to log records.
 *
 * Values should be JSON-friendly when records are sent to JSON or telemetry
 * sinks, but the type intentionally accepts any value so custom sinks can decide
 * how to render richer runtime objects.
 *
 * ```ts no_run
 * import type { Fields } from 'fino:log';
 *
 * const fields: Fields = { requestId: 'req-1' };
 * ```
 */
export type Fields = Record<string, unknown>;
/**
 * Structured event emitted by `Logger` and consumed by sinks/subscribers.
 *
 * Records are immutable by convention once published. Sinks receive the same
 * record shape regardless of whether they render JSON, text, or OpenTelemetry
 * log events.
 *
 * ```ts no_run
 * import { createLogger, subscribeLogs, type LogRecord } from 'fino:log';
 *
 * const events: LogRecord[] = [];
 * const sub = subscribeLogs((record) => events.push(record));
 * createLogger({ name: 'api' }).info('ready');
 * sub.dispose();
 * ```
 */
export interface LogRecord {
  /**
   * ISO-8601 timestamp generated when the record is emitted.
   *
   * ```ts no_run
   * const emittedAt = new Date(record.timestamp);
   * ```
   */
  timestamp: string;
  /**
   * Normalized severity level.
   *
   * ```ts no_run
   * if (record.level === 'error') {
   *   // route to stderr
   * }
   * ```
   */
  level: LogLevel;
  /**
   * Logger name, usually a dotted subsystem path.
   *
   * ```ts no_run
   * const subsystem = record.logger;
   * ```
   */
  logger: string;
  /**
   * Human-readable event message.
   *
   * ```ts no_run
   * console.log(record.message);
   * ```
   */
  message: string;
  /**
   * Per-call structured fields.
   *
   * ```ts no_run
   * const route = record.fields.route;
   * ```
   */
  fields: Fields;
  /**
   * Async-scoped and logger-scoped fields merged together.
   *
   * ```ts no_run
   * const requestId = record.context.requestId;
   * ```
   */
  context: Fields;
  /**
   * Normalized error details when the message or `fields.error` is an Error.
   *
   * ```ts no_run
   * if (record.error) {
   *   console.error(record.error.message);
   * }
   * ```
   */
  error?: {
    name: string;
    message: string;
    stack?: string;
  };
  /**
   * OpenTelemetry trace id copied from the active span, when present.
   *
   * ```ts no_run
   * const traceId = record.traceId ?? 'none';
   * ```
   */
  traceId?: string;
  /**
   * OpenTelemetry span id copied from the active span, when present.
   *
   * ```ts no_run
   * const spanId = record.spanId ?? 'none';
   * ```
   */
  spanId?: string;
  /**
   * OpenTelemetry trace flags copied from the active span, when present.
   *
   * ```ts no_run
   * const sampled = (record.traceFlags ?? 0) & 1;
   * ```
   */
  traceFlags?: number;
}
/**
 * Options for constructing a `Logger`.
 *
 * A logger name is required. The level controls which records are emitted, and
 * context fields are attached to every record from that logger and its
 * descendants.
 *
 * ```ts no_run
 * import { Logger, type LoggerOptions } from 'fino:log';
 *
 * const options: LoggerOptions = {
 *   name: 'api',
 *   level: 'info',
 *   context: { service: 'users' },
 * };
 * const log = new Logger(options);
 * ```
 */
export interface LoggerOptions {
  /**
   * Non-empty logger name.
   *
   * ```ts no_run
   * const options = { name: 'api' };
   * ```
   */
  name: string;
  /**
   * Minimum emitted level. Defaults to `trace`.
   *
   * ```ts no_run
   * const options = { name: 'api', level: 'warn' as const };
   * ```
   */
  level?: LogLevel;
  /**
   * Fields attached to every record emitted by this logger.
   *
   * ```ts no_run
   * const options = { name: 'api', context: { service: 'users' } };
   * ```
   */
  context?: Fields;
}
/**
 * Shared options for log subscriptions and sinks.
 *
 * The level threshold is applied by subscribers after records are published.
 * It does not change logger-level filtering.
 *
 * ```ts no_run
 * import { subscribeLogs, type SinkOptions } from 'fino:log';
 *
 * const options: SinkOptions = { level: 'warn' };
 * const sub = subscribeLogs(() => {}, options);
 * sub.dispose();
 * ```
 */
export interface SinkOptions {
  /**
   * Minimum level accepted by the subscription. Defaults to all levels.
   *
   * ```ts no_run
   * const options = { level: 'error' as const };
   * ```
   */
  level?: LogLevel;
}
/**
 * Options for line-oriented sinks such as text and JSON output.
 *
 * Provide `write` to capture lines in tests, send them to a custom stream, or
 * adapt records to a host logging system.
 *
 * ```ts no_run
 * import { createJsonSink, type WriteSinkOptions } from 'fino:log';
 *
 * const lines: string[] = [];
 * const options: WriteSinkOptions = { write: (line) => lines.push(line) };
 * const sink = createJsonSink(options);
 * sink.dispose();
 * ```
 */
export interface WriteSinkOptions extends SinkOptions {
  /**
   * Receives each rendered line. Defaults to direct stdout/stderr writes.
   *
   * ```ts no_run
   * const options = { write: (line: string) => console.log(line) };
   * ```
   */
  write?: (line: string, record: LogRecord) => void;
}
// ---------------------------------------------------------------------------
// Level and transport state
// ---------------------------------------------------------------------------
const levels: Record<LogLevel, number> = {
  trace: 10,
  debug: 20,
  info: 30,
  warn: 40,
  error: 50,
  fatal: 60,
};
const severityNumbers: Record<LogLevel, number> = {
  // OpenTelemetry log data model severity numbers.
  trace: 1,
  debug: 5,
  info: 9,
  warn: 13,
  error: 17,
  fatal: 21,
};
const logContext = new Context<Fields>('fino:log:context');
const logTopic = topic<LogRecord>('fino:log');
const levelTopics: Record<LogLevel, Topic<LogRecord>> = {
  trace: topic<LogRecord>('fino:log:trace'),
  debug: topic<LogRecord>('fino:log:debug'),
  info: topic<LogRecord>('fino:log:info'),
  warn: topic<LogRecord>('fino:log:warn'),
  error: topic<LogRecord>('fino:log:error'),
  fatal: topic<LogRecord>('fino:log:fatal'),
};
/**
 * Disposable scope returned by `withLogContext()`.
 *
 * Dispose happens automatically when used with a `using` declaration, restoring
 * the previous async log context for the current execution branch. Capture the
 * scope explicitly only when you need to dispose it manually outside of a
 * `using` block.
 *
 * ```ts no_run
 * import { withLogContext, type LogContextScope } from 'fino:log';
 *
 * const scope: LogContextScope = withLogContext({ requestId: 'req-1' });
 * try {
 *   // ... work that should log with requestId attached ...
 * } finally {
 *   scope[Symbol.dispose]();
 * }
 * ```
 */
export type LogContextScope = ContextScope;
// ---------------------------------------------------------------------------
// Internal normalization helpers
// ---------------------------------------------------------------------------
function normalizeLevel(level: unknown, fallback: LogLevel = 'info'): LogLevel {
  const value = String(level ?? fallback).toLowerCase();
  if (
    value === 'trace' ||
    value === 'debug' ||
    value === 'info' ||
    value === 'warn' ||
    value === 'error' ||
    value === 'fatal'
  ) {
    return value;
  }
  throw new Error(`Unknown log level '${String(level)}'`);
}
function cloneFields(value: unknown): Fields {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return {};
  return { ...(value as Fields) };
}
function normalizeError(value: unknown): LogRecord['error'] | undefined {
  if (!(value instanceof Error)) return undefined;
  return {
    name: value.name || 'Error',
    message: value.message,
    ...(typeof value.stack === 'string' ? { stack: value.stack } : {}),
  };
}
function normalizeMessage(value: unknown): string {
  if (value instanceof Error) return value.message;
  return String(value);
}
function shouldEmit(recordLevel: LogLevel, threshold: LogLevel | undefined): boolean {
  return levels[recordLevel] >= levels[normalizeLevel(threshold, 'trace')];
}
// ---------------------------------------------------------------------------
// Async log context
// ---------------------------------------------------------------------------
/**
 * Return the current async-scoped log context.
 *
 * The returned object is a shallow copy, so mutating it does not alter the
 * active context.
 *
 * ```ts no_run
 * import { getLogContext, withLogContext } from 'fino:log';
 *
 * {
 *   using scope = withLogContext({ requestId: 'req-1' });
 *   getLogContext().requestId; // 'req-1'
 * }
 * ```
 */
export function getLogContext(): Fields {
  return { ...(logContext.get() ?? {}) };
}
/**
 * Enter a disposable structured log context scope.
 *
 * The provided fields are shallow-merged over any existing context and are
 * visible to logger calls made while the scope is active, including async
 * continuations scheduled before the scope is disposed. Disposing restores the
 * previous log context for the current execution branch.
 *
 * ```ts no_run
 * import { createLogger, withLogContext } from 'fino:log';
 *
 * const log = createLogger({ name: 'api' });
 * {
 *   using scope = withLogContext({ requestId: 'req-1' });
 *   await Promise.resolve();
 *   log.info('handled request');
 * }
 * ```
 */
export function withLogContext(context: Fields): LogContextScope {
  return logContext.withValue({
    ...(logContext.get() ?? {}),
    ...cloneFields(context),
  });
}
/**
 * Run `fn` with additional structured log context.
 *
 * Prefer `using scope = withLogContext(...)` for new code. This callback helper
 * remains as a compatibility wrapper.
 *
 * ```ts no_run
 * import { createLogger, runWithLogContext } from 'fino:log';
 *
 * const log = createLogger({ name: 'api' });
 * await runWithLogContext({ requestId: 'req-1' }, async () => {
 *   log.info('handled request');
 * });
 * ```
 */
export function runWithLogContext<R>(context: Fields, fn: () => R): R {
  using scope = withLogContext(context);
  return fn();
}
// ---------------------------------------------------------------------------
// Logger
// ---------------------------------------------------------------------------
/**
 * Emits structured log records onto the fino log topics.
 *
 * A logger filters records by its configured level, merges logger context with
 * async log context, and publishes matching records to broad and narrow topics.
 *
 * ```ts no_run
 * import { Logger, createConsoleSink } from 'fino:log';
 *
 * const sink = createConsoleSink({ level: 'info' });
 * const log = new Logger({ name: 'api', level: 'debug' });
 * log.info('ready', { port: 3000 });
 * sink.dispose();
 * ```
 */
export class Logger {
  /**
   * Validated, trimmed logger name stamped onto every emitted record and used to
   * build the per-logger topic `fino:log:<name>`. Child loggers derive their name
   * by appending `.<child>` to this value.
   *
   * @internal
   */
  #name: string;
  /**
   * Normalized minimum level this logger emits. Records below this threshold are
   * dropped in `log()` before any topic is published, so a raised threshold
   * short-circuits work rather than filtering downstream.
   *
   * @internal
   */
  #level: LogLevel;
  /** Cached numeric threshold matching `#level`. @internal */
  #levelNum: number;
  /** Cached per-logger topic `fino:log:<name>`. @internal */
  #loggerTopic: Topic<LogRecord>;
  /**
   * Logger-scoped fields shallow-copied from the constructor options and merged
   * over the async log context on every record. Child loggers inherit and extend
   * this map. Because it is layered last, logger context takes precedence over
   * async context on key collisions.
   *
   * @internal
   */
  #context: Fields;
  /**
   * Create a logger with a required non-empty name.
   *
   * The constructor validates the level and shallow-copies context fields so
   * later mutations of the options object do not affect emitted records.
   *
   * ```ts no_run
   * import { Logger } from 'fino:log';
   *
   * const log = new Logger({ name: 'api', level: 'info' });
   * ```
   */
  constructor(options: LoggerOptions) {
    const name = String(options.name ?? '').trim();
    if (name.length === 0) throw new Error('Logger name must be a non-empty string');
    this.#name = name;
    this.#level = normalizeLevel(options.level, 'trace');
    this.#levelNum = levels[this.#level];
    this.#loggerTopic = topic<LogRecord>(`fino:log:${name}`);
    this.#context = cloneFields(options.context);
  }
  /**
   * Logger name included on every emitted record.
   *
   * ```ts no_run
   * import { createLogger } from 'fino:log';
   *
   * createLogger({ name: 'api' }).name; // 'api'
   * ```
   */
  get name(): string {
    return this.#name;
  }
  /**
   * Minimum level this logger emits.
   *
   * ```ts no_run
   * import { createLogger } from 'fino:log';
   *
   * createLogger({ name: 'api', level: 'warn' }).level; // 'warn'
   * ```
   */
  get level(): LogLevel {
    return this.#level;
  }
  /**
   * Create a child logger.
   *
   * If `options.name` is provided, it is appended to the parent name with a
   * dot. Other fields become logger context unless provided under
   * `options.context`.
   *
   * ```ts no_run
   * import { createLogger } from 'fino:log';
   *
   * const root = createLogger({ name: 'api', context: { service: 'users' } });
   * const requests = root.child({ name: 'requests', route: '/users' });
   * requests.info('started');
   * ```
   */
  child(
    options:
      | Fields
      | (Partial<LoggerOptions> & {
          name?: string;
        }) = {},
  ): Logger {
    const childOptions = cloneFields(options);
    const childName =
      typeof childOptions.name === 'string' && childOptions.name.length > 0
        ? `${this.#name}.${childOptions.name}`
        : this.#name;
    delete childOptions.name;
    const childLevel =
      typeof childOptions.level === 'string' ? normalizeLevel(childOptions.level) : this.#level;
    delete childOptions.level;
    const childContext =
      childOptions.context && typeof childOptions.context === 'object'
        ? cloneFields(childOptions.context)
        : childOptions;
    return new Logger({
      name: childName,
      level: childLevel,
      context: {
        ...this.#context,
        ...childContext,
      },
    });
  }
  /**
   * Emit a record at an arbitrary level.
   *
   * Prefer the level-specific helpers for normal use. Passing an `Error` as
   * `message`, or as `fields.error`, attaches normalized error details.
   *
   * ```ts no_run
   * import { createLogger } from 'fino:log';
   *
   * const log = createLogger({ name: 'api' });
   * log.log('warn', 'slow request', { durationMs: 1200 });
   * ```
   */
  #emit(level: LogLevel, levelNum: number, message: unknown, fields?: Fields): void {
    if (levelNum < this.#levelNum) return;
    const levelTopic = levelTopics[level];
    const loggerTopic = this.#loggerTopic;
    const hasGlobal = logTopic.hasSubscribers;
    const hasLevel = levelTopic.hasSubscribers;
    const hasLogger = loggerTopic.hasSubscribers;
    if (!hasGlobal && !hasLevel && !hasLogger) return;
    const activeSpan = getActiveTraceContext();
    const error =
      normalizeError(message) ?? (fields !== undefined ? normalizeError(fields.error) : undefined);
    const asyncCtx = logContext.get();
    const record: LogRecord = {
      timestamp: new Date().toISOString(),
      level,
      logger: this.#name,
      message: normalizeMessage(message),
      fields: fields !== undefined ? cloneFields(fields) : {},
      context: asyncCtx ? { ...asyncCtx, ...this.#context } : { ...this.#context },
    };
    if (error) record.error = error;
    if (activeSpan) {
      if (activeSpan.traceId) record.traceId = activeSpan.traceId;
      if (activeSpan.spanId) record.spanId = activeSpan.spanId;
      if (activeSpan.traceFlags !== undefined) record.traceFlags = activeSpan.traceFlags;
    }
    if (hasGlobal) logTopic.publish(record);
    if (hasLevel) levelTopic.publish(record);
    if (hasLogger) loggerTopic.publish(record);
  }
  log(level: LogLevel, message: unknown, fields?: Fields): void {
    const normalizedLevel = normalizeLevel(level);
    this.#emit(normalizedLevel, levels[normalizedLevel], message, fields);
  }
  /**
   * Emit a trace-level record.
   *
   * ```ts no_run
   * createLogger({ name: 'api' }).trace('cache lookup');
   * ```
   */
  trace(message: unknown, fields?: Fields): void {
    this.#emit('trace', 10, message, fields);
  }
  /**
   * Emit a debug-level record.
   *
   * ```ts no_run
   * createLogger({ name: 'api' }).debug('cache miss', { key: 'user:1' });
   * ```
   */
  debug(message: unknown, fields?: Fields): void {
    this.#emit('debug', 20, message, fields);
  }
  /**
   * Emit an info-level record.
   *
   * ```ts no_run
   * createLogger({ name: 'api' }).info('request started');
   * ```
   */
  info(message: unknown, fields?: Fields): void {
    this.#emit('info', 30, message, fields);
  }
  /**
   * Emit a warn-level record.
   *
   * ```ts no_run
   * createLogger({ name: 'api' }).warn('rate limit near capacity');
   * ```
   */
  warn(message: unknown, fields?: Fields): void {
    this.#emit('warn', 40, message, fields);
  }
  /**
   * Emit an error-level record.
   *
   * ```ts no_run
   * createLogger({ name: 'api' }).error(new Error('database unavailable'));
   * ```
   */
  error(message: unknown, fields?: Fields): void {
    this.#emit('error', 50, message, fields);
  }
  /**
   * Emit a fatal-level record.
   *
   * ```ts no_run
   * createLogger({ name: 'api' }).fatal('process cannot continue');
   * ```
   */
  fatal(message: unknown, fields?: Fields): void {
    this.#emit('fatal', 60, message, fields);
  }
}
/**
 * Convenience factory for `new Logger(options)`.
 *
 * Use this when a factory reads more naturally than a constructor. It performs
 * the same validation and returns the same `Logger` class.
 *
 * ```ts no_run
 * import { createLogger } from 'fino:log';
 *
 * const log = createLogger({ name: 'api', level: 'info' });
 * log.info('ready');
 * ```
 */
export function createLogger(options: LoggerOptions): Logger {
  return new Logger(options);
}
// ---------------------------------------------------------------------------
// Subscriptions and sinks
// ---------------------------------------------------------------------------
/**
 * Subscribe to structured log records.
 *
 * Returns a disposable subscription handle. This is the lowest-level sink API;
 * higher-level sinks are thin wrappers over this function.
 *
 * ```ts no_run
 * import { createLogger, subscribeLogs } from 'fino:log';
 *
 * const sub = subscribeLogs((record) => {
 *   console.log(record.level, record.message);
 * }, { level: 'info' });
 * createLogger({ name: 'api' }).info('ready');
 * sub.dispose();
 * ```
 */
export function subscribeLogs(fn: (record: LogRecord) => void, options: SinkOptions = {}) {
  const threshold = options.level === undefined ? undefined : normalizeLevel(options.level);
  return logTopic.subscribe((record) => {
    if (threshold !== undefined && !shouldEmit(record.level, threshold)) return;
    fn(record);
  });
}
/** Render a record as one local-development-oriented text line. */
function formatText(record: LogRecord): string {
  const parts = [record.timestamp, record.level.toUpperCase(), record.logger, record.message];
  const extra = {
    ...record.context,
    ...record.fields,
  };
  if (Object.keys(extra).length > 0) parts.push(JSON.stringify(extra));
  if (record.error?.stack) parts.push(record.error.stack);
  return parts.join(' ');
}
/** Default line writer routing warning and error levels to stderr, others to stdout. */
function defaultWrite(line: string, record: LogRecord): void {
  writeLine(
    record.level === 'warn' || record.level === 'error' || record.level === 'fatal' ? 2 : 1,
    line,
  );
}
/**
 * Subscribe a JSON-lines sink.
 *
 * Without a custom `write`, records are written directly to stdout/stderr with
 * one JSON object per line. The sink is opt-in; importing `fino:log` never
 * installs it automatically.
 *
 * ```ts no_run
 * import { createJsonSink, createLogger } from 'fino:log';
 *
 * const sink = createJsonSink({ level: 'info' });
 * createLogger({ name: 'api' }).info('ready');
 * sink.dispose();
 * ```
 */
export function createJsonSink(options: WriteSinkOptions = {}) {
  const write = options.write ?? defaultWrite;
  return subscribeLogs((record) => write(JSON.stringify(record), record), options);
}
/**
 * Subscribe a human-readable console sink.
 *
 * This is intended for local development. Production ingestion should normally
 * use `createJsonSink()` or `createOtelSink()`.
 *
 * ```ts no_run
 * import { createConsoleSink, createLogger } from 'fino:log';
 *
 * const sink = createConsoleSink();
 * createLogger({ name: 'api' }).warn('slow request');
 * sink.dispose();
 * ```
 */
export function createConsoleSink(options: WriteSinkOptions = {}) {
  const write = options.write ?? defaultWrite;
  return subscribeLogs((record) => write(formatText(record), record), options);
}
/**
 * Subscribe an OpenTelemetry sink.
 *
 * Records are forwarded through the active/default OTel `LoggerProvider`.
 * Context and fields become log attributes, and normalized errors become
 * `exception.*` attributes.
 *
 * ```ts no_run
 * import { createLogger, createOtelSink } from 'fino:log';
 *
 * const sink = createOtelSink({ level: 'info' });
 * createLogger({ name: 'api' }).info('exported to OpenTelemetry');
 * sink.dispose();
 * ```
 */
export function createOtelSink(options: SinkOptions = {}) {
  return subscribeLogs((record) => {
    emitLogRecord(record.logger, {
      body: record.message,
      severityText: record.level.toUpperCase(),
      severityNumber: severityNumbers[record.level],
      attributes: {
        ...record.context,
        ...record.fields,
        ...(record.error
          ? {
              'exception.type': record.error.name,
              'exception.message': record.error.message,
              ...(record.error.stack ? { 'exception.stacktrace': record.error.stack } : {}),
            }
          : {}),
      },
      ...(record.traceId ? { traceId: record.traceId } : {}),
      ...(record.spanId ? { spanId: record.spanId } : {}),
      ...(record.traceFlags !== undefined ? { traceFlags: record.traceFlags } : {}),
    });
  }, options);
}
