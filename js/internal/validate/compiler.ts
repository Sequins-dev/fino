/**
 * internal:validate/compiler — JSON Schema closure compiler, `CompiledValidator`,
 * `ValidationError`, and schema normalization helpers.
 *
 * Re-exported publicly by `fino:validate`.
 *
 * @internal
 */
import { deepEqual } from 'internal:value/equal';

/**
 * JSON-Schema-shaped object accepted by validators and builders.
 *
 * This type is intentionally broad because callers can pass raw JSON Schema
 * objects or builder output. Unsupported JSON Schema keywords are preserved in
 * the object but ignored by this validator.
 *
 * ```ts no_run
 * import type { JsonSchema } from 'fino:validate';
 *
 * const schema: JsonSchema = { type: 'string', minLength: 1 };
 * ```
 */
export type JsonSchema = Record<string, unknown>;

/**
 * Any valid JSON Schema node: either a schema object or a boolean schema
 * (`true` accepts every value; `false` rejects every value; Core §4.3.2).
 */
export type JsonSchemaNode = JsonSchema | boolean;

/**
 * One validation failure at a concrete input path.
 *
 * Issues are collected during traversal and attached to `ValidationError`.
 * `safeParse()` also exposes the array directly for callers that do not want to
 * inspect the error object.
 *
 * ```ts no_run
 * import type { ValidationIssue } from 'fino:validate';
 *
 * const issue: ValidationIssue = { path: 'name', keyword: 'minLength', message: 'too short' };
 * ```
 */
export interface ValidationIssue {
  /**
   * Dotted path to the invalid value; empty string means the root value.
   *
   * Array indexes use bracket notation, such as `items[0]`.
   */
  path: string;
  /**
   * Human-readable diagnostic.
   *
   * Messages are intended for developer diagnostics and simple application
   * errors; localize or rewrite them before exposing them in user-facing UI.
   */
  message: string;
  /**
   * JSON Schema keyword or fino refinement that failed.
   *
   * Examples include `type`, `required`, `minimum`, `anyOf`, and `refine`.
   */
  keyword: string;
  /**
   * The received value, when useful for diagnostics.
   *
   * Some issues omit this field, such as missing required properties where the
   * value is `undefined`.
   */
  value?: unknown;
}

/**
 * Successful `safeParse()` result.
 *
 * The discriminant is `success: true`; `value` contains the parsed value with
 * defaults applied.
 */
export interface SafeParseSuccess<T = unknown> {
  /** Success discriminant. */
  success: true;
  /** Parsed value, including applied defaults. */
  value: T;
}

/**
 * Failed `safeParse()` result.
 *
 * The discriminant is `success: false`; `error` and `issues` describe all
 * validation failures found during traversal.
 */
export interface SafeParseFailure {
  /** Failure discriminant. */
  success: false;
  /** Error object containing the same issues. */
  error: ValidationError;
  /** Individual validation issues. */
  issues: ValidationIssue[];
}

export type ValidatorFn = (
  value: unknown,
  path: string,
) => {
  value: unknown;
  issues: ValidationIssue[];
};

export type Refinement = {
  fn: (value: unknown) => boolean;
  message: string;
};

export const refinementsSymbol = Symbol('fino.validate.refinements');

/**
 * Error thrown by `parse()` when validation fails.
 *
 * The message summarizes all issues as `path: message` pairs. Use the `issues`
 * property for structured handling. `safeParse()` returns this error instead of
 * throwing it.
 *
 * ```ts no_run
 * import { ValidationError, parse, v } from 'fino:validate';
 *
 * try {
 *   parse(v.string(), 123);
 * } catch (error) {
 *   if (error instanceof ValidationError) error.issues;
 * }
 * ```
 */
export class ValidationError extends Error {
  /** All validation issues found during traversal. */
  issues: ValidationIssue[];

  /**
   * Create a validation error from collected issues.
   *
   * The error name is set to `ValidationError`, and the message is built from
   * the issue paths and messages.
   */
  constructor(issues: ValidationIssue[]) {
    super(
      `Validation failed: ${issues.map((item) => `${item.path || '<root>'}: ${item.message}`).join('; ')}`,
    );
    this.name = 'ValidationError';
    this.issues = issues;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Detect a builder or compiled validator structurally so instances created in
 * another Realm still normalize to their underlying `schema` value.
 */
export function isSchemaBuilderLike(value: unknown): value is { schema: JsonSchemaNode } {
  if (value === null || typeof value !== 'object') return false;
  const candidate = value as Record<string, unknown>;
  return (
    (typeof candidate.schema === 'boolean' ||
      (candidate.schema !== null && typeof candidate.schema === 'object')) &&
    typeof candidate.parse === 'function' &&
    typeof candidate.safeParse === 'function'
  );
}

/**
 * Normalize a schema builder, compiled validator, or plain object into JSON
 * Schema.
 *
 * Detection is structural so builders created by another Realm's copy of this
 * module still normalize: any object shaped like a builder or validator unwraps
 * to its `.schema`; anything else is assumed to already be JSON Schema and is
 * returned unchanged.
 */
export function normalizeSchema(schema: unknown): JsonSchema {
  if (isSchemaBuilderLike(schema)) return schema.schema as JsonSchema;
  return schema as JsonSchema;
}

/**
 * Validate that `schema` is a JSON Schema object, boolean schema (Core §4.3.2),
 * or builder and return its canonical schema node.
 */
export function schemaNodeOf(schema: unknown): JsonSchemaNode {
  if (typeof schema === 'boolean') return schema;
  if (isSchemaBuilderLike(schema)) return schema.schema;
  if (isRecord(schema)) return schema;
  throw new Error('Expected JSON Schema object or boolean');
}

/** Validate that `schema` is a JSON Schema object, boolean schema, or builder and return it. */
export function schemaOf(schema: unknown): JsonSchema {
  return schemaNodeOf(schema) as JsonSchema;
}

const jsonEqualOptions = {
  // JSON Schema treats -0 and 0 as equal and NaN as unequal to itself.
  samePrimitive: (left: unknown, right: unknown): boolean => left === right,
};

function hasOwn(obj: object, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(obj, key);
}

function schemaType(schema: JsonSchema): string | string[] | undefined {
  const type = schema.type;
  if (Array.isArray(type) && type.every((item) => typeof item === 'string')) return type;
  return typeof type === 'string' ? type : undefined;
}

function typeMatches(value: unknown, type: string): boolean {
  switch (type) {
    case 'string':
      return typeof value === 'string';
    case 'number':
      return typeof value === 'number' && Number.isFinite(value);
    case 'integer':
      return Number.isInteger(value);
    case 'boolean':
      return typeof value === 'boolean';
    case 'null':
      return value === null;
    case 'array':
      return Array.isArray(value);
    case 'object':
      return isRecord(value);
    default:
      return true;
  }
}

function compileTypeCheck(type: string | string[]): (value: unknown) => boolean {
  if (!Array.isArray(type)) {
    switch (type) {
      case 'string':
        return (v) => typeof v === 'string';
      case 'number':
        return (v) => typeof v === 'number' && Number.isFinite(v);
      case 'integer':
        return (v) => Number.isInteger(v);
      case 'boolean':
        return (v) => typeof v === 'boolean';
      case 'null':
        return (v) => v === null;
      case 'array':
        return (v) => Array.isArray(v);
      case 'object':
        return isRecord;
      default:
        return () => true;
    }
  }
  const list = type;
  return (v) => {
    for (let i = 0; i < list.length; i++) {
      if (typeMatches(v, list[i]!)) return true;
    }
    return false;
  };
}

/** Count Unicode code points (RFC 8259 / Validation §§6.3.1–6.3.2) without allocating. */
function codePointLength(str: string): number {
  let count = 0;
  for (let i = 0; i < str.length; i++) {
    const code = str.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff && i + 1 < str.length) {
      const next = str.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) i++;
    }
    count++;
  }
  return count;
}

