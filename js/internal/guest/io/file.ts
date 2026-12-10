/**
 * internal:guest/io/file — fail-closed `internal:io/file` for simulations.
 *
 * `simulate()` remaps the host family to this module, so builtins inherited by
 * the guest bind the denied library from `internal:sim/io` instead of libc.
 *
 * @internal
 */
export { fileLib as lib } from 'internal:sim/io';
