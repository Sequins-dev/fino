/**
 * internal:validate/builder — fluent `v.*` JSON Schema builders and type
 * inference helpers.
 *
 * Re-exported publicly by `fino:validate`.
 *
 * @internal
 */
import {
  CompiledValidator,
  parse,
  refinementsSymbol,
  safeParse,
  schemaOf,
  type JsonSchema,
  type Refinement,
  type SafeParseFailure,
  type SafeParseSuccess,
} from 'internal:validate/compiler';

const optionalSymbol = Symbol('fino.validate.optional');
// Type-only brand mirroring the runtime optional marker so `v.object()` can
// infer which properties may be absent. No value with this key exists.
declare const optionalBrand: unique symbol;

/**
 * Type-level marker carried by builders returned from `optional()`.
 *
 * It exists only in the type system so `v.object()` can infer which shape
 * properties may be absent; at runtime the marker is a non-enumerable symbol on
 * the schema object.
 */
export interface OptionalMarker {
  /** Phantom brand; never present at runtime. */
  readonly [optionalBrand]: true;
}

/**
 * Value type validated by a builder, or `unknown` for raw JSON Schema.
 *
 * ```ts no_run
 * import { v, type Infer } from 'fino:validate';
 *
 * const user = v.object({ name: v.string(), age: v.integer().optional() });
 * type User = Infer<typeof user>; // { name: string; age?: number }
 * ```
 */
export type Infer<S> = S extends SchemaBuilder<infer T> ? T : unknown;

type OptionalKeys<S> = {
  [K in keyof S]: S[K] extends OptionalMarker ? K : never;
}[keyof S];

/**
 * Object value type inferred from a `v.object()` shape.
 *
 * Builders marked with `optional()` become optional properties; raw JSON
 * Schema values infer as `unknown`.
 */
export type InferShape<S> = {
  [K in Exclude<keyof S, OptionalKeys<S>>]: Infer<S[K]>;
} & {
  [K in OptionalKeys<S>]?: Infer<S[K]>;
} extends infer O
  ? { [K in keyof O]: O[K] }
  : never;

/**
 * Schema accepted as either a `fino:validate` builder or plain JSON Schema.
 *
 * APIs that take a schema from callers (task input, tool parameters,
 * structured model output) accept both forms and collapse them with
 * `normalizeSchema()`. The type parameter carries a builder's inferred value
 * type through to callers that validate results; a raw JSON Schema object
 * carries no inferred type.
 *
 * ```ts no_run
 * import { v, type SchemaLike } from 'fino:validate';
 *
 * const input: SchemaLike<{ name: string }> = v.object({ name: v.string() });
 * const raw: SchemaLike = { type: 'object' };
 * ```
 */
export type SchemaLike<T = unknown> = SchemaBuilder<T> | CompiledValidator<T> | JsonSchema;

/**
 * Base fluent builder.
 *
 * The `schema` property is the actual JSON Schema object. Builder methods mutate
 * and return the same builder so users can fluently compose constraints while
 * still preserving direct JSON serialization.
 *
 * ```ts no_run
 * import { v } from 'fino:validate';
 *
 * const schema = v.string().min(1).describe('Display name');
 * JSON.stringify(schema);
 * ```
 */
export class SchemaBuilder<T = unknown> {
  /**
   * Mutable JSON Schema object represented by this builder.
   *
   * Builder methods update this object and return the same builder. It can be
   * passed anywhere a raw JSON Schema object is accepted.
   */
  schema: JsonSchema;

  /**
   * Create a builder around an existing JSON Schema object.
   *
   * `optional` marks the schema as optional when it is used in `v.object()`.
   * The marker is stored as a non-enumerable symbol and is not emitted by
   * `JSON.stringify()`.
   */
  constructor(schema: JsonSchema, optional = false) {
    this.schema = schema;
    if (optional)
      Object.defineProperty(this.schema, optionalSymbol, {
        value: true,
        configurable: true,
      });
  }

