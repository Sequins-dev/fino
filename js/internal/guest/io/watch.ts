/**
 * internal:guest/io/watch — fail-closed `internal:io/watch` for simulations.
 *
 * `simulate()` remaps the host family to this module, so builtins inherited by
 * the guest bind the denied library from `internal:sim/io` instead of libc.
 *
 * @internal
 */
export { watchLib as lib } from 'internal:sim/io';
