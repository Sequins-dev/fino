/**
 * internal:io/denied — fail-closed replacements for host I/O and Realm primitives.
 *
 * Every builtin that reaches host files, sockets, terminals, processes, or OS
 * policy binds its native symbols through one `internal:io/<family>` module.
 * A runtime recipe that must not reach the host — `sim-guest` for simulations,
 * or `denied-host` for untrusted child Realms — remaps each family to its
 * embedded `internal:guest/io/<family>` builtin, so inheriting a high-level
 * module such as `fino:file` grants its pure logic but no host effect,
 * whatever path reaches the family. Each operation throws when called rather
 * than when imported, so modules still load and fail only at the effect.
 *
 * Observations a module needs to start receive fixed values instead of host
 * state: no arguments or environment, pid 1, working directory `/`, and no
 * terminal.
 *
 * The `denied-host` recipe also remaps the native primitives that reach past a
 * Realm without an io family — the process-wide `BroadcastChannel` registry
 * (`internal:guest/denied/broadcast`) and the bindings that spawn process and
 * sandbox Realms (`internal:guest/denied/realm-native`) — and routes `console`
 * output through `internal:runtime/untrusted-libc`, which strips terminal
 * control sequences.
 *
 * @internal
 */
import { os, arch } from 'internal:process';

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

/** Shape of the fail-closed I/O library exports returned by `deniedIo()`. @internal */
export interface DeniedIoExports {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  readonly fileLib: any;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  readonly watchLib: any;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  readonly streamLib: any;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  readonly socketLib: any;
  readonly networkInterfaces: () => never;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  readonly terminalLib: any;
  readonly terminalModeLib: null;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  readonly ptyLib: any;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  readonly cwdLib: any;
  readonly processInfo: Readonly<{
    os: typeof os;
    arch: typeof arch;
    args: string[];
    env: Record<string, string>;
    execPath: string;
  }>;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  readonly processLib: any;
  readonly pipe2Lib: null;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  readonly spawnLib: any;
  readonly spawnChdirLib: null;
  readonly spawnInheritLib: null;
  readonly spawnCloseFromLib: null;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  readonly securityLib: any;
  readonly securityErrnoLib: null;
}

/** The replacement exports for one boundary, keyed by `owner` and `place`. */
const families = new Map<string, DeniedIoExports>();

/**
 * The fail-closed exports for a boundary. Denied operations throw
 * `<owner> — <family>.<symbol> is unavailable in <place>`.
 *
 * @internal
 */
export function deniedIo(owner: string, place: string): DeniedIoExports {
  const key = `${owner}\0${place}`;
  const cached = families.get(key);
  if (cached) return cached;
  const unavailable = (operation: string): never => {
    throw new Error(`${owner} — ${operation} is unavailable in ${place}`);
  };
  // A library whose every symbol throws, except the fixed observations given.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const denied = (family: string, fixed: Symbols = {}): any =>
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
  const exports: DeniedIoExports = Object.freeze({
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
