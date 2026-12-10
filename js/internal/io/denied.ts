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
 * (`internal:denied/broadcast`) and the bindings that spawn process and
 * sandbox Realms (`internal:denied/realm-native`) — and routes `console`
 * output through `internal:runtime/untrusted-libc`, which strips terminal
 * control sequences.
 *
 * @internal
 */
import { os, arch } from 'internal:process';
import {
  ObjectCreate,
  ObjectFreeze,
  ObjectHasOwn,
  ObjectKeys,
  StringPrototypeSlice,
  StringPrototypeStartsWith,
} from 'internal:primordials';

const { bind, call } = Function.prototype;
const uncurry = bind.bind(call) as <F extends (this: never, ...args: never[]) => unknown>(
  fn: F,
) => F extends (this: infer T, ...args: infer A) => infer R ? (self: T, ...args: A) => R : never;

const ErrorCtor = Error;
const MapCtor = Map;
const MapPrototypeGet = uncurry(Map.prototype.get) as <K, V>(
  map: Map<K, V>,
  key: K,
) => V | undefined;
const MapPrototypeSet = uncurry(Map.prototype.set) as <K, V>(
  map: Map<K, V>,
  key: K,
  value: V,
) => Map<K, V>;
const ProxyCtor = Proxy;
const ReflectGet = Reflect.get;
const Uint8ArrayCtor = Uint8Array;

/**
 * Native modules outside the io families that reach past a Realm, mapped to
 * the exports each replacement must provide: the process-wide registry behind
 * `BroadcastChannel`, and the bindings that create (and talk to) process and
 * sandbox Realms. Scheduled child Realms do not use either.
 *
 * @internal
 */
export const DENIED_REALM_PRIMITIVES: Readonly<Record<string, readonly string[]>> = ObjectFreeze({
  'internal:broadcast': ObjectFreeze([
    'subscribe',
    'publish',
    'receive',
    'unsubscribe',
    'wakeSubscriber',
  ]),
  'internal:realm-native': ObjectFreeze([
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
const families = new MapCtor<string, DeniedIoExports>();

/**
 * The fail-closed exports for a boundary. Denied operations throw
 * `<owner> — <family>.<symbol> is unavailable in <place>`.
 *
 * @internal
 */
export function deniedIo(owner: string, place: string): DeniedIoExports {
  const key = `${owner}\0${place}`;
  const cached = MapPrototypeGet(families, key);
  if (cached) return cached;
  const unavailable = (operation: string): never => {
    throw new ErrorCtor(`${owner} — ${operation} is unavailable in ${place}`);
  };
  // A library whose every symbol throws, except the fixed observations given.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const denied = (family: string, fixed?: Symbols): any => {
    const target = ObjectCreate(null) as Symbols;
    if (fixed !== undefined) {
      const keys = ObjectKeys(fixed);
      for (let i = 0; i < keys.length; i++) {
        const name = keys[i]!;
        target[name] = fixed[name]!;
      }
    }
    const handler = ObjectCreate(null) as ProxyHandler<Symbols>;
    handler.get = (obj, name) => {
      if (typeof name === 'symbol' || ObjectHasOwn(obj, name)) {
        return ReflectGet(obj, name);
      }
      return () => unavailable(`${family}.${name}`);
    };
    const symbols = new ProxyCtor(target, handler);
    const lib = ObjectCreate(null) as { symbols: Symbols; close(): void };
    lib.symbols = symbols;
    lib.close = () => {};
    return ObjectFreeze(lib);
  };
  const emptyArgs = ObjectFreeze([]) as readonly string[] as string[];
  const emptyEnv = ObjectFreeze(ObjectCreate(null) as Record<string, string>);
  const exports: DeniedIoExports = ObjectFreeze({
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
        const view = new Uint8ArrayCtor(buffer);
        view[0] = 47;
        view[1] = 0;
        return buffer;
      },
    }),
    processInfo: ObjectFreeze({
      os,
      arch,
      args: emptyArgs,
      env: emptyEnv,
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
  MapPrototypeSet(families, key, exports);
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
  const label = StringPrototypeStartsWith(specifier, 'internal:')
    ? StringPrototypeSlice(specifier, 'internal:'.length)
    : specifier;
  const out = ObjectCreate(null) as Record<string, () => never>;
  const names = ObjectHasOwn(DENIED_REALM_PRIMITIVES, specifier)
    ? DENIED_REALM_PRIMITIVES[specifier]!
    : [];
  for (let i = 0; i < names.length; i++) {
    const name = names[i]!;
    out[name] = (): never => {
      throw new ErrorCtor(`${owner} — ${label}.${name} is unavailable in ${place}`);
    };
  }
  return ObjectFreeze(out);
}
