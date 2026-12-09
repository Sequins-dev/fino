/**
 * fino:test/pty — drive a terminal app under a real pty and assert on its
 * emulated screen.
 *
 * `openPty()` allocates a pseudo-terminal pair, spawns a child process whose
 * stdin/stdout/stderr are the slave side, and feeds every byte the child
 * writes into a VT terminal emulator (`internal:tty/vt`). On macOS, the parent
 * retains the slave until close drains pending output, so child exit cannot
 * discard bytes before the emulator reads them. Tests interact with
 * the child as a user would — keystrokes, mouse clicks, window resizes — and
 * assert on the emulated screen: visible text, styled spans, tracked DEC
 * modes, the alternate screen, and cursor state.
 *
 * The child runs in a new session with its standard descriptors connected to
 * the slave. Raw mode, terminal geometry, and mouse reporting use that terminal;
 * `resize()` updates the geometry and explicitly signals the child with
 * `SIGWINCH`.
 *
 * All I/O is asynchronous: the master fd is read through the event loop, and
 * child exit is observed with kernel notifications (kqueue `EVFILT_PROC` on
 * macOS, `pidfd_open(2)` on Linux) — never by blocking the main thread.
 *
 * Useful references:
 *
 * - [POSIX terminal interface](https://pubs.opengroup.org/onlinepubs/9799919799/basedefs/V1_chap11.html)
 * - [Linux pseudoterminals](https://man7.org/linux/man-pages/man7/pty.7.html)
 * - [POSIX terminal output draining](https://pubs.opengroup.org/onlinepubs/9799919799/functions/tcdrain.html)
 *
 * ```ts no_run
 * import { openPty } from 'fino:test/pty';
 * import { execPath } from 'fino:process';
 *
 * const pty = await openPty(execPath, ['app.ts'], { cols: 100, rows: 30 });
 * await pty.waitFor((term) => term.text().some((l) => l.includes('ready')));
 * await pty.sendKey('enter');
 * const code = await pty.waitExit();
 * await pty.close();
 * ```
 */
import { lib } from 'internal:io/pty';
import { timeoutError } from 'internal:abort';
import { readErrno } from 'internal:io/platform';
import { os, env as baseEnv } from 'internal:process';
import { encodeUtf8 } from 'internal:encoding';
import { Terminal } from 'internal:tty/vt';
import { FdReader, FdWriter } from '../internal/stream.ts';
import * as loop from '../internal/runtime/loop.ts';
import {
  closeFd,
  setFdNonblocking,
  signalChild,
  spawnPosix,
  trySignalChild,
  watchChildExit,
} from '../internal/process/spawn.ts';

export type { Terminal };

const isLinux = os === 'linux';

const O_RDWR = 2;
const O_NOCTTY = isLinux ? 0x100 : 0x20000;
const TIOCSWINSZ = isLinux ? 0x5414 : 0x80087467;
const FIONREAD = isLinux ? 0x541b : 0x4004667f;
const POLLIN = 1;
// How long a wait past its deadline lets the pump consume output that was
// already queued, before concluding the pump itself has stalled.
const QUEUED_OUTPUT_GRACE_MS = 5000;
const SIGKILL = 9;
const SIGTERM = 15;
const SIGWINCH = 28;
const CATCHABLE_SIGNALS = [1, 2, 3, 13, 14, 15, 28];

function getErrno(): number {
  return readErrno(lib);
}

function cstr(s: string): Uint8Array {
  const enc = encodeUtf8(s);
  const buf = new Uint8Array(enc.length + 1);
  buf.set(enc);
  return buf;
}

function slaveName(master: number): string {
  const buffer = new Uint8Array(4096);
  const rc = Number(lib.symbols.ptsname_r(master, buffer, buffer.byteLength));
  if (rc !== 0) throw new Error(`ptsname_r failed: errno ${rc}`);
  const end = buffer.indexOf(0);
  return new TextDecoder().decode(end < 0 ? buffer : buffer.subarray(0, end));
}

/** Whether `fd` has bytes to read right now, without waiting. */
function readableNow(fd: number): boolean {
  const pollfd = new DataView(new ArrayBuffer(8));
  pollfd.setInt32(0, fd, true);
  pollfd.setInt16(4, POLLIN, true);
  return (
    Number(lib.symbols.poll(pollfd.buffer, 1, 0)) > 0 && (pollfd.getInt16(6, true) & POLLIN) !== 0
  );
}

