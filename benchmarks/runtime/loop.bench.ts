/**
 * Benchmarks for internal:runtime/loop, timers, and scheduled-Realm readiness.
 *
 * Covers `setTimeout`/`clearTimeout` churn, `setImmediate`, root vs scheduled
 * Realm `loop.readable`/`loop.writable` pipe ping-pong, and `VirtualTimerQueue`.
 *
 * Run with: ./target/release/fino bench benchmarks/runtime/loop.bench.ts
 */
import { bench } from 'fino:bench';
import { DiskFileSystem } from 'fino:file';
import { os } from 'fino:process';
import { Realm } from 'fino:realm';
import type { MessageEvent as RealmMessageEvent } from 'fino:realm/messaging';
import * as loop from 'internal:runtime/loop';
import { VirtualTimerQueue } from 'internal:runtime/virtual-timers';
import { lib as fileLib } from 'internal:io/file';
import { lib as procLib } from 'internal:io/process';

const F_GETFL = 3;
const F_SETFL = 4;
const O_NONBLOCK = os === 'darwin' ? 4 : 2048;

const fs = new DiskFileSystem();
const ONE_BYTE = new Uint8Array([0x2a]);
const scheduleImmediate = (
  globalThis as typeof globalThis & { setImmediate: (fn: () => void) => unknown }
).setImmediate;

function createNonblockingPipe(): { readFd: number; writeFd: number; close: () => void } {
  const fds = new Int32Array(2);
  if ((procLib.symbols.pipe(fds) as number) !== 0) throw new Error('pipe() failed');
  const readFd = fds[0]!;
  const writeFd = fds[1]!;
  for (const fd of [readFd, writeFd]) {
    const flags = procLib.symbols.fcntl(fd, F_GETFL, 0) as number;
    procLib.symbols.fcntl(fd, F_SETFL, flags | O_NONBLOCK);
  }
  let closed = false;
  return {
    readFd,
    writeFd,
    close() {
      if (closed) return;
      closed = true;
      loop.withdrawWatches(readFd);
      loop.withdrawWatches(writeFd);
      fileLib.symbols.close(readFd);
      fileLib.symbols.close(writeFd);
    },
  };
}

const SCHEDULED_PING_PONG_SOURCE = `
import { dlopen } from 'fino:ffi';
import { os } from 'fino:process';
import { port } from 'fino:realm/self';
import { FdReader, FdWriter } from 'fino:stream';

const activePort = port ?? (globalThis as any).realmPort;
if (!activePort) throw new Error('expected realm port');

const LIBC = os === 'darwin' ? 'libSystem.B.dylib' : 'libc.so.6';
const F_GETFL = 3;
const F_SETFL = 4;
const O_NONBLOCK = os === 'darwin' ? 4 : 2048;

const libc = dlopen(LIBC, {
  pipe: { parameters: ['buffer'], result: 'i32' },
  fcntl: { parameters: ['i32', 'i32', 'i32'], result: 'i32' },
  close: { parameters: ['i32'], result: 'i32' },
});

const fds = new Int32Array(2);
if ((libc.symbols.pipe(fds) as number) !== 0) throw new Error('pipe() failed');
const readFd = fds[0]!;
const writeFd = fds[1]!;
for (const fd of [readFd, writeFd]) {
  const flags = libc.symbols.fcntl(fd, F_GETFL, 0) as number;
  libc.symbols.fcntl(fd, F_SETFL, flags | O_NONBLOCK);
}
const reader = new FdReader(readFd, () => {});
const writer = new FdWriter(writeFd, () => {});
const one = new Uint8Array([1]);
const scratch = new Uint8Array(1);

activePort.onmessage = async (ev: MessageEvent) => {
  const rounds = ev.data as number;
  if (rounds < 0) {
    await reader.close();
    await writer.close();
    libc.symbols.close(readFd);
    libc.symbols.close(writeFd);
    activePort.postMessage(0);
    return;
  }
  let total = 0;
  for (let i = 0; i < rounds; i++) {
    const writing = (async () => {
      await writer.write(one);
      await writer.flush();
    })();
    const res = await reader.readInto(scratch);
    await writing;
    if (!res.done) total += res.value;
  }
  activePort.postMessage(total);
};
activePort.postMessage('ready');
await new Promise<void>(() => {});
`;

