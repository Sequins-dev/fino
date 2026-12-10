/**
 * fino:process - process information and child process spawning.
 *
 * This module combines two concerns: process metadata (pid, Realm-local cwd,
 * argv, env, etc.) and the `Process` class for spawning child processes with
 * piped stdio. Static host metadata comes from `internal:process`, which is a Rust
 * synthetic module injected at compile time with values that would be awkward
 * to retrieve from JS (e.g. `execPath` needs the Rust binary's own path, and
 * `env` needs to snapshot the environ at startup).
 * Each Realm initializes its own working directory from the host and may
 * change it independently; spawned children explicitly inherit that value.
 *
 * The child-process APIs are POSIX-oriented. They use `posix_spawnp(3)`,
 * `pipe(2)`, `kill(2)`, and `waitpid(2)` semantics, with macOS and Linux
 * event-loop integrations for process-exit notification.
 * This is not Node's global `process` object or `child_process` API: stdio is
 * always three parent-managed pipes, `env` replaces rather than merges, and
 * there is no shell option, detached child mode, IPC channel, uid/gid switching,
 * Node event-emitter process lifecycle, or Windows behavior contract.
 *
 * **Why posix_spawn?**
 * `execve(2)` replaces the current process image, so spawning a different
 * program while keeping Fino alive requires a primitive that creates a child
 * process and then execs it. `posix_spawnp(3)` provides that operation while
 * keeping the child-side fd setup inside libc file actions.
 *
 *
 * ## Pipe lifecycle
 *
 * Three close-on-exec pipes create six file descriptors before spawning:
 *
 *   stdin:  [stdinR  -> child stdin,  stdinW  -> parent Writer]
 *   stdout: [stdoutR -> parent Reader, stdoutW -> child stdout]
 *   stderr: [stderrR -> parent Reader, stderrW -> child stderr]
 *
 * `posix_spawn_file_actions_*` wires the child-side fds before exec. Linux
 * creates the descriptors atomically with `pipe2(O_CLOEXEC)` and closes every
 * unrelated descriptor from fd 3 upward in ordinary children; macOS combines
 * close-on-exec descriptors with `POSIX_SPAWN_CLOEXEC_DEFAULT`. This prevents
 * concurrent Realms from coupling child lifecycles through inherited pipes,
 * sockets, or event-loop descriptors. The parent-side fds are set to
 * `O_NONBLOCK` for the event loop.
 *
 *
 * ## buildCStringArray and GC lifetime
 *
 * `posix_spawnp(3)` takes a `char**` argv and a `char**` envp. We build these from
 * JS strings by encoding each string to a null-terminated UTF-8 buffer and
 * placing pointers to those buffers into a pointer array. The tricky part is
 * GC lifetime: if the individual string buffers (`bufs`) are collected before
 * `posix_spawnp` copies them, the pointer array will contain dangling pointers. To prevent
 * this, `buildCStringArray` returns both the pointer array and the `bufs`
 * array; callers keep `bufs` as a local variable so it remains in scope (and
 * therefore kept alive by the GC) through the spawn call.
 *
 *
 * ## Waiting for the child process
 *
 * `Process.wait()` uses kernel-native mechanisms to avoid polling:
 *
 * - **macOS**: `loop.proc(lp, pid)` registers an EVFILT_PROC kevent. kqueue
 *   delivers a NOTE_EXIT event the instant the child changes state, with zero
 *   CPU overhead while the parent waits for exit.
 *
 * - **Linux**: `pidfd_open(2)` (syscall 434) returns a file descriptor that
 *   becomes readable when the child exits. We poll it with `loop.readable()`
 *   just like any other fd, then close the pidfd. This is the modern
 *   alternative to `waitpid(2)` polling loops.
 *
 * In both cases, after the kernel signals exit, `waitpid(pid, WNOHANG)` confirms
 * and reaps the zombie. A stale readiness notification is re-armed rather than
 * ever blocking a reactor thread. The status integer
 * is decoded using the POSIX WIFEXITED / WIFSIGNALED macros inlined as bit
 * operations.
 *
 *
 * ## Exit status decoding
 *
 * `waitpid` fills an `int` status word with the following encoding:
 *   - bits [6:0] = 0x00 -> exited normally; exit code is bits [15:8]
 *   - bits [6:0] != 0x00 and != 0x7f -> killed by signal; signal is bits [6:0]
 *   - bits [6:0] = 0x7f -> stopped (WIFSTOPPED) - we ignore this case
 *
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
import { info, lib, pipe2Lib } from 'internal:io/process';
import { O_CLOEXEC } from 'internal:file/constants';
import { lib as stdioLib } from 'internal:io/stdio';
import {
  launchStrictSandboxed,
  type StrictSandboxSetup,
} from './internal/security/sandbox/spawn.ts';
import {
  killAndRemoveCgroup,
  cgroupCpuAvailable,
  resolveDelegatedRoot,
} from './internal/security/sandbox/cgroup.ts';
import { landlockAvailable } from './internal/security/sandbox/landlock.ts';
import { seccompAvailable } from './internal/security/sandbox/seccomp.ts';
import { seatbeltAvailable } from './internal/security/sandbox/seatbelt.ts';
import type { SandboxPolicy } from './internal/security/sandbox/plan.ts';
import { encodeUtf8, decodeUtf8 } from 'internal:encoding';
import { getRealmCwd, setRealmCwd } from 'internal:process/cwd';
import { interceptProcessExit } from 'internal:process/exit';
import { FdReader, FdWriter } from './internal/stream.ts';
import * as loop from './internal/runtime/loop.ts';
import {
  type ChildExitStatus,
  closeFd,
  setFdNonblocking,
  signalChild,
  spawnPosix,
  trySignalChild,
  watchChildExit,
} from './internal/process/spawn.ts';
import { topic, Topic } from './context/topic.ts';
import type { TraceCarriers, TracingMessage } from './context/topic.ts';
import { runtimeTracingTopic } from './internal/diagnostics.ts';
import { lazy } from 'fino:signals';
import type { ReadonlySignal } from 'fino:signals';

/**
 * Message shared by the `process.run` phases: `start` before the child is
 * spawned, `end` once `wait()` observes its exit, `error` if spawning fails.
 */
interface ProcessRunMessage extends TraceCarriers, TracingMessage {
  command: string;
  sandboxed: boolean;
  pid?: number;
  code?: number | null;
  signal?: number | null;
}
const _processRunOp = runtimeTracingTopic<ProcessRunMessage>('process', 'run');

/**
 * OpenTelemetry environment-carrier key for a propagation field: uppercased,
 * with every character outside `[A-Z0-9_]` replaced by `_`
 * (`traceparent` → `TRACEPARENT`).
 */
function _envCarrierKey(key: string): string {
  return key.toUpperCase().replace(/[^A-Z0-9_]/g, '_');
}

/**
 * Child environment carrying the parent's trace context through the
 * OpenTelemetry environment carrier (`TRACEPARENT`, `TRACESTATE`, …).
 *
 * A caller that set `TRACEPARENT` (in any letter case) in an explicit `env`
 * keeps it: the caller decided which trace the child joins, so nothing is
 * overwritten. Otherwise every existing `TRACEPARENT`/`TRACESTATE` variant is
 * removed before injecting, so the child never pairs this span with a stale
 * `TRACESTATE` from another trace.
 */
function _envWithTraceContext(
  base: Record<string, string>,
  carrier: Record<string, string> | undefined,
  explicit: boolean,
): Record<string, string> {
  if (carrier === undefined || Object.keys(carrier).length === 0) return base;
  const keys = Object.keys(base);
  if (explicit && keys.some((key) => _envCarrierKey(key) === 'TRACEPARENT')) return base;
  const next = { ...base };
  for (const key of keys) {
    const normalized = _envCarrierKey(key);
    if (normalized === 'TRACEPARENT' || normalized === 'TRACESTATE') delete next[key];
  }
  for (const [key, value] of Object.entries(carrier)) next[_envCarrierKey(key)] = value;
  return next;
}
const { os, arch, args, env, execPath } = info;
/**
 * Options for spawning a child process.
 *
 * Only `cwd` and `env` are supported. Node-style options such as `stdio`,
 * `shell`, `detached`, `ipc`, `uid`, and `gid` are not part of this API.
 *
 * ```ts no_run
 * import { Process, type ProcessOptions } from 'fino:process';
 *
 * const opts: ProcessOptions = { cwd: '/tmp', env: { PATH: '/usr/bin' } };
 * const proc = new Process('/usr/bin/env', [], opts);
 * ```
 */
