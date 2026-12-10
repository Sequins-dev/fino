/**
 * Tests for fino:realm remote mode over fino:cluster.
 */
import { after, describe, it } from 'fino:test/test';
import { Process, cwd, execPath } from 'fino:process';
import { Facade, ImportMap, Realm } from 'fino:realm';
import { leaveCluster } from 'fino:cluster';
import * as loop from 'internal:runtime/loop';
import { quicAvailable } from 'fino:net/quic';
import { h3Available } from 'internal:net/http/h3/bindings';
import { startClusterOnAvailablePort } from '../cluster/test-helpers.ts';
import {
  BatchSpanProcessor,
  InMemoryExporter,
  OtelSDK,
  RealmInstrumentation,
} from 'fino:opentelemetry';
import type echoFn from './fixtures/echo-fn.ts';
import type errorFn from './fixtures/error-fn.ts';
import type facadeCallFn from './fixtures/facade-call.ts';
import type facadeSinkFn from './fixtures/facade-sink-fn.ts';
import type facadeStreamFn from './fixtures/facade-stream-fn.ts';
const root = `${cwd()}/tests/realm/fixtures`;
const clusterTls = {
  cert: `${cwd()}/tests/net/fixtures/test.crt`,
  key: `${cwd()}/tests/net/fixtures/test.key`,
};
const WORKER_READY_TIMEOUT_MS = 5_000;
/**
 * Bound on one remote operation. A remote Realm normally settles in well under
 * a second, but its cluster round trips occasionally stall for several seconds
 * on loaded Linux runners (seen up to ~5 s, on main too). The bound only stops
 * a real hang; it is not a performance assertion.
 */
