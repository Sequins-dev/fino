/**
 * Tests for signal handling via fino:process signal() Topic API.
 */
import { describe, it } from 'fino:test/test';
import {
  signal,
  signalArmed,
  SIGUSR1,
  SIGUSR2,
  SIGTERM,
  SIGINT,
  SIGHUP,
  SIGPIPE,
  SIGWINCH,
  pid,
  kill,
} from 'fino:process';
import { dlopen } from 'fino:ffi';
import {
  holdSignal,
  releaseSignal,
  suppressSignal,
  unwatchSignal,
  watchSignal,
} from 'internal:process';
import { LIBC } from 'internal:io/platform';
import { runCli, withTempProject } from '../commands/cli-test-helpers.ts';

/** SIGVTALRM: default action, and nothing else in the suite watches it. */
const SIGVTALRM = 26;
const SIG_DFL = 0n;
const SIG_IGN = 1n;
const sigactionLib = dlopen(LIBC, {
  sigaction: { parameters: ['i32', 'usize', 'buffer'], result: 'i32' },
});
/**
 * `signo`'s current handler: SIG_DFL, SIG_IGN, or a handler address. The
 * handler is the first field of `struct sigaction` on every supported libc.
 */
function disposition(signo: number): bigint {
  const action = new ArrayBuffer(256);
  if (sigactionLib.symbols.sigaction(signo, 0, action) !== 0) {
    throw new Error(`sigaction(${signo}) failed`);
  }
  return new DataView(action).getBigUint64(0, true);
}
const describeDisposition = (value: bigint) =>
  value === SIG_IGN ? 'ignored' : value === SIG_DFL ? 'default' : 'handled';
/**
 * Subscribe to `name` and resolve once the watch is armed.
 *
 * The watch is installed by the realm that owns the process event loop, so a
 * signal raised before `signalArmed()` resolves would race the installation and
 * be dropped. The one-shot delivery promise is returned inside an object so
 * awaiting the arming does not also await the delivery.
 */
