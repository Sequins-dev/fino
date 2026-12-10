/**
 * internal:process/child — `Process` child-process spawning, pipe wiring,
 * strict/best-effort sandbox handoff, exit watching, and async disposal.
 *
 * Builds on `internal:process/spawn` for `posix_spawnp(3)` and `waitpid(2)`,
 * `internal:security/sandbox/validate` for policy validation, and
 * `internal:security/sandbox/spawn` for strict OS-enforced sandbox launchers.
 * Re-exported as `Process` from `fino:process`.
 *
 * @internal
 */
import { info, lib, pipe2Lib } from 'internal:io/process';
import { O_CLOEXEC } from 'internal:file/constants';
import { getRealmCwd } from 'internal:process/cwd';
import { runtimeTracingTopic } from '../diagnostics.ts';
import type { TraceCarriers, TracingMessage } from '../../context/topic.ts';
import { FdReader, FdWriter } from '../stream.ts';
import { killAndRemoveCgroup, resolveDelegatedRoot } from '../security/sandbox/cgroup.ts';
import { landlockAvailable } from '../security/sandbox/landlock.ts';
import type { SandboxPolicy } from '../security/sandbox/plan.ts';
import { launchStrictSandboxed, type StrictSandboxSetup } from '../security/sandbox/spawn.ts';
import {
  resolveSandboxReport,
  validateSandboxOptions,
  validateStrictSandboxSupported,
  type ProcessSandboxOptions,
  type ProcessSandboxReport,
} from '../security/sandbox/validate.ts';
import { childDefaultSignals, SIGKILL, SIGTERM } from './signals.ts';
import {
  type ChildExitStatus,
  closeFd,
  setFdNonblocking,
  signalChild,
  spawnPosix,
  trySignalChild,
  watchChildExit,
} from './spawn.ts';

const { os, env, execPath } = info;
const isLinux = os === 'linux';
const F_SETFD = 2;
const FD_CLOEXEC = 1;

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

/** Read the two int32 fds from a `pipe()` output buffer. */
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

/**
 * Options for spawning a child process.
 *
 * Only `cwd`, `env`, and `sandbox` are supported. Node-style options such as
 * `stdio`, `shell`, `detached`, `ipc`, `uid`, and `gid` are not part of this
 * API.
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
  #pid: number;
  #stdin: FdWriter;
  #stdout: FdReader;
  #stderr: FdReader;
  #sandboxReport: ProcessSandboxReport | undefined;
  #ready: Promise<ProcessSandboxReport>;
  #setupError: unknown;
  #reaping: Promise<ChildExitStatus> | undefined;
  #earlySignal: number | undefined;
  #cgroupPath: string | undefined;
  #descendantCleanup: 'cgroup' | 'processGroup' | undefined;
  #waitStarted: boolean;
  #waiting: Promise<WaitResult> | null = null;
  #reaped = false;
  #disposed: Promise<void> | null = null;
  #telemetry: ProcessRunMessage | undefined;

  /**
   * Spawn a child process.
   *
   * `command` should be an executable path accepted by `posix_spawnp(3)`.
   * `cmdArgs` excludes `argv[0]`; the constructor prepends `command`.
   * `opts.env` replaces the inherited environment snapshot. `opts.cwd` is
   * applied by libc spawn file actions when supported by the platform; when
   * omitted, the child inherits the calling Realm's current working directory.
   *
   * Standard input, output, and error are always exposed as pipes on the
   * returned object. This constructor does not interpret Node-style `shell`,
   * `stdio`, `detached`, `ipc`, `uid`, or `gid` options. Ordinary children
   * inherit no other parent descriptors. Strict sandbox launchers retain only
   * their explicitly required bootstrap descriptors.
   *
   * ```ts no_run
   * import { Process } from 'fino:process';
   *
   * const proc = new Process('/bin/echo', ['hello'], { cwd: '/tmp' });
   * const result = await proc.wait();
   * ```
   */
  constructor(command: string, cmdArgs: string[], opts?: ProcessOptions) {
    opts = {
      ...opts,
      cwd: opts?.cwd ?? getRealmCwd(),
    };
    if (cmdArgs == null) cmdArgs = [];
    if (opts.sandbox?.mode === 'strict') {
      validateSandboxOptions(opts.sandbox);
      validateStrictSandboxSupported(opts.sandbox);
      const launched = launchStrictSandboxed(
        command,
        cmdArgs,
        {
          ...(opts.cwd !== undefined ? { cwd: opts.cwd } : {}),
          ...(opts.env !== undefined ? { env: opts.env } : {}),
        },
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
    inheritFds?: number[],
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
        ...(opts.cwd !== undefined ? { cwd: opts.cwd } : {}),
        defaultSignals: childDefaultSignals,
        closeOnExecDefault: true,
        configure(actions) {
          actions.dup2(stdinR, 0);
          actions.dup2(stdoutW, 1);
          actions.dup2(stderrW, 2);
          const closedFrom = (inheritFds?.length ?? 0) === 0 && actions.closeFrom(3);
          if (!closedFrom) {
            actions.closeIfNeeded(stdinR, 0);
            actions.closeIfNeeded(stdoutW, 1);
            actions.closeIfNeeded(stderrW, 2);
            actions.close(stdinW);
            actions.close(stdoutR);
            actions.close(stderrR);
          }
          for (const fd of inheritFds ?? []) actions.inherit(fd);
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
    // Close the child-side ends of each pipe in the parent.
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
      trySignalChild(-this.#pid, SIGKILL);
    }
    this.#cgroupPath = undefined;
    this.#descendantCleanup = undefined;
    return status;
  }

  /** End this child's `process.run` operation with its exit status. */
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
   */
  kill(signal: number = SIGTERM): void {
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
