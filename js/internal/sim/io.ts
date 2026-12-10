/**
 * internal:sim/io — fail-closed replacements for the direct I/O families.
 *
 * Every builtin that reaches host files, sockets, terminals, processes, or OS
 * policy binds its native symbols through one `internal:io/<family>` module.
 * The `sim-guest` and `denied-host` recipes replace each family with the
 * embedded builtin `internal:guest/io/<family>`, which re-exports the matching
 * library below; a remap to a registered builtin keeps the replacement's
 * import authority independent of any Realm-authored source.
 *
 * Observations a module needs to start receive fixed values instead of host
 * state: no arguments or environment, pid 1, working directory `/`, and no
 * terminal.
 *
 * @internal
 */
import { getEntryPath } from 'internal:realm-bridge';
import { deniedIo } from 'internal:io/denied';

/** I/O families `simulate()` remaps to `internal:guest/io/<family>`. @internal */
export const SIMULATED_IO_FAMILIES: readonly string[] = Object.freeze([
  'file',
  'watch',
  'stream',
  'socket',
  'terminal',
  'pty',
  'cwd',
  'process',
  'spawn',
  'security',
]);

const isSimulation = getEntryPath() === 'internal:sim/guest';
const denied = deniedIo(
  isSimulation ? 'fino:sim' : 'fino:realm',
  isSimulation ? 'a simulation' : 'an untrusted Realm',
);

export const {
  fileLib,
  watchLib,
  streamLib,
  socketLib,
  networkInterfaces,
  terminalLib,
  terminalModeLib,
  ptyLib,
  cwdLib,
  processInfo,
  processLib,
  pipe2Lib,
  spawnLib,
  spawnChdirLib,
  spawnInheritLib,
  spawnCloseFromLib,
  securityLib,
  securityErrnoLib,
} = denied;