  /**
   * Return the canonical JSON Schema object for `JSON.stringify()`.
   *
   * Custom refinements and optional markers are non-enumerable symbol metadata,
   * so they are intentionally omitted from serialized JSON Schema.
   */
  toJSON(): JsonSchema {
    return this.schema;
  }

  /**
   * Validate `value` with this schema and throw on failure.
   *
   * This compiles the builder for the call, applies defaults, and returns the
   * parsed value. Validation failures throw `ValidationError`.
   */
  parse(value: unknown): T {
    return parse<T>(this, value);
  }

  /**
   * Validate `value` with this schema and return a tagged result.
   *
   * This compiles the builder for the call. Success returns `{ success: true,
   * value }`; failure returns `{ success: false, error, issues }`.
   */
  safeParse(value: unknown): SafeParseSuccess<T> | SafeParseFailure {
    return safeParse<T>(this, value);
  }

  /**
   * Mark this schema as optional when used as an object property.
   *
   * Optional properties are omitted from the generated `required` array in
   * `v.object()`. The method mutates and returns the same builder.
   */
  optional(): this & OptionalMarker {
    Object.defineProperty(this.schema, optionalSymbol, {
      value: true,
      configurable: true,
    });
    return this as this & OptionalMarker;
  }

  /**
   * Accept this schema or `null`.
   *
   * Returns a new builder using `anyOf` with the current schema and
   * `{ type: 'null' }`. The original builder is not marked optional.
   */
  nullable(): SchemaBuilder<T | null> {
    return new SchemaBuilder<T | null>({ anyOf: [this.schema, { type: 'null' }] });
  }

  /**
   * Apply this default when the input value is missing.
   *
   * Defaults are used when the input is `undefined`; object and array defaults
   * are recursively cloned before returning parsed output.
   */
  default(value: unknown): this {
    this.schema.default = value;
    return this;
  }

  /**
   * Attach a human-readable description to the schema.
   *
   * The description surfaces in generated JSON Schema, OpenAPI 3.1 output,
   * and LLM tool parameter specs, so it doubles as documentation for both
   * machines and humans.
   */
  describe(text: string): this {
    this.schema.description = text;
    return this;
  }

  /**
   * Attach a custom in-process refinement.
   *
   * Refinements cannot be represented in JSON Schema. They are preserved on the
   * builder object for runtime validation, but they are intentionally omitted
   * when serialized with `toJSON()`.
   */
  refine(fn: (value: T) => boolean, message = 'failed custom validation'): this {
    const refinements =
      ((this.schema as Record<symbol, unknown>)[refinementsSymbol] as Refinement[] | undefined) ??
      [];
    refinements.push({
      fn: fn as (value: unknown) => boolean,
      message,
    });
    Object.defineProperty(this.schema, refinementsSymbol, {
      value: refinements,
      configurable: true,
    });
    return this;
  }
}

/**
 * String schema builder created by `v.string()`.
 */
class StringBuilder extends SchemaBuilder<string> {
  /** Require a minimum string length (`minLength`). */
  min(n: number): this {
    this.schema.minLength = n;
    return this;
  }

  /** Require a maximum string length (`maxLength`). */
  max(n: number): this {
    this.schema.maxLength = n;
    return this;
  }

  /** Require an exact string length (`minLength` and `maxLength`). */
  length(n: number): this {
    this.schema.minLength = n;
    this.schema.maxLength = n;
    return this;
  }

  /** Require a string to match a regular expression pattern (`pattern`). */
  pattern(pattern: string | RegExp): this {
    this.schema.pattern = pattern instanceof RegExp ? pattern.source : pattern;
    return this;
  }

  /**
   * Require a string format (`email`, `url`, `uri`, `uuid`, `date-time`,
   * `date`, `time`, `ipv4`, `ipv6`, or preserved custom format).
   */
  format(format: string): this {
    this.schema.format = format;
    return this;
  }
}

/**
 * Number and integer schema builder created by `v.number()` or `v.integer()`.
 */
class NumberBuilder extends SchemaBuilder<number> {
  /** Require a minimum numeric value (`minimum`). */
  min(n: number): this {
    this.schema.minimum = n;
    return this;
  }

