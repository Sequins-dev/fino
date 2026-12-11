/**
 * Unit tests for LoopBackend contract, token packing, PollBackend,
 * KqueueBackend instance isolation, and the Linux backend selector factory.
 */
import { describe, it } from 'fino:test/test';
import { Pointer } from 'fino:ffi';
import { errnoFn } from 'internal:io/platform';
import { os } from 'internal:process';
import { IoUringBackend, type IoUringLib } from 'internal:runtime/io_uring';
import {
  EVFILT_COMPLETION,
  EVFILT_PROC,
  EVFILT_READ,
  EVFILT_SIGNAL,
  EVFILT_TIMER,
  EVFILT_VNODE,
  EVFILT_WRITE,
  TASK_TOKEN_BASE,
  hasTaskForLocalId,
  packTaskToken,
  unpackTaskLocalId,
  unpackTaskOwner,
  type LoopBackend,
} from 'internal:runtime/loop-contract';
import { PollBackend } from 'internal:runtime/poll';
import { create as createLinuxBackend } from 'internal:runtime/linux';

describe('internal:runtime/loop-contract', () => {
  it('packs and unpacks owner-tagged task tokens including negative local ids', (t) => {
    t.equal(TASK_TOKEN_BASE, 2 ** 32);

    // Owner 0 passes local ids through unmodified.
    t.equal(packTaskToken(0, 7), 7);
    t.equal(unpackTaskOwner(7), 0);
    t.equal(unpackTaskLocalId(7), 7);

    // Nonzero owners pack owner into upper bits and 32-bit localId into lower bits.
    const t1 = packTaskToken(3, 42);
    t.equal(unpackTaskOwner(t1), 3);
    t.equal(unpackTaskLocalId(t1), 42);

    const tNeg = packTaskToken(5, -1);
    t.equal(unpackTaskOwner(tNeg), 5);
    t.equal(unpackTaskLocalId(tNeg), -1);

    t.equal(hasTaskForLocalId([t1, tNeg], 42), true);
    t.equal(hasTaskForLocalId([t1, tNeg], -1), true);
    t.equal(hasTaskForLocalId([t1, tNeg], 99), false);
  });

  it('defines distinct negative EVFILT_* filter tags', (t) => {
    const filters = [
      EVFILT_READ,
      EVFILT_WRITE,
      EVFILT_VNODE,
      EVFILT_PROC,
      EVFILT_SIGNAL,
      EVFILT_TIMER,
      EVFILT_COMPLETION,
    ];
    t.equal(new Set(filters).size, filters.length, 'every EVFILT_* constant is unique');
    for (const f of filters) t.ok(f < 0, `filter ${f} is negative`);
  });
});

describe('PollBackend', () => {
  it('queues inline asyncOpen/asyncRead/asyncClose completions and cancels timers', async (t) => {
    const { DiskFileSystem } = await import('fino:file');
    const fs = new DiskFileSystem();
    const path = `/tmp/fino-poll-backend-${crypto.randomUUID()}.txt`;
    await fs.writeFile(path, new TextEncoder().encode('hello poll'));

    const backend = new PollBackend();
    try {
      t.equal(backend.kind, 'poll');
      t.equal(backend.pollFd(), -1);
      t.equal(backend.flush(), 0);

      // Timer cancel prevents firing.
      backend.addTimer(10, 0);
      backend.removeTimer(10);
      t.deepEqual(backend.poll(), []);

      // Async open -> read -> close cycle via EVFILT_COMPLETION.
      const pathBuf = new TextEncoder().encode(`${path}\0`).buffer;
      backend.asyncOpen(pathBuf, 0, 0, 100);
      const openEvents = backend.poll();
      t.equal(openEvents.length, 1);
      t.equal(openEvents[0]?.filter, EVFILT_COMPLETION);
      t.equal(openEvents[0]?.ident, 100);
      const fd = openEvents[0]!.res!;
      t.ok(fd >= 0, 'asyncOpen returns valid fd');

      const readBuf = new ArrayBuffer(32);
      backend.asyncRead(fd, readBuf, 32, 101);
      const readEvents = backend.poll();
      t.equal(readEvents.length, 1);
      t.equal(readEvents[0]?.ident, 101);
      t.equal(readEvents[0]?.res, 10);
      t.equal(new TextDecoder().decode(new Uint8Array(readBuf, 0, 10)), 'hello poll');

      backend.asyncClose(fd, 102);
      const closeEvents = backend.poll();
      t.equal(closeEvents.length, 1);
      t.equal(closeEvents[0]?.ident, 102);
      t.equal(closeEvents[0]?.res, 0);
    } finally {
      backend.destroy();
      await fs.unlink(path).catch(() => {});
    }
  });
});