const REMOTE_OP_TIMEOUT_MS = 30_000;
function fixture(name: string): string {
  return `file://${root}/${name}`;
}
function decodeUtf8(b: ArrayBuffer | ArrayBufferView): string {
  return new TextDecoder().decode(b);
}
function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  const timer = loop.timeout(ms);
  timer.unref();
  return Promise.race([
    promise,
    timer.then(() => {
      throw new Error(
        `${label} timed out after ${ms}ms (the remote worker or its cluster transport never answered)`,
      );
    }),
  ]).finally(() => timer.cancel());
}
async function readLine(proc: Process): Promise<string> {
  const bytes = await proc.stdout.readUntil(new Uint8Array([10]), 4096);
  if (bytes === null) throw new Error('worker exited before readiness line');
  return decodeUtf8(bytes).trim();
}
async function waitForWorker(port: number): Promise<Process> {
  const proc = new Process(execPath, [
    'tests/cluster/fixtures/worker-process.ts',
    `https://127.0.0.1:${port}/__fino_cluster`,
  ]);
  try {
    const line = await withTimeout(readLine(proc), WORKER_READY_TIMEOUT_MS, 'worker readiness');
    if (line !== 'worker ready') throw new Error(`unexpected worker readiness line: ${line}`);
    return proc;
  } catch (err) {
    proc.kill();
    throw err;
  }
}
async function stopWorker(proc: Process): Promise<void> {
  proc.stdin.close();
  const waiting = proc.wait();
  let result: Awaited<ReturnType<Process['wait']>>;
  try {
    result = await withTimeout(waiting, 500, 'worker graceful shutdown');
  } catch {
    proc.kill();
    result = await waiting;
  }
  if (result.code !== 0 && result.signal === null) {
    throw new Error(
      `worker exited with code ${String(result.code)} signal ${String(result.signal)}`,
    );
  }
}
let sharedWorker: Process | null = null;
let sharedClusterStarted = false;
async function ensureRemoteWorker(): Promise<boolean> {
  if (!quicAvailable || !h3Available) return false;
  if (sharedWorker !== null) return true;
  const port = await startClusterOnAvailablePort({
    nodeId: 'realm-remote-seed',
    tls: clusterTls,
  });
  sharedClusterStarted = true;
  try {
    sharedWorker = await waitForWorker(port);
    return true;
  } catch (err) {
    if (sharedClusterStarted) {
      await leaveCluster();
      sharedClusterStarted = false;
    }
    throw err;
  }
}
async function withRemoteWorker<T>(fn: () => Promise<T>): Promise<T | undefined> {
  if (!(await ensureRemoteWorker())) return undefined;
  return await fn();
}
describe('Realm remote mode', { exclusive: true }, () => {
  after(async () => {
    if (sharedWorker !== null) {
      await stopWorker(sharedWorker);
      sharedWorker = null;
    }
    if (sharedClusterStarted) {
      await leaveCluster();
      sharedClusterStarted = false;
    }
  });
  it('remote: true requires an active cluster', async (t) => {
    await t.rejects(async () => {
      new Realm({
        entry: fixture('hello.ts'),
        remote: true,
      });
    }, /remote: true requires an active cluster/);
  });
  it('call() returns values through the cluster transport', async (t) => {
    await withRemoteWorker(async () => {
      const realm = new Realm<typeof echoFn>({
        entry: fixture('echo-fn.ts'),
        remote: true,
      });
      const result = await withTimeout(
        realm.call('remote-ok'),
        REMOTE_OP_TIMEOUT_MS,
        'remote call',
      );
      t.equal(result, 'remote-ok', 'remote call result propagated');
    });
  });
  it('call() propagates child function errors', async (t) => {
    await withRemoteWorker(async () => {
      const realm = new Realm<typeof errorFn>({
        entry: fixture('error-fn.ts'),
        remote: true,
      });
      await t.rejects(
        () => withTimeout(realm.call('boom'), REMOTE_OP_TIMEOUT_MS, 'remote call error'),
        /deliberate error/,
      );
    });
  });
  it('run() rejects bootstrap errors from the remote worker', async (t) => {
    await withRemoteWorker(async () => {
      const realm = new Realm({
        entry: fixture('throw-at-toplevel.ts'),
        remote: true,
      });
      await t.rejects(
        () => withTimeout(realm.run(), REMOTE_OP_TIMEOUT_MS, 'remote bootstrap error'),
        /deliberate top-level error/,
      );
    });
  });
  it('a remote Realm lifetime span ends when the remote Realm exits', async (t) => {
    await withRemoteWorker(async () => {
      const exporter = new InMemoryExporter();
      const sdk = new OtelSDK({
        spanProcessors: [new BatchSpanProcessor(exporter, { scheduledDelayMillis: 0 })],
        instrumentations: [new RealmInstrumentation()],
      }).start();
      try {
        const ok = new Realm({ entry: fixture('hello.ts'), remote: true });
        await withTimeout(ok.run(), REMOTE_OP_TIMEOUT_MS, 'remote run');
        const bad = new Realm({ entry: fixture('throw-at-toplevel.ts'), remote: true });
        await withTimeout(bad.run(), REMOTE_OP_TIMEOUT_MS, 'remote failing run').catch(() => {});
        await sdk.flush();
        const lifetimes = exporter
          .getFinishedSpans()
          .filter((s) => s.name === 'realm' && s.attributes?.['realm.kind'] === 'remote');
        t.equal(lifetimes.length, 2, 'both lifetimes ended without terminate()');
        t.deepEqual(
          lifetimes.map((s) => s.status?.code).sort(),
          ['ERROR', 'OK'],
          'a failed remote exit fails its lifetime',
        );
      } finally {
        await sdk.shutdown();
      }
    });
  });
  it('terminate() settles a running remote realm', async (t) => {
    await withRemoteWorker(async () => {
      const realm = new Realm({
        entry: fixture('long-running.ts'),
        remote: true,
      });
      const running = withTimeout(realm.run(), REMOTE_OP_TIMEOUT_MS, 'remote terminate');
      await loop.timeout(20);
      realm.terminate();
      await running;
      t.ok(true, 'remote run settled after terminate');
    });
  });
  it('remote facades support scalar calls', async (t) => {
    await withRemoteWorker(async () => {
      const facade = new Facade('fino:test-facade', ['greet']).handle(
        'greet',
        async (name) => `hello ${name}`,
      );
      const realm = new Realm<typeof facadeCallFn>({
        entry: fixture('facade-call.ts'),
        remote: true,
        overrides: ImportMap.deny([
          {
            pattern: 'fino:test-facade',
            directive: facade,
          },
        ]),
      });
      const result = await withTimeout(realm.call(), REMOTE_OP_TIMEOUT_MS, 'remote facade call');
      t.equal(result, 'hello world', 'remote facade scalar result propagated');
    });
  });
  it('remote facades support read streams', async (t) => {
    await withRemoteWorker(async () => {
      const facade = new Facade('fino:test-facade', []).stream('chunks', async function* () {
        yield 'remote-alpha';
        yield 'remote-beta';
      });
      const realm = new Realm<typeof facadeStreamFn>({
        entry: fixture('facade-stream-fn.ts'),
        remote: true,
        overrides: ImportMap.deny([
          {
            pattern: 'fino:test-facade',
            directive: facade,
          },
        ]),
      });
      const result = (await withTimeout(
        realm.call(),
        REMOTE_OP_TIMEOUT_MS,
        'remote facade stream',
      )) as unknown[];
      t.deepEqual(
        result,
        ['remote-alpha', 'remote-beta'],
        'remote facade stream chunks propagated',
      );
    });
  });
  it('remote facades support write streams', async (t) => {
    await withRemoteWorker(async () => {
      const received: string[] = [];
      const facade = new Facade('fino:test-facade', []).sendStream(
        'writeChunks',
        async (_args, source) => {
          for await (const chunk of source) received.push(chunk as string);
          return {
            chunks: received.length,
            joined: received.join(''),
          };
        },
      );
      const realm = new Realm<typeof facadeSinkFn>({
        entry: fixture('facade-sink-fn.ts'),
        remote: true,
        overrides: ImportMap.deny([
          {
            pattern: 'fino:test-facade',
            directive: facade,
          },
        ]),
      });
      const result = (await withTimeout(
        realm.call(),
        REMOTE_OP_TIMEOUT_MS,
        'remote facade sink',
      )) as {
        chunks: number;
        joined: string;
      };
      t.equal(result.chunks, 3, 'remote sink delivered every chunk');
      t.equal(result.joined, 'hello world!', 'remote sink preserved chunk order');
    });
  });
  it('remote import overrides serialize to the worker', async (t) => {
    await withRemoteWorker(async () => {
      const blocked = new Realm({
        entry: fixture('import-ffi.ts'),
        remote: true,
        overrides: ImportMap.inherit([{ pattern: 'fino:ffi', directive: 'block' }]),
      });
      await withTimeout(blocked.run(), REMOTE_OP_TIMEOUT_MS, 'remote blocked import');
      const allowed = new Realm({
        entry: fixture('import-allowed.ts'),
        remote: true,
        overrides: ImportMap.inherit([
          {
            pattern: 'fino:ffi',
            directive: 'inherit',
          },
        ]),
      });
      await withTimeout(allowed.run(), REMOTE_OP_TIMEOUT_MS, 'remote import parity');
      t.ok(true, 'remote realm accepted import rules');
    });
  });
});
