/**
 * What every kernel template shares: a spec in, a keyed kernel out.
 *
 * A template is a pure function from a plain-data spec to kernel IR. Defaults
 * are resolved before keying, so two specs that build the same kernel — one
 * spelling out a default, one leaving it implicit — share a cache entry, and
 * the builder only ever sees the resolved spec, so nothing it reads is missing
 * from the key.
 *
 * @internal
 *
 * This module is re-exported through `internal:kernel/templates`; import from there.
 */
import type { KernelIR } from 'internal:kernel/ir';
import { templateKey } from 'internal:kernel/key';

/** A built kernel and the identity a compiled-kernel cache stores it under. */
export interface Kernel {
  /** Equal exactly when the resolved specs are equal, so equal keys mean equal IR. */
  readonly key: string;
  readonly ir: KernelIR;
}

/**
 * Make a keyed template from a resolver and a builder.
 *
 * `resolve` validates the caller's spec and fills its defaults. `build` receives
 * a frozen copy of the result and must read nothing else; that purity is what
 * lets the key stand in for the IR.
 */
export function defineTemplate<Spec, Resolved>(
  name: string,
  resolve: (spec: Spec) => Resolved,
  build: (spec: Resolved) => KernelIR,
): (spec: Spec) => Kernel {
  return (spec) => {
    const resolved = resolve(spec);
    const key = templateKey(name, resolved);
    return { key, ir: build(deepFreeze(structuredClone(resolved))) };
  };
}

function deepFreeze<T>(value: T): T {
  if (typeof value === 'object' && value !== null) {
    for (const field of Object.values(value)) deepFreeze(field);
    Object.freeze(value);
  }
  return value;
}

/** The largest workgroup count any target accepts along one dimension. */
export const MAX_GROUPS = 65535;

/**
 * Workgroups for a grid-stride kernel over `count` items.
 *
 * Grid-stride kernels cover any count from any grid, so the grid is capped
 * rather than grown; past the cap each thread simply takes more items.
 */
export function linearGrid(count: number, wg: number): [number, number, number] {
  if (!Number.isSafeInteger(count) || count < 0) {
    throw new RangeError(`invalid item count ${count}`);
  }
  if (!Number.isSafeInteger(wg) || wg < 1) throw new RangeError(`invalid workgroup size ${wg}`);
  return [Math.min(Math.max(Math.ceil(count / wg), 1), MAX_GROUPS), 1, 1];
}

/** Check a workgroup size a template will bake into its kernel. */
export function checkWorkgroup(wg: number): number {
  if (!Number.isSafeInteger(wg) || wg < 1 || wg > 1024) {
    throw new RangeError(`workgroup size must be an integer from 1 to 1024, got ${wg}`);
  }
  return wg;
}

/** Check a name fragment a template will put into a kernel's entry-point name. */
export function checkIdentifier(what: string, name: string): string {
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) throw new TypeError(`invalid ${what} '${name}'`);
  return name;
}
