/**
 * internal:kernel/templates — kernels built from plain-data specs.
 *
 * Each template is a pure function from a spec to kernel IR, keyed by the
 * resolved spec so a compiled-kernel cache can never return a stale kernel.
 * Templates only compose IR; buffers, launches, and devices belong to the
 * layers that use them.
 *
 * @internal
 */
export * from './template.ts';
export * from './elementwise.ts';
export * from './structural.ts';
export * from './lines.ts';
export * from './reduce.ts';
export * from './gemm.ts';
