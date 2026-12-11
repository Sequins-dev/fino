/**
 * Cross-platform unit tests (x86_64 12B and aarch64 16B ABI layouts, readiness
 * state machine, timers, EINTR retry, EPERM regular-file fallback, signals,
 * inline completions, idempotent destroy) and Linux-gated live kernel tests
 * for `internal:runtime/epoll`.
 */
import { describe, it } from 'fino:test/test';
import { dlopen } from 'fino:ffi';
import { os } from 'internal:process';
import {
  EPOLL_CLOEXEC,
  EPOLL_CTL_ADD,
  EPOLL_CTL_DEL,
  EPOLL_CTL_MOD,
  EPOLLERR,
  EPOLLHUP,
  EPOLLIN,
  EPOLLOUT,
  EPOLLRDHUP,
  EV_EOF,
  EVFILT_COMPLETION,
  EVFILT_READ,
  EVFILT_SIGNAL,
  EVFILT_TIMER,
  EVFILT_WRITE,
  EpollBackend,
  MAX_EPOLL_TIMEOUT_MS,
  clampEpollTimeoutMs,
  create as createEpoll,
  epollEventLayout,
  readEpollEvent,
  writeEpollEvent,
  type EpollEventLayout,
  type EpollSyscalls,
} from 'internal:runtime/epoll';

const EPERM = 1;
const ENOENT = 2;
const EINTR = 4;
const EBADF = 9;
const EEXIST = 17;
const EINVAL = 22;

interface CtlCall {
  epfd: number;
  op: number;
  fd: number;
  events: number | null;
  data: number | null;
  byteLength: number | null;
}

interface WaitCall {
  epfd: number;
  maxEvents: number;
  timeoutMs: number;
}

type WaitResult =
  | { kind: 'events'; events: Array<{ events: number; data: number }>; advanceMs?: number }
  | { kind: 'error'; errno: number; advanceMs?: number };

interface MockHarness {
  syscalls: EpollSyscalls;
  layout: EpollEventLayout;
  ctlCalls: CtlCall[];
  waitCalls: WaitCall[];
  closedFds: number[];
  readCalls: Array<{ fd: number; len: number }>;
  unwatchedSignalFds: number[];
  watchedSignals: number[];
  createFlags: number[];
  now: number;
  queueWait(result: WaitResult): void;
  setCtlHandler(handler: ((op: number, fd: number) => { rc: number; errno?: number }) | null): void;
  setOpenHandler(
    handler: ((flags: number, mode: number) => { rc: number; errno?: number }) | null,
  ): void;
  setReadHandler(
    handler: ((fd: number, len: number) => { rc: number; errno?: number }) | null,
  ): void;
  setCloseHandler(handler: ((fd: number) => { rc: number; errno?: number }) | null): void;
}