function parseDecimal(n: number): { digits: bigint; exp: number } {
  const raw = Math.abs(n).toString().toLowerCase();
  let mantissa = raw;
  let exp = 0;
  const eIdx = raw.indexOf('e');
  if (eIdx !== -1) {
    mantissa = raw.slice(0, eIdx);
    exp = Number.parseInt(raw.slice(eIdx + 1), 10);
  }
  const dotIdx = mantissa.indexOf('.');
  if (dotIdx !== -1) {
    exp -= mantissa.length - dotIdx - 1;
    mantissa = mantissa.slice(0, dotIdx) + mantissa.slice(dotIdx + 1);
  }
  return { digits: BigInt(mantissa), exp };
}

/** Exact decimal multiple check (Validation §6.2.1), avoiding IEEE-754 division drift. */
function isMultipleOf(value: number, divisor: number): boolean {
  if (!Number.isFinite(value) || !Number.isFinite(divisor) || divisor <= 0) return false;
  if (value === 0) return true;
  if (Math.abs(value) < divisor) return false;
  if (Number.isSafeInteger(value) && Number.isSafeInteger(divisor)) {
    return value % divisor === 0;
  }
  const v = parseDecimal(value);
  const d = parseDecimal(divisor);
  const shift = v.exp - d.exp;
  if (shift >= 0) {
    return (v.digits * 10n ** BigInt(shift)) % d.digits === 0n;
  }
  return v.digits % (d.digits * 10n ** BigInt(-shift)) === 0n;
}

function hasUniqueItems(items: unknown[]): boolean {
  if (items.length <= 1) return true;
  const primitives = new Set<unknown>();
  const objects: unknown[] = [];
  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    if (item === null || typeof item !== 'object') {
      if (Number.isNaN(item)) continue;
      const key = Object.is(item, -0) ? 0 : item;
      if (primitives.has(key)) return false;
      primitives.add(key);
    } else {
      for (let j = 0; j < objects.length; j++) {
        if (deepEqual(objects[j], item, jsonEqualOptions)) return false;
      }
      objects.push(item);
    }
  }
  return true;
}

function isLeapYear(year: number): boolean {
  return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
}

function daysInMonth(year: number, month: number): number {
  switch (month) {
    case 2:
      return isLeapYear(year) ? 29 : 28;
    case 4:
    case 6:
    case 9:
    case 11:
      return 30;
    default:
      return 31;
  }
}

function isValidDateParts(year: number, month: number, day: number): boolean {
  return month >= 1 && month <= 12 && day >= 1 && day <= daysInMonth(year, month);
}

function isValidTimeParts(
  hour: number,
  minute: number,
  second: number,
  tzSign: string | undefined,
  tzHour: number,
  tzMinute: number,
): boolean {
  if (hour > 23 || minute > 59 || second > 60) return false;
  if (tzSign !== undefined && (tzHour > 23 || tzMinute > 59)) return false;
  if (second === 60) {
    // RFC 3339 leap second is valid only at 23:59 UTC after applying the offset.
    let utcMinutes = hour * 60 + minute;
    if (tzSign === '+') utcMinutes -= tzHour * 60 + tzMinute;
    else if (tzSign === '-') utcMinutes += tzHour * 60 + tzMinute;
    utcMinutes = ((utcMinutes % 1440) + 1440) % 1440;
    if (utcMinutes !== 23 * 60 + 59) return false;
  }
  return true;
}

function isValidDate(value: string): boolean {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (match === null) return false;
  return isValidDateParts(Number(match[1]), Number(match[2]), Number(match[3]));
}

function isValidTime(value: string): boolean {
  const match = /^(\d{2}):(\d{2}):(\d{2})(?:\.\d+)?(?:([Zz])|([+-])(\d{2}):(\d{2}))$/.exec(value);
  if (match === null) return false;
  const tzSign = match[5];
  return isValidTimeParts(
    Number(match[1]),
    Number(match[2]),
    Number(match[3]),
    tzSign,
    tzSign !== undefined ? Number(match[6]) : 0,
    tzSign !== undefined ? Number(match[7]) : 0,
  );
}

function isValidDateTime(value: string): boolean {
  const match =
    /^(\d{4})-(\d{2})-(\d{2})[Tt](\d{2}):(\d{2}):(\d{2})(?:\.\d+)?(?:([Zz])|([+-])(\d{2}):(\d{2}))$/.exec(
      value,
    );
  if (match === null) return false;
  if (!isValidDateParts(Number(match[1]), Number(match[2]), Number(match[3]))) return false;
  const tzSign = match[8];
  return isValidTimeParts(
    Number(match[4]),
    Number(match[5]),
    Number(match[6]),
    tzSign,
    tzSign !== undefined ? Number(match[9]) : 0,
    tzSign !== undefined ? Number(match[10]) : 0,
  );
}