describe('internal:runtime/linux factory', () => {
  it('defaults to the epoll backend when setup succeeds', (t) => {
    const fakeEpoll = { kind: 'epoll' } as unknown as LoopBackend;
    let uringCalled = false;
    let pollCalled = false;
    const selected = createLinuxBackend({
      backendEnv: '',
      createEpoll: () => fakeEpoll,
      createIoUring: () => {
        uringCalled = true;
        return { kind: 'io_uring' } as unknown as LoopBackend;
      },
      createPoll: () => {
        pollCalled = true;
        return new PollBackend();
      },
    });
    t.equal(selected, fakeEpoll);
    t.equal(uringCalled, false);
    t.equal(pollCalled, false);
  });

  it('falls back to PollBackend when epoll_create1 fails', (t) => {
    const selected = createLinuxBackend({
      backendEnv: '',
      createEpoll: () => {
        throw new Error('epoll_create1 failed: -1 (errno=38)');
      },
      createPoll: () => new PollBackend(),
    });
    try {
      t.equal(selected.kind, 'poll');
    } finally {
      selected.destroy();
    }
  });

  it('rethrows unexpected epoll errors without falling back to poll', (t) => {
    let pollCalled = false;
    t.throws(
      () =>
        createLinuxBackend({
          backendEnv: 'epoll',
          createEpoll: () => {
            throw new Error('unexpected epoll init fault');
          },
          createPoll: () => {
            pollCalled = true;
            return new PollBackend();
          },
        }),
      /unexpected epoll init fault/,
    );
    t.equal(pollCalled, false);
  });

  it('selects io_uring when FINO_LOOP_BACKEND=io_uring and falls back on io_uring_setup failure', (t) => {
    const fakeUring = { kind: 'io_uring' } as unknown as LoopBackend;
    let epollCalled = false;
    let pollCalled = false;
    const selected = createLinuxBackend({
      backendEnv: 'io_uring',
      createEpoll: () => {
        epollCalled = true;
        return { kind: 'epoll' } as unknown as LoopBackend;
      },
      createIoUring: () => fakeUring,
      createPoll: () => {
        pollCalled = true;
        return new PollBackend();
      },
    });
    t.equal(selected, fakeUring);
    t.equal(epollCalled, false);
    t.equal(pollCalled, false);

    const fallback = createLinuxBackend({
      backendEnv: 'io_uring',
      createIoUring: () => {
        throw new Error('io_uring_setup failed: -1');
      },
      createPoll: () => new PollBackend(),
    });
    try {
      t.equal(fallback.kind, 'poll');
    } finally {
      fallback.destroy();
    }

    let pollOnOtherErr = false;
    t.throws(
      () =>
        createLinuxBackend({
          backendEnv: 'io_uring',
          createIoUring: () => {
            throw new Error('io_uring mmap failed');
          },
          createPoll: () => {
            pollOnOtherErr = true;
            return new PollBackend();
          },
        }),
      /io_uring mmap failed/,
    );
    t.equal(pollOnOtherErr, false);
  });

  it('selects PollBackend directly when FINO_LOOP_BACKEND=poll and rejects unknown values', (t) => {
    let epollCalled = false;
    let uringCalled = false;
    const selected = createLinuxBackend({
      backendEnv: ' POLL ',
      createEpoll: () => {
        epollCalled = true;
        return { kind: 'epoll' } as unknown as LoopBackend;
      },
      createIoUring: () => {
        uringCalled = true;
        return { kind: 'io_uring' } as unknown as LoopBackend;
      },
      createPoll: () => new PollBackend(),
    });
    try {
      t.equal(selected.kind, 'poll');
      t.equal(epollCalled, false);
      t.equal(uringCalled, false);
    } finally {
      selected.destroy();
    }

    t.throws(
      () => createLinuxBackend({ backendEnv: 'invalid-backend' }),
      /Unknown FINO_LOOP_BACKEND/,
    );
  });
});