function createMockHarness(
  targetArch: string,
  options?: { epfd?: number; createErrno?: number; signalBaseFd?: number },
): MockHarness {
  const layout = epollEventLayout(targetArch);
  const ctlCalls: CtlCall[] = [];
  const waitCalls: WaitCall[] = [];
  const closedFds: number[] = [];
  const readCalls: Array<{ fd: number; len: number }> = [];
  const unwatchedSignalFds: number[] = [];
  const watchedSignals: number[] = [];
  const createFlags: number[] = [];
  const waitQueue: WaitResult[] = [];
  let lastErrno = 0;
  let nextSigFd = options?.signalBaseFd ?? 500;
  let ctlHandler: ((op: number, fd: number) => { rc: number; errno?: number }) | null = null;
  let openHandler: ((flags: number, mode: number) => { rc: number; errno?: number }) | null = null;
  let readHandler: ((fd: number, len: number) => { rc: number; errno?: number }) | null = null;
  let closeHandler: ((fd: number) => { rc: number; errno?: number }) | null = null;

  const harness: MockHarness = {
    layout,
    ctlCalls,
    waitCalls,
    closedFds,
    readCalls,
    unwatchedSignalFds,
    watchedSignals,
    createFlags,
    now: 1000,
    queueWait(result) {
      waitQueue.push(result);
    },
    setCtlHandler(handler) {
      ctlHandler = handler;
    },
    setOpenHandler(handler) {
      openHandler = handler;
    },
    setReadHandler(handler) {
      readHandler = handler;
    },
    setCloseHandler(handler) {
      closeHandler = handler;
    },
    syscalls: {
      epollCreate1(flags) {
        createFlags.push(flags);
        const epfd = options?.epfd ?? 42;
        if (epfd < 0) lastErrno = options?.createErrno ?? EINVAL;
        return epfd;
      },
      epollCtl(epfd, op, fd, eventBuf) {
        let events: number | null = null;
        let data: number | null = null;
        if (eventBuf !== null) {
          const decoded = readEpollEvent(new DataView(eventBuf), 0, layout);
          events = decoded.events;
          data = decoded.data;
        }
        ctlCalls.push({
          epfd,
          op,
          fd,
          events,
          data,
          byteLength: eventBuf ? eventBuf.byteLength : null,
        });
        if (ctlHandler) {
          const res = ctlHandler(op, fd);
          lastErrno = res.errno ?? 0;
          return res.rc;
        }
        lastErrno = 0;
        return 0;
      },
      epollWait(epfd, eventsBuf, maxEvents, timeoutMs) {
        waitCalls.push({ epfd, maxEvents, timeoutMs });
        const next = waitQueue.shift();
        if (!next) {
          lastErrno = 0;
          return 0;
        }
        if (next.advanceMs) harness.now += next.advanceMs;
        if (next.kind === 'error') {
          lastErrno = next.errno;
          return -1;
        }
        const view = new DataView(eventsBuf);
        const count = Math.min(next.events.length, maxEvents);
        for (let i = 0; i < count; i++) {
          const ev = next.events[i]!;
          writeEpollEvent(view, i, layout, ev.events, ev.data);
        }
        lastErrno = 0;
        return count;
      },
      close(fd) {
        closedFds.push(fd);
        if (closeHandler) {
          const res = closeHandler(fd);
          lastErrno = res.errno ?? 0;
          return res.rc;
        }
        lastErrno = 0;
        return 0;
      },
      read(fd, _buf, len) {
        readCalls.push({ fd, len });
        if (readHandler) {
          const res = readHandler(fd, len);
          lastErrno = res.errno ?? 0;
          return res.rc;
        }
        lastErrno = 0;
        return 1;
      },
      open(_pathBuf, flags, mode) {
        if (openHandler) {
          const res = openHandler(flags, mode);
          lastErrno = res.errno ?? 0;
          return res.rc;
        }
        lastErrno = 0;
        return 77;
      },
      errno() {
        return lastErrno;
      },
      watchSignal(signo) {
        watchedSignals.push(signo);
        return nextSigFd++;
      },
      unwatchSignal(fd) {
        unwatchedSignalFds.push(fd);
      },
      nowMillis() {
        return harness.now;
      },
    },
  };

  return harness;
}

