/**
 * internal:security/sandbox/spawn — parent side of the self-sandboxing launcher.
 *
 * When a `Process` is created with a strict sandbox policy, fino does not apply
 * the sandbox itself. Instead it re-executes its own binary as a launcher
 * (`fino --sandbox-launcher <fd>`), hands that child the requested policy over a
 * private socket, and lets the child install every mechanism against itself
 * before it finally `execve`s the target command. This module is the parent half
 * of that handshake: it creates the policy socketpair, asks the caller to spawn
 * the launcher (through the ordinary pipe/posix_spawn path so stdio, `pid`,
 * `kill()`, and `wait()` keep working on the returned handle), exchanges frames,
 * and turns the launcher's installed-mechanism records into a report.
 *
 * The launcher is spawned indirectly through a caller-supplied {@link
 * SpawnLauncher} callback rather than directly, so the same pipe/stdio plumbing
 * that backs an ordinary `Process` also backs a sandboxed one. The parent closes
 * the launcher's socket end once the launcher is running, and keeps its own end
 * for the handshake, closing it once the handshake settles.
 *
 * The handshake runs on the runtime loop. Starting the launcher means starting
 * another Fino process, which takes far longer than a spawn; blocking on its
 * report would freeze every Realm sharing the calling reactor thread for that
 * long. The launch therefore returns as soon as the launcher runs, with its pid
 * and stdio, and settles a `setup` promise when the launcher reports.
 *
 * Error propagation uses the classic CLOEXEC-signaling pattern: after writing
 * its report the launcher marks the socket close-on-exec and `execve`s. A clean
 * EOF on the next read means exec succeeded; an error frame on the still-open
 * socket means a mechanism failed to install or the exec itself failed, and
 * `setup` rejects. Because the report is derived from what the launcher
 * actually installed (not from which option keys were requested),
 * `report.securityBoundary` is a trustworthy statement of whether the policy is
 * fully enforced on this host.
 *
 * ```ts no_run
 * import { launchStrictSandboxed } from 'internal:security/sandbox/spawn';
 *
 * // `spawnFino` runs `fino <args>` through the parent's normal spawn path,
 * // keeping `inheritFds` open in the child; it returns the pid and stdio fds.
 * const launch = launchStrictSandboxed(
 *   '/usr/bin/python3',
 *   ['-c', 'print("hello from the sandbox")'],
 *   { cwd: '/tmp' },
 *   { mode: 'strict', filesystem: { readonly: ['/usr'] }, network: {} },
 *   defaultEnv,
 *   (launcherArgs, inheritFds) => spawnFino(launcherArgs, inheritFds),
 *   false
 * );
 *
 * // launch.pid / launch.stdoutFd / ... drive the child while setup is pending.
 * const { report } = await launch.setup;
 * if (!report.securityBoundary) {
 *   console.warn('sandbox degraded:', report.unsupported);
 * }
 * ```
 *
 * @internal
 */
import { os } from 'internal:process';
import { FdReader, FdWriter } from '../../stream.ts';
import { setFdNonblocking } from '../../process/spawn.ts';
import { libc, errno, setCloexec, AF_UNIX, SOCK_STREAM } from './ffi.ts';
import { encodeFrame, FrameDecoder } from './frame.ts';
import { checkInitialCommand } from './plan.ts';
import { buildReport } from './report.ts';
import type { SandboxPolicy, SandboxCategory } from './plan.ts';
import type { InstalledMechanism, SandboxReport } from './report.ts';
const isLinux = os === 'linux';
/**
 * The pid and stdio file descriptors of a launcher process the caller spawned on
 * the parent's behalf.
 *
 * This is the raw result a {@link SpawnLauncher} callback returns. The three fds
 * are the parent-side ends of the pipes wired to the launcher's standard
 * streams; after the sandbox handshake completes they become the child's own
 * stdio, so the caller keeps them to drive the running command. The struct
 * carries no ownership semantics of its own — whoever receives it is responsible
 * for eventually closing the fds and reaping `pid`.
 *
 * ```ts no_run
 * const launched: LaunchedProcess = spawnFino(['--sandbox-launcher', '7'], [7]);
 * console.log('launcher pid', launched.pid);
 * ```
 */
export interface LaunchedProcess {
  /** Process id of the spawned launcher, later the pid of the exec'd command. */
  pid: number;
  /** Parent-side write end of the child's standard input pipe. */
  stdinFd: number;
  /** Parent-side read end of the child's standard output pipe. */
  stdoutFd: number;
  /** Parent-side read end of the child's standard error pipe. */
  stderrFd: number;
}
/**
 * Callback that spawns `fino <launcherArgs>` through the parent's normal
 * pipe/posix_spawn path, keeping every fd in `inheritFds` open in the child.
 *
 * {@link launchStrictSandboxed} does not create the launcher process directly; it
 * delegates to this callback so that the exact same stdio plumbing that backs an
 * ordinary `Process` also backs a sandboxed one. The callback must invoke the
 * fino binary with the given arguments (which always begin with
 * `--sandbox-launcher <fd>`), leave `inheritFds` (the launcher's socket end)
 * unclosed across the `exec`, and return the resulting pid and stdio fds. The
 * caller closes the inherited fd on its own side once the child is running.
 *
 * ```ts no_run
 * const spawn: SpawnLauncher = (launcherArgs, inheritFds) =>
 *   spawnWithPipes(execPath, [execPath, ...launcherArgs], {}, inheritFds);
 * ```
 */
