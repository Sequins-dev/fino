/**
 * fino:process - process information and child process spawning.
 *
 * This module combines two concerns: process metadata (pid, Realm-local cwd,
 * argv, env, stdio, signal subscriptions, and runtime stats) and the `Process`
 * class for spawning child processes with piped stdio. Static host metadata
 * comes from `internal:process`, which is a Rust synthetic module injected at
 * compile time with values that would be awkward to retrieve from JS (e.g.
 * `execPath` needs the Rust binary's own path, and `env` needs to snapshot the
 * environ at startup). Each Realm initializes its own working directory from
 * the host and may change it independently; spawned children explicitly inherit
 * that value.
 *
 * The child-process APIs are POSIX-oriented. They use `posix_spawnp(3)`,
 * `pipe(2)`, `kill(2)`, and `waitpid(2)` semantics, with macOS and Linux
 * event-loop integrations for process-exit notification. This is not Node's
 * global `process` object or `child_process` API: stdio is always three
 * parent-managed pipes, `env` replaces rather than merges, and there is no
 * shell option, detached child mode, IPC channel, uid/gid switching, Node
 * event-emitter process lifecycle, or Windows behavior contract.
 *
 * ## Pipe lifecycle
 *
 * Three close-on-exec pipes create six file descriptors before spawning:
 *
 * - `stdin`: `[stdinR -> child stdin, stdinW -> parent Writer]`
 * - `stdout`: `[stdoutR -> parent Reader, stdoutW -> child stdout]`
 * - `stderr`: `[stderrR -> parent Reader, stderrW -> child stderr]`
 *
 * `posix_spawn_file_actions_*` wires the child-side fds before exec, and
 * unrelated descriptors are closed across exec so concurrent Realms never
 * couple child lifecycles through inherited handles. The parent-side fds are
 * set to `O_NONBLOCK` for the event loop.
 *
 * ## Waiting for child processes
 *
 * `Process.wait()` uses kernel-native notifications (`EVFILT_PROC` on macOS,
 * `pidfd_open(2)` on Linux) and reaps with non-blocking `waitpid(pid, WNOHANG)`
 * so waiting never blocks a reactor thread.
 *
 * ```ts no_run
 * import { pid, cwd, argv } from 'fino:process';
 * console.log(`PID ${pid}, CWD ${cwd()}, args: ${argv.join(' ')}`);
 * ```
 *
 * ```ts no_run
 * import { Process } from 'fino:process';
 *
 * const proc = new Process('/bin/echo', ['hello world']);
 * for await (const chunk of proc.stdout) {
 *   console.log(new TextDecoder().decode(chunk));
 * }
 * const { code } = await proc.wait();
 * ```
 */
import { info, lib } from 'internal:io/process';
import { lib as stdioLib } from 'internal:io/stdio';
import { getRealmCwd, setRealmCwd } from 'internal:process/cwd';
import { interceptProcessExit } from 'internal:process/exit';
import { FdReader, FdWriter } from './internal/stream.ts';
import { setFdNonblocking, signalChild } from './internal/process/spawn.ts';
import { lazy } from 'fino:signals';
import type { ReadonlySignal } from 'fino:signals';

export { Process, type ProcessOptions, type WaitResult } from './internal/process/child.ts';
export {
  SIGHUP,
  SIGINT,
  SIGQUIT,
  SIGKILL,
  SIGUSR1,
  SIGUSR2,
  SIGPIPE,
  SIGALRM,
  SIGTERM,
  SIGCHLD,
  SIGWINCH,
  signal,
  signalArmed,
} from './internal/process/signals.ts';
export {
  processSandboxCapabilities,
  type ProcessSandboxBackendCapability,
  type ProcessSandboxCapabilities,
  type ProcessSandboxCapability,
  type ProcessSandboxFilesystem,
  type ProcessSandboxNativeFeature,
  type ProcessSandboxNetwork,
  type ProcessSandboxNetworkRule,
  type ProcessSandboxOptions,
  type ProcessSandboxProcessPolicy,
  type ProcessSandboxReport,
  type ProcessSandboxResources,
  type ProcessSandboxSyscalls,
  type ProcessSandboxViolationBehavior,
} from './internal/security/sandbox/validate.ts';

