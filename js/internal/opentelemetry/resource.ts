/**
 * internal:opentelemetry/resource — resources, base providers, attributes, IDs, and topic helpers.
 *
 * Defines `Resource`, `BaseProvider`, attribute normalization/limiting, scope
 * helpers, OTel topic naming, wall-clock nanosecond timestamps, random hex IDs,
 * and `fino:bytes`-backed binary helpers (`hexToBytes`, `bytesEqual`).
 *
 * @see https://opentelemetry.io/docs/specs/otel/resource/sdk/
 * @internal
 */
import { decodeHex, encodeHex, equalBytes } from 'fino:bytes';
import { topic } from '../../context/topic.ts';
import { runtimeEvent, runtimeTopicName } from '../diagnostics.ts';
import type {
  Attributes,
  ProviderOptions,
  ResourceOptions,
  ScopeInfo,
  SignalName,
} from './types.ts';

export { topic } from '../../context/topic.ts';

const DEFAULT_RESOURCE_ATTRIBUTES: Attributes = {
  'service.name': 'unknown_service',
  'telemetry.sdk.name': 'fino',
  'telemetry.sdk.language': 'javascript',
};

/**
 * Coerces a value to a plain record, tolerating nullish input but rejecting non-objects.
 *
 * Returns an empty object for `null`/`undefined`, returns the value unchanged
 * when it is a non-array object, and throws a `TypeError` naming `kind` for
 * primitives and arrays.
 */
export function requireRecord(kind: string, value: unknown): Record<string, unknown> {
  if (value == null) return {};
  if (typeof value !== 'object' || Array.isArray(value)) {
    throw new TypeError(`${kind} must be an object`);
  }
  return value as Record<string, unknown>;
}

/** Version stamp written into the `schemaVersion` field of runtime event payloads. */
export const OTEL_SCHEMA_VERSION = 1;

/** Frozen catalog of valid topic suffixes for each signal family. */
export const OTEL_TOPIC_SUFFIXES = Object.freeze({
  trace: Object.freeze(['start', 'end', 'error', 'event', 'attribute', 'link', 'status', 'rename']),
  log: Object.freeze(['emit', 'debug', 'info', 'warn', 'error']),
  metric: Object.freeze(['record', 'observe']),
  runtime: Object.freeze(['start', 'end', 'error']),
});

/**
 * Returns the current wall-clock time as Unix-epoch nanoseconds.
 *
 * Combines `performance.timeOrigin` with `performance.now()` for sub-millisecond
 * resolution and scales to nanoseconds.
 */
export function nowUnixNano(): number {
  return (performance.timeOrigin + performance.now()) * 1e6;
}

const RANDOM_POOL_SIZE = 4096;
let randomPool: Uint8Array<ArrayBuffer> | null = null;
let randomPoolOffset = RANDOM_POOL_SIZE;

/**
 * Generates a cryptographically random lowercase hex string of `length` characters.
 */
export function randomHex(length: number): string {
  if (length <= 0) return '';
  const byteLen = (length + 1) >> 1;
  let slice: Uint8Array;
  if (byteLen <= RANDOM_POOL_SIZE) {
    if (randomPool === null) randomPool = new Uint8Array(RANDOM_POOL_SIZE);
    if (randomPoolOffset + byteLen > RANDOM_POOL_SIZE) {
      crypto.getRandomValues(randomPool);
      randomPoolOffset = 0;
    }
    slice = randomPool.subarray(randomPoolOffset, randomPoolOffset + byteLen);
    randomPoolOffset += byteLen;
  } else {
    slice = crypto.getRandomValues(new Uint8Array(byteLen));
  }
  const out = encodeHex(slice);
  return out.length === length ? out : out.slice(0, length);
}

/** Percent-encodes a value for safe use as a single colon-delimited topic segment. */
export function encodeSegment(value: unknown): string {
  return encodeURIComponent(String(value));
}

/**
 * Validates and trims a required name string, throwing a `TypeError` naming
 * `kind` when the result is blank.
 */
export function requireNonEmptyName(kind: string, value: unknown): string {
  const name = String(value ?? '').trim();
  if (!name) throw new TypeError(`${kind} name must be a non-empty string`);
  return name;
}

