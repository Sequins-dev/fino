/**
 * internal:guest/io/terminal — fail-closed `internal:io/terminal` for simulations.
 *
 * `simulate()` remaps the host family to this module, so builtins inherited by
 * the guest bind the denied library from `internal:sim/io` instead of libc.
 *
 * @internal
 */
export { terminalLib as lib, terminalModeLib as modeLib } from 'internal:sim/io';