if (os === 'darwin') {
  describe('KqueueBackend', () => {
    it('isolates pending change batches between independent KqueueBackend instances', async (t) => {
      const { KqueueBackend } = await import('internal:runtime/kqueue');
      const a = new KqueueBackend();
      const b = new KqueueBackend();
      try {
        t.equal(a.kind, 'kqueue');
        t.equal(a.pollFd(), a.fd);
        t.notEqual(a.fd, b.fd);

        // Queue a timer on A and flush B; A's pending timer must remain on A only.
        a.addTimer(42, 1);
        t.equal(b.flush(), 0, 'flushing B submits nothing queued on A');
        t.equal(a.flush(), 1, 'flushing A submits its own queued timer');

        let firedOnA = false;
        const deadline = Date.now() + 500;
        while (!firedOnA && Date.now() < deadline) {
          for (const ev of a.wait(10)) {
            if (ev.filter === EVFILT_TIMER && ev.ident === 42) firedOnA = true;
          }
        }
        t.equal(firedOnA, true, 'timer fires on instance A');
        t.deepEqual(b.poll(), [], 'instance B receives no events from instance A');
      } finally {
        a.destroy();
        b.destroy();
      }
    });

    it('recovers from #registerChanges throw on batch overflow, retries addProc on EINTR, and guards destroy()', async (t) => {
      const { KqueueBackend } = await import('internal:runtime/kqueue');
      type KqueueLib = import('internal:runtime/kqueue').KqueueLib;

      // Real instance: destroy() twice is a safe no-op.
      const real = new KqueueBackend();
      real.destroy();
      real.destroy();

      // Mocked lib to deterministically verify batch reset on throw, EINTR retry, and single close.
      const errnoBuf = new ArrayBuffer(4);
      const errnoView = new Int32Array(errnoBuf);
      const errnoPtr = Pointer.of(errnoBuf)!;
      let failNextBatch = true;
      let procCalls = 0;
      let closeCalls = 0;
      const submittedCounts: number[] = [];

      const fakeLib = {
        symbols: {
          kqueue: () => 42,
          kevent: (
            _kq: number,
            _changelist: bigint,
            nChanges: number,
            _eventlist: bigint,
            nEvents: number,
          ) => {
            if (nChanges === 1 && nEvents === 0) {
              // addProc call
              procCalls++;
              if (procCalls <= 2) {
                errnoView[0] = 4; // EINTR
                return -1;
              }
              return 0;
            }
            submittedCounts.push(nChanges);
            if (failNextBatch) {
              failNextBatch = false;
              errnoView[0] = 22; // EINVAL
              return -1;
            }
            return 0;
          },
          close: () => {
            closeCalls++;
            return 0;
          },
          [errnoFn]: () => errnoPtr,
        },
      } as unknown as KqueueLib;

      const backend = new KqueueBackend(fakeLib);
      // Fill batch to MAX_PENDING (64); the 65th change triggers #registerChanges and throws.
      for (let i = 1; i <= 64; i++) backend.addTimer(i, 100);
      t.throws(() => backend.addTimer(65, 100), /kevent register failed/);

      // Because #pendingCount was reset before #registerChanges, the next registration + flush succeeds.
      backend.addTimer(66, 100);
      t.equal(backend.flush(), 1, 'pending batch was cleared after failed overflow flush');
      t.deepEqual(submittedCounts, [64, 1]);

      // addProc retries on EINTR instead of falsely returning false.
      t.equal(backend.addProc(12345), true, 'addProc retries on EINTR and succeeds');
      t.equal(procCalls, 3);

      // destroy() is idempotent and closes the kqueue descriptor only once.
      backend.destroy();
      backend.destroy();
      t.equal(closeCalls, 1, 'destroy() closes kqueue fd exactly once');
    });
  });
}

