/**
 * internal:guest/io/socket — fail-closed `internal:io/socket` for simulations.
 *
 * `simulate()` remaps the host family to this module, so builtins inherited by
 * the guest bind the denied library from `internal:sim/io` instead of libc.
 *
 * @internal
 */
export { socketLib as lib, networkInterfaces } from 'internal:sim/io';