/** Bytes waiting in `fd`'s terminal input queue, or `null` if unknown. */
function queuedInput(fd: number): number | null {
  const count = new DataView(new ArrayBuffer(4));
  if (Number(lib.symbols.ioctl(fd, FIONREAD, count.buffer)) !== 0) return null;
  return count.getInt32(0, true);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function setWinsize(fd: number, cols: number, rows: number): void {
  const winsize = new ArrayBuffer(8);
  const view = new DataView(winsize);
  view.setUint16(0, rows, true);
  view.setUint16(2, cols, true);
  const rc = Number(lib.symbols.ioctl(fd, TIOCSWINSZ, winsize));
  if (rc !== 0) throw new Error(`ioctl(TIOCSWINSZ) failed on fd ${fd}: errno ${getErrno()}`);
}

interface SpawnPtyOptions {
  cwd?: string;
  env?: Record<string, string>;
}

function spawnOnSlave(
  command: string,
  args: string[],
  slavePath: string,
  masterFd: number,
  parentSlaveFd: number,
  options: SpawnPtyOptions,
): number {
  const envVars = options.env ?? (baseEnv as Record<string, string>);
  const childEnv = envVars['TERM'] === undefined ? { ...envVars, TERM: 'xterm-256color' } : envVars;
  return spawnPosix({
    command,
    argv: [command, ...args],
    env: childEnv,
    cwd: options.cwd,
    defaultSignals: CATCHABLE_SIGNALS,
    createSession: true,
    closeOnExecDefault: true,
    configure(actions) {
      // Wire all standard descriptors to the slave in the new session.
      actions.open(0, slavePath, O_RDWR);
      actions.dup2(0, 1);
      actions.dup2(0, 2);
      if (!actions.closeFrom(3)) {
        actions.close(masterFd);
        actions.close(parentSlaveFd);
      }
    },
  });
}

/**
 * Options for {@link openPty}.
 *
 * ```ts no_run
 * import type { PtyOptions } from 'fino:test/pty';
 *
 * const opts: PtyOptions = { cols: 100, rows: 30, env: { TERM: 'xterm' } };
 * ```
 */
export interface PtyOptions {
  /** Initial terminal width in columns. Defaults to 80. */
  cols?: number;
  /** Initial terminal height in rows. Defaults to 24. */
  rows?: number;
  /** Working directory for the child process. */
  cwd?: string;
  /**
   * Environment for the child. Replaces rather than merges with the inherited
   * snapshot, matching `fino:process`. `TERM=xterm-256color` is appended when
   * the effective environment has no `TERM`.
   */
  env?: Record<string, string>;
  /**
   * How the emulator re-anchors content when {@link PtyHandle.resize} shrinks
   * the screen: `'cursor'` (default) scrolls only far enough to keep the
   * cursor visible, `'bottom'` always keeps the bottom rows.
   */
  anchor?: 'cursor' | 'bottom';
}

/**
 * Deadline options for `PtySession.waitFor()` and `PtySession.waitExit()`.
 *
 * ```ts no_run
 * await pty.waitExit({ timeoutMs: 10_000 });
 * ```
 */
export interface PtyWaitOptions {
  /** Milliseconds before the wait rejects. Defaults to 5000. */
  timeoutMs?: number;
  /** @deprecated Use `timeoutMs`; `timeoutMs` wins when both are set. */
  timeout?: number;
}
/**
 * A live pseudo-terminal session returned by {@link openPty}.
 *
 * The handle owns the master fd, the child process, and the screen emulator.
 * Always `close()` it — the method is idempotent and safe after exit.
 */
export interface PtyHandle {
  /** Emulated screen, updated as child output arrives. */
  readonly term: Terminal;
  /** Child process ID. */
  readonly pid: number;
  /** Write bytes to the master side, as if typed at the keyboard. */
  send(data: string | Uint8Array): Promise<void>;
  /**
   * Send a named key: `'enter'`, `'tab'`, `'escape'`, `'backspace'`,
   * `'up'`/`'down'`/`'right'`/`'left'` (CSI A/B/C/D), `'home'`/`'end'`
   * (CSI H/F), `'pageup'`/`'pagedown'` (CSI 5~/6~), `'ctrl+<letter>'` for a
   * control byte, or a single character sent as typed. Any other name throws
   * rather than typing it as text.
   */
  sendKey(key: string): Promise<void>;
  /**
   * Send an SGR-encoded mouse event at zero-based cell `(x, y)`. The wire
   * encoding uses 1-based coordinates, matching what terminals emit when SGR
   * mouse reporting (mode 1006) is active.
   */
  sendMouse(
    action: 'press' | 'release' | 'wheel-up' | 'wheel-down',
    x: number,
    y: number,
  ): Promise<void>;
  /**
   * Change the pty window size: `ioctl(TIOCSWINSZ)` on the master, `SIGWINCH`
   * to the child, and a matching resize of the emulated screen.
   */
  resize(cols: number, rows: number): void;
  /**
   * Resolve when `predicate(term)` becomes true. Polls the screen (~15ms) and
   * rejects after `timeoutMs` ms (default 5000; `timeout` is a deprecated
   * alias). Output the child wrote before
   * the deadline still counts when this Realm was too busy to render it in
   * time. The error includes child status, received-byte count, read-pump
   * state, whether child output is still waiting to be read, unread child
   * input where the platform can report it, and the current screen text.
   */
  waitFor(predicate: (term: Terminal) => boolean, options?: PtyWaitOptions): Promise<void>;
  /**
   * Resolve with the child's exit code once it terminates. A signal death
   * resolves to `128 + signo`. Rejects after `timeoutMs` ms (default 5000;
   * `timeout` is a deprecated alias).
   */
  waitExit(options?: PtyWaitOptions): Promise<number>;
  /**
   * Terminate the session: `SIGTERM`, a ~500ms grace period, then `SIGKILL`
   * if needed; reap the child and close the master fd. Idempotent and safe
   * after the child has already exited.
   */
  close(): Promise<void>;
  /** Equivalent to `close()`, for `await using`. */
  [Symbol.asyncDispose](): Promise<void>;
}

class Pty implements PtyHandle {
  #term: Terminal;
  #pid: number;
  #master: number;
  #retainedSlave: number | null;
  #reader: FdReader;
  #writer: FdWriter;
  #anchor: 'cursor' | 'bottom';
  #exit: ReturnType<typeof watchChildExit>;
  #exitStatus: Awaited<ReturnType<typeof watchChildExit>> | null = null;
  #pumpDone: Promise<void>;
  #closePromise: Promise<void> | null = null;
  #masterClosed = false;
  /** Last confirmed output progress, retained without polling the child. @internal */
  #outputBytes = 0;
  #readState: 'pending' | 'eof' | 'failed' = 'pending';
  #readError: string | null = null;
  #exitError: string | null = null;
  /** Settles on the next pumped chunk or when the pump ends. @internal */
  #output: Promise<void>;
  #outputArrived: () => void = () => {};

  constructor(
    pid: number,
    master: number,
    term: Terminal,
    anchor: 'cursor' | 'bottom',
    retainedSlave: number | null,
  ) {
    this.#pid = pid;
    this.#master = master;
    this.#retainedSlave = retainedSlave;
    this.#term = term;
    this.#anchor = anchor;
    const closeMaster = () => {
      if (this.#masterClosed) return;
      this.#masterClosed = true;
      closeFd(master);
    };
    this.#reader = new FdReader(master, closeMaster);
    this.#writer = new FdWriter(master, closeMaster);
    this.#exit = watchChildExit(pid);
    void this.#exit
      .then((status) => {
        this.#exitStatus = status;
      })
      .catch((error) => {
        this.#exitError = String(error);
      });
    this.#output = this.#nextOutput();
    this.#pumpDone = this.#pump().finally(() => this.#outputArrived());
  }

  #nextOutput(): Promise<void> {
    return new Promise((resolve) => {
      this.#outputArrived = resolve;
    });
  }

  async #pump(): Promise<void> {
    try {
      while (true) {
        const result = await this.#reader.read();
        if (result.done) {
          this.#readState = 'eof';
          break;
        }
        this.#outputBytes += result.value.byteLength;
        this.#term.write(result.value);
        const arrived = this.#outputArrived;
        this.#output = this.#nextOutput();
        arrived();
      }
    } catch (error) {
      this.#readState = 'failed';
      this.#readError = String(error);
    }
  }

  get term(): Terminal {
    return this.#term;
  }

  get pid(): number {
    return this.#pid;
  }

  async send(data: string | Uint8Array): Promise<void> {
    const bytes = typeof data === 'string' ? encodeUtf8(data) : data;
    await this.#writer.write(bytes);
    await this.#writer.flush();
  }

  sendKey(key: string): Promise<void> {
    const ctrl = /^ctrl\+([a-z])$/.exec(key);
    if (ctrl) return this.send(String.fromCharCode(ctrl[1]!.charCodeAt(0) - 96));
    const named: Record<string, string> = {
      enter: '\r',
      tab: '\t',
      escape: '\x1b',
      backspace: '\x7f',
      up: '\x1b[A',
      down: '\x1b[B',
      right: '\x1b[C',
      left: '\x1b[D',
      home: '\x1b[H',
      end: '\x1b[F',
      pageup: '\x1b[5~',
      pagedown: '\x1b[6~',
    };
    const sequence = Object.hasOwn(named, key) ? named[key]! : key;
    if (sequence === key && [...key].length !== 1) {
      return Promise.reject(new TypeError(`sendKey: unknown key name ${JSON.stringify(key)}`));
    }
    return this.send(sequence);
  }

  sendMouse(
    action: 'press' | 'release' | 'wheel-up' | 'wheel-down',
    x: number,
    y: number,
  ): Promise<void> {
    const X = x + 1;
    const Y = y + 1;
    const seq =
      action === 'press'
        ? `\x1b[<0;${X};${Y}M`
        : action === 'release'
          ? `\x1b[<0;${X};${Y}m`
          : action === 'wheel-up'
            ? `\x1b[<64;${X};${Y}M`
            : `\x1b[<65;${X};${Y}M`;
    return this.send(seq);
  }

  resize(cols: number, rows: number): void {
    setWinsize(this.#master, cols, rows);
    if (this.#exitStatus === null) signalChild(this.#pid, SIGWINCH);
    this.#term.resize(cols, rows, this.#anchor);
  }

  async waitFor(predicate: (term: Terminal) => boolean, options?: PtyWaitOptions): Promise<void> {
    const timeoutMs = options?.timeoutMs ?? options?.timeout ?? 5000;
    const deadline = Date.now() + timeoutMs;
    // Settle once: a child that never stops writing must not extend the wait.
    let settledLateOutput = false;
    while (true) {
      if (predicate(this.#term)) return;
      if (Date.now() >= deadline) {
        if (!settledLateOutput) {
          settledLateOutput = true;
          await this.#settleLateOutput();
          continue;
        }
        const status = this.#exitStatus;
        const child =
          status === null
            ? 'running'
            : status.code === null
              ? `exited with signal ${status.signal}`
              : `exited with code ${status.code}`;
        throw new Error(
          `waitFor timed out after ${timeoutMs}ms; child ${this.#pid}: ${child}; ` +
            `output bytes: ${this.#outputBytes}; read state: ${this.#readState}` +
            this.#queueDiagnostic() +
            (this.#readError === null ? '' : `; read error: ${this.#readError}`) +
            (this.#exitError === null ? '' : `; exit watch error: ${this.#exitError}`) +
            '; screen:\n' +
            this.#term.text().join('\n'),
        );
      }
      await sleep(15);
    }
  }

  /**
   * Let output the child produced before a missed deadline reach the screen.
   *
   * A Realm starved past its deadline wakes with the poll timer and the
   * master's readiness completed in the same turn, and the timer's shorter
   * continuation re-checks the screen while the pump is still carrying the
   * child's answer. That output arrived in time. One fresh timer round trip
   * lets every completion already in flight finish first; bytes the pump has
   * not even read yet get a bounded grace, after which a missing screen
   * update is a real read stall.
   */
  async #settleLateOutput(): Promise<void> {
    await sleep(0);
    if (this.#readState !== 'pending' || this.#masterClosed || !readableNow(this.#master)) return;
    const grace = loop.timeout(QUEUED_OUTPUT_GRACE_MS);
    await Promise.race([this.#output, grace]);
    grace.cancel();
    await sleep(0);
  }

  /** Name the side that holds undelivered bytes when a wait times out. */
  #queueDiagnostic(): string {
    if (this.#masterClosed) return '';
    // Only macOS keeps a parent-side slave descriptor, whose input queue holds
    // bytes sent to the child that it has not read yet.
    const input = this.#retainedSlave === null ? null : queuedInput(this.#retainedSlave);
    return (
      `; unpumped child output: ${readableNow(this.#master) ? 'yes' : 'no'}` +
      (input === null ? '' : `; unread child input: ${input}`)
    );
  }

  async waitExit(options?: PtyWaitOptions): Promise<number> {
    const timeoutMs = options?.timeoutMs ?? options?.timeout ?? 5000;
    const timer = loop.timeout(timeoutMs);
    const result = await Promise.race([
      this.#exit.then((status) => status),
      timer.then(() => null),
    ]);
    if (result === null) throw timeoutError(`waitExit timed out after ${timeoutMs}ms`);
    timer.cancel();
    return result.code ?? 128 + (result.signal ?? 0);
  }

  close(): Promise<void> {
    if (this.#closePromise === null) this.#closePromise = this.#doClose();
    return this.#closePromise;
  }

  [Symbol.asyncDispose](): Promise<void> {
    return this.close();
  }

  async #doClose(): Promise<void> {
    if (this.#exitStatus === null) {
      trySignalChild(this.#pid, SIGTERM);
      const grace = loop.timeout(500);
      const exited = await Promise.race([this.#exit.then(() => true), grace.then(() => false)]);
      if (exited) {
        grace.cancel();
      } else {
        trySignalChild(this.#pid, SIGKILL);
        await this.#exit;
      }
    }
    if (this.#retainedSlave !== null) {
      const slave = this.#retainedSlave;
      this.#retainedSlave = null;
      try {
        // Keep the slave open until the pump consumes its final output. Native
        // tcdrain waits on a blocking-pool thread, leaving the Realm free to read.
        await lib.symbols.tcdrain(slave);
      } finally {
        closeFd(slave);
      }
    }
    // Once every slave descriptor is closed, EOF becomes visible on the
    // master; wait briefly for the pump to drain before closing the fd so no
    // read is left pending against a closed descriptor.
    const drain = loop.timeout(250);
    await Promise.race([this.#pumpDone.then(() => drain.cancel()), drain]);
    try {
      await this.#writer.close();
    } catch (_) {}
    try {
      await this.#reader.close();
    } catch (_) {}
    if (!this.#masterClosed) {
      this.#masterClosed = true;
      closeFd(this.#master);
    }
  }
}

/**
 * Open a pseudo-terminal and spawn `command` on its slave side.
 *
 * The returned {@link PtyHandle} exposes the child's screen as a live VT
 * emulator plus input, resize, exit, and teardown primitives. The child gets
 * a fresh session with its standard streams connected to the slave, sized to
 * `cols`x`rows` before it starts.
 *
 * ```ts no_run
 * import { openPty } from 'fino:test/pty';
 *
 * const pty = await openPty('/bin/sh', ['-i']);
 * await pty.send('echo hi\r');
 * await pty.waitFor((term) => term.text().some((l) => l.includes('hi')));
 * await pty.close();
 * ```
 */
export async function openPty(
  command: string,
  args: string[] = [],
  options: PtyOptions = {},
): Promise<PtyHandle> {
  const cols = options.cols ?? 80;
  const rows = options.rows ?? 24;
  if (!Number.isInteger(cols) || cols <= 0 || !Number.isInteger(rows) || rows <= 0) {
    throw new Error(`invalid pty size ${cols}x${rows}`);
  }
  const master = Number(lib.symbols.posix_openpt(O_RDWR | O_NOCTTY));
  if (master < 0) throw new Error(`posix_openpt failed: errno ${getErrno()}`);
  let retainedSlave: number | null = null;
  try {
    if (Number(lib.symbols.grantpt(master)) !== 0) {
      throw new Error(`grantpt failed: errno ${getErrno()}`);
    }
    if (Number(lib.symbols.unlockpt(master)) !== 0) {
      throw new Error(`unlockpt failed: errno ${getErrno()}`);
    }
    // ptsname() uses process-global static storage, which races when separate
    // test Realms open PTYs concurrently. ptsname_r() writes into storage
    // owned by this call instead on both Linux and macOS.
    const slavePath = slaveName(master);
    // macOS masters reject winsize ioctls until a slave is open, so the
    // initial size is set through a parent-side slave fd. Linux can release
    // it after spawn. macOS needs it until the PTY pump drains final output:
    // closing the last slave descriptor otherwise discards unread bytes.
    const slaveFd = Number(lib.symbols.open(cstr(slavePath), O_RDWR | O_NOCTTY, 0));
    if (slaveFd < 0) throw new Error(`open('${slavePath}') failed: errno ${getErrno()}`);
    let pid: number;
    let spawned = false;
    try {
      setWinsize(slaveFd, cols, rows);
      pid = spawnOnSlave(command, args, slavePath, master, slaveFd, options);
      spawned = true;
    } finally {
      if (isLinux || !spawned) closeFd(slaveFd);
      else retainedSlave = slaveFd;
    }
    setFdNonblocking(master);
    const term = new Terminal({ cols, rows });
    return new Pty(pid, master, term, options.anchor ?? 'cursor', retainedSlave);
  } catch (err) {
    if (retainedSlave !== null) closeFd(retainedSlave);
    closeFd(master);
    throw err;
  }
}