export type SpawnLauncher = (launcherArgs: string[], inheritFds: number[]) => LaunchedProcess;
/**
 * The sandbox categories the current backend can enforce on this host.
 *
 * Drives the report's `supported` list. On Linux `filesystem` is included only
 * when Landlock was probed available; macOS Seatbelt covers the four
 * non-syscall categories.
 */
function supportedCategories(landlockAvailable: boolean): SandboxCategory[] {
  if (isLinux) {
    const categories: SandboxCategory[] = ['resources'];
    if (landlockAvailable) categories.push('filesystem');
    categories.push('network', 'process', 'syscalls');
    return categories;
  }
  return ['resources', 'filesystem', 'network', 'process'];
}
/**
 * Create a connected `AF_UNIX`/`SOCK_STREAM` socketpair and return its two fds
 * as `[parentEnd, childEnd]`.
 *
 * Throws if the `socketpair(2)` call fails, reporting the raw errno.
 */
function readSocketpair(): [number, number] {
  const buf = new ArrayBuffer(8);
  if (libc.symbols.socketpair(AF_UNIX, SOCK_STREAM, 0, buf) !== 0) {
    throw new Error(`socketpair failed: errno ${errno()}`);
  }
  const view = new DataView(buf);
  return [view.getInt32(0, true), view.getInt32(4, true)];
}
/**
 * What the launcher reported once the sandboxed command was running: the
 * enforcement report and the teardown metadata the parent needs.
 *
 * On Linux the launcher may place the child in a fresh cgroup whose path the
 * parent must remove, and the parent must know whether to reap descendants via
 * `cgroup.kill` or by signalling the process group.
 *
 * ```ts no_run
 * const setup: StrictSandboxSetup = await launch.setup;
 * if (setup.descendantCleanup === 'cgroup' && setup.cgroupPath) removeCgroup(setup.cgroupPath);
 * ```
 */
export interface StrictSandboxSetup {
  /** The enforcement report derived from the mechanisms the launcher installed. */
  report: SandboxReport;
  /**
   * Filesystem path of the per-spawn cgroup the launcher created, present only
   * when a cgroup was installed. The parent must remove this directory on
   * teardown; absent when no cgroup was used.
   */
  cgroupPath?: string;
  /**
   * How the parent should reap the process and its descendants: `'cgroup'` uses
   * the cgroup's `cgroup.kill`, `'processGroup'` sends the signal to `-pgid`.
   */
  descendantCleanup: 'cgroup' | 'processGroup';
}
/**
 * A started strict-sandbox launch: the launcher's pid and stdio at once, and
 * its setup once the handshake completes.
 *
 * The pid and stdio descriptors stay the same when the launcher `execve`s the
 * command, so the caller can hold them, read output, and signal the process
 * while `setup` is pending. `setup` rejects when the launcher could not install
 * the policy or exec the command; the launcher is then exiting or must be
 * killed, and the caller still owns reaping it and closing the descriptors.
 *
 * ```ts no_run
 * const launch: StrictLaunch = launchStrictSandboxed(...);
 * console.log(launch.pid);
 * const { report } = await launch.setup;
 * ```
 */
export interface StrictLaunch extends LaunchedProcess {
  /** Resolves with what the launcher installed, or rejects when setup failed. */
  setup: Promise<StrictSandboxSetup>;
}
/** The next complete frame from `reader`, or `null` at a clean EOF between frames. */
async function nextFrame(reader: FdReader, decoder: FrameDecoder): Promise<unknown | null> {
  for (;;) {
    const frame = decoder.next();
    if (frame !== undefined) return frame;
    const chunk = await reader.read();
    if (chunk.done) {
      decoder.finish();
      return null;
    }
    decoder.push(chunk.value);
  }
}
/**
 * Send the policy and read the launcher's report through the runtime loop, so
 * the Realm keeps running while the launcher starts and installs the policy.
 * Always closes the parent's end of the socket.
 */