function isValidIpv4(value: string): boolean {
  if (!/^(?:0|[1-9]\d{0,2})(?:\.(?:0|[1-9]\d{0,2})){3}$/.test(value)) return false;
  const parts = value.split('.');
  return parts.every((part) => Number(part) <= 255);
}

function isValidIpv6(value: string): boolean {
  if (value.length === 0 || value.includes('%') || value.includes(':::')) return false;
  const halves = value.split('::');
  if (halves.length > 2) return false;
  const parseGroups = (side: string, allowIpv4Tail: boolean): number => {
    if (side === '') return 0;
    const parts = side.split(':');
    let count = 0;
    for (let i = 0; i < parts.length; i++) {
      const part = parts[i]!;
      if (allowIpv4Tail && i === parts.length - 1 && part.includes('.')) {
        if (!isValidIpv4(part)) return -1;
        count += 2;
      } else {
        if (!/^[0-9a-fA-F]{1,4}$/.test(part)) return -1;
        count += 1;
      }
    }
    return count;
  };
  if (halves.length === 1) return parseGroups(halves[0]!, true) === 8;
  const left = parseGroups(halves[0]!, false);
  const right = parseGroups(halves[1]!, true);
  if (left < 0 || right < 0) return false;
  // '::' must compress at least one 16-bit group (RFC 4291 §2.2).
  return left + right < 8;
}

const UUID_PATTERN =
  /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;

function formatMatches(value: string, format: string): boolean {
  switch (format) {
    case 'email':
      return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value);
    case 'url':
    case 'uri':
      try {
        new URL(value);
        return true;
      } catch {
        return false;
      }
    case 'uuid':
      return UUID_PATTERN.test(value);
    case 'date-time':
      return isValidDateTime(value);
    case 'date':
      return isValidDate(value);
    case 'time':
      return isValidTime(value);
    case 'ipv4':
      return isValidIpv4(value);
    case 'ipv6':
      return isValidIpv6(value);
    default:
      return true;
  }
}

interface ValidationState {
  basePath: string;
  pathStack: (string | number)[];
  pathLen: number;
  issues: ValidationIssue[] | null;
  probe: boolean;
  failed: boolean;
  activeRefs: Map<string, Set<InternalValidatorFn>> | null;
}

type InternalValidatorFn = (value: unknown, state: ValidationState) => unknown;

const sharedState: ValidationState = {
  basePath: '',
  pathStack: [],
  pathLen: 0,
  issues: null,
  probe: false,
  failed: false,
  activeRefs: null,
};
let sharedStateInUse = false;

function acquireState(basePath: string): ValidationState {
  if (!sharedStateInUse) {
    sharedStateInUse = true;
    sharedState.basePath = basePath;
    sharedState.pathLen = 0;
    sharedState.issues = null;
    sharedState.probe = false;
    sharedState.failed = false;
    sharedState.activeRefs = null;
    return sharedState;
  }
  return {
    basePath,
    pathStack: [],
    pathLen: 0,
    issues: null,
    probe: false,
    failed: false,
    activeRefs: null,
  };
}

function releaseState(state: ValidationState): void {
  if (state === sharedState) {
    state.issues = null;
    state.activeRefs = null;
    state.pathLen = 0;
    sharedStateInUse = false;
  }
}

function formatStatePath(state: ValidationState): string {
  let p = state.basePath;
  const len = state.pathLen;
  const stack = state.pathStack;
  for (let i = 0; i < len; i++) {
    const seg = stack[i]!;
    if (typeof seg === 'number') p = `${p}[${seg}]`;
    else p = p ? `${p}.${seg}` : seg;
  }
  return p;
}

function pushIssue(state: ValidationState, keyword: string, message: string, value: unknown): void {
  if (state.probe) {
    state.failed = true;
    return;
  }
  const item: ValidationIssue = {
    path: formatStatePath(state),
    keyword,
    message,
    value,
  };
  if (state.issues === null) state.issues = [item];
  else state.issues.push(item);
}

function pushChildIssue(
  state: ValidationState,
  key: string | number,
  keyword: string,
  message: string,
  value: unknown,
): void {
  if (state.probe) {
    state.failed = true;
    return;
  }
  state.pathStack[state.pathLen++] = key;
  const p = formatStatePath(state);
  state.pathLen--;
  const item: ValidationIssue = {
    path: p,
    keyword,
    message,
    value,
  };
  if (state.issues === null) state.issues = [item];
  else state.issues.push(item);
}

function runConditional(fn: InternalValidatorFn, value: unknown, state: ValidationState): unknown {
  if (state.probe) {
    const prevFailed = state.failed;
    state.failed = false;
    const next = fn(value, state);
    const subFailed = state.failed;
    state.failed = prevFailed || subFailed;
    return subFailed ? value : next;
  }
  const before = state.issues === null ? 0 : state.issues.length;
  const next = fn(value, state);
  const after = state.issues === null ? 0 : state.issues.length;
  return after === before ? next : value;
}

interface CompilationContext {
  root: JsonSchemaNode;
  cache: Map<JsonSchema, InternalValidatorFn>;
  anchors: Map<string, JsonSchemaNode>;
}

const SCHEMA_MAP_KEYWORDS = ['$defs', 'definitions', 'properties', 'patternProperties'];
const SCHEMA_ARRAY_KEYWORDS = ['allOf', 'anyOf', 'oneOf', 'prefixItems'];
const SCHEMA_SINGLE_KEYWORDS = [
  'additionalProperties',
  'propertyNames',
  'items',
  'contains',
  'not',
  'if',
  'then',
  'else',
];

function collectAnchors(
  node: unknown,
  anchors: Map<string, JsonSchemaNode>,
  visited: Set<object>,
): void {
  if (!isRecord(node) || visited.has(node)) return;
  visited.add(node);
  if (typeof node.$anchor === 'string' && node.$anchor.length > 0 && !anchors.has(node.$anchor)) {
    anchors.set(node.$anchor, node);
  }
  for (const kw of SCHEMA_MAP_KEYWORDS) {
    const map = node[kw];
    if (isRecord(map)) {
      for (const key of Object.keys(map)) collectAnchors(map[key], anchors, visited);
    }
  }
  for (const kw of SCHEMA_ARRAY_KEYWORDS) {
    const arr = node[kw];
    if (Array.isArray(arr)) {
      for (const item of arr) collectAnchors(item, anchors, visited);
    }
  }
  for (const kw of SCHEMA_SINGLE_KEYWORDS) {
    if (hasOwn(node, kw)) collectAnchors(node[kw], anchors, visited);
  }
}

