/**
 * internal:guest/io/stream — fail-closed `internal:io/stream` for simulations.
 *
 * `simulate()` remaps the host family to this module, so builtins inherited by
 * the guest bind the denied library from `internal:sim/io` instead of libc.
 *
 * @internal
 */
export { streamLib as lib } from 'internal:sim/io';
