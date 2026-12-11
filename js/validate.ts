/**
 * fino:validate - JSON Schema Draft 2020-12 validation with fluent builders.
 *
 * Learn more:
 * - JSON Schema Core (Draft 2020-12): https://json-schema.org/draft/2020-12/json-schema-core
 * - JSON Schema Validation (Draft 2020-12): https://json-schema.org/draft/2020-12/json-schema-validation
 *
 * This module treats JSON Schema as the canonical schema representation. The
 * builder API is only a convenient way to construct JSON-Schema-shaped objects;
 * builders serialize directly with `toJSON()`, so they can be passed to
 * `JSON.stringify()` or stored on disk without a conversion step.
 *
 * Raw JSON Schema objects and boolean schemas (`true` / `false`) are accepted
 * anywhere a builder is accepted. This is intentional: applications can load
 * schemas from disk, receive schemas from tools, or build schemas fluently in
 * code while using the same validator pipeline.
 *
 * Supported JSON Schema Draft 2020-12 keywords:
 * - Core & composition: boolean schemas (`true` / `false`), `$ref`, `$defs`,
 *   `definitions`, `$anchor` (local fragment resolution, including recursive
 *   schemas), `allOf`, `anyOf`, `oneOf`, `not`, `if` / `then` / `else`
 * - Generic: `type`, `const`, `enum`, `default`
 * - Strings: `minLength` / `maxLength` (Unicode code points), `pattern`,
 *   `format` (`email`, `url`, `uri`, `uuid`, `date-time`, `date`, `time`,
 *   `ipv4`, `ipv6`)
 * - Numbers: `minimum`, `maximum`, `exclusiveMinimum`, `exclusiveMaximum`,
 *   `multipleOf`
 * - Arrays: `prefixItems`, `items`, `minItems`, `maxItems`, `uniqueItems`,
 *   `contains`, `minContains`, `maxContains`
 * - Objects: `properties`, `patternProperties`, `additionalProperties`,
 *   `required`, `dependentRequired`, `propertyNames`, `minProperties`,
 *   `maxProperties`
 *
 * Out-of-scope Draft 2020-12 features: remote/external `$ref` resolution,
 * `$dynamicRef` / `$dynamicAnchor`, `unevaluatedProperties`,
 * `unevaluatedItems`, `dependentSchemas`, `contentEncoding` /
 * `contentMediaType`, and unknown string formats. Unknown keywords are
 * preserved on schemas for tooling compatibility and ignored during validation.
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