function decodePointerSegment(segment: string): string {
  let decoded: string;
  try {
    decoded = decodeURIComponent(segment);
  } catch {
    decoded = segment;
  }
  // RFC 6901 §4: replace ~1 before ~0 so ~01 decodes to ~1 rather than /.
  return decoded.replace(/~1/g, '/').replace(/~0/g, '~');
}

function resolveJsonPointer(root: JsonSchemaNode, pointer: string): JsonSchemaNode {
  if (pointer === '') return root;
  if (!pointer.startsWith('/')) {
    throw new Error(`Invalid JSON Pointer: #${pointer}`);
  }
  const segments = pointer.slice(1).split('/');
  let current: unknown = root;
  for (const rawSegment of segments) {
    const segment = decodePointerSegment(rawSegment);
    if (Array.isArray(current)) {
      if (!/^(?:0|[1-9]\d*)$/.test(segment)) {
        throw new Error(`Unresolvable $ref pointer: #${pointer}`);
      }
      const idx = Number(segment);
      if (idx >= current.length) {
        throw new Error(`Unresolvable $ref pointer: #${pointer}`);
      }
      current = current[idx];
    } else if (isRecord(current)) {
      if (!hasOwn(current, segment)) {
        throw new Error(`Unresolvable $ref pointer: #${pointer}`);
      }
      current = current[segment];
    } else {
      throw new Error(`Unresolvable $ref pointer: #${pointer}`);
    }
  }
  if (typeof current === 'boolean' || isRecord(current)) return current;
  throw new Error(`$ref target is not a JSON Schema: #${pointer}`);
}

function resolveLocalRef(ref: string, ctx: CompilationContext): JsonSchemaNode {
  if (ref === '#') return ctx.root;
  if (ref.startsWith('#/')) return resolveJsonPointer(ctx.root, ref.slice(1));
  if (ref.startsWith('#')) {
    const rawAnchor = ref.slice(1);
    let anchorName: string;
    try {
      anchorName = decodeURIComponent(rawAnchor);
    } catch {
      anchorName = rawAnchor;
    }
    const target = ctx.anchors.get(anchorName);
    if (target !== undefined) return target;
    throw new Error(`Unresolvable $ref: ${ref}`);
  }
  throw new Error(`Unsupported external $ref: ${ref}`);
}

const trueSchemaValidator: InternalValidatorFn = (input) => input;

const falseSchemaValidator: InternalValidatorFn = (input, state) => {
  pushIssue(state, 'false', 'value is rejected by false schema', input);
  return input;
};

interface CompiledProperty {
  key: string;
  validate: InternalValidatorFn;
  hasDefault: boolean;
}

