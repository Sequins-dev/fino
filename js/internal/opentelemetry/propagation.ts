/**
 * internal:opentelemetry/propagation — W3C Trace Context and Baggage propagation.
 *
 * Implements `Baggage`, `TextMapPropagator`, `W3CTraceContextPropagator`,
 * carrier adapters (`defaultCarrierApiFor`, `carrierApiFor`, `snapshotCarrier`),
 * and the global `Propagation` facade. W3C `traceparent`/`tracestate` parsing,
 * validation, and formatting delegate directly to the single spec-complete
 * codec in `internal:diagnostics`.
 *
 * @see https://www.w3.org/TR/trace-context/
 * @see https://www.w3.org/TR/baggage/
 * @internal
 */
import { formatTraceparent, parseTraceparent, parseTracestate } from '../diagnostics.ts';
import type { CarrierApi, CarrierLike, TraceContext } from './types.ts';

function readCarrierValue(carrier: unknown, key: string): unknown {
  const record = carrier as Record<string, unknown> | null | undefined;
  return record?.[key];
}

function writeCarrierValue(carrier: unknown, key: string, value: unknown): void {
  (carrier as Record<string, unknown>)[key] = value;
}

/**
 * An immutable W3C baggage set — string key/value pairs propagating alongside trace context.
 *
 * Every mutating operation (`set`, `delete`) returns a new `Baggage` instance
 * so instances are safe to share across async scopes.
 *
 * @see https://www.w3.org/TR/baggage/
 */
export class Baggage {
  #entries: Map<string, string>;

  /** Creates a baggage set from an initial record of entries, defaulting to empty. */
  constructor(entries: Record<string, string> = {}) {
    this.#entries = new Map(Object.entries(entries));
  }

  /** Returns the value for `key`, or `undefined` when absent. */
  get(key: string): string | undefined {
    return this.#entries.get(key);
  }

