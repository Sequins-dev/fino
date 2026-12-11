/**
 * internal:bootstrap/repl — REPL child Realm bootstrap over `EnvelopeKind`
 * control frames.
 *
 * Activated when a child Realm is created with `repl: true`. Evaluation
 * requests arrive exclusively as `EnvelopeKind.ReplEval` control frames (never
 * through application `message` events), so untrusted user `postMessage`
 * payloads such as `{ __eval: true, ... }` can never trigger evaluation.
 *
 * The dynamic import of `internal:repl-handler` is delegated through the
 * `importReplHandler` callback provided by `internal:bootstrap` so the Rust
 * loader observes `internal:bootstrap` as the referrer and clears
 * `bootstrapping` once the handler loads.
 *
 * @internal
 */
import { EnvelopeKind, type EnvelopeKindValue } from 'internal:realm/envelope';
import { addControlHandler, type RealmPort } from 'internal:realm/transport-port';
import { isTerminated } from 'internal:realm-bridge';
import type { ControlFrameQueue } from './child.ts';

/** Dependencies passed from `internal:bootstrap` to start a REPL Realm. @internal */
export interface ReplBootstrapOptions {
  port: RealmPort | undefined;
  driveLoop(isDone: () => boolean, onDone: () => void, finishWhenDone?: () => boolean): void;
  bufferControlFrames(port: RealmPort, kind: EnvelopeKindValue): ControlFrameQueue;
  importReplHandler(): Promise<Record<string, unknown>>;
  reportConsoleError(message: string, err: unknown): void;
}

/**
 * Bootstrap a child Realm in REPL mode, answering `EnvelopeKind.ReplEval`
 * control frames until `EnvelopeKind.Terminate` or forced termination.
 *
 * @internal
 */
export function startReplRealm(options: ReplBootstrapOptions): void {
  const { port, driveLoop, bufferControlFrames, importReplHandler } = options;
  let replDone = false;
  let evalQueue: ControlFrameQueue | undefined;
  if (port !== undefined) {
    port.start();
    addControlHandler(port, (envelope) => {
      if (envelope.kind !== EnvelopeKind.Terminate) return false;
      replDone = true;
      return true;
    });
    evalQueue = bufferControlFrames(port, EnvelopeKind.ReplEval);
  }

  // Lazily import the REPL handler so the inspector is only wired up in REPL realms.
  importReplHandler().then(
    function replHandlerLoaded(mod: Record<string, unknown>) {
      const handleEval = mod['handleEval'] as (msg: {
        id: number;
        code: string;
        port: MessagePort;
      }) => Promise<void>;
      if (port !== undefined && evalQueue !== undefined) {
        // Serialize evaluations through a promise chain so buffered or pipelined
        // ReplEval frames never overlap on the single V8 inspector session.
        let evalChain = Promise.resolve();
        evalQueue.attach((envelope, value) => {
          const code =
            typeof value === 'string'
              ? value
              : typeof (value as { code?: unknown } | null | undefined)?.code === 'string'
                ? (value as { code: string }).code
                : '';
          evalChain = evalChain.then(() =>
            handleEval({
              id: envelope.correlation,
              code,
              port: port as unknown as MessagePort,
            }),
          );
        });
      }
    },
    function replHandlerError(err: unknown) {
      options.reportConsoleError('[repl] failed to load handler:', err);
      replDone = true;
    },
  );

  driveLoop(
    function replIsDone() {
      const done = replDone || (isTerminated() as boolean);
      if (done) port?.close();
      return done;
    },
    function replOnDone() {},
  );
}