function compileNode(node: JsonSchemaNode, ctx: CompilationContext): InternalValidatorFn {
  if (typeof node === 'boolean') {
    return node ? trueSchemaValidator : falseSchemaValidator;
  }
  const cached = ctx.cache.get(node);
  if (cached !== undefined) return cached;

  // Register a lazy indirection before recursing so cyclic $ref graphs terminate.
  let compiled: InternalValidatorFn | null = null;
  const lazyValidator: InternalValidatorFn = (input, state) => compiled!(input, state);
  ctx.cache.set(node, lazyValidator);

  const schema = node;
  const type = schemaType(schema);
  const typeCheck = type !== undefined ? compileTypeCheck(type) : null;
  const typeExpectedMsg =
    type !== undefined ? `expected ${Array.isArray(type) ? type.join(' or ') : type}` : '';

  const hasConst = hasOwn(schema, 'const');
  const constVal = hasConst ? schema.const : undefined;
  const constIsPrimitive = hasConst && (constVal === null || typeof constVal !== 'object');
  const constMsg = hasConst ? `must equal ${JSON.stringify(constVal)}` : '';

  const hasDefault = hasOwn(schema, 'default');
  const defaultVal = hasDefault ? schema.default : undefined;
  const defaultIsPrimitive = hasDefault && (defaultVal === null || typeof defaultVal !== 'object');

  const enumValues = Array.isArray(schema.enum) ? schema.enum : null;
  let enumPrimitives: Set<unknown> | null = null;
  let enumObjects: unknown[] | null = null;
  let enumMsg = '';
  if (enumValues !== null) {
    enumMsg = `must be one of ${enumValues.map((item) => JSON.stringify(item)).join(', ')}`;
    for (let i = 0; i < enumValues.length; i++) {
      const item = enumValues[i];
      if (item === null || typeof item !== 'object') {
        if (Number.isNaN(item)) continue;
        if (enumPrimitives === null) enumPrimitives = new Set();
        enumPrimitives.add(Object.is(item, -0) ? 0 : item);
      } else {
        if (enumObjects === null) enumObjects = [];
        enumObjects.push(item);
      }
    }
  }

  const properties = isRecord(schema.properties) ? schema.properties : null;
  let propertyEntries: CompiledProperty[] | null = null;
  let propertyNameSet: Set<string> | null = null;
  if (properties !== null) {
    const propKeys = Object.keys(properties);
    if (propKeys.length > 0) {
      propertyEntries = [];
      for (let i = 0; i < propKeys.length; i++) {
        const key = propKeys[i]!;
        const propNode = schemaNodeOf(properties[key]);
        propertyEntries.push({
          key,
          validate: compileNode(propNode, ctx),
          hasDefault: isRecord(propNode) && hasOwn(propNode, 'default'),
        });
      }
    }
  }

  const patternPropertyValidators: Array<[RegExp, InternalValidatorFn]> = [];
  if (isRecord(schema.patternProperties)) {
    for (const patternStr of Object.keys(schema.patternProperties)) {
      patternPropertyValidators.push([
        new RegExp(patternStr),
        compileNode(schemaNodeOf(schema.patternProperties[patternStr]), ctx),
      ]);
    }
  }

  const required = Array.isArray(schema.required) ? schema.required.map(String) : null;

  const hasAdditionalProperties = hasOwn(schema, 'additionalProperties');
  const additionalPropertiesFalse = schema.additionalProperties === false;
  const additionalPropertyValidator =
    hasAdditionalProperties &&
    schema.additionalProperties !== false &&
    schema.additionalProperties !== true
      ? compileNode(schemaNodeOf(schema.additionalProperties), ctx)
      : null;

  const needsKeyScan =
    patternPropertyValidators.length > 0 ||
    additionalPropertiesFalse ||
    additionalPropertyValidator !== null;

  if (needsKeyScan && propertyEntries !== null) {
    propertyNameSet = new Set();
    for (let i = 0; i < propertyEntries.length; i++) {
      propertyNameSet.add(propertyEntries[i]!.key);
    }
  }

  const propertyNamesValidator = hasOwn(schema, 'propertyNames')
    ? compileNode(schemaNodeOf(schema.propertyNames), ctx)
    : null;

  const dependentRequired: Array<[string, string[]]> | null = isRecord(schema.dependentRequired)
    ? Object.entries(schema.dependentRequired)
        .filter(([, deps]) => Array.isArray(deps))
        .map(([key, deps]) => [key, (deps as unknown[]).map(String)])
    : null;

  const hasPrefixItems = Array.isArray(schema.prefixItems);
  const prefixSchemas = hasPrefixItems
    ? (schema.prefixItems as unknown[]).map((item) => compileNode(schemaNodeOf(item), ctx))
    : Array.isArray(schema.items)
      ? (schema.items as unknown[]).map((item) => compileNode(schemaNodeOf(item), ctx))
      : null;

  // Core §10.3.1.2: items applies to elements beyond prefixItems (or all elements if no prefixItems).
  const itemValidator =
    hasOwn(schema, 'items') && !Array.isArray(schema.items)
      ? compileNode(schemaNodeOf(schema.items), ctx)
      : null;

  const containsValidator = hasOwn(schema, 'contains')
    ? compileNode(schemaNodeOf(schema.contains), ctx)
    : null;
  const minContains = typeof schema.minContains === 'number' ? schema.minContains : 1;
  const maxContains = typeof schema.maxContains === 'number' ? schema.maxContains : undefined;

  const refStr = typeof schema.$ref === 'string' ? schema.$ref : null;
  const refValidator = refStr !== null ? compileNode(resolveLocalRef(refStr, ctx), ctx) : null;

  const allOf = Array.isArray(schema.allOf)
    ? (schema.allOf as unknown[]).map((item) => compileNode(schemaNodeOf(item), ctx))
    : null;
  const anyOf = Array.isArray(schema.anyOf)
    ? (schema.anyOf as unknown[]).map((item) => compileNode(schemaNodeOf(item), ctx))
    : null;
  const oneOf = Array.isArray(schema.oneOf)
    ? (schema.oneOf as unknown[]).map((item) => compileNode(schemaNodeOf(item), ctx))
    : null;
  const notValidator = hasOwn(schema, 'not') ? compileNode(schemaNodeOf(schema.not), ctx) : null;

  const ifValidator = hasOwn(schema, 'if') ? compileNode(schemaNodeOf(schema.if), ctx) : null;
  const thenValidator =
    ifValidator !== null && hasOwn(schema, 'then')
      ? compileNode(schemaNodeOf(schema.then), ctx)
      : null;
  const elseValidator =
    ifValidator !== null && hasOwn(schema, 'else')
      ? compileNode(schemaNodeOf(schema.else), ctx)
      : null;

  const refinements =
    ((schema as Record<symbol, unknown>)[refinementsSymbol] as Refinement[] | undefined) ?? null;
  const hasRefinements = refinements !== null && refinements.length > 0;
  const patternStr = typeof schema.pattern === 'string' ? schema.pattern : null;
  const pattern = patternStr !== null ? new RegExp(patternStr) : null;
  const minLength = typeof schema.minLength === 'number' ? schema.minLength : undefined;
  const maxLength = typeof schema.maxLength === 'number' ? schema.maxLength : undefined;
  const format = typeof schema.format === 'string' ? schema.format : undefined;
  const minimum = typeof schema.minimum === 'number' ? schema.minimum : undefined;
  const maximum = typeof schema.maximum === 'number' ? schema.maximum : undefined;
  const exclusiveMinimum =
    typeof schema.exclusiveMinimum === 'number' ? schema.exclusiveMinimum : undefined;
  const exclusiveMaximum =
    typeof schema.exclusiveMaximum === 'number' ? schema.exclusiveMaximum : undefined;
  const multipleOf = typeof schema.multipleOf === 'number' ? schema.multipleOf : undefined;
  const minItems = typeof schema.minItems === 'number' ? schema.minItems : undefined;
  const maxItems = typeof schema.maxItems === 'number' ? schema.maxItems : undefined;
  const uniqueItems = schema.uniqueItems === true;
  const minProperties = typeof schema.minProperties === 'number' ? schema.minProperties : undefined;
  const maxProperties = typeof schema.maxProperties === 'number' ? schema.maxProperties : undefined;

  const hasStringChecks =
    minLength !== undefined || maxLength !== undefined || pattern !== null || format !== undefined;
  const hasNumberChecks =
    minimum !== undefined ||
    maximum !== undefined ||
    exclusiveMinimum !== undefined ||
    exclusiveMaximum !== undefined ||
    multipleOf !== undefined;
  const hasArrayChecks =
    minItems !== undefined ||
    maxItems !== undefined ||
    uniqueItems ||
    prefixSchemas !== null ||
    itemValidator !== null ||
    containsValidator !== null;
  const hasObjectChecks =
    propertyEntries !== null ||
    required !== null ||
    minProperties !== undefined ||
    maxProperties !== undefined ||
    needsKeyScan ||
    dependentRequired !== null ||
    propertyNamesValidator !== null;
  const needsPropCount = minProperties !== undefined || maxProperties !== undefined;
  const needsAnyKeyLoop = needsKeyScan || needsPropCount || propertyNamesValidator !== null;

  const validateValue: InternalValidatorFn = (input, state) => {
    let value = input;
    if (value === undefined && hasDefault) {
      value = defaultIsPrimitive ? defaultVal : structuredClone(defaultVal);
    }
    if (hasConst) {
      const constOk = constIsPrimitive
        ? value === constVal
        : deepEqual(value, constVal, jsonEqualOptions);
      if (!constOk) {
        pushIssue(state, 'const', constMsg, value);
      }
    }
    if (enumValues !== null) {
      let enumOk = false;
      if (value === null || typeof value !== 'object') {
        if (enumPrimitives !== null && !Number.isNaN(value)) {
          enumOk = enumPrimitives.has(Object.is(value, -0) ? 0 : value);
        }
      } else if (enumObjects !== null) {
        for (let i = 0; i < enumObjects.length; i++) {
          if (deepEqual(enumObjects[i], value, jsonEqualOptions)) {
            enumOk = true;
            break;
          }
        }
      }
      if (!enumOk) {
        pushIssue(state, 'enum', enumMsg, value);
      }
    }

    let typeFailed = false;
    if (typeCheck !== null && !typeCheck(value)) {
      typeFailed = true;
      pushIssue(state, 'type', typeExpectedMsg, value);
    }

    if (hasStringChecks && typeof value === 'string') {
      if (minLength !== undefined || maxLength !== undefined) {
        if (minLength !== undefined && maxLength === undefined && value.length < minLength) {
          pushIssue(state, 'minLength', `must be at least ${minLength} characters`, value);
        } else if (
          maxLength !== undefined &&
          minLength === undefined &&
          value.length <= maxLength
        ) {
          // UTF-16 code unit count is an upper bound on Unicode code point count.
        } else {
          const len = codePointLength(value);
          if (minLength !== undefined && len < minLength) {
            pushIssue(state, 'minLength', `must be at least ${minLength} characters`, value);
          }
          if (maxLength !== undefined && len > maxLength) {
            pushIssue(state, 'maxLength', `must be at most ${maxLength} characters`, value);
          }
        }
      }
      if (pattern !== null && !pattern.test(value)) {
        pushIssue(state, 'pattern', `must match pattern ${patternStr}`, value);
      }
      if (format !== undefined && !formatMatches(value, format)) {
        pushIssue(state, 'format', `must match format ${format}`, value);
      }
    }

    if (hasNumberChecks && typeof value === 'number') {
      if (minimum !== undefined && value < minimum) {
        pushIssue(state, 'minimum', `must be >= ${minimum}`, value);
      }
      if (maximum !== undefined && value > maximum) {
        pushIssue(state, 'maximum', `must be <= ${maximum}`, value);
      }
      if (exclusiveMinimum !== undefined && value <= exclusiveMinimum) {
        pushIssue(state, 'exclusiveMinimum', `must be > ${exclusiveMinimum}`, value);
      }
      if (exclusiveMaximum !== undefined && value >= exclusiveMaximum) {
        pushIssue(state, 'exclusiveMaximum', `must be < ${exclusiveMaximum}`, value);
      }
      if (multipleOf !== undefined && !isMultipleOf(value, multipleOf)) {
        pushIssue(state, 'multipleOf', `must be a multiple of ${multipleOf}`, value);
      }
    }

    if (hasArrayChecks && Array.isArray(value)) {
      const len = value.length;
      if (minItems !== undefined && len < minItems) {
        pushIssue(state, 'minItems', `must contain at least ${minItems} items`, value);
      }
      if (maxItems !== undefined && len > maxItems) {
        pushIssue(state, 'maxItems', `must contain at most ${maxItems} items`, value);
      }
      if (uniqueItems && !hasUniqueItems(value)) {
        pushIssue(state, 'uniqueItems', 'array items must be unique', value);
      }
      let out: unknown[] = value;
      let copied = false;
      if (prefixSchemas !== null) {
        const prefixLimit = Math.min(len, prefixSchemas.length);
        for (let i = 0; i < prefixLimit; i++) {
          const orig = out[i];
          state.pathStack[state.pathLen++] = i;
          const next = prefixSchemas[i]!(orig, state);
          state.pathLen--;
          if (!Object.is(next, orig)) {
            if (!copied) {
              out = value.slice();
              copied = true;
            }
            out[i] = next;
          }
        }
      }
      if (itemValidator !== null) {
        const start = prefixSchemas !== null ? prefixSchemas.length : 0;
        for (let i = start; i < len; i++) {
          const orig = out[i];
          state.pathStack[state.pathLen++] = i;
          const next = itemValidator(orig, state);
          state.pathLen--;
          if (!Object.is(next, orig)) {
            if (!copied) {
              out = value.slice();
              copied = true;
            }
            out[i] = next;
          }
        }
      }
      if (containsValidator !== null) {
        let matchCount = 0;
        const prevProbe = state.probe;
        const prevFailed = state.failed;
        state.probe = true;
        for (let i = 0; i < len; i++) {
          state.failed = false;
          state.pathStack[state.pathLen++] = i;
          containsValidator(out[i], state);
          state.pathLen--;
          if (!state.failed) matchCount++;
        }
        state.probe = prevProbe;
        state.failed = prevFailed;
        if (matchCount < minContains) {
          pushIssue(
            state,
            'contains',
            `must contain at least ${minContains} matching item(s)`,
            value,
          );
        }
        if (maxContains !== undefined && matchCount > maxContains) {
          pushIssue(
            state,
            'maxContains',
            `must contain at most ${maxContains} matching item(s)`,
            value,
          );
        }
      }
      if (copied) value = out;
    }

    if (hasObjectChecks && isRecord(value)) {
      let out: Record<string, unknown> = value;
      let copied = false;
      if (propertyEntries !== null) {
        for (let i = 0; i < propertyEntries.length; i++) {
          const prop = propertyEntries[i]!;
          const key = prop.key;
          if (!hasOwn(out, key)) {
            if (prop.hasDefault) {
              state.pathStack[state.pathLen++] = key;
              const next = prop.validate(undefined, state);
              state.pathLen--;
              if (!copied) {
                out = { ...value };
                copied = true;
              }
              out[key] = next;
            }
            continue;
          }
          const orig = out[key];
          state.pathStack[state.pathLen++] = key;
          const next = prop.validate(orig, state);
          state.pathLen--;
          if (!Object.is(next, orig)) {
            if (!copied) {
              out = { ...value };
              copied = true;
            }
            out[key] = next;
          }
        }
      }

      // Validation §6.5.3: required applies independently of properties.
      if (required !== null) {
        for (let i = 0; i < required.length; i++) {
          const key = required[i]!;
          if (!hasOwn(out, key)) {
            pushChildIssue(state, key, 'required', 'is required', undefined);
          }
        }
      }

      if (needsAnyKeyLoop) {
        let propCount = 0;
        for (const key in out) {
          if (!hasOwn(out, key)) continue;
          propCount++;
          if (needsKeyScan) {
            let matched = propertyNameSet !== null && propertyNameSet.has(key);
            for (let i = 0; i < patternPropertyValidators.length; i++) {
              const [regex, validatePatternProp] = patternPropertyValidators[i]!;
              if (regex.test(key)) {
                matched = true;
                const orig = out[key];
                state.pathStack[state.pathLen++] = key;
                const next = validatePatternProp(orig, state);
                state.pathLen--;
                if (!Object.is(next, orig)) {
                  if (!copied) {
                    out = { ...value };
                    copied = true;
                  }
                  out[key] = next;
                }
              }
            }
            if (!matched) {
              if (additionalPropertiesFalse) {
                pushChildIssue(state, key, 'additionalProperties', 'is not allowed', out[key]);
              } else if (additionalPropertyValidator !== null) {
                const orig = out[key];
                state.pathStack[state.pathLen++] = key;
                const next = additionalPropertyValidator(orig, state);
                state.pathLen--;
                if (!Object.is(next, orig)) {
                  if (!copied) {
                    out = { ...value };
                    copied = true;
                  }
                  out[key] = next;
                }
              }
            }
          }
          if (propertyNamesValidator !== null) {
            if (state.probe) {
              const prevFailed = state.failed;
              state.failed = false;
              state.pathStack[state.pathLen++] = key;
              propertyNamesValidator(key, state);
              state.pathLen--;
              const subFailed = state.failed;
              state.failed = prevFailed || subFailed;
            } else {
              const prevIssues = state.issues;
              state.issues = null;
              state.pathStack[state.pathLen++] = key;
              propertyNamesValidator(key, state);
              state.pathLen--;
              const subIssues = state.issues as ValidationIssue[] | null;
              state.issues = prevIssues;
              if (subIssues !== null && subIssues.length > 0) {
                pushChildIssue(
                  state,
                  key,
                  'propertyNames',
                  `property name '${key}' is invalid: ${subIssues[0]!.message}`,
                  key,
                );
              }
            }
          }
        }
        if (minProperties !== undefined && propCount < minProperties) {
          pushIssue(
            state,
            'minProperties',
            `must have at least ${minProperties} properties`,
            value,
          );
        }
        if (maxProperties !== undefined && propCount > maxProperties) {
          pushIssue(state, 'maxProperties', `must have at most ${maxProperties} properties`, value);
        }
      }

      if (dependentRequired !== null) {
        for (let i = 0; i < dependentRequired.length; i++) {
          const [key, deps] = dependentRequired[i]!;
          if (!hasOwn(out, key)) continue;
          for (let j = 0; j < deps.length; j++) {
            const dep = deps[j]!;
            if (!hasOwn(out, dep)) {
              pushChildIssue(
                state,
                dep,
                'dependentRequired',
                `is required when '${key}' is present`,
                undefined,
              );
            }
          }
        }
      }

      if (copied) value = out;
    }

    // Core §8.2.3.1: $ref evaluates alongside sibling keywords in Draft 2020-12.
    if (refValidator !== null) {
      const pathKey = formatStatePath(state);
      let refs = state.activeRefs;
      if (refs === null) {
        refs = new Map();
        state.activeRefs = refs;
      }
      let seenAtPath = refs.get(pathKey);
      if (seenAtPath === undefined) {
        seenAtPath = new Set();
        refs.set(pathKey, seenAtPath);
      }
      if (seenAtPath.has(refValidator)) {
        pushIssue(state, '$ref', `cyclic $ref detected at '${refStr}'`, value);
      } else {
        seenAtPath.add(refValidator);
        try {
          value = runConditional(refValidator, value, state);
        } finally {
          seenAtPath.delete(refValidator);
          if (seenAtPath.size === 0) refs.delete(pathKey);
        }
      }
    }

    // Core §10.2.1.1: allOf evaluates alongside sibling keywords.
    if (allOf !== null) {
      for (let i = 0; i < allOf.length; i++) {
        value = runConditional(allOf[i]!, value, state);
      }
    }

    // Core §10.2.1.2: anyOf evaluates alongside sibling keywords.
    if (anyOf !== null) {
      let matched = false;
      let matchedValue = value;
      if (state.probe) {
        const prevFailed = state.failed;
        for (let i = 0; i < anyOf.length; i++) {
          state.failed = false;
          const next = anyOf[i]!(value, state);
          if (!state.failed) {
            matched = true;
            matchedValue = next;
            break;
          }
        }
        state.failed = prevFailed;
        if (matched) value = matchedValue;
        else state.failed = true;
      } else {
        const prevIssues = state.issues;
        let branchIssues: ValidationIssue[] | null = null;
        for (let i = 0; i < anyOf.length; i++) {
          state.issues = null;
          const next = anyOf[i]!(value, state);
          if (state.issues === null) {
            matched = true;
            matchedValue = next;
            break;
          }
          if (branchIssues === null) branchIssues = [];
          if (branchIssues.length < 3) {
            const sub = state.issues as ValidationIssue[];
            for (let j = 0; j < sub.length && branchIssues.length < 3; j++) {
              branchIssues.push(sub[j]!);
            }
          }
        }
        state.issues = prevIssues;
        if (matched) {
          value = matchedValue;
        } else {
          pushIssue(state, 'anyOf', 'must match at least one schema', value);
          if (branchIssues !== null) {
            for (let j = 0; j < branchIssues.length; j++) {
              state.issues!.push(branchIssues[j]!);
            }
          }
        }
      }
    }

    // Core §10.2.1.3: oneOf succeeds iff exactly one subschema validates.
    if (oneOf !== null) {
      let matchCount = 0;
      let matchedValue = value;
      const prevProbe = state.probe;
      const prevFailed = state.failed;
      state.probe = true;
      for (let i = 0; i < oneOf.length; i++) {
        state.failed = false;
        const next = oneOf[i]!(value, state);
        if (!state.failed) {
          matchCount++;
          matchedValue = next;
        }
      }
      state.probe = prevProbe;
      state.failed = prevFailed;
      if (matchCount === 1) {
        value = matchedValue;
      } else {
        pushIssue(state, 'oneOf', `must match exactly one schema (matched ${matchCount})`, value);
      }
    }

    // Core §10.2.1.4: not succeeds iff subschema fails.
    if (notValidator !== null) {
      const prevProbe = state.probe;
      const prevFailed = state.failed;
      state.probe = true;
      state.failed = false;
      notValidator(value, state);
      const matched = !state.failed;
      state.probe = prevProbe;
      state.failed = prevFailed;
      if (matched) {
        pushIssue(state, 'not', 'must not match negated schema', value);
      }
    }

    // Core §§10.2.2.1–10.2.2.3: conditional if / then / else.
    if (ifValidator !== null) {
      const prevProbe = state.probe;
      const prevFailed = state.failed;
      state.probe = true;
      state.failed = false;
      ifValidator(value, state);
      const ifMatched = !state.failed;
      state.probe = prevProbe;
      state.failed = prevFailed;
      if (ifMatched) {
        if (thenValidator !== null) {
          value = runConditional(thenValidator, value, state);
        }
      } else if (elseValidator !== null) {
        value = runConditional(elseValidator, value, state);
      }
    }

    if (!typeFailed && hasRefinements) {
      for (let i = 0; i < refinements!.length; i++) {
        const refinement = refinements![i]!;
        if (!refinement.fn(value)) pushIssue(state, 'refine', refinement.message, value);
      }
    }

    return value;
  };

  compiled = validateValue;
  ctx.cache.set(node, validateValue);
  return validateValue;
}

