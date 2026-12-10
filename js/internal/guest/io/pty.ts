/**
 * internal:guest/io/pty — fail-closed `internal:io/pty` for simulations.
 *
 * `simulate()` remaps the host family to this module, so builtins inherited by
 * the guest bind the denied library from `internal:sim/io` instead of libc.
 *
 * @internal
 */
export { ptyLib as lib } from 'internal:sim/io';
