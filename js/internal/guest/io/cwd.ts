/**
 * internal:guest/io/cwd — fail-closed `internal:io/cwd` for simulations.
 *
 * `simulate()` remaps the host family to this module, so builtins inherited by
 * the guest bind the denied library from `internal:sim/io` instead of libc.
 *
 * @internal
 */
export { cwdLib as lib } from 'internal:sim/io';