function compileInternal(schema: JsonSchemaNode): InternalValidatorFn {
  const anchors = new Map<string, JsonSchemaNode>();
  collectAnchors(schema, anchors, new Set());
  const ctx: CompilationContext = {
    root: schema,
    cache: new Map(),
    anchors,
  };
  return compileNode(schema, ctx);
}

/**
 * Compile a JSON Schema node (object or boolean) into a validator closure.
 *
 * Each closure captures preprocessed child validators, regexes, enum lists,
 * resolved local `$ref` targets, and refinements for its schema node. Runtime
 * validation then walks only the input value and the compiled closure graph.
 */
export function compileSchema(schema: JsonSchemaNode): ValidatorFn {
  const rootValidator = compileInternal(schema);
  return (value: unknown, path: string) => {
    const state = acquireState(path);
    try {
      const out = rootValidator(value, state);
      return {
        value: out,
        issues: state.issues ?? [],
      };
    } finally {
      releaseState(state);
    }
  };
}

/**
 * Reusable compiled validator for a builder or raw JSON Schema object.
 *
 * The constructor compiles the schema once into closure-based validators. Reuse
 * instances for repeated parsing of the same schema to avoid recompilation.
 *
 * ```ts no_run
 * import { CompiledValidator, v } from 'fino:validate';
 *
 * const validator = new CompiledValidator<string>(v.string().min(1));
 * const value = validator.parse('ok');
 * ```
 */
