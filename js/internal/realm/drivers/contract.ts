/**
 * internal:realm/drivers/contract — shared `RealmDriver` interface, child
 * control-channel routing, completion-fd polling, and unified `callRealmPort`
 * helper used across scheduled, sandbox, process, and remote Realm modes.
 *
 * @internal
 */
import {
  getProcessCompletionFd,
  getSandboxCompletionFd,
  stepProcessContext,
  stepSandboxContext,
} from 'internal:realm-native';
import { EnvelopeKind, type Envelope } from 'internal:realm/envelope';
import { postControl, type RealmPort } from 'internal:realm/transport-port';
import { readable, removeRead } from 'internal:runtime/loop';
import { lib as stdio } from 'internal:io/stdio';
import { byteLengthOf, stripTerminalControlBytes } from 'internal:tty/sanitize';
import { acceptRealmCoverage } from 'internal:coverage';
import type { CoverageRealmContext } from 'internal:coverage/model';
import { SerialExecutor } from 'internal:serial-executor';
import type { DeterministicEffectsConfig } from 'internal:runtime/deterministic-effects';
import type { ProcessSandboxOptions } from '../../../process.ts';

/** Execution mode discriminator for a `Realm`. @internal */
export type RealmKind = 'scheduled' | 'sandbox' | 'process' | 'remote';

/** Runtime bootstrap metadata passed separately from user `RealmOptions.data`. @internal */
export interface RealmBootstrapData {
  cliOtel?: { endpoint?: string };
  sandbox?: ProcessSandboxOptions;
  coverage?: CoverageRealmContext;
  deterministic?: DeterministicEffectsConfig;
}

/**
 * Callbacks provided by `Realm` so drivers coordinate shutdown policy and
 * lifetime telemetry without owning `Realm` wrapper state.
 *
 * @internal
 */
export interface RealmDriverHooks {
  /** Whether shutdown should force-stop this child instead of waiting. */
  shouldForceShutdown(watching: boolean): boolean;
  /** Force-terminate the owning `Realm` (updates wrapper state and telemetry). */
  forceTerminate(): void;
  /** Report child exit (with optional error) to wrapper lifetime telemetry. */
  onExit(error?: unknown): void;
  /** Mark that a one-shot `call()` returned a response. */
  onCallResult(): void;
}

/**
 * Execution-mode driver owned by a `Realm` instance.
 *
 * Parallel to `RealmLink` (which abstracts port byte movement), `RealmDriver`
 * abstracts lifecycle, `run()`, `call()`, and `terminate()` across scheduled,
 * sandbox, process, and remote execution modes.
 *
 * @internal
 */
export interface RealmDriver {
  readonly kind: RealmKind;
  readonly port: RealmPort;
  readonly exited: boolean;
  run(): Promise<void>;
  call<R>(args: unknown[], traceCarrier: Record<string, string> | undefined): Promise<R>;
  terminate(options: { force?: boolean }): void;
}

/**
 * Parent-side router for runtime control frames sent by local child Realms:
 * forwarded virtual stdio (sanitized per grant policy) and coverage shards
 * drained serially through a barrier before `run()` resolves.
 *
 * @internal
 */
export class ChildChannelRouter {
  readonly #stdioPolicy: 0 | 1 | 2;
  readonly #coverage: CoverageRealmContext | undefined;
  readonly #work = new SerialExecutor();
  #failure: { error: unknown } | null = null;

  constructor(stdioPolicy: 0 | 1 | 2, coverage: CoverageRealmContext | undefined) {
    this.#stdioPolicy = stdioPolicy;
    this.#coverage = coverage;
  }

  /** Attach stdio and optional coverage control handlers to `port`. */
  attach(port: RealmPort): void {
    const stdioPolicy = this.#stdioPolicy;
    port._addControlHandler((envelope: Envelope, value: unknown) => {
      if (envelope.kind !== EnvelopeKind.Stdio) return false;
      if (stdioPolicy === 0) return true;
      if (value instanceof Uint8Array) {
        const bytes = stdioPolicy === 2 ? stripTerminalControlBytes(value) : value;
        const len = byteLengthOf(bytes);
        if (len > 0) {
          stdio.symbols.write(envelope.correlation === 2 ? 2 : 1, bytes, len);
        }
      }
      return true;
    });
    const coverage = this.#coverage;
    if (coverage === undefined) return;
    port._addControlHandler((envelope: Envelope, value: unknown) => {
      if (envelope.kind !== EnvelopeKind.Coverage) return false;
      this.#work
        .run(() => acceptRealmCoverage(coverage, value))
        .catch((error: unknown) => {
          this.#failure ??= { error };
        });
      return true;
    });
  }