async function armSignal(name: string): Promise<{ received: Promise<unknown> }> {
  const received = new Promise((resolve) => {
    const t = signal(name);
    const handle = t.subscribe((evt) => {
      handle.dispose();
      resolve(evt);
    });
  });
  await signalArmed(name);
  return { received };
}
describe('Signal handling', () => {
  it('SIGUSR1 topic fires on signal delivery', async (t) => {
    const { received } = await armSignal('SIGUSR1');
    kill(pid, SIGUSR1);
    const evt = (await received) as {
      signal: string;
      signo: number;
    };
    t.equal(evt.signal, 'SIGUSR1', 'event.signal is SIGUSR1');
    t.equal(evt.signo, SIGUSR1, 'event.signo matches constant');
  });
  it('SIGUSR2 topic fires on signal delivery', async (t) => {
    const { received } = await armSignal('SIGUSR2');
    kill(pid, SIGUSR2);
    const evt = (await received) as {
      signal: string;
      signo: number;
    };
    t.equal(evt.signal, 'SIGUSR2', 'event.signal is SIGUSR2');
    t.equal(evt.signo, SIGUSR2, 'event.signo matches constant');
  });
  it('SIGWINCH topic fires on signal delivery', async (t) => {
    const { received } = await armSignal('SIGWINCH');
    kill(pid, SIGWINCH);
    const evt = (await received) as { signal: string; signo: number };
    t.equal(evt.signal, 'SIGWINCH', 'event.signal is SIGWINCH');
    t.equal(evt.signo, SIGWINCH, 'event.signo matches constant');
  });
  it('signal() returns same Topic instance for same name', (t) => {
    const t1 = signal('SIGUSR1');
    const t2 = signal('SIGUSR1');
    t.equal(t1, t2, 'same Topic object returned on repeated calls');
  });
  it('signal() throws for unknown signal name', (t) => {
    t.throws(() => signal('SIGFOO'), /Unknown signal/, 'unknown signal name throws');
  });
  it('subscription handle.dispose() removes subscriber', (t) => {
    const t1 = signal('SIGTERM');
    const handle = t1.subscribe(() => {});
    t.ok(t1.hasSubscribers, 'topic has subscribers');
    handle.dispose();
    t.ok(!t1.hasSubscribers, 'topic has no subscribers after dispose');
  });
  it('multiple signals can be subscribed simultaneously', async (t) => {
    const { received: p1 } = await armSignal('SIGUSR1');
    const { received: p2 } = await armSignal('SIGUSR2');
    kill(pid, SIGUSR1);
    kill(pid, SIGUSR2);
    const [e1, e2] = (await Promise.all([p1, p2])) as [
      {
        signal: string;
      },
      {
        signal: string;
      },
    ];
    t.equal(e1.signal, 'SIGUSR1', 'first event is SIGUSR1');
    t.equal(e2.signal, 'SIGUSR2', 'second event is SIGUSR2');
  });
});
// The scripts below run as `fino run` programs, whose code runs on the reactor
// pool and can move between threads. A process-directed signal must reach the
// watch whichever thread the kernel picks, and an unwatched one must still end
// the process with its default action.
describe('Signal dispositions after a watch ends', () => {
  // Fino starts with SIGPIPE ignored, so writes to a closed pipe fail with
  // EPIPE instead of ending the process.
  it('leaves SIGPIPE ignored after a watch ends', (t) => {
    t.equal(describeDisposition(disposition(SIGPIPE)), 'ignored', 'Fino ignores SIGPIPE');
    const fd = watchSignal(SIGPIPE);
    t.equal(describeDisposition(disposition(SIGPIPE)), 'handled', 'the watch claims it');
    unwatchSignal(fd);
    t.equal(describeDisposition(disposition(SIGPIPE)), 'ignored', 'and gives it back ignored');
    kill(pid, SIGPIPE);
    t.ok(true, 'a SIGPIPE after the watch does not end the process');
  });

  it('restores a default disposition to default', (t) => {
    t.equal(describeDisposition(disposition(SIGVTALRM)), 'default');
    unwatchSignal(watchSignal(SIGVTALRM));
    t.equal(describeDisposition(disposition(SIGVTALRM)), 'default');
  });

  it('keeps the signal claimed until its last watcher leaves', (t) => {
    const first = watchSignal(SIGPIPE);
    const second = watchSignal(SIGPIPE);
    unwatchSignal(first);
    t.equal(describeDisposition(disposition(SIGPIPE)), 'handled', 'one watcher remains');
    unwatchSignal(second);
    t.equal(describeDisposition(disposition(SIGPIPE)), 'ignored', 'the last one restores it');
  });

  it('counts holds alongside watches', (t) => {
    holdSignal(SIGPIPE);
    holdSignal(SIGPIPE);
    const fd = watchSignal(SIGPIPE);
    unwatchSignal(fd);
    releaseSignal(SIGPIPE);
    t.equal(describeDisposition(disposition(SIGPIPE)), 'handled', 'one hold remains');
    releaseSignal(SIGPIPE);
    t.equal(describeDisposition(disposition(SIGPIPE)), 'ignored', 'the last hold restores it');
    releaseSignal(SIGPIPE);
    t.equal(
      describeDisposition(disposition(SIGPIPE)),
      'ignored',
      'an extra release changes nothing',
    );
  });

  it('restores the disposition a suppression replaced', (t) => {
    suppressSignal(SIGPIPE);
    t.equal(describeDisposition(disposition(SIGPIPE)), 'handled', 'suppressed');
    unwatchSignal(watchSignal(SIGPIPE));
    t.equal(describeDisposition(disposition(SIGPIPE)), 'ignored', 'restored by the watch ending');
  });

  it("leaves SIGPIPE ignored after a child Realm's watch ends", async (t) => {
    const { stdout, result } = await withTempProject(
      {
        'child.ts': [
          "import { signal, signalArmed } from 'fino:process';",
          "signal('SIGPIPE');",
          "await signalArmed('SIGPIPE');",
          "console.log('child armed');",
        ].join('\n'),
        'main.ts': [
          "import { Realm } from 'fino:realm';",
          "import { dlopen } from 'fino:ffi';",
          "import { kill, pid, SIGPIPE } from 'fino:process';",
          `const lib = dlopen(${JSON.stringify(LIBC)}, {`,
          "  sigaction: { parameters: ['i32', 'usize', 'buffer'], result: 'i32' },",
          '});',
          'const handler = () => {',
          '  const action = new ArrayBuffer(256);',
          '  lib.symbols.sigaction(SIGPIPE, 0, action);',
          '  return new DataView(action).getBigUint64(0, true);',
          '};',
          "await new Realm({ entry: new URL('./child.ts', import.meta.url).pathname }).run();",
          // The process loop drops the ended Realm's watch on its own turn.
          'const deadline = Date.now() + 5_000;',
          'while (handler() !== 1n && Date.now() < deadline) {',
          '  await new Promise((resolve) => setTimeout(resolve, 10));',
          '}',
          "console.log('after child ' + (handler() === 1n ? 'ignored' : String(handler())));",
          'kill(pid, SIGPIPE);',
          "console.log('survived');",
        ].join('\n'),
      },
      (dir) => runCli(['run', 'main.ts'], { cwd: dir }),
    );
    t.ok(stdout.includes('child armed\n'), `the child watched SIGPIPE: ${stdout}`);
    t.ok(stdout.includes('after child ignored\n'), 'SIGPIPE is ignored again');
    t.ok(stdout.includes('survived\n'), 'a later SIGPIPE does not end the process');
    t.equal(result.code, 0, `exit code (signal ${String(result.signal)})`);
  });
});

