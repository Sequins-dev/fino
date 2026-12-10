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
 * another Realm still normalize to their underlying `schema` object.
 */
export function isSchemaBuilderLike(value: unknown): value is { schema: JsonSchema } {
  if (value === null || typeof value !== 'object') return false;
  const candidate = value as Record<string, unknown>;
  return (
    candidate.schema !== null &&
    typeof candidate.schema === 'object' &&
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
  if (isSchemaBuilderLike(schema)) return schema.schema;
  return schema as JsonSchema;
}

/** Validate that `schema` is a JSON Schema object or builder and return its schema object. */
export function schemaOf(schema: unknown): JsonSchema {
  if (!isRecord(schema) && !isSchemaBuilderLike(schema))
    throw new Error('Expected JSON Schema object');
  return normalizeSchema(schema);
}

const jsonEqualOptions = {
  // JSON Schema treats -0 and 0 as equal and NaN as unequal to itself.
  samePrimitive: (left: unknown, right: unknown): boolean => left === right,
};

function issue(path: string, keyword: string, message: string, value: unknown): ValidationIssue {
  return {
    path,
    keyword,
    message,
    value,
  };
}

function childPath(path: string, key: string | number): string {
  if (typeof key === 'number') return `${path}[${key}]`;
  return path ? `${path}.${key}` : key;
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

function formatMatches(value: string, format: string): boolean {
  if (format === 'email') return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value);
  if (format === 'url' || format === 'uri') {
    try {
      new URL(value);
      return true;
    } catch {
      return false;
    }
  }
  return true;
}

/**
 * Compile a JSON Schema node into a validator closure.
 *
 * Each closure captures preprocessed child validators, regexes, enum lists, and
 * refinements for its schema node. Runtime validation then walks only the input
 * value and the compiled closure graph.
 */
export function compileSchema(schema: JsonSchema): ValidatorFn {
  const type = schemaType(schema);
  const properties = isRecord(schema.properties) ? schema.properties : {};
  const required = Array.isArray(schema.required)
    ? new Set(schema.required.map(String))
    : new Set<string>();
  const propertyValidators = new Map<string, ValidatorFn>();
  for (const key of Object.keys(properties))
    propertyValidators.set(key, compileSchema(schemaOf(properties[key])));
  const itemValidator = isRecord(schema.items) ? compileSchema(schema.items) : null;
  const prefixSchemas = Array.isArray(schema.prefixItems)
    ? schema.prefixItems.map((item) => compileSchema(schemaOf(item)))
    : Array.isArray(schema.items)
      ? schema.items.map((item) => compileSchema(schemaOf(item)))
      : null;
  const additionalPropertyValidator = isRecord(schema.additionalProperties)
    ? compileSchema(schema.additionalProperties)
    : null;
  const anyOf = Array.isArray(schema.anyOf)
    ? schema.anyOf.map((item) => compileSchema(schemaOf(item)))
    : null;
  const refinements =
    ((schema as Record<symbol, unknown>)[refinementsSymbol] as Refinement[] | undefined) ?? [];
  const pattern = typeof schema.pattern === 'string' ? new RegExp(schema.pattern) : null;
  return function validateValue(input: unknown, path: string) {
    let value = input;
    const issues: ValidationIssue[] = [];
    if (value === undefined && Object.prototype.hasOwnProperty.call(schema, 'default')) {
      value = structuredClone(schema.default);
    }
    if (anyOf !== null) {
      const branchIssues: ValidationIssue[] = [];
      for (const validateBranch of anyOf) {
        const result = validateBranch(value, path);
        if (result.issues.length === 0)
          return {
            value: result.value,
            issues: [],
          };
        branchIssues.push(...result.issues);
      }
      issues.push(issue(path, 'anyOf', 'must match at least one schema', value));
      return {
        value,
        issues: issues.concat(branchIssues.slice(0, 3)),
      };
    }
    if (
      Object.prototype.hasOwnProperty.call(schema, 'const') &&
      !deepEqual(value, schema.const, jsonEqualOptions)
    ) {
      issues.push(issue(path, 'const', `must equal ${JSON.stringify(schema.const)}`, value));
      return {
        value,
        issues,
      };
    }
    if (
      Array.isArray(schema.enum) &&
      !schema.enum.some((item) => deepEqual(item, value, jsonEqualOptions))
    ) {
      issues.push(
        issue(
          path,
          'enum',
          `must be one of ${schema.enum.map((item) => JSON.stringify(item)).join(', ')}`,
          value,
        ),
      );
      return {
        value,
        issues,
      };
    }
    if (
      type !== undefined &&
      !(Array.isArray(type)
        ? type.some((item) => typeMatches(value, item))
        : typeMatches(value, type))
    ) {
      issues.push(
        issue(path, 'type', `expected ${Array.isArray(type) ? type.join(' or ') : type}`, value),
      );
      return {
        value,
        issues,
      };
    }
    if (typeof value === 'string') {
      if (typeof schema.minLength === 'number' && value.length < schema.minLength)
        issues.push(
          issue(path, 'minLength', `must be at least ${schema.minLength} characters`, value),
        );
      if (typeof schema.maxLength === 'number' && value.length > schema.maxLength)
        issues.push(
          issue(path, 'maxLength', `must be at most ${schema.maxLength} characters`, value),
        );
      if (pattern !== null && !pattern.test(value))
        issues.push(issue(path, 'pattern', `must match pattern ${schema.pattern}`, value));
      if (typeof schema.format === 'string' && !formatMatches(value, schema.format))
        issues.push(issue(path, 'format', `must match format ${schema.format}`, value));
    }
    if (typeof value === 'number') {
      if (typeof schema.minimum === 'number' && value < schema.minimum)
        issues.push(issue(path, 'minimum', `must be >= ${schema.minimum}`, value));
      if (typeof schema.maximum === 'number' && value > schema.maximum)
        issues.push(issue(path, 'maximum', `must be <= ${schema.maximum}`, value));
    }
    if (Array.isArray(value)) {
      if (typeof schema.minItems === 'number' && value.length < schema.minItems)
        issues.push(
          issue(path, 'minItems', `must contain at least ${schema.minItems} items`, value),
        );
      if (typeof schema.maxItems === 'number' && value.length > schema.maxItems)
        issues.push(
          issue(path, 'maxItems', `must contain at most ${schema.maxItems} items`, value),
        );
      const out = value.slice();
      if (prefixSchemas !== null) {
        for (let i = 0; i < prefixSchemas.length; i++) {
          const result = prefixSchemas[i]!(out[i], childPath(path, i));
          out[i] = result.value;
          issues.push(...result.issues);
        }
        if (schema.maxItems === undefined && value.length > prefixSchemas.length) {
          issues.push(
            issue(path, 'maxItems', `must contain at most ${prefixSchemas.length} items`, value),
          );
        }
      } else if (itemValidator !== null) {
        for (let i = 0; i < out.length; i++) {
          const result = itemValidator(out[i], childPath(path, i));
          out[i] = result.value;
          issues.push(...result.issues);
        }
      }
      value = out;
    }
    if (isRecord(value)) {
      const out: Record<string, unknown> = { ...value };
      for (const [key, validateProperty] of propertyValidators) {
        if (!Object.prototype.hasOwnProperty.call(out, key)) {
          const propSchema = schemaOf(properties[key]);
          if (Object.prototype.hasOwnProperty.call(propSchema, 'default')) {
            const result = validateProperty(undefined, childPath(path, key));
            out[key] = result.value;
            issues.push(...result.issues);
            continue;
          }
          if (required.has(key))
            issues.push(issue(childPath(path, key), 'required', 'is required', undefined));
          continue;
        }
        const result = validateProperty(out[key], childPath(path, key));
        out[key] = result.value;
        issues.push(...result.issues);
      }
      if (schema.additionalProperties === false) {
        for (const key of Object.keys(out)) {
          if (!propertyValidators.has(key))
            issues.push(
              issue(childPath(path, key), 'additionalProperties', 'is not allowed', out[key]),
            );
        }
      } else if (additionalPropertyValidator !== null) {
        for (const key of Object.keys(out)) {
          if (propertyValidators.has(key)) continue;
          const result = additionalPropertyValidator(out[key], childPath(path, key));
          out[key] = result.value;
          issues.push(...result.issues);
        }
      }
      value = out;
    }
    for (const refinement of refinements) {
      if (!refinement.fn(value)) issues.push(issue(path, 'refine', refinement.message, value));
    }
    return {
      value,
      issues,
    };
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
  #validate: ValidatorFn;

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
    this.#validate = compileSchema(this.#schema);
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
    const result = this.#validate(value, '');
    if (result.issues.length > 0) throw new ValidationError(result.issues);
    return result.value as T;
  }

  /**
   * Parse `value` without throwing.
   *
   * The success branch contains the parsed value. The failure branch contains a
   * `ValidationError` plus the issue array for direct inspection.
   */
  safeParse(value: unknown): SafeParseSuccess<T> | SafeParseFailure {
    const result = this.#validate(value, '');
    if (result.issues.length === 0)
      return {
        success: true,
        value: result.value as T,
      };
    const error = new ValidationError(result.issues);
    return {
      success: false,
      error,
      issues: result.issues,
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
