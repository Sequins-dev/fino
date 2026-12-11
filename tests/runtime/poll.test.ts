import { describe, it } from 'fino:test/test';
import { dlopen } from 'fino:ffi';
import * as poll from 'internal:runtime/poll';
import { setClockOverride } from 'internal:runtime/clock';

function openPipeLib() {
  for (const path of ['/usr/lib/libSystem.B.dylib', 'libc.so.6', 'libc.so']) {
    try {
      return dlopen(path, {
        pipe: { parameters: ['buffer'], result: 'i32' },
        read: { parameters: ['i32', 'buffer', 'usize'], result: 'isize' },
        write: { parameters: ['i32', 'buffer', 'usize'], result: 'isize' },
        close: { parameters: ['i32'], result: 'i32' },
      });
    } catch {}
  }
  throw new Error('could not open libc for pipe test');
}

const libc = openPipeLib();

function makePipe(): [number, number] {
  const fds = new Int32Array(2);
  if (libc.symbols.pipe(fds.buffer) !== 0) throw new Error('pipe() failed');
  return [fds[0]!, fds[1]!];
}

describe('internal:runtime/poll', () => {
  it('polls fd while preserving distinct udata for read, persistent read, and write watches', (t) => {
    const loop = poll.create();
    const [readFd, writeFd] = makePipe();
    const readToken = 4_294_967_296 + readFd;
    const writeToken = 8_589_934_592 + writeFd;
    try {
      t.equal(loop.kind, 'poll');
      t.equal(loop.pollFd(), -1);
      t.equal(loop.flush(), 0);

      // Write one byte so readFd is immediately readable.
      const payload = new Uint8Array([42]);
      t.equal(Number(libc.symbols.write(writeFd, payload.buffer, 1)), 1);

      // One-shot read with userData !== fd.
      loop.addRead(readFd, readToken);
      const readEvents = loop.wait(100);
      t.equal(readEvents.length, 1, 'one-shot read fires once');
      t.equal(readEvents[0]?.filter, poll.EVFILT_READ);
      t.equal(readEvents[0]?.ident, readFd, 'ident is the kernel fd');
      t.equal(readEvents[0]?.udata, readToken, 'udata preserves owner-encoded userData');

      // One-shot watch was consumed; another wait sees nothing.
      t.deepEqual(loop.wait(5), [], 'one-shot read does not re-fire');

      // Persistent read survives firing and is cancelled by fd via removeRead().
      loop.addPersistentRead(readFd, readToken);
      const firstPersistent = loop.wait(100);
      t.equal(firstPersistent.length, 1);
      t.equal(firstPersistent[0]?.ident, readFd);
      t.equal(firstPersistent[0]?.udata, readToken);
      const secondPersistent = loop.wait(100);
      t.equal(secondPersistent.length, 1, 'persistent read survives firing');
      t.equal(secondPersistent[0]?.udata, readToken);
      loop.removeRead(readFd);
      t.deepEqual(loop.wait(5), [], 'removeRead cancels persistent watch by fd');

      // One-shot write with userData !== fd, plus removeWrite cancellation.
      loop.addWrite(writeFd, writeToken);
      const writeEvents = loop.wait(100);
      t.equal(writeEvents.length, 1, 'write watch fires on writable pipe');
      t.equal(writeEvents[0]?.filter, poll.EVFILT_WRITE);
      t.equal(writeEvents[0]?.ident, writeFd, 'write ident is the kernel fd');
      t.equal(writeEvents[0]?.udata, writeToken, 'write udata preserves userData');

      loop.addWrite(writeFd, writeToken);
      loop.removeWrite(writeFd);
      t.deepEqual(loop.wait(5), [], 'removeWrite cancels write watch by fd');
    } finally {
      libc.symbols.close(readFd);
      libc.symbols.close(writeFd);
      loop.destroy();
    }
  });

  it('expires timers using the monotonic clock even when wall time jumps backwards', (t) => {
    let monoNanos = 1_000_000_000;
    let wallMs = 1_700_000_000_000;
    const loop = poll.create();
    setClockOverride({
      monotonicNanos: () => monoNanos,
      wallMillis: () => wallMs,
    });
    try {
      loop.addTimer(77, 50);

      // Wall clock jumps backwards by one hour, monotonic advances 49ms -> not due yet.
      wallMs -= 3_600_000;
      monoNanos += 49_000_000;
      t.deepEqual(loop.poll(), [], 'timer does not fire before monotonic deadline');

      // Wall clock jumps backwards again, monotonic crosses 50ms -> fires immediately.
      wallMs -= 3_600_000;
      monoNanos += 1_000_000;
      const fired = loop.poll();
      t.equal(fired.length, 1, 'timer fires on monotonic expiry regardless of wall clock');
      t.equal(fired[0]?.filter, poll.EVFILT_TIMER);
      t.equal(fired[0]?.ident, 77);

      // One-shot timer does not fire again.
      monoNanos += 100_000_000;
      t.deepEqual(loop.poll(), [], 'expired timer is removed after firing');
    } finally {
      setClockOverride(null);
      loop.destroy();
    }
  });

  it('poll() and wait(0) invoke non-blocking poll(2) and deliver simultaneous one-shot + persistent reads', (t) => {
    const loop = poll.create();
    const [readFd, writeFd] = makePipe();
    try {
      const payload = new Uint8Array([99]);
      t.equal(Number(libc.symbols.write(writeFd, payload.buffer, 1)), 1);

      // Both a one-shot read and a persistent read on the same fd must fire on poll() / wait(0).
      loop.addRead(readFd, 1001);
      loop.addPersistentRead(readFd, 2002);
      const events = loop.poll();
      t.equal(events.length, 2, 'poll() delivers both one-shot and persistent read watches');
      t.deepEqual(
        events.map((ev) => ({ filter: ev.filter, ident: ev.ident, udata: ev.udata })),
        [
          { filter: poll.EVFILT_READ, ident: readFd, udata: 1001 },
          { filter: poll.EVFILT_READ, ident: readFd, udata: 2002 },
        ],
      );

      // Next non-blocking wait(0) delivers only the surviving persistent read.
      const again = loop.wait(0);
      t.equal(again.length, 1, 'wait(0) still polls the persistent read watch');
      t.equal(again[0]?.udata, 2002);
    } finally {
      libc.symbols.close(readFd);
      libc.symbols.close(writeFd);
      loop.destroy();
    }
  });

  it('clamps pollTimeout to i32 max and retries poll(2) on EINTR', (t) => {
    const seenTimeouts: number[] = [];
    let pollCalls = 0;
    let currentErrno = 0;
    const backend = new poll.PollBackend({
      poll(fds, nfds, timeoutMs) {
        seenTimeouts.push(timeoutMs);
        pollCalls++;
        if (pollCalls <= 2) {
          currentErrno = 4; // EINTR
          return -1;
        }
        if (nfds > 0) {
          const view = new DataView(fds);
          view.setInt16(6, 1, true); // POLLIN
          return 1;
        }
        return 0;
      },
      open: () => -1,
      read: () => 0,
      close: () => 0,
      errno: () => currentErrno,
    });
    try {
      backend.addRead(7, 777);
      const events = backend.wait(3_000_000_000);
      t.equal(pollCalls, 3, 'poll(2) retried across two EINTR responses');
      t.equal(seenTimeouts[0], 0x7fffffff, 'timeout > INT32_MAX is clamped to 0x7fffffff');
      t.equal(events.length, 1, 'event delivered after EINTR retry');
      t.equal(events[0]?.ident, 7);
      t.equal(events[0]?.udata, 777);
    } finally {
      backend.destroy();
    }
  });

  it('orders/replaces/cancels heap timers and grows reused poll buffer past initial capacity', (t) => {
    let monoNanos = 1_000_000_000;
    let seenBufs = new Set<ArrayBuffer>();
    let lastNfds = 0;
    const backend = new poll.PollBackend({
      poll(fds, nfds) {
        seenBufs.add(fds);
        lastNfds = nfds;
        return 0;
      },
      open: () => -1,
      read: () => 0,
      close: () => 0,
      errno: () => 0,
    });
    setClockOverride({
      monotonicNanos: () => monoNanos,
      wallMillis: () => 1_700_000_000_000,
    });
    try {
      // Schedule timers out of order, replace one, cancel another.
      backend.addTimer(1, 50);
      backend.addTimer(2, 10);
      backend.addTimer(3, 30);
      backend.addTimer(4, 20);
      backend.addTimer(1, 5); // replace id=1 with earlier deadline
      backend.removeTimer(2); // cancel id=2

      monoNanos += 5_000_000;
      t.deepEqual(
        backend.poll().map((e) => e.ident),
        [1],
        'replaced timer id=1 fires first',
      );
      monoNanos += 25_000_000;
      t.deepEqual(
        backend.poll().map((e) => e.ident),
        [4, 3],
        'remaining timers fire in deadline order, cancelled id=2 skipped',
      );

      // Register > 16 fds so #pollBuf grows, then verify steady-state buffer reuse.
      for (let fd = 100; fd < 125; fd++) {
        backend.addRead(fd, fd);
        if (fd % 2 === 0) backend.addWrite(fd, fd);
      }
      backend.poll();
      t.equal(lastNfds, 25, 'deduplicates read+write watches on same fd');
      seenBufs.clear();
      backend.poll();
      backend.poll();
      backend.poll();
      t.equal(seenBufs.size, 1, 'reuses the same ArrayBuffer across repeated ticks');
    } finally {
      setClockOverride(null);
      backend.destroy();
    }
  });
});