  /** Require a maximum numeric value (`maximum`). */
  max(n: number): this {
    this.schema.maximum = n;
    return this;
  }
}

/**
 * Array and tuple schema builder created by `v.array()` or `v.tuple()`.
 */
class ArrayBuilder extends SchemaBuilder<unknown[]> {
  /** Require at least `n` array items (`minItems`). */
  min(n: number): this {
    this.schema.minItems = n;
    return this;
  }

  /** Require at most `n` array items (`maxItems`). */
  max(n: number): this {
    this.schema.maxItems = n;
    return this;
  }
}

/**
 * Object schema builder created by `v.object()`.
 */
class ObjectBuilder<
  T extends Record<string, unknown> = Record<string, unknown>,
> extends SchemaBuilder<T> {
  /** Control validation of properties not declared in the object shape. */
  additionalProperties(value: boolean | JsonSchema): this {
    this.schema.additionalProperties = value;
    return this;
  }
}

function isOptional(schema: unknown): boolean {
  const actual = schemaOf(schema);
  return (
    typeof actual === 'object' &&
    actual !== null &&
    (actual as Record<symbol, unknown>)[optionalSymbol] === true
  );
}

function object<S extends Record<string, unknown>>(shape: S): ObjectBuilder<InferShape<S>> {
  const properties: Record<string, JsonSchema> = {};
  const required: string[] = [];
  for (const key of Object.keys(shape)) {
    properties[key] = schemaOf(shape[key]);
    if (!isOptional(shape[key])) required.push(key);
  }
  const schema: JsonSchema = {
    type: 'object',
    properties,
  };
  if (required.length > 0) schema.required = required;
  return new ObjectBuilder<InferShape<S>>(schema);
}

/**
 * Fluent builder namespace.
 *
 * Every builder method returns a schema builder whose `toJSON()` result is a
 * JSON-Schema-shaped object. Raw JSON Schema objects can be mixed with builders
 * anywhere a child schema is accepted.
 *
 * ```ts no_run
 * import { v } from 'fino:validate';
 *
 * const user = v.object({
 *   name: v.string().min(1),
 *   role: v.enum(['admin', 'member']).default('member'),
 * });
 * ```
 */
export const v = {
  /** Create a schema that accepts any value (`{}`). */
  any(): SchemaBuilder<unknown> {
    return new SchemaBuilder({});
  },
  /** Create a string schema builder. */
  string(): StringBuilder {
    return new StringBuilder({ type: 'string' });
  },
  /** Create a finite number schema builder. */
  number(): NumberBuilder {
    return new NumberBuilder({ type: 'number' });
  },
  /** Create an integer schema builder. */
  integer(): NumberBuilder {
    return new NumberBuilder({ type: 'integer' });
  },
  /** Create a boolean schema builder. */
  boolean(): SchemaBuilder<boolean> {
    return new SchemaBuilder({ type: 'boolean' });
  },
  /** Create a schema that accepts only `null`. */
  null(): SchemaBuilder<null> {
    return new SchemaBuilder({ type: 'null' });
  },
  /** Create a constant-value schema (`const`). */
  literal(value: unknown): SchemaBuilder<unknown> {
    return new SchemaBuilder({ const: value });
  },
  /** Create an enum schema from allowed values (`enum`). */
  enum(values: unknown[]): SchemaBuilder<unknown> {
    return new SchemaBuilder({ enum: values.slice() });
  },
  /** Create an array schema with one item schema. */
  array(item: unknown): ArrayBuilder {
    return new ArrayBuilder({
      type: 'array',
      items: schemaOf(item),
    });
  },
  /** Create a fixed-length tuple schema using `prefixItems`. */
  tuple(items: unknown[]): ArrayBuilder {
    return new ArrayBuilder({
      type: 'array',
      prefixItems: items.map(schemaOf),
      minItems: items.length,
      maxItems: items.length,
    });
  },
  /** Create an object schema from a property shape. */
  object,
  /** Create a union schema using `anyOf`. */
  union(items: unknown[]): SchemaBuilder<unknown> {
    return new SchemaBuilder({ anyOf: items.map(schemaOf) });
  },
};
