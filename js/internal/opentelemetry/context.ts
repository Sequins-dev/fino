/**
 * internal:opentelemetry/context — async-scoped telemetry context, provider slots, and request handoff.
 *
 * Owns:
 * - `createProviderSlot<T>()`: reusable context-scoped provider holder shared by
 *   `traces.ts`, `logs.ts`, and `metrics.ts` (`get`, `set`, `runWith`, `runWithout`, `isEnabled`).
 * - Active telemetry context and baggage propagation (`runWithActiveContext`,
 *   `currentActiveTelemetryContext`, `runWithBaggage`, `getActiveBaggage`,
 *   `setProcessRootTelemetryContext`).
 * - Bounded per-request context handoff (`installRequestContext`, `consumeRequestContext`).
 *
 * @internal
 */
import { Context } from '../../context/index.ts';
import { Baggage } from './propagation.ts';
import type { ActiveTelemetryContext } from './types.ts';

/**
 * Context-scoped provider holder with a process-wide fallback default.
 *
 * @internal
 */
export interface ProviderSlot<T> {
  /** Return the context-scoped provider if installed, otherwise the default. */
  get(): T;
  /** Replace the process-wide default provider. */
  set(provider: T): void;
  /** Run `fn` with `provider` bound for its async scope. */
  runWith<R>(provider: T, fn: () => R): R;
  /** Run `fn` with the context slot explicitly suppressed (`null`). */
  runWithout<R>(fn: () => R): R;
  /** Return `false` inside `runWithout`, otherwise `true`. */
  isEnabled(): boolean;
}

/**
 * Create a reusable async-context provider slot backed by `fino:context`.
 *
 * Used by the trace, log, and metric signal modules to avoid duplicating
 * `get*Provider`, `set*Provider`, `runWith*Provider`, and `runWithout*Provider`
 * state management. `runWithout()` binds `null` in the context so `isEnabled()`
 * returns `false` while `get()` still falls back to the default provider.
 *
 * @internal
 */
export function createProviderSlot<T>(name: string, initial: T): ProviderSlot<T> {
  const context = new Context<T | null>(name);
  let defaultProvider = initial;
  return {
    get(): T {
      return context.get() ?? defaultProvider;
    },
    set(provider: T): void {
      defaultProvider = provider;
    },
    runWith<R>(provider: T, fn: () => R): R {
      return context.runWithValue(provider, fn);
    },
    runWithout<R>(fn: () => R): R {
      return context.runWithValue(null, fn);
    },
    isEnabled(): boolean {
      return context.get() !== null;
    },
  };
}

const activeTelemetryContext = new Context<ActiveTelemetryContext>('otel:active-telemetry-context');
const activeBaggageContext = new Context<Baggage>('otel:active-baggage');

/** Context inherited from the launching process (`TRACEPARENT`), if any. */
let processRootTelemetryContext: ActiveTelemetryContext | undefined;

/**
 * Returns the baggage currently in scope, falling back through context stores to an empty set.
 */
export function getActiveBaggage(): Baggage {
  return activeBaggageContext.get() || activeTelemetryContext.get()?.baggage || new Baggage();
}

/**
 * Returns the active telemetry context installed by `runWithActiveContext` (or
 * the process root context from `TRACEPARENT`), or `undefined`.
 */
export function currentActiveTelemetryContext(): ActiveTelemetryContext | undefined {
  return activeTelemetryContext.get() ?? processRootTelemetryContext;
}

/**
 * Make `context` the parent of every span started outside any other active
 * context for the rest of the process. Pass `undefined` to clear it.
 */
export function setProcessRootTelemetryContext(context: ActiveTelemetryContext | undefined): void {
  processRootTelemetryContext = context;
}

/**
 * Runs `fn` with `context` installed as the active telemetry context for its async scope.
 */
export function runWithActiveContext<R>(context: ActiveTelemetryContext, fn: () => R): R {
  const baggage =
    context?.baggage instanceof Baggage
      ? context.baggage
      : context?.baggage
        ? new Baggage(context.baggage)
        : undefined;
  const normalized: ActiveTelemetryContext = {
    ...(context?.traceId ? { traceId: context.traceId } : {}),
    ...(context?.spanId ? { spanId: context.spanId } : {}),
    traceFlags: context?.traceFlags ?? 1,
    ...(context?.traceState ? { traceState: context.traceState } : {}),
    ...(baggage ? { baggage } : {}),
  };
  return activeTelemetryContext.runWithValue(normalized, () =>
    normalized.baggage instanceof Baggage
      ? activeBaggageContext.runWithValue(normalized.baggage, fn)
      : fn(),
  );
}

/**
 * Runs `fn` with `baggage` active, layering it onto any active telemetry context.
 */
export function runWithBaggage<R>(baggage: Baggage, fn: () => R): R {
  const current = activeTelemetryContext.get();
  if (current) {
    return activeTelemetryContext.runWithValue(
      {
        ...current,
        baggage,
      },
      () => activeBaggageContext.runWithValue(baggage, fn),
    );
  }
  return activeBaggageContext.runWithValue(baggage, fn);
}

// Per-request context installation - allows instrumentation to propagate a span
// context into the handler's async execution scope without coupling serve.ts
// to specific OTel types.
const _pendingRequestContexts = new Map<
  string,
  {
    context: ActiveTelemetryContext;
    installedAt: number;
  }
>();
const _PENDING_REQUEST_TTL_MS = 5 * 60 * 1e3;
const _MAX_PENDING_REQUEST_CONTEXTS = 1e4;

/**
 * Stashes a trace context under `requestId` so a handler can adopt it once via
 * `consumeRequestContext`. Bounded to 10,000 entries with 5-minute TTL eviction.
 */
export function installRequestContext(requestId: string, context: ActiveTelemetryContext): void {
  if (_pendingRequestContexts.size >= _MAX_PENDING_REQUEST_CONTEXTS) {
    const now = Date.now();
    for (const [id, entry] of _pendingRequestContexts) {
      if (now - entry.installedAt > _PENDING_REQUEST_TTL_MS) {
        _pendingRequestContexts.delete(id);
        if (_pendingRequestContexts.size < _MAX_PENDING_REQUEST_CONTEXTS) break;
      }
    }
    if (_pendingRequestContexts.size >= _MAX_PENDING_REQUEST_CONTEXTS) {
      _pendingRequestContexts.delete(_pendingRequestContexts.keys().next().value!);
    }
  }
  _pendingRequestContexts.set(requestId, {
    context,
    installedAt: Date.now(),
  });
}

/** Removes and returns the context previously stashed for `requestId`, or `null`. */
export function consumeRequestContext(requestId: string): ActiveTelemetryContext | null {
  const entry = _pendingRequestContexts.get(requestId) ?? null;
  _pendingRequestContexts.delete(requestId);
  return entry?.context ?? null;
}