const { os, arch, args, env, execPath } = info;
const isLinux = os === 'linux';
const RUSAGE_SELF = 0;
let lastEventLoopLagMs = 0;

/**
 * Runtime process metadata re-exported from `internal:process`.
 *
 * `os` and `arch` identify the platform, `env` is the startup environment
 * snapshot, and `execPath` is the fino executable path.
 *
 * ```ts no_run
 * import { arch, env, execPath, os } from 'fino:process';
 *
 * console.log(os, arch, execPath, env.PATH);
 * ```
 */
export { os, arch, env, execPath };

/**
 * Command-line arguments.
 *
 * `argv[0]` is the fino binary and `argv[1]` is the script path when a script
 * was launched. The array is a startup snapshot from the runtime.
 *
 * ```ts no_run
 * import { argv } from 'fino:process';
 *
 * console.log(argv.slice(2));
 * ```
 */
export { args as argv };

/**
 * Best-effort runtime statistics for the current process.
 */
export interface ProcessStats {
  pid: number;
  /** Peak resident set size in bytes (`ru_maxrss`); it never decreases. */
  rssBytes: number;
  heapUsedBytes?: number;
  heapTotalBytes?: number;
  externalBytes?: number;
  eventLoopLagMs: number;
  timestamp: number;
}

function currentRssBytes(): number {
  const buf = new ArrayBuffer(256);
  const rc = Number(lib.symbols.getrusage(RUSAGE_SELF, buf));
  if (rc !== 0) return 1;
  // struct rusage opens with ru_utime and ru_stime, two 16-byte timevals on
  // 64-bit Darwin and glibc, so ru_maxrss is at offset 32.
  const maxrss = Number(new DataView(buf).getBigInt64(32, true));
  if (!Number.isFinite(maxrss) || maxrss <= 0) return 1;
  return isLinux ? maxrss * 1024 : maxrss;
}

/**
 * Return best-effort current process statistics.
 *
 * RSS is read from `getrusage(RUSAGE_SELF)`. Heap fields are present only when
 * the runtime has a heap-stat source for the active platform.
 */
export function processStats(): ProcessStats {
  return {
    pid,
    rssBytes: currentRssBytes(),
    eventLoopLagMs: lastEventLoopLagMs,
    timestamp: Date.now(),
  };
}

/**
 * Cold signal of process statistics sampled on an interval.
 */
export function processStatsSignal(intervalMs = 1000): ReadonlySignal<ProcessStats> {
  return lazy(processStats(), (set) => {
    let expected = Date.now() + intervalMs;
    const sample = () => {
      const now = Date.now();
      lastEventLoopLagMs = Math.max(0, now - expected);
      expected = now + intervalMs;
      set(processStats());
    };
    const timer = setInterval(sample, intervalMs);
    sample();
    return () => clearInterval(timer);
  });
}

/**
 * Current process ID.
 *
 * This value is read once from `getpid()` during module evaluation and is
 * stable for the lifetime of the process.
 *
 * ```ts no_run
 * import { pid } from 'fino:process';
 *
 * console.log(`running as ${pid}`);
 * ```
 */
export const pid = lib.symbols.getpid();

/**
 * Parent process ID.
 *
 * This value is read from `getppid()` during module evaluation. It may not
 * reflect later parent changes caused by reparenting after startup.
 *
 * ```ts no_run
 * import { ppid } from 'fino:process';
 *
 * console.log(`parent ${ppid}`);
 * ```
 */
export const ppid = lib.symbols.getppid();

/**
 * Terminate the current process immediately with exit status `code` (default
 * `0`).
 *
 * Flushes buffered stdout/stderr before exiting so pending console output is
 * not lost. Uses `_exit` (not `exit(3)`) after the flush to avoid running C
 * atexit handlers. This function never returns; errors during stream flushing
 * are swallowed so the process still exits.
 *
 * ```ts no_run
 * import { exit } from 'fino:process';
 *
 * exit(0);
 * ```
 */
