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
import { addControlHandler, postControl, type RealmPort } from 'internal:realm/transport-port';
import type { WireRule } from 'internal:realm/entry-authority';
import { ObjectCreate, ObjectHasOwn, clonePlainData, defineIndex } from 'internal:primordials';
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
  cliOtel?: { endpoint?: string; script?: string; debug?: boolean };
  sandbox?: ProcessSandboxOptions;
  coverage?: CoverageRealmContext;
  deterministic?: DeterministicEffectsConfig;
  /** Accumulated inheritable import rules for capability narrowing across remote spawns. */
  inheritedRules?: readonly WireRule[];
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
    addControlHandler(port, (envelope: Envelope, value: unknown) => {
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
    addControlHandler(port, (envelope: Envelope, value: unknown) => {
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
    const stopControl = addControlHandler(port, (envelope, value) => {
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

// ---------------------------------------------------------------------------
// Capability-narrowing wire rule composition (shared by remote spawn & worker)
// ---------------------------------------------------------------------------
type ParsedPattern =
  | { kind: 'catchAll' }
  | { kind: 'prefix'; value: string }
  | { kind: 'exact'; value: string };

function fsForm(value: string, prefix: boolean): string {
  if (
    prefix &&
    value.startsWith('file:') &&
    ('file:///'.startsWith(value) || 'file://localhost/'.startsWith(value))
  ) {
    return '/';
  }
  if (value.startsWith('file:///') || value.startsWith('file://localhost/')) {
    try {
      return decodeURIComponent(new URL(value).pathname);
    } catch {
      return value;
    }
  }
  return value;
}

function parsePattern(raw: string): ParsedPattern {
  if (raw === '*') return { kind: 'catchAll' };
  if (raw.endsWith('*')) return { kind: 'prefix', value: fsForm(raw.slice(0, -1), true) };
  return { kind: 'exact', value: fsForm(raw, false) };
}

function formatPattern(pattern: ParsedPattern): string {
  if (pattern.kind === 'catchAll') return '*';
  if (pattern.kind === 'prefix') return `${pattern.value}*`;
  return pattern.value;
}

function patternMatches(pattern: ParsedPattern, target: string): boolean {
  const normalized = fsForm(target, false);
  if (pattern.kind === 'catchAll') return true;
  if (pattern.kind === 'prefix') return normalized.startsWith(pattern.value);
  return normalized === pattern.value;
}

function intersectPattern(a: ParsedPattern, b: ParsedPattern): ParsedPattern | null {
  if (a.kind === 'catchAll') return b;
  if (b.kind === 'catchAll') return a;
  if (a.kind === 'exact') return patternMatches(b, a.value) ? a : null;
  if (b.kind === 'exact') return patternMatches(a, b.value) ? b : null;
  if (a.value.startsWith(b.value)) return a;
  if (b.value.startsWith(a.value)) return b;
  return null;
}

function namesBuiltinOrFile(spec: string): boolean {
  return (
    spec.startsWith('fino:') ||
    spec.startsWith('internal:') ||
    spec.startsWith('internal/') ||
    spec.startsWith('file:') ||
    spec.startsWith('/')
  );
}

function pushIndex<T>(arr: T[], item: T): void {
  defineIndex(arr, arr.length, item);
}

function copyRuleArray(rules: readonly WireRule[]): WireRule[] {
  const out: WireRule[] = [];
  for (let i = 0; i < rules.length; i++) {
    if (!ObjectHasOwn(rules, i)) continue;
    const rule = rules[i]!;
    const copy = ObjectCreate(null) as WireRule;
    if (rule.from !== undefined) copy.from = rule.from;
    copy.pattern = rule.pattern;
    copy.directive = clonePlainData(rule.directive);
    pushIndex(out, copy);
  }
  return out;
}

function unattributedCeiling(rules: readonly WireRule[]): WireRule[] {
  const out: WireRule[] = [];
  for (let i = 0; i < rules.length; i++) {
    if (!ObjectHasOwn(rules, i)) continue;
    const rule = rules[i]!;
    const unscoped = rule.from === undefined || rule.from === '*';
    if (unscoped || rule.directive.type === 'block') {
      const copy = ObjectCreate(null) as WireRule;
      copy.pattern = rule.pattern;
      copy.directive = clonePlainData(rule.directive);
      pushIndex(out, copy);
    }
  }
  return out;
}

/** Resolve the last matching directive for `target` in `rules`. @internal */
export function resolveWireDirective(
  rules: readonly WireRule[],
  target: string,
): WireRule['directive'] | undefined {
  let matched: WireRule['directive'] | undefined;
  for (let i = 0; i < rules.length; i++) {
    if (!ObjectHasOwn(rules, i)) continue;
    const rule = rules[i]!;
    if (patternMatches(parsePattern(rule.pattern), target)) {
      matched = rule.directive;
    }
  }
  return matched;
}

/**
 * Filter a rule list down to the inheritable capability rules (`block`,
 * `inherit`, `remap`) carried across Realm boundaries. Per-Realm synthetic
 * `source` and `facade` definitions are excluded.
 *
 * @internal
 */
export function inheritableWireRules(rules: readonly WireRule[]): WireRule[] {
  const out: WireRule[] = [];
  for (let i = 0; i < rules.length; i++) {
    if (!ObjectHasOwn(rules, i)) continue;
    const rule = rules[i]!;
    const type = rule.directive.type;
    if (type !== 'block' && type !== 'inherit' && type !== 'remap') continue;
    const copy = ObjectCreate(null) as WireRule;
    if (rule.from !== undefined) copy.from = rule.from;
    copy.pattern = rule.pattern;
    copy.directive = clonePlainData(rule.directive);
    pushIndex(out, copy);
  }
  return out;
}

/**
 * Merge `parentRules` and `childRules` using Fino's last-match-wins narrowing
 * semantics, mirroring Rust's `merge_child_rules` + `append_inherited`.
 *
 * Unscoped catch-all `inherit` resets only child overrides back to
 * `parentRules` (never emitting a bare `inherit *` that could drop parent
 * blocks on a remote worker), and specific `inherit` rules clip matching
 * parent rules underneath them.
 *
 * @internal
 */
export function mergeEffectiveWireRules(
  parentRules: readonly WireRule[],
  childRules: readonly WireRule[],
): WireRule[] {
  const parentCopy = copyRuleArray(parentRules);
  let merged = copyRuleArray(parentCopy);
  for (let i = 0; i < childRules.length; i++) {
    if (!ObjectHasOwn(childRules, i)) continue;
    const rule = childRules[i]!;
    const unscoped = rule.from === undefined || rule.from === '*';
    const inheritAll = unscoped && rule.pattern === '*';
    if (rule.directive.type === 'inherit') {
      if (inheritAll) {
        merged = copyRuleArray(parentCopy);
        continue;
      }
      const childCopy = ObjectCreate(null) as WireRule;
      if (rule.from !== undefined) childCopy.from = rule.from;
      childCopy.pattern = rule.pattern;
      childCopy.directive = clonePlainData(rule.directive);
      pushIndex(merged, childCopy);
      const childPattern = parsePattern(rule.pattern);
      const childFrom = parsePattern(rule.from ?? '*');
      for (let j = 0; j < parentCopy.length; j++) {
        const parentRule = parentCopy[j]!;
        const pat = intersectPattern(childPattern, parsePattern(parentRule.pattern));
        if (pat === null) continue;
        const from = intersectPattern(childFrom, parsePattern(parentRule.from ?? '*'));
        if (from === null) continue;
        const clipped = ObjectCreate(null) as WireRule;
        if (from.kind !== 'catchAll') clipped.from = formatPattern(from);
        clipped.pattern = formatPattern(pat);
        clipped.directive = clonePlainData(parentRule.directive);
        pushIndex(merged, clipped);
      }
      continue;
    }
    const copy = ObjectCreate(null) as WireRule;
    if (rule.from !== undefined) copy.from = rule.from;
    copy.pattern = rule.pattern;
    copy.directive = clonePlainData(rule.directive);
    pushIndex(merged, copy);
  }
  return merged;
}

/**
 * Assert that `entry` and `candidateRules` do not escalate past `ceilingRules`
 * (a parent Realm's inherited blocks or a remote worker's ceiling policy).
 *
 * @internal
 */
export function assertRulesWithinCeiling(
  ceilingRules: readonly WireRule[],
  entry: string,
  candidateRules: readonly WireRule[],
): void {
  if (ceilingRules.length === 0) return;
  const view = unattributedCeiling(ceilingRules);
  // Check whether `entry` itself is defined by `candidateRules` as source/facade;
  // if not, it must not be blocked by `ceilingRules`.
  const entryCandidate = resolveWireDirective(candidateRules, entry);
  const entryDefinedByChild =
    entryCandidate !== undefined &&
    (entryCandidate.type === 'source' || entryCandidate.type === 'facade');
  if (!entryDefinedByChild && resolveWireDirective(view, entry)?.type === 'block') {
    throw new Error(`Realm entry '${entry}' is blocked for the Realm's creator`);
  }
  for (let i = 0; i < candidateRules.length; i++) {
    if (!ObjectHasOwn(candidateRules, i)) continue;
    const rule = candidateRules[i]!;
    const type = rule.directive.type;
    if (type === 'block' || type === 'inherit') continue;
    const pat = parsePattern(rule.pattern);
    const definesPrivateName =
      (type === 'source' || type === 'facade') &&
      pat.kind === 'exact' &&
      !namesBuiltinOrFile(pat.value);
    const effectiveView: WireRule[] = [];
    for (let j = 0; j < view.length; j++) {
      const r = view[j]!;
      if (definesPrivateName && r.pattern === '*' && r.directive.type === 'block') continue;
      pushIndex(effectiveView, r);
    }
    const probes: string[] = [];
    if (pat.kind === 'exact') {
      pushIndex(probes, pat.value);
    } else if (pat.kind === 'prefix') {
      pushIndex(probes, `${pat.value}__probe__`);
      for (let j = 0; j < effectiveView.length; j++) {
        const ep = parsePattern(effectiveView[j]!.pattern);
        if (ep.kind === 'exact' && patternMatches(pat, ep.value)) pushIndex(probes, ep.value);
        else if (ep.kind === 'prefix' && ep.value.startsWith(pat.value)) {
          pushIndex(probes, `${ep.value}__probe__`);
        }
      }
    } else {
      pushIndex(probes, '__probe__');
      for (let j = 0; j < effectiveView.length; j++) {
        const ep = parsePattern(effectiveView[j]!.pattern);
        if (ep.kind === 'exact') pushIndex(probes, ep.value);
        else if (ep.kind === 'prefix') pushIndex(probes, `${ep.value}__probe__`);
      }
    }
    for (let j = 0; j < probes.length; j++) {
      const point = probes[j]!;
      if (resolveWireDirective(effectiveView, point)?.type === 'block') {
        throw new Error(
          `fino:realm — child import rule (${rule.pattern}) escalates past ceiling block on '${point}'`,
        );
      }
    }
    if (type === 'remap' && typeof rule.directive.target === 'string') {
      if (resolveWireDirective(view, rule.directive.target)?.type === 'block') {
        throw new Error(
          `fino:realm — child Remap to '${rule.directive.target}' escalates past ceiling block on that specifier`,
        );
      }
    }
  }
}