describe('internal:runtime/epoll struct epoll_event ABI layouts', () => {
  it('selects packed 12-byte layout on x86_64/x64/x86 and aligned 16-byte layout on aarch64/arm64', (t) => {
    for (const a of ['x86_64', 'x64', 'x86']) {
      t.deepEqual(epollEventLayout(a), { size: 12, eventsOffset: 0, dataOffset: 4 });
    }
    for (const a of ['aarch64', 'arm64', 'arm']) {
      t.deepEqual(epollEventLayout(a), { size: 16, eventsOffset: 0, dataOffset: 8 });
    }
  });

  it('encodes and decodes x86_64 (12B) and aarch64 (16B) event buffers at exact byte offsets', (t) => {
    const x64 = epollEventLayout('x86_64');
    const x64Buf = new ArrayBuffer(x64.size * 2);
    const x64View = new DataView(x64Buf);
    const largeToken = 4_294_967_296 * 3 + 99;
    writeEpollEvent(x64View, 0, x64, EPOLLIN | EPOLLOUT, 17);
    writeEpollEvent(x64View, 1, x64, EPOLLRDHUP, largeToken);

    // Check raw byte offsets for entry 0 (0..11) and entry 1 (12..23).
    t.equal(x64View.getUint32(0, true), EPOLLIN | EPOLLOUT);
    t.equal(x64View.getUint32(4, true), 17);
    t.equal(x64View.getUint32(8, true), 0);
    t.equal(x64View.getUint32(12, true), EPOLLRDHUP);
    t.equal(x64View.getUint32(16, true), 99);
    t.equal(x64View.getUint32(20, true), 3);
    t.deepEqual(readEpollEvent(x64View, 0, x64), { events: EPOLLIN | EPOLLOUT, data: 17 });
    t.deepEqual(readEpollEvent(x64View, 1, x64), { events: EPOLLRDHUP, data: largeToken });

    const arm64 = epollEventLayout('aarch64');
    const armBuf = new ArrayBuffer(arm64.size * 2);
    new Uint8Array(armBuf).fill(0xff); // Verify padding bytes are zeroed.
    const armView = new DataView(armBuf);
    writeEpollEvent(armView, 0, arm64, EPOLLIN, 23);
    writeEpollEvent(armView, 1, arm64, EPOLLHUP, largeToken);

    // Check raw byte offsets for entry 0 (0..15) and entry 1 (16..31).
    t.equal(armView.getUint32(0, true), EPOLLIN);
    t.equal(armView.getUint32(4, true), 0, 'aarch64 padding bytes are zeroed');
    t.equal(armView.getUint32(8, true), 23);
    t.equal(armView.getUint32(12, true), 0);
    t.equal(armView.getUint32(16, true), EPOLLHUP);
    t.equal(armView.getUint32(20, true), 0, 'second entry padding bytes are zeroed');
    t.equal(armView.getUint32(24, true), 99);
    t.equal(armView.getUint32(28, true), 3);
    t.deepEqual(readEpollEvent(armView, 0, arm64), { events: EPOLLIN, data: 23 });
    t.deepEqual(readEpollEvent(armView, 1, arm64), { events: EPOLLHUP, data: largeToken });
  });

  it('clamps epoll_wait timeouts to [0, 0x7fffffff]', (t) => {
    t.equal(clampEpollTimeoutMs(-50), 0);
    t.equal(clampEpollTimeoutMs(0), 0);
    t.equal(clampEpollTimeoutMs(Number.NaN), 0);
    t.equal(clampEpollTimeoutMs(0.25), 1);
    t.equal(clampEpollTimeoutMs(2.345678), 3);
    t.equal(clampEpollTimeoutMs(MAX_EPOLL_TIMEOUT_MS), MAX_EPOLL_TIMEOUT_MS);
    t.equal(clampEpollTimeoutMs(MAX_EPOLL_TIMEOUT_MS + 1000), MAX_EPOLL_TIMEOUT_MS);
    t.equal(clampEpollTimeoutMs(Number.POSITIVE_INFINITY), MAX_EPOLL_TIMEOUT_MS);
  });
});