async function handshake(
  sock: number,
  request: Uint8Array,
  sandbox: SandboxPolicy,
  landlockAvailable: boolean,
): Promise<StrictSandboxSetup> {
  const writer = new FdWriter(sock, () => {});
  const reader = new FdReader(sock, () => {});
  const decoder = new FrameDecoder();
  try {
    await writer.write(request);
    await writer.flush();
    const reportFrame = await nextFrame(reader, decoder);
    if (reportFrame === null) throw new Error('sandbox launcher exited before reporting');
    const framed = reportFrame as {
      type?: string;
      installed?: InstalledMechanism[];
      cgroupPath?: string;
      descendantCleanup?: 'cgroup' | 'processGroup';
      stage?: string;
      message?: string;
      errno?: number;
    };
    if (framed.type === 'error') {
      throw new Error(
        `sandbox launcher failed at ${framed.stage}: ${framed.message} (errno ${framed.errno ?? 0})`,
      );
    }
    if (framed.type !== 'report' || !Array.isArray(framed.installed)) {
      throw new Error('sandbox launcher sent an unexpected frame');
    }
    // A second read distinguishes a successful execve (clean EOF via CLOEXEC)
    // from an execve failure (an error frame on the still-open socket).
    const tail = await nextFrame(reader, decoder);
    if (tail !== null) {
      const err = tail as { stage?: string; message?: string; errno?: number };
      throw new Error(
        `sandbox launcher failed at ${err.stage ?? 'execve'}: ${err.message ?? 'exec failed'} (errno ${err.errno ?? 0})`,
      );
    }
    const backend = isLinux ? 'linuxNative' : 'macosSeatbelt';
    const report = buildReport(
      sandbox,
      framed.installed,
      backend,
      supportedCategories(landlockAvailable),
    );
    return {
      report,
      ...(framed.cgroupPath === undefined ? {} : { cgroupPath: framed.cgroupPath }),
      descendantCleanup: framed.descendantCleanup ?? 'processGroup',
    };
  } finally {
    // Stop the loop watching the descriptor before it is closed and reused.
    await reader.close();
    await writer.close();
    libc.symbols.close(sock);
  }
}
/**
 * Start `command` under a strict sandbox via the self-sandboxing launcher.
 *
 * Synchronously, this fails fast if `command` is not permitted by
 * `sandbox.process`'s binary allowlist, then creates the policy socketpair and
 * hands its child end to `spawnLauncher` (which must launch `fino
 * --sandbox-launcher <fd>` and keep that fd open across exec). It returns as
 * soon as the launcher is running. The policy frame (with `opts.env`, or
 * `defaultEnv` when absent) and the launcher's report then travel through the
 * runtime loop, never blocking the calling Realm's reactor thread while the
 * launcher starts up, and settle `setup`. `landlockAvailable` only affects the
 * report's `supported` list — it does not gate enforcement, which is decided
 * entirely by what the launcher manages to install.
 *
 * `setup` rejects if the launcher exits before reporting, sends a malformed or
 * error frame, or if the target `execve` fails (surfaced as a trailing error
 * frame on the still-open socket). The parent's socket end is always closed
 * once `setup` settles; the launcher's stdio and reaping stay with the caller.
 *
 * ```ts no_run
 * import { launchStrictSandboxed } from 'internal:security/sandbox/spawn';
 *
 * const launch = launchStrictSandboxed(
 *   '/usr/bin/curl',
 *   ['https://example.com'],
 *   { cwd: '/tmp', env: { PATH: '/usr/bin' } },
 *   {
 *     mode: 'strict',
 *     network: { outbound: [{ action: 'allow', destination: 'example.com', port: 443 }] },
 *     resources: { memoryBytes: 128 * 1024 * 1024 }
 *   },
 *   defaultEnv,
 *   (launcherArgs, inheritFds) => spawnFino(launcherArgs, inheritFds),
 *   isLinux && landlockAvailable()
 * );
 *
 * const { report } = await launch.setup;
 * console.log('enforced:', report.enforced.map((c) => c.category));
 * ```
 */
export function launchStrictSandboxed(
  command: string,
  args: string[],
  opts: { cwd?: string; env?: Record<string, string> },
  sandbox: SandboxPolicy,
  defaultEnv: Record<string, string>,
  spawnLauncher: SpawnLauncher,
  landlockAvailable: boolean,
): StrictLaunch {
  // Fail fast on a disallowed initial binary before spawning anything.
  const commandError = checkInitialCommand(sandbox.process, command);
  if (commandError !== null) throw new Error(commandError);
  const request = encodeFrame({
    command,
    args,
    cwd: opts.cwd,
    env: opts.env ?? defaultEnv,
    sandbox,
  });
  const [parentSock, childSock] = readSocketpair();
  let launched: LaunchedProcess;
  try {
    setCloexec(childSock, false);
    setCloexec(parentSock, true);
    setFdNonblocking(parentSock);
    launched = spawnLauncher(['--sandbox-launcher', String(childSock)], [childSock]);
  } catch (error) {
    libc.symbols.close(parentSock);
    throw error;
  } finally {
    libc.symbols.close(childSock);
  }
  return { ...launched, setup: handshake(parentSock, request, sandbox, landlockAvailable) };
}
