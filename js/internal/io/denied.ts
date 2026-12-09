/**
 * internal:io/denied — fail-closed replacements for the direct I/O families.
 *
 * Every builtin that reaches host files, sockets, terminals, processes, or OS
 * policy binds its native symbols through one `internal:io/<family>` module.
 * A boundary that must not reach the host — a simulation, or an untrusted
 * child Realm — replaces each family with `deniedIoRules()`, so inheriting a
 * high-level module such as `fino:file` grants its pure logic but no host
 * effect, whatever path reaches the family. Builtin-to-builtin imports skip
 * `block` rules, which is why the families are replaced rather than blocked.
 * Each operation throws when called rather than when imported, so modules
 * still load and fail only at the effect.
 *
 * Observations a module needs to start receive fixed values instead of host
 * state: no arguments or environment, pid 1, working directory `/`, and no
 * terminal. A harness that admits a virtual device replaces the family with
 * its own module through an ordinary import-map override after these rules.
 *
 * An untrusted Realm needs more than a simulation: `deniedHostRules()` also
 * replaces the native primitives that reach past the Realm without an io
 * family (the process-wide `BroadcastChannel` registry and the bindings that
 * spawn process and sandbox Realms), and routes `console` output through
 * `internal:runtime/untrusted-libc`, which strips terminal control sequences.
 *
 * @internal
 */
import { os, arch } from 'internal:process';
import type { ImportRule } from 'fino:realm';

/**
 * Families a denying boundary replaces, mapped to the exports each must
 * provide, as `name` or `replacement as name`.
 *
 * @internal
 */
export const DENIED_IO_FAMILIES: Readonly<Record<string, string>> = Object.freeze({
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
});

/**
 * Native modules outside the io families that reach past a Realm, mapped to
 * the exports each replacement must provide: the process-wide registry behind
 * `BroadcastChannel`, and the bindings that create (and talk to) process and
 * sandbox Realms. Scheduled child Realms do not use either.
 *
 * @internal
 */
export const DENIED_REALM_PRIMITIVES: Readonly<Record<string, readonly string[]>> = Object.freeze({
  'internal:broadcast': Object.freeze([
    'subscribe',
    'publish',
    'receive',
    'unsubscribe',
    'wakeSubscriber',
  ]),
  'internal:realm-native': Object.freeze([
    'createSandboxContext',
    'stepSandboxContext',
    'forceSandboxContext',
    'getSandboxPortWakeReadFd',
    'getSandboxCompletionFd',
    'sandboxPortSend',
    'sandboxPortRecv',
    'createProcessContext',
    'stepProcessContext',
    'getProcessCompletionFd',
    'processPortSend',
    'processPortRecv',
    'getProcessSocketFd',
    'killProcessContext',
  ]),
});

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Symbols = Record<string, (...args: any[]) => unknown>;

/** The replacement exports for one boundary, keyed by `owner` and `place`. */
const families = new Map<string, Record<string, unknown>>();

/**
 * The fail-closed exports for a boundary. Denied operations throw
 * `<owner> — <family>.<symbol> is unavailable in <place>`.
 *
 * @internal
 */
