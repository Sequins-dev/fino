/**
 * Unit tests for LoopBackend contract, token packing, PollBackend,
 * KqueueBackend instance isolation, and the Linux backend selector factory.
 */
import { describe, it } from 'fino:test/test';
import { os } from 'internal:process';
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
  });
}