for (const targetArch of ['x86_64', 'aarch64'] as const) {
  const expectedSize = targetArch === 'x86_64' ? 12 : 16;

  describe(`EpollBackend mocked (${targetArch}, ${expectedSize}B epoll_event)`, () => {
    it('combines simultaneous read+write watches via ADD/MOD/DEL and separates transitions', (t) => {
      const mock = createMockHarness(targetArch);
      const ep = new EpollBackend({ arch: targetArch, syscalls: mock.syscalls });
      try {
        t.equal(ep.kind, 'epoll');
        t.equal(ep.pollFd(), 42);
        t.equal(ep.flush(), 0);
        t.equal(ep.layout.size, expectedSize);
        t.deepEqual(mock.createFlags, [EPOLL_CLOEXEC]);

        const readToken = 4_294_967_296 + 10;
        const writeToken = 8_589_934_592 + 10;

        ep.addRead(10, readToken);
        ep.addWrite(10, writeToken);
        t.equal(mock.ctlCalls.length, 2);
        t.equal(mock.ctlCalls[0]!.op, EPOLL_CTL_ADD);
        t.equal(mock.ctlCalls[0]!.byteLength, expectedSize);
        t.equal(mock.ctlCalls[0]!.events, EPOLLIN | EPOLLRDHUP);
        t.equal(mock.ctlCalls[0]!.data, 10);
        t.equal(mock.ctlCalls[1]!.op, EPOLL_CTL_MOD);
        t.equal(mock.ctlCalls[1]!.events, EPOLLIN | EPOLLRDHUP | EPOLLOUT);
        t.equal(mock.ctlCalls[1]!.data, 10);

        // Write fires first -> MOD back to read-only.
        mock.queueWait({ kind: 'events', events: [{ events: EPOLLOUT, data: 10 }] });
        const writeEvents = ep.wait(100);
        t.equal(writeEvents.length, 1);
        t.equal(writeEvents[0]!.filter, EVFILT_WRITE);
        t.equal(writeEvents[0]!.ident, 10);
        t.equal(writeEvents[0]!.udata, writeToken);
        t.equal(writeEvents[0]!.flags, 0);
        t.equal(mock.ctlCalls.length, 3);
        t.equal(mock.ctlCalls[2]!.op, EPOLL_CTL_MOD);
        t.equal(mock.ctlCalls[2]!.events, EPOLLIN | EPOLLRDHUP);

        // Read fires next -> DEL removes fd from epoll.
        mock.queueWait({ kind: 'events', events: [{ events: EPOLLIN, data: 10 }] });
        const readEvents = ep.wait(100);
        t.equal(readEvents.length, 1);
        t.equal(readEvents[0]!.filter, EVFILT_READ);
        t.equal(readEvents[0]!.ident, 10);
        t.equal(readEvents[0]!.udata, readToken);
        t.equal(readEvents[0]!.flags, 0);
        t.equal(mock.ctlCalls.length, 4);
        t.equal(mock.ctlCalls[3]!.op, EPOLL_CTL_DEL);
        t.equal(mock.ctlCalls[3]!.fd, 10);
      } finally {
        ep.destroy();
      }
    });

    it('delivers both one-shot and persistent read on the same fd without masking', (t) => {
      const mock = createMockHarness(targetArch);
      const ep = new EpollBackend({ arch: targetArch, syscalls: mock.syscalls });
      try {
        ep.addPersistentRead(11, 1001);
        ep.addRead(11, 2002);
        // Same kernel interest mask: only one EPOLL_CTL_ADD.
        t.equal(mock.ctlCalls.length, 1);
        t.equal(mock.ctlCalls[0]!.op, EPOLL_CTL_ADD);

        mock.queueWait({ kind: 'events', events: [{ events: EPOLLIN, data: 11 }] });
        const first = ep.wait(50);
        t.equal(first.length, 2, 'both one-shot and persistent reads fire together');
        t.deepEqual(
          first.map((e) => e.udata),
          [2002, 1001],
        );
        // Persistent read remains armed so no DEL was issued.
        t.equal(mock.ctlCalls.length, 1);

        mock.queueWait({ kind: 'events', events: [{ events: EPOLLIN, data: 11 }] });
        const second = ep.wait(50);
        t.equal(second.length, 1, 'only persistent read fires after one-shot is consumed');
        t.equal(second[0]!.udata, 1001);

        ep.removeRead(11);
        t.equal(mock.ctlCalls.length, 2);
        t.equal(mock.ctlCalls[1]!.op, EPOLL_CTL_DEL);
      } finally {
        ep.destroy();
      }
    });

    it('executes non-blocking epoll_wait(0) on poll() and wait(0)', (t) => {
      const mock = createMockHarness(targetArch);
      const ep = new EpollBackend({ arch: targetArch, syscalls: mock.syscalls });
      try {
        ep.addRead(12, 120);
        mock.queueWait({ kind: 'events', events: [{ events: EPOLLIN, data: 12 }] });
        const polled = ep.poll();
        t.equal(mock.waitCalls.length, 1);
        t.equal(mock.waitCalls[0]!.timeoutMs, 0);
        t.equal(polled.length, 1);
        t.equal(polled[0]!.ident, 12);
        t.equal(polled[0]!.udata, 120);

        // Even with a due timer, wait(0) still runs non-blocking epoll_wait(0).
        ep.addTimer(9, 0);
        ep.addRead(13, 130);
        mock.queueWait({ kind: 'events', events: [{ events: EPOLLIN, data: 13 }] });
        const mixed = ep.wait(0);
        t.equal(mock.waitCalls.length, 2);
        t.equal(mock.waitCalls[1]!.timeoutMs, 0);
        t.equal(mixed.length, 2);
        t.deepEqual(
          mixed.map((e) => [e.filter, e.ident]),
          [
            [EVFILT_TIMER, 9],
            [EVFILT_READ, 13],
          ],
        );
      } finally {
        ep.destroy();
      }
    });
  });
}

