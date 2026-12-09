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
  SIGWINCH,
  pid,
  kill,
} from 'fino:process';
import { runCli, withTempProject } from '../commands/cli-test-helpers.ts';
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
