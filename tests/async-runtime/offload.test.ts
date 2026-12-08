/**
 * `offload()` runs synchronous work with an empty JS stack off the shared
 * reactor, and SQLite routes its native calls through it.
 */
import { describe, it } from 'fino:test/test';
import { sqliteAvailable } from 'fino:database/sqlite';
import { DiskFileSystem } from 'fino:file';
import { Process, env, execPath } from 'fino:process';
import { _activeHandleCounts, offload } from 'internal:runtime/loop';

const DRIVER = new URL('./fixtures/offload-reactor.ts', import.meta.url).pathname;

async function readAll(reader: AsyncIterable<Uint8Array>): Promise<string> {
  const decoder = new TextDecoder();
  let text = '';
  for await (const chunk of reader) text += decoder.decode(chunk, { stream: true });
  return text + decoder.decode();
}

describe('offload()', () => {
  it('settles with the return value or the thrown error', async (t) => {
    t.equal(await offload(() => 6 * 7), 42);
    const error = new Error('boom');
    let reason: unknown;
    await offload(() => {
      throw error;
    }).catch((caught: unknown) => {
      reason = caught;
    });
    t.equal(reason, error, 'rejects with the thrown value itself');
  });

  it('runs after the calling code, in queue order, and counts as live work', async (t) => {
    const order: string[] = [];
    const first = offload(() => order.push('first'));
    const second = offload(() => order.push('second'));
    order.push('caller');
    t.equal(_activeHandleCounts().offloads, 2, 'queued calls keep the Realm alive');
    await Promise.all([first, second]);
    t.deepEqual(order, ['caller', 'first', 'second']);
    t.equal(_activeHandleCounts().offloads, 0, 'settled calls release the Realm');
  });

  it('queues a call made from an offloaded call behind it', async (t) => {
    const order: string[] = [];
    let inner: Promise<number> | undefined;
    await offload(() => {
      inner = offload(() => {
        order.push('inner');
        return 2;
      });
      order.push('outer');
    });
    t.equal(await inner, 2);
    t.deepEqual(order, ['outer', 'inner']);
  });

  it('rejects a non-function', (t) => {
    t.throws(() => offload(42 as unknown as () => void), TypeError);
  });
});

const sqliteSkip =
  !sqliteAvailable && env.FINO_REQUIRE_SQLITE !== '1' ? 'libsqlite3 not found' : false;

describe('offload() on a one-thread reactor', () => {
  it(
    'frees the reactor, runs SQLite VFS I/O off it, and honours force termination',
    { skip: sqliteSkip },
    async (t) => {
      const path = `/tmp/fino-offload-${Date.now()}-${Math.random().toString(36).slice(2)}.db`;
      const childEnv: Record<string, string> = {};
      for (const [key, value] of Object.entries(env)) {
        if (value !== undefined) childEnv[key] = value;
      }
      // One reactor thread: anything that held it would stop every other Realm.
      childEnv.FINO_REACTOR_THREADS = '1';
      childEnv.OFFLOAD_DB = path;
      try {
        const child = new Process(execPath, ['test', DRIVER], { env: childEnv });
        child.stdin.close();
        const [status, stdout, stderr] = await Promise.all([
          child.wait(),
          readAll(child.stdout),
          readAll(child.stderr),
        ]);
        t.equal(status.code, 0, stderr);
        const line = /offload-result=(.*)/.exec(stdout);
        t.ok(line, `the driver reported: ${stdout}`);
        const result = JSON.parse(line![1]!) as {
          waited: string;
          released: string;
          threads: { realm: string[]; vfs: string[] };
          terminated: { call: string; ms: number };
        };
        t.equal(result.released, 'released');
        t.equal(result.waited, 'ok', 'a sibling Realm ran while the offloaded call blocked');
        const [reactor] = result.threads.realm;
        t.deepEqual(
          new Set(result.threads.realm),
          new Set([reactor]),
          'the Realm runs on the one reactor thread',
        );
        t.ok(result.threads.vfs.length > 0, 'SQLite read and wrote through the JS VFS');
        t.notOk(
          result.threads.vfs.includes(reactor!),
          `VFS I/O ran on ${result.threads.vfs.join(', ')}, not reactor thread ${reactor}`,
        );
        t.equal(result.terminated.call, 'rejected', 'the blocked call ends with its Realm');
        t.ok(
          result.terminated.ms < 10_000,
          `force termination interrupted the blocked call after ${result.terminated.ms}ms`,
        );
      } finally {
        const disk = new DiskFileSystem();
        for (const suffix of ['', '-journal']) {
          try {
            disk.unlinkSync(path + suffix);
          } catch {}
        }
      }
    },
  );
});
