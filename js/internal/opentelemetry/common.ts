/**
 * internal:opentelemetry/common — internal barrel for shared OpenTelemetry model,
 * resource, propagation, and context helpers.
 *
 * Re-exports the decomposed modules (`types.ts`, `resource.ts`, `propagation.ts`,
 * and `context.ts`) so existing internal and public-facade imports continue to
 * resolve without change.
 *
 * @see https://opentelemetry.io/docs/specs/otel/
 * @internal
 */
export * from './types.ts';
export * from './resource.ts';
export * from './propagation.ts';
export * from './context.ts';
