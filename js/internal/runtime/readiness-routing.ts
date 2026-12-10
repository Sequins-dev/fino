/**
 * internal:runtime/readiness-routing — process-reactor readiness registration,
 * diagnostic trace tracking, and persistent-watch installation handshakes.
 *
 * Pooled realms delegate kernel readiness watches to the main TypeScript
 * realm's `ProcessReadinessController`. This module owns the scalar-batch
 * decoding, operation-generation tracing, and persistent-watch installation
 * acknowledgements used by `internal:runtime/loop`.
 *
 * @internal
 */
import { EV_DELETE, EVFILT_SIGNAL, EVFILT_VNODE, type LoopEvent } from './loop-contract.ts';
import {
  recordReadinessTrace,
  registerProcessReadiness as registerNativeReadiness,
  takeSharedLoopEvents,
} from 'internal:scheduler-native';

/**
 * Scalars per routed readiness completion, matching the native layout:
 * `ident`, `filter`, `flags`, `fflags`, `data`, `udata`, `installed`, `traceId`.
 *
 * @internal
 */
export const COMPLETION_SLOTS = 8;

/**
 * Per-realm state for delegated process readiness registrations, trace
 * generation tracking, and persistent-watch install acknowledgements.
 *
 * @internal
 */
export class ReadinessRouter {
  readonly #owner: number;
  // Diagnostic generations do not participate in delivery. They expose stale
  // completions that would otherwise look like successful fd/token delivery.
  readonly #operations = new Map<string, number>();
  // Resolvers for persistent watches whose installation on the process backend
  // has been requested but not yet confirmed, keyed by `${filter}:${token}`.
  // Vnode and signal idents live in different namespaces (a descriptor and a
  // signal number) and can collide, so the filter has to be part of the key.
  readonly #installs = new Map<string, () => void>();

  constructor(owner: number) {
    this.#owner = owner;
  }

  /** Number of persistent watches awaiting installation confirmation. */
  get pendingInstalls(): number {
    return this.#installs.size;
  }

  /** Forward one readiness change to the process controller and track its trace id. */
  register(
    ident: number,
    filter: number,
    flags: number,
    fflags: number,
    data: number,
    token: number,
  ): void {
    const operation = registerNativeReadiness(ident, filter, flags, fflags, data, token);
    if (!operation) return;
    const key = `${filter}:${token}`;
    const previous = this.#operations.get(key);
    if (previous) {
      recordReadinessTrace(
        previous,
        this.#owner,
        (flags & EV_DELETE) !== 0 ? 'cancelled' : 'replaced',
        ident,
        filter,
        token,
      );
    }
    if ((flags & EV_DELETE) !== 0) this.#operations.delete(key);
    else this.#operations.set(key, operation);
  }

  /**
   * Register interest in a persistent watch's installation acknowledgement.
   *
   * The main realm confirms installation as an ordinary routed completion, so
   * this settles like any other readiness promise rather than blocking the
   * calling reactor thread.
   */
  awaitInstall(filter: number, token: number): Promise<void> {
    return new Promise<void>((resolve) => this.#installs.set(`${filter}:${token}`, resolve));
  }

  /**
   * Settle a pending install acknowledgement that will never arrive because
   * the watch was removed before confirmation.
   */
  cancelInstall(filter: number, token: number): void {
    const key = `${filter}:${token}`;
    const install = this.#installs.get(key);
    if (install === undefined) return;
    this.#installs.delete(key);
    install();
  }

  /** Record a diagnostic trace stage for `ev` when it carries a trace id. */
  traceEvent(ev: LoopEvent, stage: string): void {
    if (!ev.traceId) return;
    recordReadinessTrace(ev.traceId, this.#owner, stage, ev.ident, ev.filter, ev.udata ?? ev.ident);
  }

  /**
   * Validate trace generation for `ev` and consume installation-acknowledgement
   * events. Returns `true` when `ev` was an install acknowledgement and has
   * already been handled.
   */
  beforeDispatch(ev: LoopEvent, token: number): boolean {
    const operationKey = ev.traceId ? `${ev.filter}:${token}` : '';
    const expectedOperation = ev.traceId ? this.#operations.get(operationKey) : undefined;
    if (ev.traceId && expectedOperation !== ev.traceId) {
      this.traceEvent(
        ev,
        expectedOperation === undefined
          ? 'operation-no-longer-pending'
          : 'resolver-generation-mismatch',
      );
    }
    if (
      ev.traceId &&
      ev.installed !== true &&
      ev.filter !== EVFILT_VNODE &&
      ev.filter !== EVFILT_SIGNAL
    ) {
      this.#operations.delete(operationKey);
    }
    if (ev.installed !== true) return false;
    const key = `${ev.filter}:${token}`;
    const installed = this.#installs.get(key);
    if (installed) {
      this.#installs.delete(key);
      installed();
      this.traceEvent(ev, 'installation-resolved');
    } else {
      this.traceEvent(ev, 'discarded-install-resolver-missing');
    }
    return true;
  }

  /**
   * Drain routed completions queued for this realm from the native mailbox and
   * invoke `dispatch` for each decoded `LoopEvent`. Returns the number of
   * routed events processed.
   */
  drainRouted(dispatch: (ev: LoopEvent) => void): number {
    // Routed completions arrive as one flat Float64Array — `COMPLETION_SLOTS`
    // scalars per event — rather than a structured clone per event.
    const batch = takeSharedLoopEvents(this.#owner);
    const routed = batch.length / COMPLETION_SLOTS;
    for (let index = 0; index < routed; index++) {
      const base = index * COMPLETION_SLOTS;
      dispatch({
        ident: batch[base]!,
        filter: batch[base + 1]!,
        flags: batch[base + 2]!,
        fflags: batch[base + 3]!,
        data: batch[base + 4]!,
        udata: batch[base + 5]!,
        routed: true,
        installed: batch[base + 6] === 1,
        traceId: batch[base + 7]!,
      });
    }
    return routed;
  }
}