export function deniedIo(owner: string, place: string): Record<string, unknown> {
  const key = `${owner}\0${place}`;
  const cached = families.get(key);
  if (cached) return cached;
  const unavailable = (operation: string): never => {
    throw new Error(`${owner} — ${operation} is unavailable in ${place}`);
  };
  // A library whose every symbol throws, except the fixed observations given.
  const denied = (family: string, fixed: Symbols = {}) =>
    Object.freeze({
      symbols: new Proxy(fixed, {
        get(target, name) {
          if (typeof name === 'symbol' || Object.hasOwn(target, name)) {
            return Reflect.get(target, name);
          }
          return () => unavailable(`${family}.${name}`);
        },
      }),
      close() {},
    });
  const exports = Object.freeze({
    fileLib: denied('file'),
    watchLib: denied('watch'),
    streamLib: denied('stream'),
    socketLib: denied('socket'),
    networkInterfaces: () => unavailable('networkInterfaces'),
    terminalLib: denied('terminal', { isatty: () => 0 }),
    // Without termios, terminal sizes use their defaults and raw mode is refused.
    terminalModeLib: null,
    ptyLib: denied('pty'),
    cwdLib: denied('cwd', {
      getcwd(buffer: ArrayBuffer) {
        new Uint8Array(buffer).set([47, 0]);
        return buffer;
      },
    }),
    processInfo: Object.freeze({
      os,
      arch,
      args: Object.freeze([]) as readonly string[] as string[],
      env: Object.freeze({}) as Record<string, string>,
      execPath: '',
    }),
    processLib: denied('process', { getpid: () => 1, getppid: () => 0 }),
    pipe2Lib: null,
    spawnLib: denied('spawn'),
    spawnChdirLib: null,
    spawnInheritLib: null,
    spawnCloseFromLib: null,
    securityLib: denied('security'),
    securityErrnoLib: null,
  });
  families.set(key, exports);
  return exports;
}

/**
 * Import rules that replace every `internal:io` family with `deniedIo(owner,
 * place)`. Append them after a Realm's other rules so they win.
 *
 * @internal
 */
export function deniedIoRules(owner: string, place: string): ImportRule[] {
  const args = `${JSON.stringify(owner)}, ${JSON.stringify(place)}`;
  return Object.entries(DENIED_IO_FAMILIES).map(([pattern, names]) => {
    const bindings = names
      .split(',')
      .map((entry) => {
        const [from, as] = entry.trim().split(/\s+as\s+/);
        return as === undefined ? from! : `${from}: ${as}`;
      })
      .join(', ');
    return {
      pattern,
      directive: {
        type: 'source',
        code:
          `import { deniedIo } from 'internal:io/denied';\n` +
          `export const { ${bindings} } = deniedIo(${args});`,
        source_map: '',
      },
    };
  });
}

/**
 * Fail-closed exports for one of `DENIED_REALM_PRIMITIVES`: each function
 * throws `<owner> — <module>.<name> is unavailable in <place>`.
 *
 * @internal
 */
export function deniedPrimitive(
  owner: string,
  place: string,
  specifier: string,
): Record<string, () => never> {
  const label = specifier.replace(/^internal:/, '');
  return Object.freeze(
    Object.fromEntries(
      (DENIED_REALM_PRIMITIVES[specifier] ?? []).map((name) => [
        name,
        (): never => {
          throw new Error(`${owner} — ${label}.${name} is unavailable in ${place}`);
        },
      ]),
    ),
  );
}

/**
 * Import rules for an untrusted Realm: `deniedIoRules()`, every
 * `DENIED_REALM_PRIMITIVES` module replaced by `deniedPrimitive()`, and
 * `internal:runtime/libc` replaced by `internal:runtime/untrusted-libc`.
 * Append them after a Realm's other rules so they win.
 *
 * @internal
 */
export function deniedHostRules(owner: string, place: string): ImportRule[] {
  const args = `${JSON.stringify(owner)}, ${JSON.stringify(place)}`;
  const source = (code: string) => ({ type: 'source' as const, code, source_map: '' });
  return [
    ...deniedIoRules(owner, place),
    ...Object.entries(DENIED_REALM_PRIMITIVES).map(([pattern, names]) => ({
      pattern,
      directive: source(
        `import { deniedPrimitive } from 'internal:io/denied';\n` +
          `export const { ${names.join(', ')} } = deniedPrimitive(${args}, ${JSON.stringify(pattern)});`,
      ),
    })),
    {
      pattern: 'internal:runtime/libc',
      directive: source(`export * from 'internal:runtime/untrusted-libc';`),
    },
  ];
}