export class CompiledValidator<T = unknown> {
  #schema: JsonSchema;
  #validate: InternalValidatorFn;

  /**
   * Compile `schema` immediately.
   *
   * Accepts a `SchemaBuilder` or raw JSON Schema object. Non-object schemas
   * throw `Error`. The compiled validator keeps a reference to the schema
   * object, so avoid mutating builders after compiling them.
   *
   * ```ts no_run
   * import { CompiledValidator, v } from 'fino:validate';
   *
   * const validator = new CompiledValidator<number>(v.integer().min(1));
   * ```
   */
  constructor(schema: unknown) {
    this.#schema = schemaOf(schema);
    this.#validate = compileInternal(this.#schema);
  }

  /**
   * Original canonical JSON Schema object used by this validator.
   *
   * The returned object is the same object captured during construction, not a
   * clone. Mutating it after compilation does not rebuild the closure graph.
   */
  get schema(): JsonSchema {
    return this.#schema;
  }

  /**
   * Parse `value` and return the validated value.
   *
   * Defaults are applied to missing values. Throws `ValidationError` when any
   * issue is found.
   */
  parse(value: unknown): T {
    const state = acquireState('');
    let out: unknown;
    let issues: ValidationIssue[] | null;
    try {
      out = this.#validate(value, state);
      issues = state.issues;
    } finally {
      releaseState(state);
    }
    if (issues !== null) throw new ValidationError(issues);
    return out as T;
  }