/** Renders a scope as a topic segment, appending `@version` when a version is present. */
export function scopeSegment(scope: ScopeInfo): string {
  const name = encodeSegment(scope.name);
  return scope.version ? `${name}@${encodeSegment(scope.version)}` : name;
}

/**
 * Builds a validated `ScopeInfo`, omitting empty optional fields and shallow-copying attributes.
 */
export function normalizeScope(
  name: string,
  version?: string,
  schemaUrl?: string | null,
  attributes?: Attributes,
  droppedAttributesCount?: number,
): ScopeInfo {
  return {
    name: requireNonEmptyName('scope', name),
    ...(version ? { version } : {}),
    ...(schemaUrl ? { schemaUrl } : {}),
    ...(attributes ? { attributes: { ...attributes } } : {}),
    ...(droppedAttributesCount ? { droppedAttributesCount } : {}),
  };
}

/**
 * Computes the topic names a scoped signal publishes to: always the bare
 * `otel:<signal>:<name>` form, plus `otel:<signal>:<name>@<version>` when versioned.
 */
export function topicNames(signal: string, scope: ScopeInfo, ...suffixes: string[]): string[] {
  const names = [`otel:${signal}:${encodeSegment(scope.name)}`];
  if (scope.version) names.push(`otel:${signal}:${scopeSegment(scope)}`);
  const out: string[] = [];
  for (const name of names) {
    if (suffixes.length === 0) {
      out.push(name);
    } else {
      out.push(`${name}:${suffixes.map(encodeSegment).join(':')}`);
    }
  }
  return out;
}

/** Publishes one payload synchronously to every topic derived by `topicNames`. */
export function publishScoped<TPayload>(
  signal: SignalName,
  scope: ScopeInfo,
  suffixes: string[],
  payload: TPayload,
): void {
  for (const name of topicNames(signal, scope, ...suffixes)) {
    topic<TPayload>(name).publish(payload);
  }
}

/**
 * Decodes a hex string into a fixed-size byte array, left-padding or truncating to fit.
 *
 * Uses `decodeHex` from `fino:bytes` for valid hex input and falls back to
 * zero-filling invalid byte pairs without throwing.
 */
export function hexToBytes(hex: string, size: number): Uint8Array {
  const value = (hex || '').padStart(size * 2, '0').slice(0, size * 2);
  try {
    return decodeHex(value);
  } catch {
    const out = new Uint8Array(size);
    for (let i = 0; i < size; i++) {
      out[i] = parseInt(value.slice(i * 2, i * 2 + 2), 16) || 0;
    }
    return out;
  }
}

/**
 * Compares two byte arrays for equal length and identical contents via `equalBytes`.
 */
export function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  return equalBytes(a, b);
}

/**
 * An immutable description of the entity producing telemetry.
 *
 * Holds a copied attribute map plus optional entity references, a schema URL,
 * and a dropped-attribute count. Every getter returns a defensive copy so a
 * `Resource` cannot be mutated after construction. Prefer `normalizeResource`
 * to build one with the default SDK attributes merged in.
 */
export class Resource {
  #attributes: Attributes;
  #droppedAttributesCount: number;
  #entityRefs: Array<{
    schemaUrl?: string;
    type?: string;
    idKeys: string[];
  }>;
  #schemaUrl: string | null;

  /** Builds a resource from an attribute map and optional secondary options. */
  constructor(attributes: Attributes = {}, options: ResourceOptions = {}) {
    this.#attributes = { ...attributes };
    this.#droppedAttributesCount = options.droppedAttributesCount || 0;
    this.#entityRefs = Array.isArray(options.entityRefs)
      ? options.entityRefs.map((ref) => ({
          ...(ref.schemaUrl ? { schemaUrl: ref.schemaUrl } : {}),
          ...(ref.type ? { type: ref.type } : {}),
          idKeys: Array.isArray(ref.idKeys) ? [...ref.idKeys] : [],
        }))
      : [];
    this.#schemaUrl = options.schemaUrl || null;
  }

  /** A fresh shallow copy of the resource's attributes. */
  get attributes(): Attributes {
    return { ...this.#attributes };
  }

  /** Number of attributes dropped before this resource was constructed, or `0`. */
  get droppedAttributesCount(): number {
    return this.#droppedAttributesCount;
  }

  /** A deep copy of the resource's entity references. */
  get entityRefs(): Array<{
    schemaUrl?: string;
    type?: string;
    idKeys: string[];
  }> {
    return this.#entityRefs.map((ref) => ({
      ...(ref.schemaUrl ? { schemaUrl: ref.schemaUrl } : {}),
      ...(ref.type ? { type: ref.type } : {}),
      idKeys: [...ref.idKeys],
    }));
  }

  /** Semantic-convention schema URL for this resource, or `null` if unset. */
  get schemaUrl(): string | null {
    return this.#schemaUrl;
  }
}