describe('EpollBackend error recovery, EOF, timers, signals, completions, and lifecycle', () => {
  it('delivers EV_EOF on EPOLLRDHUP, EPOLLHUP, and EPOLLERR without spurious write on RDHUP', (t) => {
    const mock = createMockHarness('x86_64');
    const ep = new EpollBackend({ arch: 'x86_64', syscalls: mock.syscalls });
    try {
      ep.addRead(20, 200);
      ep.addWrite(20, 201);
      mock.queueWait({ kind: 'events', events: [{ events: EPOLLRDHUP, data: 20 }] });
      const rdhupEvents = ep.wait(50);
      t.equal(rdhupEvents.length, 1, 'EPOLLRDHUP wakes reader only, not writer');
      t.equal(rdhupEvents[0]!.filter, EVFILT_READ);
      t.equal(rdhupEvents[0]!.flags, EV_EOF);

      // Re-add read alongside still-active write, then deliver EPOLLHUP.
      ep.addRead(20, 202);
      mock.queueWait({ kind: 'events', events: [{ events: EPOLLHUP, data: 20 }] });
      const hupEvents = ep.wait(50);
      t.equal(hupEvents.length, 2, 'EPOLLHUP wakes both reader and writer');
      t.equal(hupEvents[0]!.filter, EVFILT_READ);
      t.equal(hupEvents[0]!.flags, EV_EOF);
      t.equal(hupEvents[1]!.filter, EVFILT_WRITE);
      t.equal(hupEvents[1]!.flags, EV_EOF);

      // Deliver EPOLLERR on a fresh read+write pair.
      ep.addRead(21, 210);
      ep.addWrite(21, 211);
      mock.queueWait({ kind: 'events', events: [{ events: EPOLLERR, data: 21 }] });
      const errEvents = ep.wait(50);
      t.equal(errEvents.length, 2);
      t.equal(errEvents[0]!.flags, EV_EOF);
      t.equal(errEvents[1]!.flags, EV_EOF);
    } finally {
      ep.destroy();
    }
  });

  it('recovers cleanly from EEXIST on ADD, ENOENT on MOD, and ENOENT/EBADF on DEL/ADD', (t) => {
    const mock = createMockHarness('aarch64');
    const ep = new EpollBackend({ arch: 'aarch64', syscalls: mock.syscalls });
    try {
      // ADD returns EEXIST -> recovers with MOD.
      let phase = 'eexist';
      mock.setCtlHandler((op) => {
        if (phase === 'eexist' && op === EPOLL_CTL_ADD) return { rc: -1, errno: EEXIST };
        if (phase === 'enoent-mod' && op === EPOLL_CTL_MOD) return { rc: -1, errno: ENOENT };
        if (phase === 'enoent-del' && op === EPOLL_CTL_DEL) return { rc: -1, errno: ENOENT };
        if (phase === 'ebadf-add' && op === EPOLL_CTL_ADD) return { rc: -1, errno: EBADF };
        return { rc: 0 };
      });

      ep.addRead(30, 300);
      t.deepEqual(
        mock.ctlCalls.map((c) => c.op),
        [EPOLL_CTL_ADD, EPOLL_CTL_MOD],
      );

      // MOD returns ENOENT (fd closed & reopened) -> recovers with ADD.
      phase = 'enoent-mod';
      ep.addWrite(30, 301);
      t.deepEqual(
        mock.ctlCalls.slice(2).map((c) => c.op),
        [EPOLL_CTL_MOD, EPOLL_CTL_ADD],
      );

      // DEL returns ENOENT (fd already closed) -> ignored gracefully.
      phase = 'enoent-del';
      ep.removeRead(30);
      ep.removeWrite(30);
      t.equal(mock.ctlCalls[mock.ctlCalls.length - 1]!.op, EPOLL_CTL_DEL);

      // ADD returns EBADF -> ignored gracefully without throwing.
      phase = 'ebadf-add';
      ep.addRead(31, 310);

      // Non-benign error still throws.
      mock.setCtlHandler(() => ({ rc: -1, errno: EINVAL }));
      t.throws(() => ep.addRead(32, 320), /epoll_ctl\(ADD, fd=32\) failed: errno=22/);
    } finally {
      ep.destroy();
    }
  });

  it('falls back to immediate readiness when epoll_ctl rejects a regular file with EPERM', (t) => {
    const mock = createMockHarness('x86_64');
    mock.setCtlHandler((op) => (op === EPOLL_CTL_ADD ? { rc: -1, errno: EPERM } : { rc: 0 }));
    const ep = new EpollBackend({ arch: 'x86_64', syscalls: mock.syscalls });
    try {
      ep.addRead(40, 400);
      ep.addWrite(40, 401);
      ep.addPersistentRead(41, 410);

      const first = ep.wait(5000);
      // Should not block when always-ready fds are queued.
      t.equal(mock.waitCalls[0]!.timeoutMs, 0);
      t.deepEqual(
        first.map((e) => [e.filter, e.ident, e.udata]),
        [
          [EVFILT_READ, 40, 400],
          [EVFILT_WRITE, 40, 401],
          [EVFILT_READ, 41, 410],
        ],
      );

      // One-shot watches on fd 40 are consumed; persistent watch on fd 41 remains.
      const second = ep.poll();
      t.deepEqual(
        second.map((e) => [e.filter, e.ident, e.udata]),
        [[EVFILT_READ, 41, 410]],
      );

      ep.removeRead(41);
      t.deepEqual(ep.poll(), []);
    } finally {
      ep.destroy();
    }
  });

  it('retries epoll_wait on EINTR with remaining timeout and clamps huge timeouts to i32 max', (t) => {
    const mock = createMockHarness('x86_64');
    const ep = new EpollBackend({ arch: 'x86_64', syscalls: mock.syscalls });
    try {
      // EINTR after 20ms of a 50ms timeout -> retries with 30ms -> succeeds with fd event.
      ep.addRead(50, 500);
      mock.queueWait({ kind: 'error', errno: EINTR, advanceMs: 20 });
      mock.queueWait({
        kind: 'events',
        events: [{ events: EPOLLIN, data: 50 }],
        advanceMs: 5,
      });
      const events = ep.wait(50);
      t.equal(events.length, 1);
      t.equal(events[0]!.ident, 50);
      t.deepEqual(
        mock.waitCalls.map((c) => c.timeoutMs),
        [50, 30],
      );

      // EINTR that consumes the entire deadline stops retrying and fires expired timer.
      ep.addTimer(7, 40);
      mock.queueWait({ kind: 'error', errno: EINTR, advanceMs: 45 });
      const timerEvents = ep.wait(1000);
      t.equal(timerEvents.length, 1);
      t.equal(timerEvents[0]!.filter, EVFILT_TIMER);
      t.equal(timerEvents[0]!.ident, 7);
      t.equal(mock.waitCalls.length, 3);
      t.equal(mock.waitCalls[2]!.timeoutMs, 40);

      // Huge timeout (> 0x7fffffff) clamps cleanly to 0x7fffffff.
      mock.queueWait({ kind: 'events', events: [] });
      ep.wait(10_000_000_000);
      t.equal(mock.waitCalls[3]!.timeoutMs, MAX_EPOLL_TIMEOUT_MS);

      // Unbounded wait with no timers passes -1.
      mock.queueWait({ kind: 'events', events: [] });
      ep.wait(null);
      t.equal(mock.waitCalls[4]!.timeoutMs, -1);

      // removeTimer cancels earliest deadline so epoll_wait uses the next timer.
      ep.addTimer(1, 15);
      ep.addTimer(2, 200);
      ep.removeTimer(1);
      mock.queueWait({ kind: 'events', events: [] });
      ep.wait(null);
      t.equal(mock.waitCalls[5]!.timeoutMs, 200);
      ep.removeTimer(2);
    } finally {
      ep.destroy();
    }
  });

  it('registers signal watch fds on epoll, drains them on wake, and cleans up on removeSignal', (t) => {
    const mock = createMockHarness('x86_64', { signalBaseFd: 600 });
    const ep = new EpollBackend({ arch: 'x86_64', syscalls: mock.syscalls });
    try {
      ep.addSignal(10, 9010);
      t.deepEqual(mock.watchedSignals, [10]);
      t.equal(mock.ctlCalls.length, 1);
      t.equal(mock.ctlCalls[0]!.op, EPOLL_CTL_ADD);
      t.equal(mock.ctlCalls[0]!.fd, 600);
      t.equal(mock.ctlCalls[0]!.events, EPOLLIN);

      mock.queueWait({ kind: 'events', events: [{ events: EPOLLIN, data: 600 }] });
      const sigEvents = ep.wait(100);
      t.equal(sigEvents.length, 1);
      t.equal(sigEvents[0]!.filter, EVFILT_SIGNAL);
      t.equal(sigEvents[0]!.ident, 10);
      t.equal(sigEvents[0]!.udata, 9010);
      t.deepEqual(mock.readCalls, [{ fd: 600, len: 128 }]);

      ep.removeSignal(10);
      // DEL must run before unwatchSignal closes fd 600.
      t.equal(mock.ctlCalls.length, 2);
      t.equal(mock.ctlCalls[1]!.op, EPOLL_CTL_DEL);
      t.equal(mock.ctlCalls[1]!.fd, 600);
      t.deepEqual(mock.unwatchedSignalFds, [600]);

      // Repeated removeSignal is idempotent.
      ep.removeSignal(10);
      t.deepEqual(mock.unwatchedSignalFds, [600]);
    } finally {
      ep.destroy();
    }
  });

  it('queues inline asyncOpen/asyncRead/asyncClose completions with -errno on failure', (t) => {
    const mock = createMockHarness('x86_64');
    const ep = new EpollBackend({ arch: 'x86_64', syscalls: mock.syscalls });
    try {
      const pathBuf = new TextEncoder().encode('/tmp/missing\0').buffer;
      const readBuf = new ArrayBuffer(16);

      mock.setOpenHandler(() => ({ rc: -1, errno: ENOENT }));
      mock.setReadHandler(() => ({ rc: -1, errno: EBADF }));
      mock.setCloseHandler(() => ({ rc: 0 }));

      ep.asyncOpen(pathBuf, 0, 0, 1);
      ep.asyncRead(99, readBuf, 16, 2);
      ep.asyncClose(99, 3);

      const events = ep.poll();
      t.equal(events.length, 3);
      t.deepEqual(
        events.map((e) => [e.filter, e.ident, e.res]),
        [
          [EVFILT_COMPLETION, 1, -ENOENT],
          [EVFILT_COMPLETION, 2, -EBADF],
          [EVFILT_COMPLETION, 3, 0],
        ],
      );
    } finally {
      ep.destroy();
    }
  });

  it('makes destroy() idempotent and throws descriptive error if epoll_create1 fails', (t) => {
    const failMock = createMockHarness('x86_64', { epfd: -1, createErrno: EPERM });
    t.throws(
      () => new EpollBackend({ arch: 'x86_64', syscalls: failMock.syscalls }),
      /epoll_create1 failed: -1 \(errno=1\)/,
    );

    const mock = createMockHarness('x86_64', { epfd: 88, signalBaseFd: 700 });
    const ep = new EpollBackend({ arch: 'x86_64', syscalls: mock.syscalls });
    ep.addSignal(12, 12);
    t.equal(ep.pollFd(), 88);

    ep.destroy();
    t.equal(ep.pollFd(), -1);
    t.deepEqual(mock.closedFds, [88]);
    t.deepEqual(mock.unwatchedSignalFds, [700]);

    // Second destroy() must not close epfd or unwatch signal fds again.
    ep.destroy();
    t.deepEqual(mock.closedFds, [88]);
    t.deepEqual(mock.unwatchedSignalFds, [700]);
    t.deepEqual(ep.poll(), []);
    t.deepEqual(ep.wait(10), []);
  });
});