  /**
   * Parse `value` without throwing.
   *
   * The success branch contains the parsed value. The failure branch contains a
   * `ValidationError` plus the issue array for direct inspection.
   */
  safeParse(value: unknown): SafeParseSuccess<T> | SafeParseFailure {
    const state = acquireState('');
    let out: unknown;
    let issues: ValidationIssue[] | null;
    try {
      out = this.#validate(value, state);
      issues = state.issues;
    } finally {
      releaseState(state);
    }
    if (issues === null)
      return {
        success: true,
        value: out as T,
      };
    const error = new ValidationError(issues);
    return {
      success: false,
      error,
      issues,
    };
  }
}

/**
 * Compile a builder or raw JSON Schema object into a reusable validator.
 *
 * Use this when validating many values with the same schema. Non-object schemas
 * throw `Error`; validation failures occur later when calling `parse()` or
 * `safeParse()` on the returned validator.
 */
export function compile<T = unknown>(schema: unknown): CompiledValidator<T> {
  return new CompiledValidator<T>(schema);
}

/**
 * Parse a value once with a builder or raw JSON Schema object.
 *
 * This compiles the schema for the call, applies defaults, and returns the
 * parsed value. Validation failures throw `ValidationError`.
 */
export function parse<T = unknown>(schema: unknown, value: unknown): T {
  return compile<T>(schema).parse(value);
}

/**
 * Parse a value once and return a tagged result instead of throwing.
 *
 * This compiles the schema for the call. Success returns `{ success: true,
 * value }`; failure returns `{ success: false, error, issues }`.
 */
export function safeParse<T = unknown>(
  schema: unknown,
  value: unknown,
): SafeParseSuccess<T> | SafeParseFailure {
  return compile<T>(schema).safeParse(value);
}
