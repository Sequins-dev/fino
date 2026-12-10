/**
 * internal:process/signals — POSIX signal constants and Topic-based signal
 * delivery bridge.
 *
 * Exposes platform-aware signal numbers and wires `signal(name)` onto the
 * runtime event loop so callers can subscribe to POSIX signals as named
 * `process:<NAME>` Topics. Also provides `childDefaultSignals` so child
 * process spawning resets every catchable signal to its default disposition.
 *
 * @internal
 */
import { info } from 'internal:io/process';
import * as loop from '../runtime/loop.ts';
import { topic, Topic } from '../../context/topic.ts';

const isLinux = info.os === 'linux';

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

/**
 * Catchable POSIX signal numbers reset to default disposition in spawned
 * children.
 *
 * @internal
 */
export const childDefaultSignals: number[] = Object.values(_signalNumbers).filter(
  (signo) => signo !== SIGKILL,
);

/** Set of signal names already registered with the event loop. */
const _registeredSignals = new Set<string>();
/** Arming promise per registered signal name, awaited by `signalArmed()`. */
const _signalArmed = new Map<string, Promise<void>>();

/**
 * Subscribe to a POSIX signal via a Topic.
 *
 * Returns a named Topic (`'process:<NAME>'`) that publishes `{ signal, signo }`
 * each time the signal is delivered. On the first call for a given signal name,
 * the signal is registered with the event loop so that delivery does not kill
 * the process. Subsequent calls return the same topic without re-registering.
 *
 * Unknown signal names throw. The returned topic is shared by signal name, so
 * multiple calls subscribe to the same event source.
 *
 * The signal's default action is suppressed immediately, but the watch itself
 * is armed asynchronously by the realm that owns the process event loop. Await
 * `signalArmed()` before raising the signal yourself; delivery from outside the
 * process needs no such care.
 *
 * ```ts no_run
 * import { signal } from 'fino:process';
 *
 * const handle = signal('SIGTERM').subscribe(({ signal }) => {
 *   console.log(`Received ${signal}, shutting down...`);
 *   handle.dispose();
 * });
 * ```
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
 */
export function signalArmed(name: string): Promise<void> {
  return _signalArmed.get(name) ?? Promise.resolve();
}
