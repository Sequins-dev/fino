/**
 * internal:sim/io — fail-closed replacements for the direct I/O families.
 *
 * Every builtin that reaches host files, sockets, terminals, processes, or OS
 * policy binds its native symbols through one `internal:io/<family>` module.
 * `simulate()` replaces each family with the exports below, so inheriting a
 * high-level module such as `fino:file` grants its pure logic but no host
 * effect. Each operation throws when called rather than when imported, so
 * modules still load and fail only at the effect.
 *
 * Observations a module needs to start receive fixed values instead of host
 * state: no arguments or environment, pid 1, working directory `/`, and no
 * terminal. A harness that admits a virtual device replaces the family with
 * its own module through an ordinary import-map override.
 *
 * @internal
 */
import { os, arch } from 'internal:process';

/** Families `simulate()` replaces, mapped to the exports each must provide. @internal */
export const SIMULATED_IO_FAMILIES: Readonly<Record<string, string>> = {
  'internal:io/file': 'fileLib as lib',
  'internal:io/watch': 'watchLib as lib',
  'internal:io/stream': 'streamLib as lib',
  'internal:io/socket': 'socketLib as lib, networkInterfaces',
  'internal:io/terminal': 'terminalLib as lib, terminalModeLib as modeLib',
  'internal:io/pty': 'ptyLib as lib',
  'internal:io/cwd': 'cwdLib as lib',
  'internal:io/process': 'processInfo as info, processLib as lib, pipe2Lib',
  'internal:io/spawn': 'spawnLib as lib, spawnChdirLib, spawnInheritLib, spawnCloseFromLib',
  'internal:io/security': 'securityLib as lib, securityErrnoLib as errnoLib',
};

function unavailable(operation: string): never {
  throw new Error(`fino:sim — ${operation} is unavailable in a simulation`);
}

/**
 * A library whose every symbol throws, except the fixed observations given.
 *
 * @internal
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function denied(family: string, fixed: Record<string, (...args: any[]) => unknown> = {}): any {
  const symbols = new Proxy(fixed, {
    get(target, name) {
      if (typeof name === 'symbol' || Object.hasOwn(target, name)) {
        return Reflect.get(target, name);
      }
      return () => unavailable(`${family}.${name}`);
    },
  });
  return Object.freeze({ symbols, close() {} });
}

export const fileLib = denied('file');
export const watchLib = denied('watch');
export const streamLib = denied('stream');
export const socketLib = denied('socket');
export function networkInterfaces(): never {
  return unavailable('networkInterfaces');
}
export const terminalLib = denied('terminal', { isatty: () => 0 });
// Without termios, terminal sizes use their defaults and raw mode is refused.
export const terminalModeLib = null;
export const ptyLib = denied('pty');
export const cwdLib = denied('cwd', {
  getcwd(buffer: ArrayBuffer) {
    new Uint8Array(buffer).set([47, 0]);
    return buffer;
  },
});
export const processInfo = Object.freeze({
  os,
  arch,
  args: Object.freeze([]) as readonly string[] as string[],
  env: Object.freeze({}) as Record<string, string>,
  execPath: '',
});
export const processLib = denied('process', { getpid: () => 1, getppid: () => 0 });
export const pipe2Lib = null;
export const spawnLib = denied('spawn');
export const spawnChdirLib = null;
export const spawnInheritLib = null;
export const spawnCloseFromLib = null;
export const securityLib = denied('security');
export const securityErrnoLib = null;