  /** Returns a new `Baggage` with `key` set to `value`, leaving the receiver unchanged. */
  set(key: string, value: string): Baggage {
    const next = new Baggage(Object.fromEntries(this.#entries));
    next.#entries.set(key, value);
    return next;
  }

  /** Returns a new `Baggage` without `key`, leaving the receiver unchanged. */
  delete(key: string): Baggage {
    const next = new Baggage(Object.fromEntries(this.#entries));
    next.#entries.delete(key);
    return next;
  }

  /** Returns an iterator over `[key, value]` pairs in insertion order. */
  entries() {
    return this.#entries.entries();
  }

  /** Serializes the baggage to a percent-encoded W3C `baggage` header value. */
  toString(): string {
    return [...this.#entries.entries()]
      .map(([key, value]) => `${encodeURIComponent(key)}=${encodeURIComponent(value)}`)
      .join(',');
  }

  /** Returns `true` when the baggage contains no entries. */
  isEmpty(): boolean {
    return this.#entries.size === 0;
  }

  /**
   * Parses a W3C `baggage` header string into an immutable `Baggage`.
   *
   * Empty, `null`, or `undefined` input returns an empty baggage. Segments
   * without `=` are ignored and duplicate keys keep the last value.
   */
  static fromString(text: string | null | undefined): Baggage {
    if (!text) return new Baggage();
    const entries: Record<string, string> = {};
    for (const part of text.split(',')) {
      const trimmed = part.trim();
      if (!trimmed) continue;
      const index = trimmed.indexOf('=');
      if (index === -1) continue;
      const key = decodeURIComponent(trimmed.slice(0, index));
      const value = decodeURIComponent(trimmed.slice(index + 1));
      entries[key] = value;
    }
    return new Baggage(entries);
  }
}

/**
 * Base class for text-map propagators — a no-op default that subclasses override.
 */
export class TextMapPropagator {
  /** Injects trace context into `carrier`. No-op on the base class. */
  inject<TCarrier = CarrierLike>(
    _carrier: TCarrier,
    _context: TraceContext | null | undefined,
    _carrierApi?: CarrierApi<TCarrier>,
  ): void {}

  /** Extracts trace context from `carrier`. Always returns `null` on the base class. */
  extract<TCarrier = CarrierLike>(
    _carrier: TCarrier,
    _carrierApi?: CarrierApi<TCarrier>,
  ): TraceContext | null {
    return null;
  }
}

/**
 * Picks a `CarrierApi` for `carrier`, preferring `get`/`set` methods (as on
 * `Headers` or `Map`) and falling back to plain object property access.
 */
export function defaultCarrierApiFor<TCarrier extends CarrierLike>(
  carrier: TCarrier,
): CarrierApi<TCarrier> {
  if (carrier && typeof carrier.get === 'function' && typeof carrier.set === 'function') {
    return {
      get(target, key) {
        return target.get!(key);
      },
      set(target, key, value) {
        target.set!(key, value);
      },
      keys(target) {
        if (typeof target.keys === 'function') return [...target.keys()];
        return [];
      },
    };
  }
  return {
    get(target, key) {
      return readCarrierValue(target, key);
    },
    set(target, key, value) {
      writeCarrierValue(target, key, value);
    },
    keys(target) {
      return Object.keys((target as object | null | undefined) || {});
    },
  };
}

/** Returns `carrierApi` when provided, otherwise derives one via `defaultCarrierApiFor`. */
export function carrierApiFor<TCarrier>(
  carrier: TCarrier,
  carrierApi?: CarrierApi<TCarrier>,
): CarrierApi<TCarrier> {
  return carrierApi || (defaultCarrierApiFor(carrier as CarrierLike) as CarrierApi<TCarrier>);
}

/** Copies every key/value from `carrier` into a plain record snapshot. */
export function snapshotCarrier<TCarrier extends CarrierLike>(
  carrier: TCarrier,
  carrierApi?: CarrierApi<TCarrier>,
): Record<string, unknown> {
  const api = carrierApiFor(carrier, carrierApi);
  const out: Record<string, unknown> = {};
  for (const key of api.keys(carrier)) {
    out[key] = api.get(carrier, key);
  }
  return out;
}

let activeSpanContextGetter: () => TraceContext | null = () => null;
let _globalPropagator: TextMapPropagator | null = null;

/**
 * Installs the callback that resolves the currently active span's trace context
 * when `Propagation.inject` is called without an explicit context.
 */
export function registerActiveSpanContextGetter(getter: () => TraceContext | null): void {
  activeSpanContextGetter = getter;
}

/**
 * Process-global propagation facade used to inject and extract trace context.
 *
 * `getPropagator` lazily creates a `W3CTraceContextPropagator` on first use.
 */
export const Propagation = {
  getPropagator(): TextMapPropagator {
    if (_globalPropagator === null) _globalPropagator = new W3CTraceContextPropagator();
    return _globalPropagator;
  },
  setPropagator(propagator: TextMapPropagator): void {
    _globalPropagator = propagator;
  },
  inject<TCarrier = CarrierLike>(
    carrier: TCarrier,
    context?: TraceContext | null,
    carrierApi?: CarrierApi<TCarrier>,
  ): void {
    this.getPropagator().inject(carrier, context || activeSpanContextGetter(), carrierApi);
  },
  extract<TCarrier = CarrierLike>(
    carrier: TCarrier,
    carrierApi?: CarrierApi<TCarrier>,
  ): TraceContext | null {
    return this.getPropagator().extract(carrier, carrierApi);
  },
};

/**
 * Propagator implementing W3C `traceparent`, `tracestate`, and `baggage` headers.
 *
 * Uses the unified W3C Trace Context codec from `internal:diagnostics`:
 * injects version-`00` `traceparent`, validates `traceparent` length limits,
 * future-version `'-'` boundaries, and lowercase hex rules, and validates and
 * bounds `tracestate` list members on extraction.
 *
 * @see https://www.w3.org/TR/trace-context/
 */
export class W3CTraceContextPropagator extends TextMapPropagator {
  /** Writes W3C `traceparent` and optional `tracestate`/`baggage` values into `carrier`. */
  inject<TCarrier = CarrierLike>(
    carrier: TCarrier,
    context: TraceContext | null | undefined,
    carrierApi?: CarrierApi<TCarrier>,
  ): void {
    if (!context?.traceId || !context?.spanId) return;
    const api = carrierApiFor(carrier, carrierApi);
    api.set(
      carrier,
      'traceparent',
      formatTraceparent(context.traceId, context.spanId, context.traceFlags ?? 0),
    );
    if (context.traceState) api.set(carrier, 'tracestate', String(context.traceState));
    if (context.baggage instanceof Baggage && !context.baggage.isEmpty()) {
      api.set(carrier, 'baggage', context.baggage.toString());
    }
  }

  /**
   * Reads W3C trace context from `traceparent`, optional `tracestate`, and
   * optional `baggage`.
   *
   * Returns `null` when `traceparent` is missing or malformed (including
   * length over `MAX_TRACEPARENT_LENGTH`, reserved version `ff`, all-zero IDs,
   * trailing content on v00, or a future version missing the `'-'` boundary).
   * Invalid `tracestate` headers are ignored per the W3C Trace Context spec.
   */
  extract<TCarrier = CarrierLike>(
    carrier: TCarrier,
    carrierApi?: CarrierApi<TCarrier>,
  ): TraceContext | null {
    const api = carrierApiFor(carrier, carrierApi);
    const parsed = parseTraceparent(api.get(carrier, 'traceparent'));
    if (parsed === null) return null;
    const traceState = parseTracestate(api.get(carrier, 'tracestate'));
    const baggage = api.get(carrier, 'baggage');
    return {
      traceId: parsed.traceId,
      spanId: parsed.spanId,
      traceFlags: parsed.traceFlags,
      ...(traceState !== undefined ? { traceState } : {}),
      ...(typeof baggage === 'string' && baggage ? { baggage: Baggage.fromString(baggage) } : {}),
    };
  }
}
