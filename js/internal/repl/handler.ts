/**
 * internal:repl-handler — evaluate REPL input inside the child REPL realm.
 *
 * This module is loaded only inside the child realm that the CLI creates for an
 * interactive REPL session (a realm bootstrapped with `repl: true`). The parent
 * realm owns the terminal; it forwards each line of typed input to the child as
 * an `EnvelopeKind.ReplEval` control frame, and this module evaluates the code
 * and posts an `EnvelopeKind.ReplEvalResult` or `EnvelopeKind.ReplEvalError`
 * control frame back over the same `RealmPort`. Isolating evaluation in a child
 * realm keeps user code from touching the parent's globals while still sharing
 * the process event loop.
 *
 * Evaluation goes through `internal:inspector` rather than a bare `eval`, so the
 * input runs in REPL mode: bare declarations persist across turns, the final
 * expression's value is returned, and top-level `await` is supported. Values are
 * returned by-value when the inspector can serialize them (`returnByValue`),
 * falling back to the remote object's textual description for things that cannot
 * cross the boundary (functions, host objects, circular structures).
 *
 * ```ts no_run
 * import { handleEval } from 'internal:repl-handler';
 *
 * await handleEval({ id: 1, code: 'const x = 6 * 7; x', port });
 * ```
 *
 * @internal
 */
import { evaluate } from 'internal:inspector';
import { EnvelopeKind } from 'internal:realm/envelope';
import { hasControlChannel, postControl } from 'internal:realm/transport-port';

let _evalCount = 0;

/**
 * One unit of REPL work: the source line to run and the port to answer on.
 *
 * `id` is an opaque correlation token chosen by the parent and echoed back
 * verbatim in the response control frame, so a parent that has several turns in
 * flight can match each reply to its prompt. `code` is the raw source typed at
 * the prompt, evaluated in REPL mode. `port` is the reply channel; the same port
 * is typically reused for every turn of a session, and it is only written to,
 * never closed, by the handler.
 */
interface EvalRequest {
  id: number;
  code: string;
  port: MessagePort;
}

function sendEvalResult(port: MessagePort, id: number, value: unknown): void {
  if (hasControlChannel(port)) {
    postControl(port, EnvelopeKind.ReplEvalResult, id, value);
  } else {
    port.postMessage({ __eval_result: true, id, value });
  }
}

function sendEvalError(port: MessagePort, id: number, message: string, stack?: string): void {
  if (hasControlChannel(port)) {
    postControl(
      port,
      EnvelopeKind.ReplEvalError,
      id,
      stack === undefined ? { message } : { message, stack },
    );
  } else {
    port.postMessage(
      stack === undefined
        ? { __eval_error: true, id, message }
        : { __eval_error: true, id, message, stack },
    );
  }
}

/**
 * Evaluate one REPL request and post exactly one response frame to its port.
 *
 * The source is compiled under a private `<repl:N>` name (with a per-module
 * counter so successive turns get distinct names in stack traces) and run
 * through the inspector in REPL mode with `awaitPromise` enabled, so a top-level
 * `await` resolves before the value is reported. The handler first asks the
 * inspector to return the result by value; if that response carries no result
 * payload it retries once with `returnByValue` disabled and reports the remote
 * object's description instead.
 *
 * On a `RealmPort`, results are sent as `EnvelopeKind.ReplEvalResult` and
 * failures as `EnvelopeKind.ReplEvalError` with `id` as the envelope
 * correlation id. Because failures are reported in-band, this function does not
 * reject for ordinary evaluation errors and does not close the port.
 *
 * @internal
 */
export async function handleEval({ id, code, port }: EvalRequest): Promise<void> {
  const sourceName = `<repl:${++_evalCount}>`;
  const evaluateCode = (returnByValue: boolean) =>
    (
      evaluate as (
        code: string,
        opts: {
          replMode: boolean;
          awaitPromise: boolean;
          returnByValue: boolean;
          sourceName: string;
        },
      ) => Promise<string>
    )(code, {
      replMode: true,
      awaitPromise: true,
      returnByValue,
      sourceName,
    });
  let responseJson: string;
  try {
    responseJson = await evaluateCode(true);
  } catch (err) {
    sendEvalError(
      port,
      id,
      err instanceof Error ? err.message : String(err),
      err instanceof Error ? err.stack : undefined,
    );
    return;
  }
  // responseJson is a CDP Runtime.evaluate response envelope:
  // { id, result: { result: { type, value, ... }, exceptionDetails? } }
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(responseJson) as Record<string, unknown>;
  } catch {
    sendEvalError(port, id, 'failed to parse inspector response');
    return;
  }
  const result = parsed['result'] as Record<string, unknown> | undefined;
  if (!result) {
    try {
      responseJson = await evaluateCode(false);
      parsed = JSON.parse(responseJson) as Record<string, unknown>;
    } catch {
      sendEvalError(port, id, 'no result in inspector response');
      return;
    }
  }
  const fallbackResult = parsed['result'] as Record<string, unknown> | undefined;
  if (!fallbackResult) {
    sendEvalError(port, id, 'no result in inspector response');
    return;
  }
  const exceptionDetails = fallbackResult['exceptionDetails'] as
    | Record<string, unknown>
    | undefined;
  if (exceptionDetails) {
    const exc = exceptionDetails['exception'] as Record<string, unknown> | undefined;
    const message =
      (exc?.['description'] as string | undefined) ??
      (exceptionDetails['text'] as string | undefined) ??
      'Script threw an exception';
    sendEvalError(port, id, message);
    return;
  }
  const remoteObj = fallbackResult['result'] as Record<string, unknown> | undefined;
  if (!remoteObj) {
    sendEvalResult(port, id, undefined);
    return;
  }
  const type = remoteObj['type'] as string | undefined;
  if (type === 'undefined') {
    sendEvalResult(port, id, undefined);
    return;
  }
  if (Object.prototype.hasOwnProperty.call(remoteObj, 'value')) {
    sendEvalResult(port, id, remoteObj['value']);
    return;
  }
  const desc = (remoteObj['description'] as string | undefined) ?? `[${type ?? 'object'}]`;
  sendEvalResult(port, id, desc);
}