bench('runtime/loop timers', (b) => {
  b.measure('setTimeout + clearTimeout churn (256 timers)', () => {
    const ids: ReturnType<typeof setTimeout>[] = [];
    for (let i = 0; i < 256; i++) {
      ids.push(setTimeout(() => {}, 60_000 + i));
    }
    for (let i = 0; i < ids.length; i++) {
      clearTimeout(ids[i]!);
    }
  });

  b.measure('setTimeout + clearTimeout churn (1024 timers)', () => {
    const ids: ReturnType<typeof setTimeout>[] = [];
    for (let i = 0; i < 1024; i++) {
      ids.push(setTimeout(() => {}, 60_000 + i));
    }
    for (let i = 0; i < ids.length; i++) {
      clearTimeout(ids[i]!);
    }
  });

  b.measure('setImmediate 64 turns', async () => {
    for (let i = 0; i < 64; i++) {
      await new Promise<void>((resolve) => scheduleImmediate(resolve));
    }
  });
});

bench('runtime/loop VirtualTimerQueue', (b) => {
  b.measure('schedule + cancel 1000 timers', () => {
    const q = new VirtualTimerQueue(0);
    const timers = [];
    for (let i = 0; i < 1000; i++) timers.push(q.schedule((i * 37) % 1000));
    for (let i = 0; i < timers.length; i++) timers[i]!.cancel();
  });

  b.measure('schedule + advance 500 distinct deadlines', () => {
    const q = new VirtualTimerQueue(0);
    for (let i = 0; i < 500; i++) q.schedule(((i * 97) % 500) + 1);
    let fired = 0;
    while (q.size() > 0) fired += q.advance();
    return fired;
  });
});

bench('runtime/loop readiness ping-pong', (b) => {
  const scratch = new Uint8Array(1);

  b.measure('root Realm readable/writable pipe ping-pong (32 rounds)', {
    setup() {
      return createNonblockingPipe();
    },
    async fn(pipe) {
      let total = 0;
      for (let i = 0; i < 32; i++) {
        await loop.writable(pipe.writeFd);
        fileLib.symbols.write(pipe.writeFd, ONE_BYTE, 1);
        await loop.readable(pipe.readFd);
        total += Number(fileLib.symbols.read(pipe.readFd, scratch, 1));
      }
      return total;
    },
    teardown(pipe) {
      pipe.close();
    },
  });

  b.measure('scheduled Realm readable/writable pipe ping-pong (32 rounds)', {
    async setup() {
      const entryPath = `/tmp/fino-loop-bench-${Date.now()}-${Math.floor(Math.random() * 1e9)}.ts`;
      await fs.writeFile(entryPath, new TextEncoder().encode(SCHEDULED_PING_PONG_SOURCE));
      const realm = new Realm({ entry: entryPath });
      realm.run().catch(() => {});
      let resolvePending: ((v: unknown) => void) | null = null;
      const ready = new Promise<void>((resolve) => {
        resolvePending = () => resolve();
      });
      realm.port.onmessage = (ev: RealmMessageEvent) => {
        const r = resolvePending;
        resolvePending = null;
        if (r) r(ev.data);
      };
      realm.port.start();
      await ready;
      const runRounds = (rounds: number): Promise<number> =>
        new Promise((resolve) => {
          resolvePending = (v) => resolve(v as number);
          realm.port.postMessage(rounds);
        });
      // Warm up one round outside timed iterations.
      await runRounds(1);
      return { realm, entryPath, runRounds };
    },
    async fn({ runRounds }) {
      return await runRounds(32);
    },
    async teardown({ realm, entryPath, runRounds }) {
      try {
        await runRounds(-1);
      } catch {}
      realm.terminate();
      try {
        await fs.unlink(entryPath);
      } catch {}
    },
  });
});