describe('Process-directed signals', () => {
  const script = (lines: string[]) => lines.join('\n') + '\n';
  async function runScript(
    body: string,
    signo: number,
  ): Promise<{ stdout: string; code: number | null; signal: unknown }> {
    return await withTempProject({ 'main.ts': body }, async (dir) => {
      let sent = false;
      const { stdout, result } = await runCli(['run', 'main.ts'], {
        cwd: dir,
        // Signal only once the script says its watch (or lack of one) is in place.
        onStdout: (text) => {
          if (sent || !text.includes('ready\n')) return;
          sent = true;
          kill(childPid(text), signo);
        },
      });
      return { stdout, code: result.code, signal: result.signal };
    });
  }
  const childPid = (text: string) => Number(/^pid (\d+)$/m.exec(text)![1]);

  for (const [name, signo] of [
    ['SIGTERM', SIGTERM],
    ['SIGINT', SIGINT],
    ['SIGHUP', SIGHUP],
  ] as const) {
    it(`delivers a watched ${name} sent from outside to the program`, async (t) => {
      const { stdout, code } = await runScript(
        script([
          "import { exit, signal, signalArmed, pid } from 'fino:process';",
          `const got = new Promise((resolve) => signal('${name}').subscribe(resolve));`,
          `await signalArmed('${name}');`,
          "console.log('pid ' + pid);",
          "console.log('ready');",
          'const event = (await got) as { signal: string };',
          "console.log('got ' + event.signal);",
          'exit(0);',
        ]),
        signo,
      );
      t.equal(code, 0, `the watch, not the default action, handled ${name}: ${stdout}`);
      t.ok(stdout.includes(`got ${name}\n`), 'the program saw the signal');
    });
  }

  it('still ends the process when the signal is not watched', async (t) => {
    const { code, signal: by } = await runScript(
      script([
        "import { pid } from 'fino:process';",
        "console.log('pid ' + pid);",
        "console.log('ready');",
        'await new Promise((resolve) => setTimeout(resolve, 20_000));',
      ]),
      SIGTERM,
    );
    t.equal(code, null, 'no exit code');
    t.ok(by !== null, 'ended by the signal');
  });
});
