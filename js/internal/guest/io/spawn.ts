/**
 * internal:guest/io/spawn — fail-closed `internal:io/spawn` for simulations.
 *
 * `simulate()` remaps the host family to this module, so builtins inherited by
 * the guest bind the denied library from `internal:sim/io` instead of libc.
 *
 * @internal
 */
export {
  spawnLib as lib,
  spawnChdirLib,
  spawnInheritLib,
  spawnCloseFromLib,
} from 'internal:sim/io';