describe('IoUringBackend (mocked ring)', () => {
  const SYS_IO_URING_SETUP = 425n;
  const SYS_IO_URING_ENTER = 426n;
  const IORING_OFF_SQ_RING = 0n;
  const IORING_OFF_CQ_RING = 134217728n;
  const IORING_OFF_SQES = 268435456n;
  const IORING_ENTER_GETEVENTS = 1;
  const IORING_OP_POLL_ADD = 6;
  const IORING_OP_POLL_REMOVE = 7;
  const IORING_OP_TIMEOUT = 11;
  const IORING_OP_TIMEOUT_REMOVE = 12;
  const USER_DATA_SHIFT = 48n;
  const USER_DATA_MASK = (1n << USER_DATA_SHIFT) - 1n;
  const USER_DATA_READ = 1n;
  const USER_DATA_SIGNAL = 5n;
  const USER_DATA_WAIT_TIMER = 7n;

  function makeMockRing(opts?: { failMmapAt?: number; onWaitEnter?: () => void }) {
    const entries = 8;
    const mask = entries - 1;
    const sqRingBuf = new ArrayBuffer(16 + entries * 4);
    const cqRingBuf = new ArrayBuffer(16 + entries * 16);
    const sqesBuf = new ArrayBuffer(entries * 64);
    const sqView = new DataView(sqRingBuf);
    const cqView = new DataView(cqRingBuf);
    const sqesView = new DataView(sqesBuf);
    sqView.setUint32(8, mask, true);
    sqView.setUint32(12, entries, true);
    cqView.setUint32(8, mask, true);

    const sqRingPtr = Pointer.of(sqRingBuf)!;
    const cqRingPtr = Pointer.of(cqRingBuf)!;
    const sqesPtr = Pointer.of(sqesBuf)!;
    const mapFailedPtr = new ArrayBuffer(8);
    new DataView(mapFailedPtr).setBigUint64(0, 0xffffffffffffffffn, true);
    const errnoBuf = new ArrayBuffer(4);
    const errnoPtr = Pointer.of(errnoBuf)!;

    let mmapCount = 0;
    const munmaps: number[] = [];
    let closeCount = 0;
    const enterCalls: Array<{ toSubmit: number; minComplete: number; flags: number }> = [];
    const submittedSqes: Array<{
      opcode: number;
      fd: number;
      addr: bigint;
      userData: bigint;
    }> = [];

    function pushCqe(userData: bigint, res: number) {
      const tail = cqView.getUint32(4, true);
      const base = 16 + (tail & mask) * 16;
      cqView.setBigUint64(base, userData, true);
      cqView.setInt32(base + 8, res, true);
      cqView.setUint32(4, (tail + 1) >>> 0, true);
    }

    function consumeSqes(toSubmit: number): number {
      let sqHead = sqView.getUint32(0, true);
      const sqTail = sqView.getUint32(4, true);
      let consumed = 0;
      while (sqHead !== sqTail && consumed < toSubmit) {
        const slot = sqView.getUint32(16 + (sqHead & mask) * 4, true);
        const base = slot * 64;
        const opcode = sqesView.getUint8(base);
        const fd = sqesView.getInt32(base + 4, true);
        const addr = sqesView.getBigUint64(base + 16, true);
        const userData = sqesView.getBigUint64(base + 32, true);
        submittedSqes.push({ opcode, fd, addr, userData });
        if (opcode === IORING_OP_TIMEOUT_REMOVE) {
          // Simulate kernel completing both the canceled wait timer and the cancel SQE.
          pushCqe(addr, -125);
          pushCqe(userData, 0);
        }
        sqHead = (sqHead + 1) >>> 0;
        consumed++;
      }
      sqView.setUint32(0, sqHead, true);
      return consumed;
    }

    const lib = {
      symbols: {
        syscall: (nr: bigint, a1: bigint, a2: bigint, a3: bigint, a4: bigint) => {
          if (nr === SYS_IO_URING_SETUP) {
            const paramsPtr = new ArrayBuffer(8);
            new DataView(paramsPtr).setBigUint64(0, a2, true);
            Pointer.writeU32(paramsPtr, 0, entries);
            Pointer.writeU32(paramsPtr, 4, entries);
            Pointer.writeU32(paramsPtr, 40 + 0, 0);
            Pointer.writeU32(paramsPtr, 40 + 4, 4);
            Pointer.writeU32(paramsPtr, 40 + 8, 8);
            Pointer.writeU32(paramsPtr, 40 + 12, 12);
            Pointer.writeU32(paramsPtr, 40 + 24, 16);
            Pointer.writeU32(paramsPtr, 80 + 0, 0);
            Pointer.writeU32(paramsPtr, 80 + 4, 4);
            Pointer.writeU32(paramsPtr, 80 + 8, 8);
            Pointer.writeU32(paramsPtr, 80 + 20, 16);
            return 99n;
          }
          if (nr === SYS_IO_URING_ENTER) {
            const toSubmit = Number(a2);
            const minComplete = Number(a3);
            const flags = Number(a4);
            enterCalls.push({ toSubmit, minComplete, flags });
            const submitted = toSubmit > 0 ? consumeSqes(toSubmit) : 0;
            if ((flags & IORING_ENTER_GETEVENTS) !== 0) {
              opts?.onWaitEnter?.();
            }
            return BigInt(submitted);
          }
          return -1n;
        },
        [errnoFn]: () => errnoPtr,
        mmap: (_addr: unknown, _len: number, _p: number, _f: number, _fd: number, off: bigint) => {
          mmapCount++;
          if (opts?.failMmapAt === mmapCount) return mapFailedPtr;
          if (off === IORING_OFF_SQ_RING) return sqRingPtr;
          if (off === IORING_OFF_CQ_RING) return cqRingPtr;
          if (off === IORING_OFF_SQES) return sqesPtr;
          return mapFailedPtr;
        },
        munmap: (_ptr: unknown, len: number) => {
          munmaps.push(len);
          return 0;
        },
        close: () => {
          closeCount++;
          return 0;
        },
        read: () => 1,
      },
    } as unknown as IoUringLib;

    return {
      lib,
      sqRingBuf,
      cqRingBuf,
      sqesBuf,
      cqView,
      enterCalls,
      submittedSqes,
      pushCqe,
      get munmaps() {
        return munmaps;
      },
      get closeCount() {
        return closeCount;
      },
    };
  }

  it('maps persistent reads by userData -> fd, cancels wait timers, wraps CQ head, and guards destroy()', (t) => {
    let onWait: (() => void) | undefined;
    const mock = makeMockRing({ onWaitEnter: () => onWait?.() });
    const ring = new IoUringBackend(8, mock.lib);
    try {
      // 1. addPersistentRead with userData !== fd re-arms using kernel fd and removes by fd.
      ring.addPersistentRead(17, 9999);
      t.equal(mock.submittedSqes.length, 1);
      t.equal(mock.submittedSqes[0]?.opcode, IORING_OP_POLL_ADD);
      t.equal(mock.submittedSqes[0]?.fd, 17, 'initial persistent poll uses kernel fd');

      const persistentUd = (USER_DATA_READ << USER_DATA_SHIFT) | (9999n & USER_DATA_MASK);
      mock.pushCqe(persistentUd, 1);
      const fired = ring.poll();
      t.equal(fired.length, 1);
      t.equal(fired[0]?.filter, EVFILT_READ);
      t.equal(fired[0]?.ident, 9999);
      t.equal(mock.submittedSqes.length, 2, 'persistent read re-armed and submitted');
      t.equal(mock.submittedSqes[1]?.fd, 17, 're-arm SQE passes kernel fd, not userData token');
      t.equal(mock.submittedSqes[1]?.userData, persistentUd);

      ring.removeRead(17);
      ring.flush();
      const cancelSqe = mock.submittedSqes[mock.submittedSqes.length - 1]!;
      t.equal(cancelSqe.opcode, IORING_OP_POLL_REMOVE);
      t.equal(cancelSqe.addr, persistentUd, 'removeRead cancels by persistent userData');

      // 2. wait(60_000) early wakeup cancels its IORING_OP_TIMEOUT SQE and clears #waitTimerBufs.
      const beforeWaitSqes = mock.submittedSqes.length;
      onWait = () => {
        // Wake wait() with a completion other than the wait timer.
        mock.pushCqe((4n << USER_DATA_SHIFT) | 55n, 0);
      };
      for (let i = 0; i < 20; i++) {
        const evs = ring.wait(60_000);
        t.equal(evs.length, 1);
        t.equal(evs[0]?.ident, 55);
      }
      t.equal(ring._pendingWaitTimers, 0, 'early wakeups cancel and drain all wait timers');
      const waitOps = mock.submittedSqes.slice(beforeWaitSqes).map((s) => s.opcode);
      t.ok(waitOps.includes(IORING_OP_TIMEOUT), 'wait submitted timeout SQE');
      t.ok(waitOps.includes(IORING_OP_TIMEOUT_REMOVE), 'wait canceled un-expired timeout SQE');
      onWait = undefined;

      // 3. CQ head wraps cleanly past 0xffffffff -> 0 without an infinite loop.
      mock.cqView.setUint32(0, 0xfffffffe, true);
      mock.cqView.setUint32(4, 0xfffffffe, true);
      mock.pushCqe((4n << USER_DATA_SHIFT) | 101n, 1);
      mock.pushCqe((4n << USER_DATA_SHIFT) | 102n, 2);
      mock.pushCqe((4n << USER_DATA_SHIFT) | 103n, 3);
      mock.pushCqe((4n << USER_DATA_SHIFT) | 104n, 4);
      const wrapped = ring.poll();
      t.deepEqual(
        wrapped.map((e) => e.ident),
        [101, 102, 103, 104],
        'CQ head wraps across 2^32 boundary',
      );
      t.equal(mock.cqView.getUint32(0, true), 2, 'CQ head stored as wrapped u32');

      // 4. Signal re-arm submits immediately on drain.
      ring.addSignal(30, 8888);
      ring.flush();
      const sigSqe = mock.submittedSqes[mock.submittedSqes.length - 1]!;
      const sigFd = sigSqe.fd;
      const beforeSigRearm = mock.submittedSqes.length;
      mock.pushCqe((USER_DATA_SIGNAL << USER_DATA_SHIFT) | BigInt(sigFd), 1);
      const sigEvents = ring.poll();
      t.equal(sigEvents.length, 1);
      t.equal(sigEvents[0]?.filter, EVFILT_SIGNAL);
      t.equal(sigEvents[0]?.ident, 8888);
      t.equal(
        mock.submittedSqes.length,
        beforeSigRearm + 1,
        'signal re-arm SQE is flushed immediately during #drainCqes',
      );
      ring.removeSignal(30);
    } finally {
      // 5. destroy() is idempotent.
      ring.destroy();
      ring.destroy();
    }
    t.equal(mock.munmaps.length, 3, 'destroy() unmaps each ring once');
    t.equal(mock.closeCount, 1, 'destroy() closes ringFd once');
  });

  it('detects MAP_FAILED and rolls back partial mmaps and ringFd in constructor', (t) => {
    const fail1 = makeMockRing({ failMmapAt: 1 });
    t.throws(() => new IoUringBackend(8, fail1.lib), /io_uring mmap failed/);
    t.equal(fail1.munmaps.length, 0);
    t.equal(fail1.closeCount, 1, 'closes ringFd when first mmap returns MAP_FAILED');

    const fail2 = makeMockRing({ failMmapAt: 2 });
    t.throws(() => new IoUringBackend(8, fail2.lib), /io_uring mmap failed/);
    t.equal(fail2.munmaps.length, 1, 'unmaps sqRing when cqRing mmap returns MAP_FAILED');
    t.equal(fail2.closeCount, 1);

    const fail3 = makeMockRing({ failMmapAt: 3 });
    t.throws(() => new IoUringBackend(8, fail3.lib), /io_uring mmap failed/);
    t.equal(fail3.munmaps.length, 2, 'unmaps sqRing and cqRing when sqes mmap returns MAP_FAILED');
    t.equal(fail3.closeCount, 1);
  });

  it('combines SQE submission and GETEVENTS wait into one io_uring_enter syscall', (t) => {
    let onWait: (() => void) | undefined;
    const mock = makeMockRing({ onWaitEnter: () => onWait?.() });
    const ring = new IoUringBackend(8, mock.lib);
    try {
      ring.addRead(42, 1234);
      ring.addWrite(43, 5678);
      const beforeEnters = mock.enterCalls.length;
      onWait = () => {
        mock.pushCqe((4n << USER_DATA_SHIFT) | 99n, 7);
      };
      const events = ring.wait(null);
      t.equal(events.length, 1);
      t.equal(events[0]?.ident, 99);
      t.equal(events[0]?.res, 7);
      t.equal(
        mock.enterCalls.length - beforeEnters,
        1,
        'wait(null) submits queued SQEs and waits in a single io_uring_enter call',
      );
      t.deepEqual(mock.enterCalls[beforeEnters], {
        toSubmit: 2,
        minComplete: 1,
        flags: IORING_ENTER_GETEVENTS,
      });
    } finally {
      ring.destroy();
    }
  });
});
