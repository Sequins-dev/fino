/**
 * Benchmarks for fino:cluster
 *
 * Covers cluster state & wire protocol/framing microbenchmarks (always run)
 * plus loopback lifecycle, steady-state remote messaging, and worker-loss
 * cleanup (gated cleanly when QUIC/HTTP/3 native libraries are unavailable).
 *
 * Run with: ./target/release/fino bench benchmarks/cluster.bench.ts
 */
import { getCluster, joinCluster, leaveCluster, startCluster } from 'fino:cluster';
import { bench } from 'fino:bench';
import { Realm } from 'fino:realm';
import { Process, cwd, execPath } from 'fino:process';
import * as loop from 'internal:runtime/loop';
import { quicAvailable } from 'fino:net/quic';
import { h3Available } from 'internal:net/http/h3/bindings';
import {
  PayloadFormat,
  decode as decodeClusterMessage,
  encode as encodeClusterMessage,
  type ClusterMessage,
} from 'internal:cluster/protocol';
import {
  ClusterStreamFrameReader,
  encodeClusterStreamFrame,
} from 'internal:cluster/webtransport-framing';

const remoteCallEntry = `file://${cwd()}/tests/cluster/fixtures/remote-call.ts`;
const neverFnEntry = `file://${cwd()}/tests/realm/fixtures/never-fn.ts`;
// The cluster transport is WebTransport over HTTP/3, which requires TLS.
const clusterTls = {
  cert: `${cwd()}/tests/net/fixtures/test.crt`,
  key: `${cwd()}/tests/net/fixtures/test.key`,
};

function decodeUtf8(b: ArrayBuffer | ArrayBufferView): string {
  return new TextDecoder().decode(b);
}
function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  const timer = loop.timeout(ms);
  timer.unref();
  return Promise.race([
    promise,
    timer.then(() => {
      throw new Error(`${label} timed out after ${ms}ms`);
    }),
  ]).finally(() => timer.cancel());
}
async function readLine(proc: Process): Promise<string> {
  const bytes = await proc.stdout.readUntil(new Uint8Array([10]), 4096);
  if (bytes === null) throw new Error('worker exited before readiness line');
  return decodeUtf8(bytes).trim();
}
async function waitForWorker(seedPort: number): Promise<Process> {
  const proc = new Process(execPath, [
    'tests/cluster/fixtures/worker-process.ts',
    `https://127.0.0.1:${seedPort}/__fino_cluster`,
  ]);
  try {
    const line = await withTimeout(readLine(proc), 2e3, 'worker readiness');
    if (line !== 'worker ready') throw new Error(`unexpected worker readiness line: ${line}`);
    return proc;
  } catch (err) {
    proc.kill();
    throw err;
  }
}
async function stopWorker(proc: Process): Promise<void> {
  proc.stdin.close();
  await proc.wait();
}
async function killWorker(proc: Process): Promise<void> {
  proc.kill();
  await proc.wait();
}

const HEARTBEAT_MSG: ClusterMessage = {
  t: 'HEARTBEAT',
  ts: 1_700_000_000_000,
};
const PORT_MSG_64B: ClusterMessage = {
  t: 'PORT_MSG',
  fromPort: 'node-bench-01/port-1',
  toPort: 'node-bench-02/port-42',
  payload: [new Uint8Array(64).fill(0x5a)],
  seq: 1,
  payloadFormat: PayloadFormat.V8StructuredClone,
};
const PORT_MSG_4K: ClusterMessage = {
  t: 'PORT_MSG',
  fromPort: 'node-bench-01/port-1',
  toPort: 'node-bench-02/port-42',
  payload: [new Uint8Array(4096).fill(0x5b)],
  seq: 2,
  payloadFormat: PayloadFormat.V8StructuredClone,
};
const ENCODED_HEARTBEAT = encodeClusterMessage(HEARTBEAT_MSG);
const ENCODED_PORT_64B = encodeClusterMessage(PORT_MSG_64B);
const ENCODED_PORT_4K = encodeClusterMessage(PORT_MSG_4K);
const FRAMED_4K = encodeClusterStreamFrame(ENCODED_PORT_4K);
const FRAMED_16X_4K = (() => {
  const out = new Uint8Array(FRAMED_4K.byteLength * 16);
  for (let i = 0; i < 16; i++) out.set(FRAMED_4K, i * FRAMED_4K.byteLength);
  return out;
})();