export function exit(code: number = 0): never {
  interceptProcessExit(code);
  // Flush coalesce buffers so buffered output isn't silently discarded.
  // flushSync() uses write(2) directly; errors are swallowed so _exit always runs.
  try {
    _stdout?.flushSync();
  } catch (_) {}
  try {
    _stderr?.flushSync();
  } catch (_) {}
  lib.symbols._exit(code);
  throw new Error('unreachable');
}

/**
 * Return the current working directory.
 *
 * Throws if `getcwd(2)` fails. The returned string is decoded as UTF-8 from a
 * fixed-size buffer.
 *
 * ```ts no_run
 * import { cwd } from 'fino:process';
 *
 * console.log(cwd());
 * ```
 */
export function cwd(): string {
  return getRealmCwd();
}

/**
 * Change the current working directory to `path`. Throws on failure.
 *
 * The change belongs to the current Realm. Other Realms in the same process
 * retain their own working directories, and child processes spawned without an
 * explicit `cwd` inherit this Realm's value. Relative paths are resolved from
 * the current Realm directory. The target must resolve to an existing readable
 * directory.
 *
 * ```ts no_run
 * import { chdir, cwd } from 'fino:process';
 *
 * chdir('/tmp');
 * console.log(cwd());
 * ```
 */
export function chdir(path: string): void {
  setRealmCwd(path);
}

/**
 * Send `signal` to process `targetPid`. Throws if the syscall fails.
 *
 * The target may be the current process, a child, or any process permitted by
 * the operating system. Passing an invalid PID or signal causes an error.
 *
 * ```ts no_run
 * import { kill, pid, SIGTERM } from 'fino:process';
 *
 * kill(pid, SIGTERM);
 * ```
 */
export function kill(targetPid: number, signal: number): void {
  signalChild(targetPid, signal);
}

let _stdin: FdReader | null = null;
let _stdout: FdWriter | null = null;
let _stderr: FdWriter | null = null;
const _noop = () => {};

/**
 * Returns a Reader for the current process's stdin (fd 0).
 *
 * Sets the fd to non-blocking mode on first call. The same `FdReader` instance
 * is returned on subsequent calls. Throws if changing fd 0 to non-blocking mode
 * fails.
 *
 * ```ts no_run
 * import { stdin } from 'fino:process';
 *
 * for await (const chunk of stdin()) console.log(chunk.byteLength);
 * ```
 */
export function stdin(): FdReader {
  if (_stdin === null) {
    setFdNonblocking(0);
    _stdin = new FdReader(0, _noop);
  }
  return _stdin;
}

/**
 * Returns a Writer for the current process's stdout (fd 1).
 *
 * Sets the fd to non-blocking mode on first call. Bytes go through the
 * `internal:io/stdio` family, so a Realm with virtual standard output (such as
 * a `fino test --parallel` test Realm) receives them there. The same `FdWriter`
 * instance is returned on subsequent calls; use `flushSync()` before abrupt
 * exits when output ordering matters.
 *
 * ```ts no_run
 * import { stdout } from 'fino:process';
 *
 * await stdout().write(new TextEncoder().encode('hello\n'));
 * ```
 */
export function stdout(): FdWriter {
  if (_stdout === null) {
    setFdNonblocking(1, stdioLib);
    _stdout = new FdWriter(1, _noop, stdioLib);
  }
  return _stdout;
}

/**
 * Returns a Writer for the current process's stderr (fd 2).
 *
 * Sets the fd to non-blocking mode on first call. Like `stdout()`, it writes
 * through the `internal:io/stdio` family. The same `FdWriter` instance is
 * returned on subsequent calls. Throws if changing fd 2 to non-blocking mode
 * fails.
 *
 * ```ts no_run
 * import { stderr } from 'fino:process';
 *
 * await stderr().write(new TextEncoder().encode('error\n'));
 * ```
 */
export function stderr(): FdWriter {
  if (_stderr === null) {
    setFdNonblocking(2, stdioLib);
    _stderr = new FdWriter(2, _noop, stdioLib);
  }
  return _stderr;
}
