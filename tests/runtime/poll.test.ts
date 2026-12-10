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
      // Write one byte so readFd is immediately readable.
      const payload = new Uint8Array([42]);
      t.equal(Number(libc.symbols.write(writeFd, payload.buffer, 1)), 1);

      // One-shot read with userData !== fd.
      poll.addRead(loop, readFd, readToken);
      const readEvents = poll.wait(loop, 100);
      t.equal(readEvents.length, 1, 'one-shot read fires once');
      t.equal(readEvents[0]?.filter, poll.EVFILT_READ);
      t.equal(readEvents[0]?.ident, readFd, 'ident is the kernel fd');
      t.equal(readEvents[0]?.udata, readToken, 'udata preserves owner-encoded userData');

      // One-shot watch was consumed; another wait sees nothing.
      t.deepEqual(poll.wait(loop, 5), [], 'one-shot read does not re-fire');

      // Persistent read survives firing and is cancelled by fd via removeRead().
      poll.addPersistentRead(loop, readFd, readToken);
      const firstPersistent = poll.wait(loop, 100);
      t.equal(firstPersistent.length, 1);
      t.equal(firstPersistent[0]?.ident, readFd);
      t.equal(firstPersistent[0]?.udata, readToken);
      const secondPersistent = poll.wait(loop, 100);
      t.equal(secondPersistent.length, 1, 'persistent read survives firing');
      t.equal(secondPersistent[0]?.udata, readToken);
      poll.removeRead(loop, readFd);
      t.deepEqual(poll.wait(loop, 5), [], 'removeRead cancels persistent watch by fd');

      // One-shot write with userData !== fd, plus removeWrite cancellation.
      poll.addWrite(loop, writeFd, writeToken);
      const writeEvents = poll.wait(loop, 100);
      t.equal(writeEvents.length, 1, 'write watch fires on writable pipe');
      t.equal(writeEvents[0]?.filter, poll.EVFILT_WRITE);
      t.equal(writeEvents[0]?.ident, writeFd, 'write ident is the kernel fd');
      t.equal(writeEvents[0]?.udata, writeToken, 'write udata preserves userData');

      poll.addWrite(loop, writeFd, writeToken);
      poll.removeWrite(loop, writeFd);
      t.deepEqual(poll.wait(loop, 5), [], 'removeWrite cancels write watch by fd');
    } finally {
      libc.symbols.close(readFd);
      libc.symbols.close(writeFd);
      poll.destroy(loop);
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
      poll.addTimer(loop, 77, 50);

      // Wall clock jumps backwards by one hour, monotonic advances 49ms -> not due yet.
      wallMs -= 3_600_000;
      monoNanos += 49_000_000;
      t.deepEqual(poll.poll(loop), [], 'timer does not fire before monotonic deadline');

      // Wall clock jumps backwards again, monotonic crosses 50ms -> fires immediately.
      wallMs -= 3_600_000;
      monoNanos += 1_000_000;
      const fired = poll.poll(loop);
      t.equal(fired.length, 1, 'timer fires on monotonic expiry regardless of wall clock');
      t.equal(fired[0]?.filter, poll.EVFILT_TIMER);
      t.equal(fired[0]?.ident, 77);

      // One-shot timer does not fire again.
      monoNanos += 100_000_000;
      t.deepEqual(poll.poll(loop), [], 'expired timer is removed after firing');
    } finally {
      setClockOverride(null);
      poll.destroy(loop);
    }
  });
});
