/**
 * internal:runtime-log — library diagnostics routed through `fino:log`.
 *
 * Builtin modules (the HTTP server, cluster transports, the jobs scheduler, …)
 * occasionally need to report a failure that has no caller to throw to: a
 * relay that cannot drain, a malformed frame from a peer, an accept loop that
 * died. They used to write these straight to `console.error`, which an
 * application could neither capture, filter, nor export.
 *
 * `runtimeLogger(name)` returns a small logger whose records go to the
 * standard `fino:log` topics (`fino:log`, `fino:log:<level>`,
 * `fino:log:<name>`), so `subscribeLogs()`, `createJsonSink()`, or
 * `createOtelSink()` pick them up like any application log, with trace
 * correlation. Logger names use the `fino:<subsystem>` convention.
 *
 * ## Default output
 *
 * When nothing subscribes to the record's topics, `warn` and `error` records
 * fall back to `console.error` with exactly the text (and optional trailing
 * error value) the runtime printed before, so default output is unchanged:
 * no new noise, nothing lost. `debug` and `info` records are dropped unless a
 * sink is installed. Once an application installs any sink, it owns the
 * output and the fallback stays quiet. Records reach a sink asynchronously
 * (after `fino:log` resolves), so they never block the failing code path.
 *
 * ```ts no_run
 * import { runtimeLogger } from 'internal:runtime-log';
 *
 * const log = runtimeLogger('fino:cluster');
 * log.error('fino:cluster relay drain error: boom', { error: new Error('boom') });
 * ```
 *
 * @internal
 */
import { topic } from '../context/topic.ts';
import type { Fields, LogLevel, Logger } from '../log.ts';

/**
 * Logger handed to builtin subsystems.
 *
 * `fields.error` (an `Error` or any thrown value) is attached to the record as
 * normalized error details; when the console fallback runs it is printed as a
 * trailing argument only if `appendError` is `true`, matching call sites that
 * historically printed `console.error(message, err)`.
 *
 * @internal
 */
export interface RuntimeLogger {
  /** Low-level detail; dropped without a sink. */
  debug(message: string, fields?: Fields): void;
  /** Routine operational event; dropped without a sink. */
  info(message: string, fields?: Fields): void;
  /** Recoverable problem; printed to stderr without a sink. */
  warn(message: string, fields?: Fields, appendError?: boolean): void;
  /** Failure; printed to stderr without a sink. */
  error(message: string, fields?: Fields, appendError?: boolean): void;
}

function loadLogModule(): Promise<{ createLogger(options: { name: string }): Logger }> {
  return import('fino:log') as Promise<typeof import('../log.ts')>;
}

function printFallback(message: string, fields: Fields | undefined, appendError: boolean): void {
  const error = fields?.error;
  if (appendError && error !== undefined) console.error(message, error);
  else console.error(message);
}

function hasSink(name: string, level: LogLevel): boolean {
  return (
    topic('fino:log').hasSubscribers ||
    topic(`fino:log:${level}`).hasSubscribers ||
    topic(`fino:log:${name}`).hasSubscribers
  );
}

/**
 * Create the runtime logger for subsystem `name` (for example
 * `fino:cluster`).
 *
 * ```ts no_run
 * import { runtimeLogger } from 'internal:runtime-log';
 *
 * runtimeLogger('fino:serve').warn('slow handler', { durationMs: 1200 });
 * ```
 *
 * @internal
 */
export function runtimeLogger(
  name: string,
  load: () => Promise<{ createLogger(options: { name: string }): Logger }> = loadLogModule,
): RuntimeLogger {
  // fino:log is loaded lazily: a sink subscribing means the application has
  // already loaded it, while runtimes without one never pay for the module.
  let logger: Promise<Logger> | undefined;
  const emit = (
    level: LogLevel,
    message: string,
    fields: Fields | undefined,
    fallback: boolean,
    appendError: boolean,
  ): void => {
    if (hasSink(name, level)) {
      logger ??= load().then((mod) => mod.createLogger({ name }));
      void logger.then(
        (resolved) => resolved.log(level, message, fields ?? {}),
        // fino:log can be unavailable (for example denied by a Realm's import
        // map); a diagnostic must still reach stderr rather than vanish.
        () => {
          if (fallback) printFallback(message, fields, appendError);
        },
      );
      return;
    }
    if (fallback) printFallback(message, fields, appendError);
  };
  return {
    debug: (message, fields) => emit('debug', message, fields, false, false),
    info: (message, fields) => emit('info', message, fields, false, false),
    warn: (message, fields, appendError = false) =>
      emit('warn', message, fields, true, appendError),
    error: (message, fields, appendError = false) =>
      emit('error', message, fields, true, appendError),
  };
}