bench('cluster state', (b) => {
  b.measure('getCluster() inactive', () => getCluster());
  b.measure('leaveCluster() inactive', () => leaveCluster());
});

bench('cluster public API references', (b) => {
  b.measure('operation references', () => {
    return (
      startCluster !== undefined &&
      joinCluster !== undefined &&
      leaveCluster !== undefined &&
      getCluster !== undefined
    );
  });
});

bench('cluster wire protocol & framing', (b) => {
  b.measure('encode HEARTBEAT', () => encodeClusterMessage(HEARTBEAT_MSG));
  b.measure('decode HEARTBEAT', () => decodeClusterMessage(ENCODED_HEARTBEAT));
  b.measure('encode PORT_MSG 64B', () => encodeClusterMessage(PORT_MSG_64B));
  b.measure('decode PORT_MSG 64B', () => decodeClusterMessage(ENCODED_PORT_64B));
  b.measure('encode PORT_MSG 4KiB', () => encodeClusterMessage(PORT_MSG_4K));
  b.measure('decode PORT_MSG 4KiB', () => decodeClusterMessage(ENCODED_PORT_4K));
  b.measure('encodeClusterStreamFrame 4KiB', () => encodeClusterStreamFrame(ENCODED_PORT_4K));
  b.measure('ClusterStreamFrameReader 16x4KiB batch', () => {
    const reader = new ClusterStreamFrameReader();
    const frames = reader.push(FRAMED_16X_4K);
    if (frames.length !== 16) throw new Error(`expected 16 frames, got ${frames.length}`);
    return frames.length;
  });
});

if (!quicAvailable || !h3Available) {
  console.log(
    'SKIP: QUIC/HTTP/3 libraries not found; cluster transport benchmarks were not registered',
  );
} else {
  bench('cluster loopback lifecycle', (b) => {
    b.measure('startCluster + leaveCluster', async () => {
      await startCluster({
        port: 0,
        nodeId: 'bench-seed',
        tls: clusterTls,
      });
      await leaveCluster();
    });
  });

  bench('cluster remote realm', (b) => {
    b.measure('steady-state remote call (warm worker)', {
      async setup() {
        const seedPort = await startCluster({
          port: 0,
          nodeId: 'bench-steady',
          tls: clusterTls,
        });
        const worker = await waitForWorker(seedPort);
        return { worker };
      },
      async fn() {
        const realm = new Realm<(name: string) => string>({
          entry: remoteCallEntry,
          remote: true,
        });
        await realm.call('bench');
      },
      async teardown({ worker }) {
        await stopWorker(worker);
        await leaveCluster();
      },
    });

    b.measure('spawn and call remote worker', async () => {
      const seedPort = await startCluster({
        port: 0,
        nodeId: 'bench-call',
        tls: clusterTls,
      });
      let worker: Process | null = null;
      try {
        worker = await waitForWorker(seedPort);
        const realm = new Realm<(name: string) => string>({
          entry: remoteCallEntry,
          remote: true,
        });
        await realm.call('bench');
      } finally {
        if (worker !== null) await stopWorker(worker);
        await leaveCluster();
      }
    });

    b.measure('worker loss rejects active call', async () => {
      const seedPort = await startCluster({
        port: 0,
        nodeId: 'bench-loss',
        tls: clusterTls,
      });
      let worker: Process | null = null;
      try {
        worker = await waitForWorker(seedPort);
        const realm = new Realm<() => Promise<never>>({
          entry: neverFnEntry,
          remote: true,
        });
        const pending = realm.call().catch(() => undefined);
        await loop.timeout(5);
        await killWorker(worker);
        worker = null;
        await withTimeout(pending, 2e3, 'worker loss rejection');
      } finally {
        if (worker !== null) await stopWorker(worker);
        await leaveCluster();
      }
    });
  });
}