if (os === 'linux') {
  describe('EpollBackend live Linux kernel integration', () => {
    const libc = dlopen('libc.so.6', {
      socketpair: { parameters: ['i32', 'i32', 'i32', 'buffer'], result: 'i32' },
      pipe: { parameters: ['buffer'], result: 'i32' },
      read: { parameters: ['i32', 'buffer', 'usize'], result: 'isize' },
      write: { parameters: ['i32', 'buffer', 'usize'], result: 'isize' },
      close: { parameters: ['i32'], result: 'i32' },
    });

    it('handles socketpair read/write, persistent reads, poll(), and peer EOF', (t) => {
      const fds = new Int32Array(2);
      // AF_UNIX=1, SOCK_STREAM=1 | SOCK_NONBLOCK=2048
      t.equal(libc.symbols.socketpair(1, 1 | 2048, 0, fds.buffer), 0);
      const [a, b] = [fds[0]!, fds[1]!];
      const ep = createEpoll();
      let bClosed = false;
      try {
        t.equal(ep.kind, 'epoll');
        t.ok(ep.pollFd() >= 0, 'real epoll fd is non-negative');

        const readTok = 4_294_967_296 + a;
        const writeTok = 8_589_934_592 + b;

        // Write readiness on fresh socketpair.
        ep.addWrite(b, writeTok);
        const wEvents = ep.wait(500);
        t.ok(
          wEvents.some((e) => e.filter === EVFILT_WRITE && e.ident === b && e.udata === writeTok),
          'socketpair write readiness fires',
        );

        // Write one byte and harvest via non-blocking poll().
        const byte = new Uint8Array([77]);
        t.equal(Number(libc.symbols.write(b, byte.buffer, 1)), 1);
        ep.addRead(a, readTok);
        const rEvents = ep.poll();
        t.ok(
          rEvents.some((e) => e.filter === EVFILT_READ && e.ident === a && e.udata === readTok),
          'poll() harvests ready socketpair without blocking',
        );

        // Persistent read fires across consecutive polls until removed.
        ep.addPersistentRead(a, readTok);
        t.equal(ep.poll().length, 1);
        t.equal(ep.poll().length, 1);
        ep.removeRead(a);
        t.deepEqual(ep.poll(), []);

        // Drain the byte, close peer, and observe EV_EOF.
        const drain = new ArrayBuffer(16);
        t.equal(Number(libc.symbols.read(a, drain, 16)), 1);
        ep.addRead(a, readTok);
        libc.symbols.close(b);
        bClosed = true;
        const eofEvents = ep.wait(500);
        t.ok(
          eofEvents.some(
            (e) => e.filter === EVFILT_READ && e.ident === a && (e.flags & EV_EOF) !== 0,
          ),
          'peer close delivers EV_EOF',
        );
      } finally {
        libc.symbols.close(a);
        if (!bClosed) libc.symbols.close(b);
        ep.destroy();
        ep.destroy();
      }
    });

    it('handles regular-file EPERM fallback, real timers, and live signal delivery', async (t) => {
      const { DiskFileSystem } = await import('fino:file');
      const { SIGUSR1, kill, pid } = await import('fino:process');
      const fs = new DiskFileSystem();
      const path = `/tmp/fino-epoll-regular-${crypto.randomUUID()}.txt`;
      await fs.writeFile(path, new TextEncoder().encode('epoll-ok'));

      const ep = createEpoll();
      let fileFd = -1;
      try {
        // Open regular file via inline completion and register on epoll (hits EPERM fallback).
        const pathBuf = new TextEncoder().encode(`${path}\0`).buffer;
        ep.asyncOpen(pathBuf, 0, 0, 55);
        const openEvents = ep.poll();
        t.equal(openEvents.length, 1);
        t.equal(openEvents[0]!.filter, EVFILT_COMPLETION);
        fileFd = openEvents[0]!.res!;
        t.ok(fileFd >= 0);

        ep.addRead(fileFd, 550);
        const regEvents = ep.wait(50);
        t.ok(
          regEvents.some((e) => e.filter === EVFILT_READ && e.ident === fileFd && e.udata === 550),
          'regular file EPERM fallback delivers readiness',
        );

        // Real fractional timer fires; cancelled timer does not.
        ep.addTimer(1, 3.5);
        ep.addTimer(2, 1);
        ep.removeTimer(2);
        const firedTimers: number[] = [];
        const deadline = Date.now() + 1000;
        while (!firedTimers.includes(1) && Date.now() < deadline) {
          for (const ev of ep.wait(20)) {
            if (ev.filter === EVFILT_TIMER) firedTimers.push(ev.ident);
          }
        }
        t.deepEqual(firedTimers, [1]);

        // Live signal delivery via addSignal + kill(pid, SIGUSR1).
        ep.addSignal(SIGUSR1, 9001);
        kill(pid, SIGUSR1);
        let gotSignal = false;
        const sigDeadline = Date.now() + 1000;
        while (!gotSignal && Date.now() < sigDeadline) {
          for (const ev of ep.wait(20)) {
            if (ev.filter === EVFILT_SIGNAL && ev.ident === SIGUSR1 && ev.udata === 9001) {
              gotSignal = true;
            }
          }
        }
        t.equal(gotSignal, true, 'live SIGUSR1 delivered through epoll');
        ep.removeSignal(SIGUSR1);
      } finally {
        if (fileFd >= 0) libc.symbols.close(fileFd);
        ep.destroy();
        await fs.unlink(path).catch(() => {});
      }
    });
  });
}