/**
 * Coerces any resource-ish input into a `Resource` with the default SDK attributes merged in.
 */
export function normalizeResource(resource?: Resource | Attributes | null): Resource {
  if (resource instanceof Resource) {
    return new Resource(
      {
        ...DEFAULT_RESOURCE_ATTRIBUTES,
        ...resource.attributes,
      },
      {
        droppedAttributesCount: resource.droppedAttributesCount,
        entityRefs: resource.entityRefs,
        schemaUrl: resource.schemaUrl,
      },
    );
  }
  return new Resource({
    ...DEFAULT_RESOURCE_ATTRIBUTES,
    ...(resource || {}),
  });
}

/** Shallow-merges two attribute maps into a fresh object, with `b` winning on conflicts. */
export function mergeAttributes(a?: Attributes, b?: Attributes): Attributes {
  return {
    ...(a || {}),
    ...(b || {}),
  };
}

/**
 * Shared base for the tracer, meter, and logger providers, holding a normalized `Resource`.
 */
export class BaseProvider {
  #resource: Resource;

  /** Normalizes `options.resource` into a `Resource`, defaulting to the SDK resource. */
  constructor(options: ProviderOptions = {}) {
    this.#resource = normalizeResource(options.resource);
  }

  /** The normalized resource describing the entity this provider produces telemetry for. */
  get resource(): Resource {
    return this.#resource;
  }
}

/**
 * Truncates a string attribute value (or string elements of an array) to `limit` characters.
 */
export function truncateAttributeValue(value: unknown, limit: number): unknown {
  if (!Number.isFinite(limit) || limit <= 0) return value;
  if (typeof value === 'string') return value.slice(0, limit);
  if (Array.isArray(value)) {
    return value.map((v) => (typeof v === 'string' ? v.slice(0, limit) : v));
  }
  return value;
}

/**
 * Applies attribute count and value-length limits, returning kept attributes and dropped count.
 */
export function limitAttributeEntries(
  attributes: Attributes,
  limits: {
    attributeCountLimit?: number;
    attributeValueLengthLimit?: number;
  },
): {
  attrs: Attributes;
  dropped: number;
} {
  const entries = Object.entries(attributes || {});
  const limit = limits.attributeCountLimit ?? Number.POSITIVE_INFINITY;
  const kept = Number.isFinite(limit) ? entries.slice(0, limit) : entries;
  const out: Attributes = {};
  for (const [key, value] of kept) {
    out[key] = truncateAttributeValue(
      value,
      limits.attributeValueLengthLimit ?? Number.POSITIVE_INFINITY,
    );
  }
  return {
    attrs: out,
    dropped: entries.length - kept.length,
  };
}

/** Builds the single versioned topic name for a scoped signal (`otel:<signal>:<scopeSegment>[:<suffixes>]`). */
export function otelTopic(signal: string, scope: ScopeInfo, ...suffixes: string[]): string {
  const parts = [`otel:${signal}:${scopeSegment(scope)}`];
  if (suffixes.length > 0) parts.push(suffixes.map(encodeSegment).join(':'));
  return parts.join(':');
}

/** Builds the topic name for a runtime instrumentation event (`otel:runtime:<domain>:<operation>:<phase>`). */
export function otelRuntimeTopic(domain: string, operation: string, phase: string): string {
  return runtimeTopicName(domain, operation, phase);
}

/** Wraps a runtime event payload with standard envelope fields for publishing. */
export function otelRuntimeEvent<TPayload extends Record<string, unknown>>(
  domain: string,
  operation: string,
  phase: string,
  payload: TPayload = {} as TPayload,
): TPayload & {
  schemaVersion: number;
  topic: string;
  family: string;
  domain: string;
  operation: string;
  phase: string;
  correlationId: unknown;
} {
  return runtimeEvent(domain, operation, phase, payload);
}
