/**
 * fino:validate - JSON Schema validation with fluent builders.
 *
 * JSON Schema specification: https://json-schema.org/specification
 *
 * This module treats JSON Schema as the canonical schema representation. The
 * builder API is only a convenient way to construct JSON-Schema-shaped objects;
 * builders serialize directly with `toJSON()`, so they can be passed to
 * `JSON.stringify()` or stored on disk without a conversion step.
 *
 * Raw JSON Schema objects are accepted anywhere a builder is accepted. This is
 * intentional: applications can load schemas from disk, receive schemas from
 * tools, or build schemas fluently in code while using the same validator
 * pipeline.
 *
 * The supported JSON Schema subset is intentionally small and runtime-focused:
 * `type`, `const`, `enum`, `properties`, `required`, `additionalProperties`,
 * `items`, `prefixItems`, `anyOf`, string length/pattern/format constraints,
 * numeric minimum/maximum, and array length constraints. Unknown keywords are
 * preserved on schemas for tooling compatibility but ignored by validation.
 * Supported string formats are `email`, `url`, and `uri`.
 *
 * This is not a full JSON Schema implementation. `$ref`, `$defs`,
 * `definitions`, `oneOf`, `allOf`, `not`, pattern-property/dependency
 * keywords, unevaluated keywords, and unknown string formats are not resolved
 * or enforced in this release. Validate schemas with a full JSON Schema engine
 * first when unsupported keywords should be treated as application errors.
 *
 * Validators are compiled into closure graphs. The implementation avoids
 * generated source and `eval`, but still avoids re-walking the schema metadata
 * for every input value.
 *
 * ```ts no_run
 * import { parse, v } from 'fino:validate';
 *
 * const schema = v.object({
 *   name: v.string().min(1),
 *   port: v.integer().min(1).max(65535).default(3000),
 * });
 *
 * const config = parse(schema, { name: 'api' });
 * JSON.stringify(schema); // valid JSON Schema
 * ```
 */
import { normalizeSchema as normalizeSchemaRaw, type JsonSchema } from 'internal:validate/compiler';
import type { SchemaLike } from 'internal:validate/builder';

export {
  CompiledValidator,
  ValidationError,
  compile,
  parse,
  safeParse,
  type JsonSchema,
  type SafeParseFailure,
  type SafeParseSuccess,
  type ValidationIssue,
} from 'internal:validate/compiler';
export {
  SchemaBuilder,
  v,
  type Infer,
  type InferShape,
  type OptionalMarker,
  type SchemaLike,
} from 'internal:validate/builder';

/**
 * Normalize a schema builder, compiled validator, or plain object into JSON
 * Schema.
 *
 * This is the one schema-input normalizer: `compile()`, `parse()`,
 * `fino:config`, `fino:net/http` route metadata, `fino:task`, and
 * `fino:data/schema` all accept what it accepts. Detection is structural so
 * builders created by another Realm's copy of this module still normalize: any
 * object with a `schema` property is treated as a builder or validator and its
 * `.schema` is returned; anything else is assumed to already be JSON Schema
 * and is returned unchanged (no copy is made).
 *
 * ```ts no_run
 * import { normalizeSchema, v } from 'fino:validate';
 *
 * normalizeSchema(v.object({ name: v.string() }));
 * // { type: 'object', properties: { name: { type: 'string' } }, required: ['name'] }
 *
 * normalizeSchema({ type: 'object' }); // returned as-is
 * ```
 */
export function normalizeSchema<T = unknown>(schema: SchemaLike<T>): JsonSchema {
  return normalizeSchemaRaw(schema);
}