  /** Wait for all accepted channel writes and rethrow the first failure, if any. */
  async barrier(): Promise<void> {
    await this.#work.drain();
    if (this.#failure !== null) throw this.#failure.error;
  }
}

/** Wrap a `Call` payload with the trace carrier filled by telemetry, if any. @internal */
export function callPayload(
  args: unknown[],
  carrier: Record<string, string> | undefined,
): Record<string, unknown> {
  return carrier !== undefined && Object.keys(carrier).length > 0
    ? { args, trace: carrier }
    : { args };
}

/**
 * Decode a `CallError` payload into an `Error` or resolve with the raw result.
 *
 * @internal
 */
export function resolveCallResponse<R>(
  kind: number,
  data: unknown,
  resolve: (v: R) => void,
  reject: (err: unknown) => void,
): void {
  if (kind === EnvelopeKind.CallError) {
    const failure = (data ?? {}) as { message?: string; name?: string; stack?: string };
    const err = new Error(failure.message ?? 'Realm call failed');
    if (failure.name !== undefined) err.name = failure.name;
    if (failure.stack !== undefined) err.stack = failure.stack;
    reject(err);
    return;
  }
  resolve(data as R);
}

/** Options for `callRealmPort()`. @internal */
export interface CallRealmPortOptions {
  port: RealmPort;
  payload: Record<string, unknown>;
  exit: Promise<void>;
  acceptMessageFallback?: boolean;
  closeOnResult?: boolean;
  onResult?: () => void;
}

/**
 * Send one `Call` control frame on `port` and race its `CallResult`/`CallError`
 * reply against `exit`.
 *
 * Guarantees single settlement (`settled` guard) and always removes control
 * (and optional fallback message) listeners whether the call resolves, errors,
 * or loses a race against child exit.
 *
 * @internal
 */
export function callRealmPort<R>(options: CallRealmPortOptions): Promise<R> {
  const {
    port,
    payload,
    exit,
    acceptMessageFallback = false,
    closeOnResult = false,
    onResult,
  } = options;
  return new Promise<R>((resolve, reject) => {
    let settled = false;
    let messageHandler: ((ev: unknown) => void) | null = null;
    const stopControl = port._addControlHandler((envelope, value) => {
      if (envelope.kind !== EnvelopeKind.CallResult && envelope.kind !== EnvelopeKind.CallError) {
        return false;
      }
      if (settled) return true;
      settled = true;
      cleanup(closeOnResult);
      onResult?.();
      resolveCallResponse(envelope.kind, value, resolve, reject);
      return true;
    });

    const cleanup = (closePort: boolean): void => {
      stopControl();
      if (messageHandler !== null) {
        port.removeEventListener('message', messageHandler as never);
        messageHandler = null;
      }
      if (closePort) port.close();
    };

    if (acceptMessageFallback) {
      messageHandler = (ev: unknown) => {
        if (settled) return;
        settled = true;
        cleanup(closeOnResult);
        onResult?.();
        const data = (ev as { data?: unknown }).data;
        resolveCallResponse(EnvelopeKind.CallResult, data, resolve, reject);
      };
      port.addEventListener('message', messageHandler as never);
    }

    port.start();
    postControl(port, EnvelopeKind.Call, 0, payload);

    void exit.then(
      () => {
        if (settled) return;
        settled = true;
        cleanup(false);
        reject(new Error('Realm exited before returning a call result'));
      },
      (error) => {
        if (settled) return;
        settled = true;
        cleanup(false);
        reject(error);
      },
    );
  });
}

/**
 * Wait for a process or sandbox child Realm to exit via its completion pipe.
 *
 * @internal
 */
export async function awaitThreadChild(
  child: {
    handle: number;
    kind: 'process' | 'sandbox';
    drainMessages(): void;
    onReload?: (() => number | null) | undefined;
  },
  resolve: () => void,
  reject: (err: unknown) => void,
): Promise<void> {
  let handle = child.handle;
  for (;;) {
    const completionFd = (
      child.kind === 'sandbox' ? getSandboxCompletionFd(handle) : getProcessCompletionFd(handle)
    ) as number;
    if (completionFd < 0) {
      resolve();
      return;
    }
    await readable(completionFd);
    removeRead(completionFd);
    // Drain queued port frames before stepping releases the native handle so a
    // short-lived child's final response cannot lose the race against exit.
    child.drainMessages();
    let stepResult: boolean | null;
    try {
      stepResult =
        child.kind === 'sandbox'
          ? (stepSandboxContext(handle) as boolean)
          : (stepProcessContext(handle) as boolean | null);
    } catch (err) {
      reject(err);
      return;
    }
    if (stepResult === true) continue;
    if (stepResult === null && child.onReload !== undefined) {
      const next = child.onReload();
      if (next === null) {
        resolve();
        return;
      }
      handle = next;
      continue;
    }
    resolve();
    return;
  }
}