export interface ProcessOptions {
  /**
   * Working directory for the child process.
   *
   * When omitted, the child inherits the parent's current working directory.
   * If the directory cannot be entered during spawn setup, construction throws
   * before a child process is returned.
   *
   * ```ts no_run
   * import type { ProcessOptions } from 'fino:process';
   *
   * const opts: ProcessOptions = { cwd: '/srv/app' };
   * ```
   */
  cwd?: string;
  /**
   * Environment passed to the spawned process.
   *
   * When omitted, the runtime startup environment snapshot is used. Supplying
   * this object replaces, rather than merges with, the inherited environment.
   *
   * ```ts no_run
   * import type { ProcessOptions } from 'fino:process';
   *
   * const opts: ProcessOptions = { env: { PATH: '/usr/bin', NODE_ENV: 'test' } };
   * ```
   */
  env?: Record<string, string>;
  /**
   * Optional sandbox request for this child process.
   *
   * The sandbox API is capability-reported. `strict` mode requests an
   * OS-enforced security boundary installed before the child runs and fails
   * closed when the platform cannot enforce every requested category.
   * `bestEffort` mode may spawn the child without enforcing requested policy
   * categories, but the returned `Process.sandboxReport` records exactly what
   * happened.
   *
   * ```ts no_run
   * import { Process, type ProcessOptions } from 'fino:process';
   *
   * const opts: ProcessOptions = {
   *   sandbox: {
   *     mode: 'bestEffort',
   *     resources: { memoryBytes: 64 * 1024 * 1024 }
   *   }
   * };
   * const proc = new Process('/bin/echo', ['hello'], opts);
   * console.log(proc.sandboxReport.enforced.length);
   * ```
   */
  sandbox?: ProcessSandboxOptions;
}
/**
 * Sandbox options for a child process.
 *
 * This type describes the requested policy. It is not the same thing as the
 * enforced policy. Always inspect `Process.sandboxReport` after construction to
 * see which categories were actually enforced by the selected backend.
 */
export interface ProcessSandboxOptions {
  /**
   * Requested sandbox mode.
   *
   * `strict` is a security-boundary request and fails closed unless a strict
   * backend can enforce the policy before child code runs. `bestEffort` is not a
   * security boundary; it only reports the platform/backend subsets that were
   * enforced.
   */
  mode: 'strict' | 'bestEffort';
  /**
   * Resource limits requested for the child and descendants.
   */
  resources?: ProcessSandboxResources;
  /**
   * Filesystem access policy requested for the child.
   */
  filesystem?: ProcessSandboxFilesystem;
  /**
   * Network access policy requested for the child.
   */
  network?: ProcessSandboxNetwork;
  /**
   * Process creation and execution policy requested for the child.
   */
  process?: ProcessSandboxProcessPolicy;
  /**
   * Syscall policy requested for the child.
   */
  syscalls?: ProcessSandboxSyscalls;
}
/**
 * Resource limits requested for a sandboxed process.
 */
export interface ProcessSandboxResources {
  /**
   * Maximum resident or cgroup memory in bytes when the backend supports an
   * enforcing memory limit.
   */
  memoryBytes?: number;
  /**
   * Maximum process count when the backend supports PID-count limits.
   */
  pids?: number;
  /**
   * CPU quota as a fraction where `1` means one full CPU.
   */
  cpu?: number;
}
/**
 * Filesystem policy requested for a sandboxed process.
 */
export interface ProcessSandboxFilesystem {
  /**
   * Writable absolute paths requested inside the sandbox view.
   */
  writable?: string[];
  /**
   * Readonly absolute paths requested inside the sandbox view.
   */
  readonly?: string[];
}
/**
 * Network policy requested for a sandboxed process.
 */
export interface ProcessSandboxNetwork {
  /**
   * Outbound connect rules.
   */
  outbound?: ProcessSandboxNetworkRule[];
  /**
   * Inbound bind/listen rules.
   */
  inbound?: ProcessSandboxNetworkRule[];
}
/**
 * A single network policy rule.
 */
export interface ProcessSandboxNetworkRule {
  /**
   * Whether matching traffic should be allowed or denied.
   */
  action: 'allow' | 'deny';
  /**
   * Destination host, IP, CIDR, or `*`, depending on backend support.
   */
  destination?: string;
  /**
   * TCP or UDP port.
   */
  port?: number;
  /**
   * Network protocol covered by the rule.
   */
  protocol?: 'tcp' | 'udp';
}
/**
 * Process creation policy requested for a sandboxed process.
 */
export interface ProcessSandboxProcessPolicy {
  /**
   * Whether the child may fork or clone additional processes.
   */
  allowFork?: boolean;
  /**
   * Whether the child may exec a different binary after startup.
   */
  allowExec?: boolean;
  /**
   * Executable basenames or paths allowed by an enforcing backend.
   */
  allowedBinaries?: string[];
}
/**
 * Syscall policy requested for a sandboxed process.
 */
export interface ProcessSandboxSyscalls {
  /**
   * Syscall policy mode.
   */
  mode: 'allowlist' | 'denylist';
  /**
   * Syscall names in the selected policy mode.
   */
  names: string[];
}
/**
 * Effective sandbox report attached to each `Process`.
 *
 * A report is intentionally separate from the requested `sandbox` options so
 * callers can distinguish intent from enforcement. Best-effort mode is never a
 * security boundary.
 */
export interface ProcessSandboxReport {
  /**
   * Requested mode, or `none` when no sandbox was requested.
   */
  mode: 'none' | 'strict' | 'bestEffort';
  /**
   * Backend selected for the spawn.
   */
  backend: 'none' | 'linuxNative' | 'macosSeatbelt';
  /**
   * Whether the process is protected by a security boundary.
   */
  securityBoundary: boolean;
  /**
   * Policy categories supported by the selected backend.
   */
  supported: ProcessSandboxCapability[];
  /**
   * Policy categories that were enforced.
   */
  enforced: ProcessSandboxCapability[];
  /**
   * Requested categories that were not enforced.
   */
  unsupported: ProcessSandboxCapability[];
  /**
   * Backend and platform diagnostics that explain capability decisions.
   */
  diagnostics: string[];
  /**
   * Claimed behavior for denied operations.
   */
  violationBehavior: ProcessSandboxViolationBehavior[];
}
/**
 * Per-category sandbox capability status.
 */
export interface ProcessSandboxCapability {
  /**
   * Policy category covered by this report entry.
   */
  category: 'resources' | 'filesystem' | 'network' | 'process' | 'syscalls';
  /**
   * Human-readable explanation suitable for diagnostics.
   */
  reason: string;
}
/**
 * Denial behavior reported for an enforced sandbox category.
 */
export interface ProcessSandboxViolationBehavior {
  /**
   * Policy category covered by this behavior.
   */
  category: ProcessSandboxCapability['category'];
  /**
   * Observable behavior when the backend denies an operation.
   */
  behavior: 'kill' | 'eperm' | 'denySpawn' | 'auditOnly';
  /**
   * Human-readable explanation suitable for diagnostics.
   */
  reason: string;
}
/**
 * Sandbox capability summary for the current runtime process.
 */
export interface ProcessSandboxCapabilities {
  /**
   * Platform identifier used by the current runtime.
   */
  platform: string;
  /**
   * Whether `ProcessOptions.sandbox.mode = 'strict'` can currently enforce a
   * security boundary.
   */
  strictAvailable: boolean;
  /**
   * Whether reporting-only best-effort sandbox metadata can be attached to a
   * spawned process.
   */
  bestEffortAvailable: boolean;
  /**
   * Backends known to this runtime and their current availability.
   */
  backends: ProcessSandboxBackendCapability[];
  /**
   * Native platform features probed by the host runtime before JS startup.
   */
  features: ProcessSandboxNativeFeature[];
}
/**
 * Native sandbox-related host capability.
 */
export interface ProcessSandboxNativeFeature {
  /**
   * Stable feature name.
   */
  name: string;
  /**
   * Whether the feature appeared available at startup.
   */
  available: boolean;
  /**
   * Human-readable explanation for the feature state.
   */
  reason: string;
}
/**
 * Availability details for a sandbox backend.
 */
