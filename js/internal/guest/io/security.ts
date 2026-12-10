/**
 * internal:guest/io/security — fail-closed `internal:io/security` for simulations.
 *
 * `simulate()` remaps the host family to this module, so builtins inherited by
 * the guest bind the denied library from `internal:sim/io` instead of libc.
 *
 * @internal
 */
export { securityLib as lib, securityErrnoLib as errnoLib } from 'internal:sim/io';
