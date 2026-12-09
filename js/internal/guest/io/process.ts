/**
 * internal:guest/io/process — fail-closed `internal:io/process` for simulations.
 *
 * `simulate()` remaps the host family to this module, so builtins inherited by
 * the guest bind the denied library from `internal:sim/io` instead of libc.
 *
 * @internal
 */
export { processInfo as info, processLib as lib, pipe2Lib } from 'internal:sim/io';
