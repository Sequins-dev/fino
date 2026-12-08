/**
 * A native thread blocked on a JS callback is answered ahead of CPU-bound
 * Realms queued on the reactor.
 */
import { describe, it } from 'fino:test/test';
import { Process, env, execPath } from 'fino:process';

const DRIVER = new URL('./fixtures/native-callback-priority.ts', import.meta.url).pathname;

async function readAll(reader: AsyncIterable<Uint8Array>): Promise<string> {
  const decoder = new TextDecoder();
  let text = '';
  for await (const chunk of reader) text += decoder.decode(chunk, { stream: true });
  return text + decoder.decode();
}

describe('reactor admission for blocked native callbacks', () => {
  it('answers each callback before the queued busy Realms take another turn', async (t) => {
    const childEnv: Record<string, string> = {};
    for (const [key, value] of Object.entries(env)) {
      if (value !== undefined) childEnv[key] = value;
    }
    // One reactor thread makes the admission order the only thing deciding
    // who runs next, independent of how many processors the host has.
    childEnv.FINO_REACTOR_THREADS = '1';
    const child = new Process(execPath, ['run', DRIVER], { env: childEnv });
    child.stdin.close();
    const [status, stdout, stderr] = await Promise.all([
      child.wait(),
      readAll(child.stdout),
      readAll(child.stderr),
    ]);
    t.equal(status.code, 0, stderr);
    const result = JSON.parse(stdout.trim()) as {
      busyRealms: number;
      comparisons: number;
      busySteps: number;
    };
    t.ok(result.comparisons > 100, `the sort made ${result.comparisons} callbacks`);
    // In plain FIFO order every comparison waits behind each busy Realm's next
    // step, about `busyRealms` steps per callback (measured at ~4.8 of 6).
    // Admitted first, a callback waits at most for the step already running,
    // so the count stays near one step per callback. Steps also run while the
    // sort is between callbacks and around its start and end, which CI has
    // measured slightly above one per callback (342 for 338), so the bound
    // allows twice that: still well clear of FIFO's ~4.8.
    t.ok(
      result.busySteps <= result.comparisons * 2,
      `${result.busySteps} busy steps ran during ${result.comparisons} callbacks`,
    );
  });
});