export interface ProcessSandboxBackendCapability {
  /**
   * Backend name used by `ProcessSandboxReport.backend`.
   */
  name: ProcessSandboxReport['backend'];
  /**
   * Whether the backend can currently be selected.
   */
  available: boolean;
  /**
   * Human-readable reason for the current availability state.
   */
  reason: string;
  /**
   * Policy categories this backend can enforce when available.
   */
  supported: ProcessSandboxCapability['category'][];
}
/**
 * Exit status returned by `Process.wait`.
 *
 * Exactly one of `code` or `signal` is usually non-null. Both can be `null` for
 * status states the decoder does not currently expose, such as stopped
 * children.
 *
 * ```ts no_run
 * import type { WaitResult } from 'fino:process';
 *
 * const result: WaitResult = { code: 0, signal: null };
 * ```
 */
export interface WaitResult {
  /**
   * Numeric exit code for a normally exited child.
   *
   * The value is `null` when the child was killed by a signal or when the
   * status could not be decoded as a normal exit.
   *
   * ```ts no_run
   * import { Process } from 'fino:process';
   *
   * const result = await new Process('/bin/true', []).wait();
   * console.log(result.code);
   * ```
   */
  code: number | null;
  /**
   * Signal number that terminated the child.
   *
   * The value is `null` for normal exits. Use exported signal constants such as
   * `SIGTERM` when comparing known signals.
   *
   * ```ts no_run
   * import { Process, SIGTERM } from 'fino:process';
   *
   * const result = await new Process('/bin/sleep', ['1']).wait();
   * console.log(result.signal === SIGTERM);
   * ```
   */
  signal: number | null;
}
// ---------------------------------------------------------------------------
// Re-exports from internal:process
// ---------------------------------------------------------------------------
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
// ---------------------------------------------------------------------------
// Platform constants
// ---------------------------------------------------------------------------
const isLinux = os === 'linux';
// fcntl(2) constants
const F_SETFD = 2;
const FD_CLOEXEC = 1;
// Default signal for kill (also exported in signal constants below)
const _SIGTERM = 15;
const RUSAGE_SELF = 0;
let lastEventLoopLagMs = 0;
// ---------------------------------------------------------------------------
// Internal helpers
// ---------------------------------------------------------------------------
/** Read the two int32 fds from a pipe() output buffer. */
function readPipeFds(
  buf:
    | ArrayBuffer
    | {
        buffer: ArrayBuffer;
      },
): [number, number] {
  const view = new DataView(buf instanceof ArrayBuffer ? buf : buf.buffer);
  return [view.getInt32(0, true), view.getInt32(4, true)];
}
function createProcessPipe(buf: ArrayBuffer, label: string): void {
  const rc = Number(
    pipe2Lib === null ? lib.symbols.pipe(buf) : pipe2Lib.symbols.pipe2(buf, O_CLOEXEC),
  );
  if (rc < 0) throw new Error(`pipe() failed for ${label}`);
  if (pipe2Lib !== null) return;
  const [readFd, writeFd] = readPipeFds(buf);
  if (
    Number(lib.symbols.fcntl(readFd, F_SETFD, FD_CLOEXEC)) < 0 ||
    Number(lib.symbols.fcntl(writeFd, F_SETFD, FD_CLOEXEC)) < 0
  ) {
    closeFd(readFd);
    closeFd(writeFd);
    throw new Error(`fcntl(FD_CLOEXEC) failed for ${label}`);
  }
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
// ---------------------------------------------------------------------------
// Process-level APIs
// ---------------------------------------------------------------------------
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
 * Terminate the current process immediately.
 * Flushes buffered stdout/stderr before exiting so pending console output is
 * not lost. Uses `_exit` (not `exit(3)`) after the flush to avoid running C
 * atexit handlers.
 *
 * This function never returns. Errors during stream flushing are swallowed so
 * the process still exits.
 *
 * ```ts no_run
 * import { exit } from 'fino:process';
 *
 * exit(0);
 * ```
 *
 * @param {number} [code=0] exit status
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
 *
 * @returns {string}
 */
export function cwd(): string {
  return getRealmCwd();
}
/**
 * Change the current working directory. Throws on failure.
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
 *
 * @param {string} path
 */
export function chdir(path: string): void {
  setRealmCwd(path);
}
/**
 * Send a signal to a process. Throws if the syscall fails.
 *
 * The target may be the current process, a child, or any process permitted by
 * the operating system. Passing an invalid PID or signal causes an error.
 *
 * ```ts no_run
 * import { kill, pid, SIGTERM } from 'fino:process';
 *
 * kill(pid, SIGTERM);
 * ```
 *
 * @param {number} targetPid
 * @param {number} signal
 */
export function kill(targetPid: number, signal: number): void {
  signalChild(targetPid, signal);
}
// ---------------------------------------------------------------------------
// process.stdin / stdout / stderr - lazy FdReader/FdWriter singletons
// ---------------------------------------------------------------------------
let _stdin: FdReader | null = null;
let _stdout: FdWriter | null = null;
let _stderr: FdWriter | null = null;
const _noop = () => {};
/**
 * Returns a Reader for the current process's stdin (fd 0).
 * Sets the fd to non-blocking mode on first call.
 *
 * The same `FdReader` instance is returned on subsequent calls. The call can
 * throw if changing fd 0 to non-blocking mode fails.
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
 * Sets the fd to non-blocking mode on first call. Bytes go through the
 * `internal:io/stdio` family, so a Realm with virtual standard output (such as
 * a `fino test --parallel` test Realm) receives them there.
 *
 * The same `FdWriter` instance is returned on subsequent calls. Use
 * `flushSync()` before abrupt exits when output ordering matters.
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
 * Sets the fd to non-blocking mode on first call. Like `stdout()`, it writes
 * through the `internal:io/stdio` family.
 *
 * The same `FdWriter` instance is returned on subsequent calls. The call can
 * throw if changing fd 2 to non-blocking mode fails.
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
// ---------------------------------------------------------------------------
// Signal handling - Topic-based API
// ---------------------------------------------------------------------------
/**
 * Hangup signal number.
 *
 * ```ts no_run
 * import { SIGHUP, signal } from 'fino:process';
 *
 * signal('SIGHUP').subscribe(({ signo }) => console.log(signo === SIGHUP));
 * ```
 */
export const SIGHUP = 1;
/**
 * Interrupt signal number.
 *
 * ```ts no_run
 * import { SIGINT, signal } from 'fino:process';
 *
 * signal('SIGINT').subscribe(({ signo }) => console.log(signo === SIGINT));
 * ```
 */
export const SIGINT = 2;
/**
 * Quit signal number.
 *
 * ```ts no_run
 * import { SIGQUIT } from 'fino:process';
 *
 * console.log(SIGQUIT);
 * ```
 */
export const SIGQUIT = 3;
/**
 * Kill signal number.
 *
 * `SIGKILL` cannot be caught or handled by `signal()`, but it can be sent with
 * `kill()` where the operating system permits it.
 *
 * ```ts no_run
 * import { kill, pid, SIGKILL } from 'fino:process';
 *
 * kill(pid, SIGKILL);
 * ```
 */
export const SIGKILL = 9;
/**
 * User-defined signal 1 number.
 *
 * The numeric value is platform-aware: Linux and Darwin use different values.
 *
 * ```ts no_run
 * import { SIGUSR1, signal } from 'fino:process';
 *
 * signal('SIGUSR1').subscribe(({ signo }) => console.log(signo === SIGUSR1));
 * ```
 */
export const SIGUSR1 = isLinux ? 10 : 30;
/**
 * User-defined signal 2 number.
 *
 * The numeric value is platform-aware: Linux and Darwin use different values.
 *
 * ```ts no_run
 * import { SIGUSR2, signal } from 'fino:process';
 *
 * signal('SIGUSR2').subscribe(({ signo }) => console.log(signo === SIGUSR2));
 * ```
 */
export const SIGUSR2 = isLinux ? 12 : 31;
/**
 * Broken pipe signal number.
 *
 * ```ts no_run
 * import { SIGPIPE } from 'fino:process';
 *
 * console.log(SIGPIPE);
 * ```
 */
export const SIGPIPE = 13;
/**
 * Alarm signal number.
 *
 * ```ts no_run
 * import { SIGALRM, signal } from 'fino:process';
 *
 * signal('SIGALRM').subscribe(({ signal }) => console.log(signal));
 * ```
 */
export const SIGALRM = 14;
/**
 * Termination signal number.
 *
 * This is the default signal used by `Process.kill()`.
 *
 * ```ts no_run
 * import { Process, SIGTERM } from 'fino:process';
 *
 * const proc = new Process('/bin/sleep', ['10']);
 * proc.kill(SIGTERM);
 * ```
 */
export const SIGTERM = 15;
/**
 * Child-status signal number.
 *
 * The numeric value is platform-aware. This signal is delivered when child
 * process status changes.
 *
 * ```ts no_run
 * import { SIGCHLD, signal } from 'fino:process';
 *
 * signal('SIGCHLD').subscribe(({ signo }) => console.log(signo === SIGCHLD));
 * ```
 */
export const SIGCHLD = isLinux ? 17 : 20;
/**
 * Signal number for `SIGWINCH` (terminal window size changed).
 *
 * ```ts no_run
 * import { SIGWINCH, signal } from 'fino:process';
 *
 * signal('SIGWINCH').subscribe(({ signo }) => console.log(signo === SIGWINCH));
 * ```
 */
export const SIGWINCH = 28;
const _signalNumbers: Record<string, number> = {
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
};
const _childDefaultSignals = Object.values(_signalNumbers).filter((signo) => signo !== SIGKILL);
/** Set of signal names already registered with the event loop. */
const _registeredSignals = new Set<string>();
/** Arming promise per registered signal name, awaited by `signalArmed()`. */
const _signalArmed = new Map<string, Promise<void>>();
const _emptySandboxReport: ProcessSandboxReport = {
  mode: 'none',
  backend: 'none',
  securityBoundary: false,
  supported: [],
  enforced: [],
  unsupported: [],
  diagnostics: [],
  violationBehavior: [],
};
// Sandbox mechanism availability is probed directly through the enforcement
// modules — no native daemon probe. Each feature reflects a real syscall/tool
// check on the current host.
function probeSandboxFeatures(): ProcessSandboxNativeFeature[] {
  if (isLinux) {
    return [
      {
        name: 'landlock',
        available: landlockAvailable(),
        reason: landlockAvailable()
          ? 'Landlock LSM is enabled'
          : 'Landlock LSM is not enabled on this kernel',
      },
      {
        name: 'seccomp',
        available: seccompAvailable(),
        reason: seccompAvailable()
          ? 'seccomp filtering is available'
          : 'seccomp is not available on this kernel',
      },
      {
        name: 'cgroup-cpu',
        available: cgroupCpuAvailable(),
        reason: cgroupCpuAvailable()
          ? 'a delegated cgroup v2 cpu controller is available'
          : 'no delegated cgroup v2 cpu controller',
      },
    ];
  }
  const seatbelt = seatbeltAvailable();
  return [
    {
      name: 'macos-seatbelt',
      available: seatbelt,
      reason: seatbelt ? 'sandbox-exec can apply Seatbelt profiles' : 'sandbox-exec is unavailable',
    },
  ];
}
// Probing touches syscalls and TextEncoder, which are not available at module
// evaluation, so features and capabilities are computed lazily on first use and
// cached.
let _sandboxFeaturesCache: ProcessSandboxNativeFeature[] | undefined;
function sandboxFeatures(): ProcessSandboxNativeFeature[] {
  if (_sandboxFeaturesCache === undefined) _sandboxFeaturesCache = probeSandboxFeatures();
  return _sandboxFeaturesCache;
}
function nativeSandboxFeatureAvailable(name: string): boolean {
  return sandboxFeatures().some((feature) => feature.name === name && feature.available);
}
function linuxStrictSupportedCategories(): ProcessSandboxCapability['category'][] {
  return [
    'resources',
    ...(isLinux && landlockAvailable() ? ['filesystem' as const] : []),
    'network',
    'process',
    'syscalls',
  ];
}
function macosStrictSupportedCategories(): ProcessSandboxCapability['category'][] {
  return nativeSandboxFeatureAvailable('macos-seatbelt')
    ? ['resources', 'filesystem', 'network', 'process']
    : [];
}
function buildSandboxCapabilities(): ProcessSandboxCapabilities {
  const macos = macosStrictSupportedCategories();
  return {
    platform: os,
    strictAvailable: isLinux || macos.length > 0,
    bestEffortAvailable: true,
    backends: [
      {
        name: 'none',
        available: true,
        reason: 'reporting-only backend; no sandbox policy is enforced',
        supported: [],
      },
      {
        name: 'linuxNative',
        available: isLinux,
        reason: isLinux
          ? 'in-process Linux strict sandbox spawn path is available for probed Linux enforcement features'
          : 'linuxNative requires Linux',
        supported: linuxStrictSupportedCategories(),
      },
      {
        name: 'macosSeatbelt',
        available: macos.length > 0,
        reason:
          os === 'darwin'
            ? nativeSandboxFeatureAvailable('macos-seatbelt')
              ? 'sandbox-exec can apply Seatbelt profiles'
              : 'macOS Seatbelt probe failed; strict sandbox fails closed'
            : 'macosSeatbelt requires macOS',
        supported: macos,
      },
    ],
    features: sandboxFeatures(),
  };
}
/**
 * Report sandbox backend capabilities for the current runtime.
 *
 * This function does not spawn a process and does not imply enforcement. It is
 * intended for feature detection and diagnostics before choosing
 * `ProcessOptions.sandbox`. `strictAvailable` reflects whether an enforcing
 * backend can be selected on this host; `bestEffort` is always available as
 * reporting metadata only.
 *
 * ```ts no_run
 * import { processSandboxCapabilities } from 'fino:process';
 *
 * const caps = processSandboxCapabilities();
 * if (!caps.strictAvailable) console.log(caps.backends);
 * ```
 */
export function processSandboxCapabilities(): ProcessSandboxCapabilities {
  return buildSandboxCapabilities();
}
function requestedSandboxCategories(sandbox: ProcessSandboxOptions): ProcessSandboxCapability[] {
  const unsupported: ProcessSandboxCapability[] = [];
  if (sandbox.resources !== undefined) {
    unsupported.push({
      category: 'resources',
      reason: 'resource limits require a sandbox backend; this spawn used posix_spawnp',
    });
  }
  if (sandbox.filesystem !== undefined) {
    unsupported.push({
      category: 'filesystem',
      reason: 'filesystem policy requires an enforcing sandbox backend',
    });
  }
  if (sandbox.network !== undefined) {
    unsupported.push({
      category: 'network',
      reason: 'network policy requires an enforcing sandbox backend',
    });
  }
  if (sandbox.process !== undefined) {
    unsupported.push({
      category: 'process',
      reason: 'process policy requires an enforcing sandbox backend',
    });
  }
  if (sandbox.syscalls !== undefined) {
    unsupported.push({
      category: 'syscalls',
      reason: 'syscall policy requires an enforcing sandbox backend',
    });
  }
  return unsupported;
}
function assertSandboxNumber(value: unknown, path: string, integer = false): void {
  if (
    typeof value !== 'number' ||
    !Number.isFinite(value) ||
    value <= 0 ||
    (integer && !Number.isInteger(value))
  ) {
    throw new Error(`${path} must be a positive ${integer ? 'integer' : 'finite number'}`);
  }
}
function assertSandboxString(value: unknown, path: string): void {
  if (typeof value !== 'string' || value.length === 0) {
    throw new Error(`${path} must be a non-empty string`);
  }
  if (value.includes('\0') || value.includes('\n')) {
    throw new Error(`${path} must not contain null bytes or newlines`);
  }
}
function assertSandboxAbsolutePath(value: unknown, path: string): void {
  assertSandboxString(value, path);
  if (!(value as string).startsWith('/')) {
    throw new Error(`${path} must be an absolute path`);
  }
}
function assertSandboxStringArray(
  value: unknown,
  path: string,
  validate: (entry: unknown, entryPath: string) => void,
): void {
  if (!Array.isArray(value)) throw new Error(`${path} must be an array`);
  for (let i = 0; i < value.length; i++) validate(value[i], `${path}[${i}]`);
}
function validateSandboxNetworkRules(value: unknown, path: string): void {
  if (value === undefined) return;
  if (!Array.isArray(value)) throw new Error(`${path} must be an array`);
  for (let i = 0; i < value.length; i++) {
    const rulePath = `${path}[${i}]`;
    const rule = value[i] as ProcessSandboxNetworkRule;
    if (rule == null || typeof rule !== 'object') throw new Error(`${rulePath} must be an object`);
    if (rule.action !== 'allow' && rule.action !== 'deny')
      throw new Error(`${rulePath}.action must be 'allow' or 'deny'`);
    if (rule.destination !== undefined)
      assertSandboxString(rule.destination, `${rulePath}.destination`);
    if (rule.port !== undefined) {
      if (
        typeof rule.port !== 'number' ||
        !Number.isInteger(rule.port) ||
        rule.port < 1 ||
        rule.port > 65535
      ) {
        throw new Error(`${rulePath}.port must be an integer from 1 to 65535`);
      }
    }
    if (rule.protocol !== undefined && rule.protocol !== 'tcp' && rule.protocol !== 'udp') {
      throw new Error(`${rulePath}.protocol must be 'tcp' or 'udp'`);
    }
  }
}
function assertCoarseNetworkRules(
  rules: ProcessSandboxNetworkRule[] | undefined,
  path: string,
): void {
  if (rules === undefined) return;
  for (let i = 0; i < rules.length; i++) {
    const rule = rules[i];
    const rulePath = `${path}[${i}]`;
    if (rule.destination !== undefined && rule.destination !== '*') {
      throw new Error(
        `${rulePath}.destination '${rule.destination}' requires filtered egress, which is not yet supported; strict mode only enforces coarse allow/deny of all network access`,
      );
    }
    if (rule.port !== undefined) {
      throw new Error(
        `${rulePath}.port requires filtered egress, which is not yet supported; strict mode only enforces coarse allow/deny of all network access`,
      );
    }
    if (rule.protocol !== undefined) {
      throw new Error(
        `${rulePath}.protocol requires filtered egress, which is not yet supported; strict mode only enforces coarse allow/deny of all network access`,
      );
    }
  }
}
function validateSandboxOptions(sandbox: ProcessSandboxOptions): void {
  if (sandbox.resources !== undefined) {
    const resources = sandbox.resources;
    if (resources.memoryBytes !== undefined)
      assertSandboxNumber(resources.memoryBytes, 'sandbox.resources.memoryBytes', true);
    if (resources.pids !== undefined)
      assertSandboxNumber(resources.pids, 'sandbox.resources.pids', true);
    if (resources.cpu !== undefined) assertSandboxNumber(resources.cpu, 'sandbox.resources.cpu');
  }
  if (sandbox.filesystem !== undefined) {
    const filesystem = sandbox.filesystem;
    if (filesystem.writable !== undefined)
      assertSandboxStringArray(
        filesystem.writable,
        'sandbox.filesystem.writable',
        assertSandboxAbsolutePath,
      );
    if (filesystem.readonly !== undefined)
      assertSandboxStringArray(
        filesystem.readonly,
        'sandbox.filesystem.readonly',
        assertSandboxAbsolutePath,
      );
  }
  if (sandbox.network !== undefined) {
    validateSandboxNetworkRules(sandbox.network.outbound, 'sandbox.network.outbound');
    validateSandboxNetworkRules(sandbox.network.inbound, 'sandbox.network.inbound');
  }
  if (sandbox.process !== undefined) {
    const process = sandbox.process;
    if (process.allowFork !== undefined && typeof process.allowFork !== 'boolean')
      throw new Error('sandbox.process.allowFork must be a boolean');
    if (process.allowExec !== undefined && typeof process.allowExec !== 'boolean')
      throw new Error('sandbox.process.allowExec must be a boolean');
    if (process.allowedBinaries !== undefined)
      assertSandboxStringArray(
        process.allowedBinaries,
        'sandbox.process.allowedBinaries',
        assertSandboxString,
      );
  }
  if (sandbox.syscalls !== undefined) {
    const syscalls = sandbox.syscalls;
    if (syscalls.mode !== 'allowlist' && syscalls.mode !== 'denylist')
      throw new Error("sandbox.syscalls.mode must be 'allowlist' or 'denylist'");
    assertSandboxStringArray(syscalls.names, 'sandbox.syscalls.names', assertSandboxString);
  }
}
function resolveSandboxReport(sandbox: ProcessSandboxOptions | undefined): ProcessSandboxReport {
  if (sandbox === undefined) return _emptySandboxReport;
  if (sandbox.mode !== 'strict' && sandbox.mode !== 'bestEffort') {
    throw new Error(`Unsupported sandbox mode: ${String(sandbox.mode)}`);
  }
  validateSandboxOptions(sandbox);
  if (sandbox.mode === 'strict') {
    validateStrictSandboxSupported(sandbox);
    throw new Error('strict sandbox mode must use native sandbox spawn');
  }
  return {
    mode: 'bestEffort',
    backend: 'none',
    securityBoundary: false,
    supported: [],
    enforced: [],
    unsupported: requestedSandboxCategories(sandbox),
    diagnostics: [
      'No sandbox backend is active; child spawned through posix_spawnp with reporting-only best-effort sandbox metadata',
    ],
    violationBehavior: [],
  };
}
function validateStrictSandboxSupported(sandbox: ProcessSandboxOptions): void {
  // Strict mode is fail-closed: if a requested category has no enforcement
  // mechanism on this host, reject before spawn rather than run a child that
  // believes it is sandboxed when it is not.
  assertCoarseNetworkRules(sandbox.network?.outbound, 'sandbox.network.outbound');
  assertCoarseNetworkRules(sandbox.network?.inbound, 'sandbox.network.inbound');
  const wantsExecScope =
    sandbox.process?.allowExec === false || (sandbox.process?.allowedBinaries?.length ?? 0) > 0;
  const wantsSeccomp =
    sandbox.syscalls !== undefined ||
    sandbox.process?.allowFork === false ||
    sandbox.network !== undefined;
  if (!isLinux) {
    if (os !== 'darwin' || !nativeSandboxFeatureAvailable('macos-seatbelt')) {
      throw new Error('strict sandbox mode is not available on this platform');
    }
    // macOS enforces filesystem, process-exec scoping, and coarse network via
    // Seatbelt. Syscall filtering and fork denial have no Seatbelt equivalent
    // mapped to this API, so they remain Linux-only and fail closed here.
    if (sandbox.syscalls !== undefined) {
      throw new Error('strict sandbox syscalls policy requires Linux seccomp support');
    }
    if (sandbox.process?.allowFork === false) {
      throw new Error('strict sandbox process.allowFork policy requires Linux seccomp support');
    }
    return;
  }
  // Linux: probe each mechanism the policy needs and fail loudly if absent.
  if ((sandbox.filesystem !== undefined || wantsExecScope) && !landlockAvailable()) {
    throw new Error(
      'strict sandbox filesystem/process-exec policy requires the Landlock LSM, which is not enabled on this kernel',
    );
  }
  if (wantsSeccomp && !seccompAvailable()) {
    throw new Error(
      'strict sandbox syscalls/process/network policy requires seccomp, which is not enabled on this kernel',
    );
  }
  if (sandbox.resources?.cpu !== undefined && !cgroupCpuAvailable()) {
    throw new Error(
      'strict sandbox resources.cpu requires a delegated cgroup v2 cpu controller (set FINO_SANDBOX_CGROUP_ROOT to a subtree with cpu enabled in cgroup.subtree_control); there is no rlimit equivalent for a fractional CPU quota',
    );
  }
}
/**
 * Subscribe to a POSIX signal via a Topic.
 *
 * Returns a named Topic (`'process:<NAME>'`) that publishes `{ signal, signo }`
 * each time the signal is delivered. On the first call for a given signal name,
 * the signal is registered with the event loop so that delivery does not kill
 * the process. Subsequent calls return the same topic without re-registering.
 *
 * @param {string} name - Signal name (e.g. `'SIGTERM'`, `'SIGUSR1'`)
 * @returns {Topic} A Topic that publishes `{ signal: string, signo: number }` on delivery
 *
 * ```ts no_run
 * import { signal } from './process.ts';
 *
 * const handle = signal('SIGTERM').subscribe(({ signal }) => {
 *   console.log(`Received ${signal}, shutting down...`);
 *   handle.dispose();
 * });
 *
 * // Later: handle.dispose() to unsubscribe
 * ```
 *
 * Unknown signal names throw. The returned topic is shared by signal name, so
 * multiple calls subscribe to the same event source.
 *
 * The signal's default action is suppressed immediately, but the watch itself
 * is armed asynchronously by the realm that owns the process event loop. Await
 * `signalArmed()` before raising the signal yourself; delivery from outside the
 * process needs no such care.
 */
export function signal(name: string): Topic {
  const t = topic('process:' + name);
  if (!_registeredSignals.has(name)) {
    const signo = _signalNumbers[name];
    if (signo == null) throw new Error('Unknown signal: ' + name);
    _registeredSignals.add(name);
    _signalArmed.set(
      name,
      loop.signal(signo, function fireSignal() {
        t.publish({
          signal: name,
          signo,
        });
      }),
    );
  }
  return t;
}
/**
 * Resolve once `name`'s watch is armed on the process event loop.
 *
 * `signal()` registers the watch without waiting for it, so a signal raised in
 * the same turn can be missed. Await this first when the process signals
 * itself, as tests and self-restart flows do.
 *
 * ```ts no_run
 * import { signal, signalArmed, kill, pid, SIGUSR1 } from 'fino:process';
 *
 * const events = signal('SIGUSR1');
 * await signalArmed('SIGUSR1');
 * kill(pid, SIGUSR1);
 * ```
 *
 * @param name Signal name previously passed to `signal()`.
 */
export function signalArmed(name: string): Promise<void> {
  return _signalArmed.get(name) ?? Promise.resolve();
}
// ---------------------------------------------------------------------------
// Process class
// ---------------------------------------------------------------------------
/**
 * Spawn a child process with piped stdin, stdout, and stderr.
 *
 * The child is launched via `posix_spawnp()`. The parent receives:
 * - `stdin` - a Writer to send bytes to the child's stdin
 * - `stdout` - a Reader to receive bytes from the child's stdout
 * - `stderr` - a Reader to receive bytes from the child's stderr
 *
 * Construction throws if pipe creation, spawn file-action setup, process spawn,
 * or parent-side non-blocking setup fails.
 *
 * ```ts no_run
 * import { Process } from 'fino:process';
 *
 * const proc = new Process('/usr/bin/cat', []);
 * await proc.stdin.write(new TextEncoder().encode('hello\n'));
 * proc.stdin.close();
 * for await (const chunk of proc.stdout) {
 *   console.log(new TextDecoder().decode(chunk));
 * }
 * const { code } = await proc.wait();
 * ```
 */
export class Process {
  /**
   * Private property `#pid` used by `Process`.
   *
   * This implementation detail is included when documentation is built with
   * `--include-private`. It describes state or helper behavior used by the
   * owning module rather than a stable application-facing contract. Prefer the
   * public API around the owning type unless you are maintaining this runtime.
   *
   * @example
   * ```ts no_run
   * class IncludePrivateExample {
   *   #pid = undefined;
   *
   *   readInternalState() {
   *     return this.#pid;
   *   }
   * }
   * ```
   *
   * @internal
   */
  #pid: number;
  /**
   * Private property `#stdin` used by `Process`.
   *
   * This implementation detail is included when documentation is built with
   * `--include-private`. It describes state or helper behavior used by the
   * owning module rather than a stable application-facing contract. Prefer the
   * public API around the owning type unless you are maintaining this runtime.
   *
   * @example
   * ```ts no_run
   * class IncludePrivateExample {
   *   #stdin = undefined;
   *
   *   readInternalState() {
   *     return this.#stdin;
   *   }
   * }
   * ```
   *
   * @internal
   */
  #stdin: FdWriter;
  /**
   * Private property `#stdout` used by `Process`.
   *
   * This implementation detail is included when documentation is built with
   * `--include-private`. It describes state or helper behavior used by the
   * owning module rather than a stable application-facing contract. Prefer the
   * public API around the owning type unless you are maintaining this runtime.
   *
   * @example
   * ```ts no_run
   * class IncludePrivateExample {
   *   #stdout = undefined;
   *
   *   readInternalState() {
   *     return this.#stdout;
   *   }
   * }
   * ```
   *
   * @internal
   */
  #stdout: FdReader;
  /**
   * Private property `#stderr` used by `Process`.
   *
   * This implementation detail is included when documentation is built with
   * `--include-private`. It describes state or helper behavior used by the
   * owning module rather than a stable application-facing contract. Prefer the
   * public API around the owning type unless you are maintaining this runtime.
   *
   * @example
   * ```ts no_run
   * class IncludePrivateExample {
   *   #stderr = undefined;
   *
   *   readInternalState() {
   *     return this.#stderr;
   *   }
   * }
   * ```
   *
   * @internal
   */
  #stderr: FdReader;
  /**
   * Effective sandbox report for this process; undefined until a strict
   * sandbox's launcher has reported.
   *
   * @internal
   */
  #sandboxReport: ProcessSandboxReport | undefined;
  /**
   * Settles once the process is running under its sandbox: at construction
   * for ordinary processes, when the launcher reports for strict sandboxes.
   *
   * @internal
   */
  #ready: Promise<ProcessSandboxReport>;
  /**
   * Why a strict sandbox's setup failed, once it has.
   *
   * @internal
   */
  #setupError: unknown;
  /**
   * The exit watch started on this process's behalf after a failed sandbox
   * setup, so the launcher is reaped even when `wait()` is never called.
   *
   * @internal
   */
  #reaping: Promise<ChildExitStatus> | undefined;
  /**
   * The signal `kill()` delivered before a strict sandbox reported, to extend
   * to the process's descendants once their cleanup strategy is known.
   *
   * @internal
   */
  #earlySignal: number | undefined;
  /**
   * Per-spawn cgroup path to tear down once the child is reaped, if the strict
   * sandbox created one. Undefined for non-cgroup spawns.
   *
   * @internal
   */
  #cgroupPath: string | undefined;
  /**
   * How to reap descendants of a strict-sandboxed child on teardown: via the
   * spawn cgroup's `cgroup.kill`, or by killing the child's process group.
   * Undefined for non-strict spawns.
   *
   * @internal
   */
  #descendantCleanup: 'cgroup' | 'processGroup' | undefined;
  /**
   * True after `wait()` has been called once.
   *
   * @internal
   */
  #waitStarted: boolean;
  /** The single reaping wait, shared by `wait()` and disposal. */
  #waiting: Promise<WaitResult> | null = null;
  /** Set once the child has been reaped; its pid may then be reused. */
  #reaped = false;
  #disposed: Promise<void> | null = null;
  /**
   * Telemetry message for this child's `process.run` operation, present only
   * when a subscriber was listening at spawn time.
   *
   * @internal
   */
  #telemetry: ProcessRunMessage | undefined;
  /**
   * Spawn a child process.
   *
   * The command should be an executable path accepted by `posix_spawnp(3)`.
   * Arguments exclude `argv[0]`; the constructor prepends `command`. `opts.env`
   * replaces the inherited environment snapshot. `opts.cwd` is applied by
   * libc spawn file actions when supported by the platform; when omitted, the
   * child inherits the calling Realm's current working directory.
   *
   * Standard input, output, and error are always exposed as pipes on the
   * returned object. This constructor does not interpret Node-style `shell`,
   * `stdio`, `detached`, `ipc`, `uid`, or `gid` options.
   * Ordinary children inherit no other parent descriptors. Strict sandbox
   * launchers retain only their explicitly required bootstrap descriptors.
   *
   * ```ts no_run
   * import { Process } from 'fino:process';
   *
   * const proc = new Process('/bin/echo', ['hello'], { cwd: '/tmp' });
   * const result = await proc.wait();
   * ```
   *
   * @param {string} command Absolute or executable path to run.
   * @param {string[]} [cmdArgs=[]] Arguments excluding `argv[0]`.
   * @param {{ cwd?: string, env?: object }} [opts] Optional cwd and environment.
   */
  constructor(command: string, cmdArgs: string[], opts?: ProcessOptions) {
    opts = {
      ...opts,
      cwd: opts?.cwd ?? cwd(),
    };
    if (cmdArgs == null) cmdArgs = [];
    if (opts.sandbox?.mode === 'strict') {
      validateSandboxOptions(opts.sandbox);
      validateStrictSandboxSupported(opts.sandbox);
      const launched = launchStrictSandboxed(
        command,
        cmdArgs,
        { cwd: opts.cwd, env: opts.env },
        opts.sandbox as unknown as SandboxPolicy,
        env as Record<string, string>,
        (launcherArgs, inheritFds) =>
          this.#spawnWithPipes(execPath, [execPath, ...launcherArgs], {}, inheritFds),
        isLinux && landlockAvailable(),
      );
      this.#pid = launched.pid;
      // Sandboxed children are traced but never receive TRACEPARENT: their
      // environment is exactly what the sandbox policy grants.
      if (_processRunOp.hasSubscribers) {
        this.#telemetry = { command, sandboxed: true, pid: launched.pid };
        _processRunOp.start.publish(this.#telemetry);
      }
      this.#stdin = new FdWriter(launched.stdinFd, function closeStdin() {
        closeFd(launched.stdinFd);
      });
      this.#stdout = new FdReader(launched.stdoutFd, function closeStdout() {
        closeFd(launched.stdoutFd);
      });
      this.#stderr = new FdReader(launched.stderrFd, function closeStderr() {
        closeFd(launched.stderrFd);
      });
      this.#sandboxReport = undefined;
      this.#setupError = undefined;
      this.#reaping = undefined;
      this.#earlySignal = undefined;
      this.#cgroupPath = undefined;
      this.#descendantCleanup = undefined;
      this.#waitStarted = false;
      const mayCreateCgroup = isLinux && opts.sandbox.resources !== undefined;
      this.#ready = launched.setup.then(
        (setup) => this.#sandboxReady(setup),
        (error: unknown) => this.#sandboxFailed(error, mayCreateCgroup),
      );
      // `wait()` surfaces a setup failure too, so an unobserved `ready` must not
      // count as an unhandled rejection.
      this.#ready.catch(() => {});
      return;
    }
    const sandboxReport = resolveSandboxReport(opts.sandbox);
    let telemetry: ProcessRunMessage | undefined;
    let spawnOpts = opts;
    if (_processRunOp.hasSubscribers) {
      // A subscriber fills `carrier`; the child inherits it as TRACEPARENT.
      telemetry = { command, sandboxed: false, carrier: {} };
      _processRunOp.start.publish(telemetry);
      const childEnv = (opts.env ?? env) as Record<string, string>;
      const traced = _envWithTraceContext(childEnv, telemetry.carrier, opts.env !== undefined);
      if (traced !== childEnv) spawnOpts = { ...opts, env: traced };
    }
    let spawned: { pid: number; stdinFd: number; stdoutFd: number; stderrFd: number };
    try {
      spawned = this.#spawnWithPipes(command, [command, ...cmdArgs], spawnOpts);
    } catch (error) {
      if (telemetry !== undefined) {
        telemetry.error = error;
        _processRunOp.error.publish(telemetry);
        _processRunOp.end.publish(telemetry);
      }
      throw error;
    }
    if (telemetry !== undefined) telemetry.pid = spawned.pid;
    this.#telemetry = telemetry;
    this.#pid = spawned.pid;
    this.#stdin = new FdWriter(spawned.stdinFd, function closeStdin() {
      closeFd(spawned.stdinFd);
    });
    this.#stdout = new FdReader(spawned.stdoutFd, function closeStdout() {
      closeFd(spawned.stdoutFd);
    });
    this.#stderr = new FdReader(spawned.stderrFd, function closeStderr() {
      closeFd(spawned.stderrFd);
    });
    this.#sandboxReport = sandboxReport;
    this.#ready = Promise.resolve(sandboxReport);
    this.#setupError = undefined;
    this.#reaping = undefined;
    this.#earlySignal = undefined;
    this.#cgroupPath = undefined;
    this.#descendantCleanup = undefined;
    this.#waitStarted = false;
  }
  /** Adopt a strict sandbox's report and descendant cleanup once it has started. */
  #sandboxReady(setup: StrictSandboxSetup): ProcessSandboxReport {
    const report = setup.report as unknown as ProcessSandboxReport;
    this.#sandboxReport = report;
    // A process killed before its launcher reported extends that signal to
    // its descendants now that their cleanup strategy is known.
    if (this.#earlySignal !== undefined) {
      if (setup.descendantCleanup === 'cgroup' && setup.cgroupPath !== undefined) {
        killAndRemoveCgroup(setup.cgroupPath);
      } else if (setup.descendantCleanup === 'processGroup') {
        trySignalChild(-this.#pid, this.#earlySignal ?? SIGKILL);
      }
      return report;
    }
    this.#cgroupPath = setup.cgroupPath;
    this.#descendantCleanup = setup.descendantCleanup;
    return report;
  }
  /**
   * Tear down a launcher whose sandbox setup failed: it never reached the
   * requested command, so kill it, reap it, and end its input.
   */
  #sandboxFailed(error: unknown, mayCreateCgroup: boolean): never {
    this.#setupError = error;
    trySignalChild(this.#pid, SIGKILL);
    // `wait()` defers to this watch rather than starting its own, so the
    // launcher is reaped exactly once whether or not anyone waits.
    this.#reaping = watchChildExit(this.#pid).then((status) => {
      // A launcher that died after creating its per-spawn cgroup never
      // reported the path; remove the leaf its pid names.
      const root = mayCreateCgroup ? resolveDelegatedRoot() : null;
      if (root !== null) killAndRemoveCgroup(`${root}/fino-sandbox-${this.#pid}`);
      return status;
    });
    this.#reaping.catch(() => {});
    this.#stdin.close().catch(() => {});
    throw error;
  }
  #spawnWithPipes(
    command: string,
    execArgv: string[],
    opts: ProcessOptions,
    _inheritFds?: number[],
  ): {
    pid: number;
    stdinFd: number;
    stdoutFd: number;
    stderrFd: number;
  } {
    // Create three pipes: each pipe(buf) fills buf with [readFd, writeFd].
    const stdinBuf = new ArrayBuffer(8);
    const stdoutBuf = new ArrayBuffer(8);
    const stderrBuf = new ArrayBuffer(8);
    createProcessPipe(stdinBuf, 'stdin');
    try {
      createProcessPipe(stdoutBuf, 'stdout');
    } catch (error) {
      const [stdinR, stdinW] = readPipeFds(stdinBuf);
      closeFd(stdinR);
      closeFd(stdinW);
      throw error;
    }
    try {
      createProcessPipe(stderrBuf, 'stderr');
    } catch (error) {
      const [stdinR, stdinW] = readPipeFds(stdinBuf);
      const [stdoutR, stdoutW] = readPipeFds(stdoutBuf);
      closeFd(stdinR);
      closeFd(stdinW);
      closeFd(stdoutR);
      closeFd(stdoutW);
      throw error;
    }
    const [stdinR, stdinW] = readPipeFds(stdinBuf);
    const [stdoutR, stdoutW] = readPipeFds(stdoutBuf);
    const [stderrR, stderrW] = readPipeFds(stderrBuf);
    let childPid = -1;
    try {
      childPid = spawnPosix({
        command,
        argv: execArgv,
        env: (opts.env ?? env) as Record<string, string>,
        cwd: opts.cwd,
        defaultSignals: _childDefaultSignals,
        closeOnExecDefault: true,
        configure(actions) {
          actions.dup2(stdinR, 0);
          actions.dup2(stdoutW, 1);
          actions.dup2(stderrW, 2);
          const closedFrom = (_inheritFds?.length ?? 0) === 0 && actions.closeFrom(3);
          if (!closedFrom) {
            actions.closeIfNeeded(stdinR, 0);
            actions.closeIfNeeded(stdoutW, 1);
            actions.closeIfNeeded(stderrW, 2);
            actions.close(stdinW);
            actions.close(stdoutR);
            actions.close(stderrR);
          }
          for (const fd of _inheritFds ?? []) actions.inherit(fd);
        },
      });
    } catch (err) {
      closeFd(stdinR);
      closeFd(stdinW);
      closeFd(stdoutR);
      closeFd(stdoutW);
      closeFd(stderrR);
      closeFd(stderrW);
      throw err;
    }
    // ---- Parent process -------------------------------------------------
    // Close the child-side ends of each pipe.
    closeFd(stdinR);
    closeFd(stdoutW);
    closeFd(stderrW);
    // Make the parent-side fds non-blocking for event-loop use.
    setFdNonblocking(stdinW);
    setFdNonblocking(stdoutR);
    setFdNonblocking(stderrR);
    return { pid: childPid, stdinFd: stdinW, stdoutFd: stdoutR, stderrFd: stderrR };
  }
  /**
   * Writer connected to the child's stdin.
   *
   * Close this writer when no more input will be sent so programs waiting for
   * EOF can exit. The writer is backed by a non-blocking pipe fd.
   *
   * ```ts no_run
   * import { Process } from 'fino:process';
   *
   * const proc = new Process('/usr/bin/cat', []);
   * await proc.stdin.write(new TextEncoder().encode('hello\n'));
   * proc.stdin.close();
   * ```
   */
  get stdin() {
    return this.#stdin;
  }
  /**
   * Reader connected to the child's stdout.
   *
   * The reader yields `Uint8Array` chunks until the child closes stdout. It is
   * backed by a non-blocking pipe fd.
   *
   * ```ts no_run
   * import { Process } from 'fino:process';
   *
   * const proc = new Process('/bin/echo', ['hello']);
   * for await (const chunk of proc.stdout) console.log(chunk.byteLength);
   * ```
   */
  get stdout() {
    return this.#stdout;
  }
  /**
   * Reader connected to the child's stderr.
   *
   * The reader yields `Uint8Array` chunks until the child closes stderr. Drain
   * it when running commands that may write enough stderr to fill the pipe.
   *
   * ```ts no_run
   * import { Process } from 'fino:process';
   *
   * const proc = new Process('/bin/sh', ['-c', 'echo error >&2']);
   * for await (const chunk of proc.stderr) console.log(chunk.byteLength);
   * ```
   */
  get stderr() {
    return this.#stderr;
  }
  /**
   * Child process ID returned by `posix_spawnp()`.
   *
   * The PID is available immediately after construction and remains the same
   * after the child exits.
   *
   * ```ts no_run
   * import { Process } from 'fino:process';
   *
   * const proc = new Process('/bin/sleep', ['1']);
   * console.log(proc.pid);
   * ```
   */
  get pid() {
    return this.#pid;
  }
  /**
   * Effective sandbox report for this child process.
   *
   * The report describes what was actually enforced, not just what was
   * requested in `ProcessOptions.sandbox`. When no sandbox was requested the
   * report uses `mode: 'none'`. `bestEffort` reports are diagnostic only and do
   * not indicate a security boundary.
   *
   * ```ts no_run
   * import { Process } from 'fino:process';
   *
   * const proc = new Process('/bin/echo', ['hello'], {
   *   sandbox: { mode: 'bestEffort' }
   * });
   * console.log(proc.sandboxReport.securityBoundary);
   * ```
   */
  get sandboxReport(): ProcessSandboxReport {
    if (this.#sandboxReport === undefined) {
      throw new Error(
        this.#setupError === undefined
          ? `Process ${this.#pid} sandbox has not reported yet; await proc.ready first`
          : `Process ${this.#pid} sandbox setup failed`,
        this.#setupError === undefined ? undefined : { cause: this.#setupError },
      );
    }
    return this.#sandboxReport;
  }
  /**
   * Resolves with the effective sandbox report once the child is running
   * under its sandbox.
   *
   * Ordinary and `bestEffort` processes are ready at construction. A `strict`
   * sandbox is installed by a launcher that reports back asynchronously, so
   * the constructor returns without blocking the calling Realm and this
   * promise settles once the launcher has applied every restriction and
   * executed the command. It rejects if a restriction could not be installed;
   * the launcher is then killed and reaped, never having run the command, and
   * `wait()` rejects with the same error. Until it resolves, `sandboxReport`
   * throws.
   *
   * ```ts no_run
   * import { Process } from 'fino:process';
   *
   * const proc = new Process('/bin/echo', ['hello'], { sandbox: { mode: 'strict' } });
   * const report = await proc.ready;
   * console.log(report.securityBoundary);
   * ```
   */
  get ready(): Promise<ProcessSandboxReport> {
    return this.#ready;
  }
  /**
   * Wait for the child process to exit using kernel notifications.
   *
   * - macOS: registers EVFILT_PROC via kqueue - zero-latency, zero-CPU wait.
   * - Linux: opens a pidfd via pidfd_open(2) and polls it with loop.readable()
   *          - the pidfd becomes readable the moment the child exits.
   *
   * After a kernel notification, `waitpid(pid, WNOHANG)` confirms and reaps the
   * zombie. Spurious notifications are re-armed, so waiting never blocks the
   * calling Realm's reactor thread.
   *
   * Calling `wait()` more than once is not supported because the first call
   * reaps the process. The promise rejects if the platform wait primitive
   * cannot be created, or, after reaping the launcher, with the setup error
   * of a `strict` sandbox that failed to start (see `ready`). A process
   * killed before its sandbox reported resolves with the status it died with.
   *
   * ```ts no_run
   * import { Process } from 'fino:process';
   *
   * const proc = new Process('/bin/true', []);
   * const result = await proc.wait();
   * console.log(result.code);
   * ```
   *
   * @returns {Promise<{ code: number|null, signal: number|null }>}
   */
  async wait(): Promise<WaitResult> {
    if (this.#waitStarted) throw new Error(`Process ${this.#pid} has already been waited`);
    this.#waitStarted = true;
    this.#waiting = this.#reap();
    return this.#waiting;
  }
  async #reap(): Promise<WaitResult> {
    try {
      await this.#ready;
    } catch (error) {
      const status = await this.#reaping!;
      // Killing a process mid-setup is expected to abort that setup; report
      // the signal it died from rather than the aborted handshake.
      if (this.#earlySignal !== undefined) return this.#publishExit(status);
      const telemetry = this.#telemetry;
      if (telemetry !== undefined) {
        this.#telemetry = undefined;
        telemetry.error = error;
        _processRunOp.error.publish(telemetry);
        _processRunOp.end.publish(telemetry);
      }
      throw error;
    }
    const status = this.#publishExit(await watchChildExit(this.#pid));
    this.#reaped = true;
    // Reap descendants the direct child left behind. A per-spawn cgroup takes
    // down its whole tree via cgroup.kill; otherwise the child was made a
    // process-group leader and kill(-pgid) reaps any orphans in that group.
    if (this.#descendantCleanup === 'cgroup' && this.#cgroupPath !== undefined) {
      killAndRemoveCgroup(this.#cgroupPath);
    } else if (this.#descendantCleanup === 'processGroup') {
      // Negative pid targets the process group; ESRCH (no members) is expected
      // for a child that spawned nothing and is harmless.
      // ESRCH is expected when the process group has no remaining members.
      trySignalChild(-this.#pid, SIGKILL);
    }
    this.#cgroupPath = undefined;
    this.#descendantCleanup = undefined;
    return status;
  }
  /** End this child's `process.run` operation with its exit status. @internal */
  #publishExit<T extends WaitResult>(status: T): T {
    const telemetry = this.#telemetry;
    if (telemetry === undefined) return status;
    this.#telemetry = undefined;
    telemetry.code = status.code;
    telemetry.signal = status.signal;
    _processRunOp.end.publish(telemetry);
    return status;
  }
  /**
   * Kill the process if it is still running and wait for it to be reaped.
   *
   * Disposal sends `SIGKILL`, which cannot be caught or ignored, so leaving an
   * `await using` scope always completes; send `SIGTERM` with `kill()` and
   * await `wait()` first when the child needs a graceful shutdown. A process
   * that has already been reaped is not signalled. Disposal shares an
   * in-flight `wait()`, never rejects, and repeated disposal is harmless.
   *
   * ```ts no_run
   * import { Process } from 'fino:process';
   *
   * await using proc = new Process('/bin/sleep', ['60']);
   * // leaving the scope kills and reaps the child
   * ```
   */
  [Symbol.asyncDispose](): Promise<void> {
    this.#disposed ??= (async () => {
      if (!this.#reaped) {
        try {
          this.kill(SIGKILL);
        } catch {}
      }
      try {
        if (this.#waiting !== null) await this.#waiting;
        else await this.wait();
      } catch {}
    })();
    return this.#disposed;
  }
  /**
   * Send `signal` to the process, defaulting to `SIGTERM`.
   *
   * For an ordinary process, only the direct child is signalled. A strict
   * sandbox owns the complete process tree, so killing it also terminates its
   * descendants. On cgroup-backed Linux sandboxes, descendants are forcefully
   * terminated after the requested signal is delivered to the direct child.
   *
   * This method does not wait for the process to exit. It throws when the
   * underlying signalling operation fails, for example after the child has
   * already been reaped.
   *
   * ```ts no_run
   * import { Process, SIGTERM } from 'fino:process';
   *
   * const proc = new Process('/bin/sleep', ['10']);
   * proc.kill(SIGTERM);
   * ```
   *
   */
  kill(signal: number = _SIGTERM): void {
    if (this.#descendantCleanup === 'cgroup' && this.#cgroupPath !== undefined) {
      signalChild(this.#pid, signal);
      killAndRemoveCgroup(this.#cgroupPath);
      this.#cgroupPath = undefined;
      this.#descendantCleanup = undefined;
      return;
    }
    if (this.#descendantCleanup === 'processGroup') {
      signalChild(-this.#pid, signal);
      return;
    }
    signalChild(this.#pid, signal);
    // A strict sandbox that has not reported yet may still create
    // descendants; remember the signal so they receive it too.
    if (this.#sandboxReport === undefined && this.#setupError === undefined) {
      this.#earlySignal = signal;
    }
  }
}
