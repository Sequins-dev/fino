/**
 * Tests for fino:loop — promise-based event loop API.
 */
import { describe, it } from 'fino:test/test';
import * as loop from 'internal:runtime/loop';
import * as backend from 'internal:runtime/loop-backend';
import * as fileBindings from 'internal:file/bindings';
import { timespecParts } from 'internal:runtime/clock';
import * as sock from 'fino:net/socket';
import { closeFd as closeSpawnFd } from 'internal:process/spawn';
import { FdReader } from 'fino:stream';
import { pid } from 'fino:process';
const encodeUtf8 = (s: string): Uint8Array => new TextEncoder().encode(s);
const decodeUtf8 = (b: ArrayBuffer | ArrayBufferView): string => new TextDecoder().decode(b);
const NOTE_WRITE = 2;
const NOTE_EXTEND = 4;
function requireRecv(value: number | Uint8Array | null): Uint8Array {
  if (!(value instanceof Uint8Array)) throw new Error('Expected recv() to return bytes');
  return value;
}
function wait<T>(promise: Promise<T>): T {
  return loop.spin(promise);
}
/** `wait()` bounded by `ms`, so a stranded waiter fails the test instead of hanging it. */
function waitWithin<T>(promise: Promise<T>, ms = 2_000): T {
  const controller = new AbortController();
  const deadline = loop.timeout(ms);
  void deadline.then(() => controller.abort(new Error(`still pending after ${ms}ms`)));
  try {
    return loop.spin(promise, { signal: controller.signal });
  } finally {
    deadline.cancel();
  }
}
function listenOnEphemeralPort(): {
  fd: number;
  port: number;
} {
  const fd = sock.socket(sock.AF_INET, sock.SOCK_STREAM, 0);
  sock.setsockopt(fd, sock.SOL_SOCKET, sock.SO_REUSEADDR, true);
  sock.bind(fd, {
    family: 'ipv4',
    ip: '127.0.0.1',
    port: 0,
  });
  sock.listen(fd, 5);
  sock.setNonblocking(fd);
  const address = sock.getsockname(fd);
  if (address.family !== 'ipv4') throw new Error('expected IPv4 socket address');
  return {
    fd,
    port: address.port,
  };
}
function connectedPair(): {
  server: number;
  client: number;
  peer: number;
} {
  const { fd: server, port } = listenOnEphemeralPort();
  const client = sock.socket(sock.AF_INET, sock.SOCK_STREAM, 0);
  sock.setNonblocking(client);
  sock.connect(client, {
    family: 'ipv4',
    ip: '127.0.0.1',
    port,
  });
  wait(loop.readable(server));
  const accepted = sock.accept(server);
  if (!accepted) throw new Error('accept() returned null');
  sock.setNonblocking(accepted.fd);
  wait(loop.writable(client));
  return {
    server,
    client,
    peer: accepted.fd,
  };
}
function closeAll(...fds: number[]): void {
  for (const fd of fds) {
    try {
      sock.close(fd);
    } catch {}
  }
}
describe('Backend contract', () => {
  it('exposes the common readiness, timer, and wait surface', (t) => {
    const raw = backend.create();
    try {
      for (const name of [
        'addRead',
        'addWrite',
        'removeRead',
        'removeWrite',
        'addTimer',
        'removeTimer',
        'poll',
        'wait',
        'destroy',
      ] as const) {
        t.equal(typeof raw[name], 'function', `${name} is implemented on LoopBackend`);
      }
      t.equal(typeof backend.EVFILT_READ, 'number', 'read filter is exported');
      t.equal(typeof backend.EVFILT_WRITE, 'number', 'write filter is exported');
      t.equal(typeof backend.EVFILT_TIMER, 'number', 'timer filter is exported');
      if (fileBindings.isDarwin) {
        t.equal(typeof backend.EVFILT_PROC, 'number', 'macOS backend exports proc events');
        t.equal(typeof backend.EVFILT_VNODE, 'number', 'macOS backend exports vnode events');
        t.equal(
          backend.EVFILT_COMPLETION,
          undefined,
          'macOS backend does not expose completion events',
        );
      } else {
        t.equal(backend.EVFILT_PROC, undefined, 'Linux backend does not expose proc events');
        t.equal(backend.EVFILT_VNODE, undefined, 'Linux backend does not expose vnode events');
        t.equal(
          typeof backend.EVFILT_COMPLETION,
          'number',
          'Linux backend exposes completion events',
        );
      }
    } finally {
      raw.destroy();
    }
  });
  it('creates a platform backend instance with explicit kind', (t) => {
    const raw = backend.create();
    try {
      if (fileBindings.isDarwin) {
        t.equal(raw.kind, 'kqueue', 'macOS backend reports kqueue kind');
        t.equal(typeof raw.pollFd?.(), 'number', 'macOS backend owns a kqueue fd');
      } else {
        t.ok(
          raw.kind === 'epoll' || raw.kind === 'io_uring' || raw.kind === 'poll',
          'Linux backend selects epoll, io_uring, or poll',
        );
      }
    } finally {
      raw.destroy();
    }
  });
  it('arms timers and waits for fractional millisecond durations', (t) => {
    // Deadlines computed as `deadline - performance.now()` are fractional;
    // the io_uring backend once threw converting them to a 64-bit timespec.
    const raw = backend.create();
    try {
      raw.addTimer(7, 2.345678);
      let fired = false;
      for (let i = 0; i < 100 && !fired; i++) {
        for (const ev of raw.wait(20.123456)) {
          if (ev.filter === backend.EVFILT_TIMER && ev.ident === 7) fired = true;
        }
      }
      t.ok(fired, 'the fractional timer fires through a fractional wait');
    } finally {
      raw.destroy();
    }
  });
  it('removes absent readiness watches from a fresh backend', (t) => {
    const raw = backend.create();
    try {
      raw.removeRead(-1);
      raw.removeWrite(-1);
      t.ok(true, 'read and write cleanup are idempotent before registration');
    } finally {
      raw.destroy();
    }
  });
});
describe('timespecParts', () => {
  it('splits milliseconds into whole seconds and integer nanoseconds', (t) => {
    t.deepEqual(timespecParts(0), [0, 0], 'zero');
    t.deepEqual(timespecParts(1500), [1, 500_000_000], 'whole milliseconds');
    t.deepEqual(timespecParts(7.123456789), [0, 7_123_457], 'rounds to the nearest nanosecond');
    t.deepEqual(timespecParts(999.9999999), [1, 0], 'rounding carries into seconds');
    t.deepEqual(timespecParts(600_000.25), [600, 250_000], 'large fractional durations');
    t.deepEqual(timespecParts(-3.5), [0, 0], 'negative durations clamp to zero');
    let integral = true;
    for (let i = 0; i < 1000; i++) {
      const [sec, nsec] = timespecParts(i * 1.000123 + 0.000017);
      if (!Number.isInteger(sec) || !Number.isInteger(nsec) || nsec >= 1e9) integral = false;
    }
    t.ok(integral, 'parts are always integers with nanoseconds below one second');
  });
});
describe('Basic operations', () => {
  it('timeout() resolves after delay', (t) => {
    const t0 = Date.now();
    wait(loop.timeout(50));
    const elapsed = Date.now() - t0;
    t.ok(elapsed >= 40, 'at least 40ms elapsed (' + elapsed + 'ms)');
  });
  it('timeout() accepts a fractional delay', (t) => {
    const t0 = performance.now();
    wait(loop.timeout(5.678901));
    t.ok(performance.now() - t0 >= 4, 'the fractional delay elapsed');
  });
  it('multiple sequential timeouts', (t) => {
    for (let i = 0; i < 3; i++) {
      wait(loop.timeout(20));
    }
    t.ok(true, '3 sequential timeouts resolved');
  });
  it('cancelled timer churn does not delay later timers', (t) => {
    for (let i = 0; i < 1024; i++) {
      const timer = loop.timeout(1e4);
      timer.cancel();
    }
    const t0 = Date.now();
    wait(loop.timeout(20));
    const elapsed = Date.now() - t0;
    t.ok(elapsed < 500, 'short timeout was not delayed by cancelled timers (' + elapsed + 'ms)');
  });
  it('cancelled timers stop keeping the loop alive without settling', (t) => {
    const baselineAlive = loop.alive();
    let resolved = false;
    const timer = loop.timeout(1e4);
    timer.then(() => {
      resolved = true;
    });
    t.equal(loop.alive(), true, 'pending timer keeps the loop alive');
    timer.cancel();
    wait(Promise.resolve());
    t.equal(resolved, false, 'cancelled timer promise stays unsettled');
    t.equal(
      loop.alive(),
      baselineAlive,
      'cancelled timer restores the previous loop liveness state',
    );
  });
  it('unreferenced timers remain armed without keeping the loop alive', (t) => {
    let fired = false;
    const unreferenced = loop.timeout(0).unref();
    unreferenced.then(() => {
      fired = true;
    });
    wait(unreferenced);
    t.equal(fired, true, 'unreferenced timer still fires while the loop is driven');
    const baselineAlive = loop.alive();
    const timer = loop.timeout(1e4);
    t.equal(timer.hasRef(), true, 'timers are referenced by default');
    t.equal(loop.alive(), true, 'referenced timer keeps the loop alive');
    t.equal(timer.unref(), timer, 'unref returns the timer promise');
    t.equal(timer.hasRef(), false, 'unref marks the timer as unreferenced');
    t.equal(loop.alive(), baselineAlive, 'unref restores the previous liveness state');
    t.equal(timer.ref(), timer, 'ref returns the timer promise');
    t.equal(timer.hasRef(), true, 'ref restores the timer reference');
    t.equal(loop.alive(), true, 'refed timer keeps the loop alive again');
    timer.unref().unref();
    timer.cancel();
    t.equal(timer.hasRef(), false, 'cancelled timers have no reference');
    t.equal(loop.alive(), baselineAlive, 'cleanup restores the baseline liveness state');
  });
});
describe('onNextTurn', () => {
  it('runs at the next turn start, after earlier reactions and before new events', async (t) => {
    const base = loop._activeHandleCounts().referencedTimers;
    const cell = new Int32Array(new SharedArrayBuffer(4));
    // Armed first, so this continuation resumes before the interval re-arms.
    const first = loop.timeout(5);
    // Each tick re-arms, then stalls past the period, so the interval is due
    // again in every turn: a sample taken after a turn's dispatch would find
    // it fired and not yet re-armed.
    const id = setInterval(() => queueMicrotask(() => Atomics.wait(cell, 0, 0, 20)), 5);
    try {
      Atomics.wait(cell, 0, 0, 20);
      await first;
      const order: string[] = [];
      let atTurnStart = -1;
      loop.onNextTurn(() => {
        order.push('turn start');
        atTurnStart = loop._activeHandleCounts().referencedTimers - base;
      });
      await loop
        .timeout(0)
        .unref()
        .then(() => order.push('timer'));
      t.deepEqual(order, ['turn start', 'timer'], 'the callback runs before the turn dispatches');
      t.equal(atTurnStart, 1, 'the re-armed interval is counted');
    } finally {
      clearInterval(id);
    }
  });
  it('reports a throwing callback and still runs the rest', async (t) => {
    const reported: unknown[] = [];
    const global = globalThis as { reportError?: ((error: unknown) => void) | undefined };
    const original = global.reportError;
    global.reportError = (error) => reported.push(error);
    try {
      const ran: string[] = [];
      loop.onNextTurn(() => {
        throw new Error('callback failed');
      });
      loop.onNextTurn(() => ran.push('second'));
      await loop.timeout(0);
      t.deepEqual(ran, ['second'], 'the next callback still runs');
      t.equal(reported.length, 1);
      t.match(String(reported[0]), /callback failed/);
    } finally {
      global.reportError = original;
    }
  });
  it('routes setImmediate through turn-start callbacks with cancellation and liveness', async (t) => {
    const { setImmediate: scheduleImmediate, clearImmediate: cancelImmediate } =
      globalThis as typeof globalThis & {
        setImmediate: (fn: (...args: any[]) => void, ...args: any[]) => number;
        clearImmediate: (id: number) => void;
      };
    const order: string[] = [];
    const cancelledId = scheduleImmediate(() => order.push('cancelled'));
    cancelImmediate(cancelledId);

    const clearViaTimeout = scheduleImmediate(() => order.push('cleared-by-clearTimeout'));
    clearTimeout(clearViaTimeout);

    await new Promise<void>((resolve) => {
      scheduleImmediate(
        (a: string, b: number) => {
          order.push(`immediate:${a}:${b}`);
          resolve();
        },
        'ok',
        7,
      );
      queueMicrotask(() => order.push('microtask'));
    });

    t.deepEqual(
      order,
      ['microtask', 'immediate:ok:7'],
      'setImmediate runs after microtasks, forwards args, and skips cancelled callbacks',
    );
  });
  it('orders and cancels many out-of-order user-space MinHeap timers cleanly', async (t) => {
    const base = loop._activeHandleCounts().timers;
    const fired: number[] = [];
    const cancelled = loop.timeout(5);
    cancelled.then(() => fired.push(-1));
    cancelled.cancel();

    const t3 = loop.timeout(25).then(() => fired.push(3));
    const t1 = loop.timeout(5).then(() => fired.push(1));
    const t2 = loop.timeout(15).then(() => fired.push(2));
    const t0 = loop.timeout(0).then(() => fired.push(0));
    const unrefed = loop.timeout(500).unref();

    t.equal(loop._activeHandleCounts().unreferencedTimers >= 1, true);
    await Promise.all([t0, t1, t2, t3]);
    unrefed.cancel();
    t.deepEqual(fired, [0, 1, 2, 3], 'user-space MinHeap timers fire in deadline order');
    t.equal(loop._activeHandleCounts().timers, base, 'all timers cleaned up');
  });
});
describe('I/O watchers', () => {
  it('readable() resolves when fd has data', (t) => {
    const { fd: server, port } = listenOnEphemeralPort();
    const client = sock.socket(sock.AF_INET, sock.SOCK_STREAM, 0);
    sock.setNonblocking(client);
    sock.connect(client, {
      family: 'ipv4',
      ip: '127.0.0.1',
      port,
    });
    wait(loop.readable(server));
    const accepted = sock.accept(server);
    if (!accepted) throw new Error('accept() returned null');
    const { fd: peer } = accepted;
    sock.setNonblocking(peer);
    wait(loop.writable(client));
    sock.send(client, encodeUtf8('ping'), 0);
    wait(loop.readable(peer));
    const data = requireRecv(sock.recv(peer, 64, 0));
    t.equal(decodeUtf8(data), 'ping', 'data received correctly');
    sock.close(peer);
    sock.close(client);
    sock.close(server);
  });
  it('writable() resolves when connected socket is writable', (t) => {
    const { fd: server, port } = listenOnEphemeralPort();
    const client = sock.socket(sock.AF_INET, sock.SOCK_STREAM, 0);
    sock.setNonblocking(client);
    sock.connect(client, {
      family: 'ipv4',
      ip: '127.0.0.1',
      port,
    });
    wait(loop.writable(client));
    const errBuf = sock.getsockopt(client, sock.SOL_SOCKET, sock.SO_ERROR);
    const errno = new DataView(errBuf).getInt32(0, true);
    t.equal(errno, 0, 'connect succeeded (SO_ERROR is 0)');
    sock.close(client);
    sock.close(server);
  });
  it('readable() can be awaited repeatedly on the same fd', (t) => {
    const { fd: server, port } = listenOnEphemeralPort();
    const client = sock.socket(sock.AF_INET, sock.SOCK_STREAM, 0);
    sock.setNonblocking(client);
    sock.connect(client, {
      family: 'ipv4',
      ip: '127.0.0.1',
      port,
    });
    wait(loop.readable(server));
    const accepted = sock.accept(server);
    if (!accepted) throw new Error('accept() returned null');
    const { fd: peer } = accepted;
    sock.setNonblocking(peer);
    wait(loop.writable(client));
    sock.send(client, encodeUtf8('one'), 0);
    wait(loop.readable(peer));
    t.equal(decodeUtf8(requireRecv(sock.recv(peer, 64, 0))), 'one', 'first payload received');
    sock.send(client, encodeUtf8('two'), 0);
    wait(loop.readable(peer));
    t.equal(decodeUtf8(requireRecv(sock.recv(peer, 64, 0))), 'two', 'second payload received');
    sock.close(peer);
    sock.close(client);
    sock.close(server);
  });
  it('removeRead settles a pending readable() waiter with ReadinessWithdrawnError', (t) => {
    const { fd: server } = listenOnEphemeralPort();
    const readsBefore = loop._activeHandleCounts().reads;
    let outcome: unknown = 'pending';
    loop.readable(server).then(
      () => {
        outcome = 'resolved';
      },
      (error: unknown) => {
        outcome = error;
      },
    );
    try {
      loop.removeRead(server);
      loop.removeRead(server);
      wait(Promise.resolve());
      t.ok(outcome instanceof loop.ReadinessWithdrawnError, 'the waiter rejects, not hangs');
      t.equal((outcome as Error).name, 'AbortError');
      t.equal(loop._activeHandleCounts().reads, readsBefore, 'no read watch is left registered');
    } finally {
      sock.close(server);
    }
  });
  it('a pending FdReader read wakes promptly when its descriptor is withdrawn', async (t) => {
    const { server, client, peer } = connectedPair();
    const reader = new FdReader(peer, () => {});
    try {
      const pending = reader.read();
      await new Promise((resolve) => setTimeout(resolve, 5));
      loop.removeRead(peer);
      const result = await Promise.race([
        pending,
        new Promise<'hung'>((resolve) => setTimeout(() => resolve('hung'), 1_000)),
      ]);
      t.notEqual(result, 'hung', 'the read settles');
      t.equal((result as { done: boolean }).done, true, 'and reports end of stream');
    } finally {
      await reader.close();
      closeAll(client, server, peer);
    }
  });
  it('an FdReader abort or close withdraws only its own wait', async (t) => {
    const { server, client, peer } = connectedPair();
    const reader = new FdReader(peer, () => {});
    let other: unknown = 'pending';
    loop.readable(peer).then(
      (available) => {
        other = available;
      },
      (error: unknown) => {
        other = error;
      },
    );
    try {
      const controller = new AbortController();
      const aborted = reader.read({ signal: controller.signal });
      await loop.timeout(5);
      controller.abort(new Error('stop'));
      await t.rejects(
        () => aborted,
        (error) => (error as Error).message === 'stop',
        'abort rejects the read with the signal reason',
      );
      const parked = reader.read();
      await loop.timeout(5);
      await reader.close();
      t.equal((await parked).done, true, 'close ends the parked read with end of stream');
      t.equal(other, 'pending', 'another waiter on the descriptor keeps its watch');
      sock.send(client, encodeUtf8('x'), 0);
      await loop.readable(peer);
      await Promise.resolve();
      t.equal(typeof other, 'number', 'and still wakes on readiness');
    } finally {
      closeAll(client, server, peer);
    }
  });
  it(
    'removeProc settles a pending proc() waiter with ReadinessWithdrawnError',
    { skip: !fileBindings.isDarwin && 'proc() is macOS-only' },
    async (t) => {
      const procsBefore = loop._activeHandleCounts().procs;
      // This process stays alive, so only the withdrawal can settle the watch.
      const exited = loop.proc(pid);
      loop.removeProc(pid);
      const outcome = await Promise.race([
        exited.then(
          () => 'resolved',
          (error: unknown) => error,
        ),
        new Promise<'hung'>((resolve) => setTimeout(() => resolve('hung'), 1_000)),
      ]);
      t.ok(outcome instanceof loop.ReadinessWithdrawnError, 'the waiter rejects, not hangs');
      t.equal(loop._activeHandleCounts().procs, procsBefore, 'no proc watch is left registered');
    },
  );
  it('readableOrAbort rejects when another owner withdraws the watch', async (t) => {
    const { fd: server } = listenOnEphemeralPort();
    try {
      const ready = loop.readableOrAbort(server);
      loop.removeRead(server);
      await t.rejects(
        () => ready,
        (error) => error instanceof loop.ReadinessWithdrawnError,
      );
    } finally {
      sock.close(server);
    }
  });
  it('closing a watched fd withdraws its watch, so a recycled fd cannot wake it', (t) => {
    const readsBefore = loop._activeHandleCounts().reads;
    const { fd: stale } = listenOnEphemeralPort();
    let staleOutcome: unknown = 'pending';
    loop.readable(stale).then(
      () => {
        staleOutcome = 'resolved';
      },
      (error: unknown) => {
        staleOutcome = error;
      },
    );
    sock.close(stale);
    wait(Promise.resolve());
    t.ok(staleOutcome instanceof loop.ReadinessWithdrawnError, 'close withdrew the pending watch');
    t.equal(loop._activeHandleCounts().reads, readsBefore, 'and left no read registered');
    const { fd: server, port } = listenOnEphemeralPort();
    try {
      if (server !== stale) {
        // Another Realm in this process took the number first.
        t.ok(true, 'platform did not immediately recycle the watched fd');
        return;
      }
      let currentResolved = false;
      const current = loop.readable(server).then(() => {
        currentResolved = true;
      });
      loop.tick(20);
      t.equal(currentResolved, false, 'stale close completion did not wake the recycled fd');
      const client = sock.socket(sock.AF_INET, sock.SOCK_STREAM, 0);
      sock.setNonblocking(client);
      try {
        sock.connect(client, {
          family: 'ipv4',
          ip: '127.0.0.1',
          port,
        });
        wait(current);
        t.equal(currentResolved, true, 'new readiness still wakes the recycled fd');
      } finally {
        sock.close(client);
      }
    } finally {
      sock.close(server);
    }
    wait(Promise.resolve());
    t.ok(staleOutcome instanceof loop.ReadinessWithdrawnError, 'the stale watch never resolved');
  });
  it('descriptor closers withdraw pending watches through closeWatched', async (t) => {
    const readsBefore = loop._activeHandleCounts().reads;
    for (const [name, close] of [
      [
        'closeWatched',
        (fd: number) => loop.closeWatched(fd, (n) => fileBindings.lib.symbols.close(n)),
      ],
      ['spawn closeFd', closeSpawnFd],
    ] as const) {
      const { fd } = listenOnEphemeralPort();
      const pending = loop.readable(fd);
      close(fd);
      await t.rejects(
        () => pending,
        (error) => error instanceof loop.ReadinessWithdrawnError,
        `${name} withdrew the waiter before closing`,
      );
      t.equal(loop._activeHandleCounts().reads, readsBefore, `${name} left no read registered`);
    }
  });
  it('concurrent readable() waiters on one fd all resolve', (t) => {
    const { server, client, peer } = connectedPair();
    const readsBefore = loop._activeHandleCounts().reads;
    try {
      const woken: number[] = [];
      const first = loop.readable(peer).then(() => woken.push(1));
      const second = loop.readable(peer).then(() => woken.push(2));
      t.equal(loop._activeHandleCounts().reads, readsBefore + 1, 'both share one watch');
      sock.send(client, encodeUtf8('shared-read'), 0);
      waitWithin(Promise.all([first, second]));
      t.deepEqual(woken, [1, 2], 'readiness woke every waiter, in arrival order');
      t.equal(loop._activeHandleCounts().reads, readsBefore, 'the watch is gone once fired');
      t.equal(
        decodeUtf8(requireRecv(sock.recv(peer, 64, 0))),
        'shared-read',
        'payload remains readable',
      );
    } finally {
      closeAll(peer, client, server);
    }
  });
  it('concurrent writable() waiters on one fd all resolve', (t) => {
    const { fd: server, port } = listenOnEphemeralPort();
    const client = sock.socket(sock.AF_INET, sock.SOCK_STREAM, 0);
    sock.setNonblocking(client);
    try {
      sock.connect(client, {
        family: 'ipv4',
        ip: '127.0.0.1',
        port,
      });
      const woken: number[] = [];
      const first = loop.writable(client).then(() => woken.push(1));
      const second = loop.writable(client).then(() => woken.push(2));
      waitWithin(Promise.all([first, second]));
      t.deepEqual(woken, [1, 2], 'readiness woke every waiter, in arrival order');
    } finally {
      closeAll(client, server);
    }
  });
  it('removeRead rejects every concurrent waiter', (t) => {
    const { fd: server } = listenOnEphemeralPort();
    const readsBefore = loop._activeHandleCounts().reads;
    try {
      const outcomes: unknown[] = [];
      for (let i = 0; i < 3; i++) {
        loop.readable(server).then(
          () => outcomes.push('resolved'),
          (error: unknown) => outcomes.push(error),
        );
      }
      loop.removeRead(server);
      wait(Promise.resolve());
      t.equal(outcomes.length, 3, 'every waiter settled');
      t.ok(
        outcomes.every((outcome) => outcome instanceof loop.ReadinessWithdrawnError),
        'each with ReadinessWithdrawnError',
      );
      t.notEqual(outcomes[0], outcomes[1], 'each waiter gets its own error');
      t.equal(loop._activeHandleCounts().reads, readsBefore, 'no read watch is left');
    } finally {
      sock.close(server);
    }
  });
  it('readableOrAbort withdraw, cancel and abort touch only their own waiter', async (t) => {
    const { server, client, peer } = connectedPair();
    const readsBefore = loop._activeHandleCounts().reads;
    try {
      let shared: unknown = 'pending';
      loop.readable(peer).then(
        (available) => {
          shared = available;
        },
        (error: unknown) => {
          shared = error;
        },
      );
      const withdrawn = loop.readableOrAbort(peer);
      const cancelled = loop.readableOrAbort(peer);
      const controller = new AbortController();
      const aborted = loop.readableOrAbort(peer, controller.signal);
      withdrawn.withdraw();
      cancelled.cancel();
      controller.abort(new Error('stop'));
      await t.rejects(
        () => withdrawn,
        (error) => error instanceof loop.ReadinessWithdrawnError,
        'withdraw() rejects its own wait with ReadinessWithdrawnError',
      );
      await t.rejects(
        () => aborted,
        (error) => (error as Error).message === 'stop',
        'abort rejects its own wait with the signal reason',
      );
      let cancelledSettled = false;
      cancelled.then(
        () => (cancelledSettled = true),
        () => (cancelledSettled = true),
      );
      t.equal(shared, 'pending', 'the other waiter keeps its watch');
      t.equal(loop._activeHandleCounts().reads, readsBefore + 1, 'and its registration');
      sock.send(client, encodeUtf8('x'), 0);
      await loop.readable(peer);
      await Promise.resolve();
      t.equal(typeof shared, 'number', 'readiness still reaches the remaining waiter');
      t.equal(cancelledSettled, false, 'cancel() left its own wait unsettled');
      const sole = loop.readableOrAbort(peer);
      sole.cancel();
      t.equal(
        loop._activeHandleCounts().reads,
        readsBefore,
        'removing the last waiter unregisters',
      );
      requireRecv(sock.recv(peer, 64, 0));
    } finally {
      closeAll(peer, client, server);
    }
  });
  it('withdrawWatches withdraws reads and writes, and is a no-op when none are pending', async (t) => {
    const { server, client, peer } = connectedPair();
    const before = loop._activeHandleCounts();
    try {
      loop.withdrawWatches(peer);
      t.deepEqual(
        [loop._activeHandleCounts().reads, loop._activeHandleCounts().writes],
        [before.reads, before.writes],
        'nothing pending: nothing changes',
      );
      const read = loop.readable(peer);
      const fill = new Uint8Array(1 << 16);
      // Fill the send buffer so the write watch stays pending.
      while (sock.send(peer, fill, 0) > 0);
      const write = loop.writable(peer);
      loop.withdrawWatches(peer);
      await t.rejects(
        () => read,
        (error) => error instanceof loop.ReadinessWithdrawnError,
        'the read waiter is withdrawn',
      );
      await t.rejects(
        () => write,
        (error) => error instanceof loop.ReadinessWithdrawnError,
        'the write waiter is withdrawn',
      );
      const after = loop._activeHandleCounts();
      t.deepEqual([after.reads, after.writes], [before.reads, before.writes], 'nothing is left');
    } finally {
      closeAll(peer, client, server);
    }
  });
  it('removeWrite is idempotent for pending and absent watches', async (t) => {
    const { fd: server, port } = listenOnEphemeralPort();
    const client = sock.socket(sock.AF_INET, sock.SOCK_STREAM, 0);
    sock.setNonblocking(client);
    try {
      sock.connect(client, {
        family: 'ipv4',
        ip: '127.0.0.1',
        port,
      });
      const pending = loop.writable(client);
      loop.removeWrite(client);
      loop.removeWrite(client);
      await t.rejects(
        () => pending,
        (error) => error instanceof loop.ReadinessWithdrawnError,
        'the withdrawn writable() waiter rejects instead of hanging',
      );
    } finally {
      closeAll(client, server);
    }
  });
});
describe('Backend-specific loop hooks', () => {
  it('registerWakeSource is omitted from reactor-pooled workload loops', async (t) => {
    const { server, client, peer } = connectedPair();
    const baselineAlive = loop.alive();
    let wakes = 0;
    try {
      loop.registerWakeSource(peer, () => {
        wakes++;
      });
      t.equal(
        loop.alive(),
        baselineAlive,
        'wake source does not change the workload loop liveness state',
      );
      sock.send(client, encodeUtf8('wake'), 0);
      const dispatched = loop.tick(0);
      t.equal(dispatched, 0, 'workload does not create a private readiness backend');
      t.equal(wakes, 0, 'workload leaves wake dispatch to the process reactor');
      await loop.readable(peer);
      t.equal(
        decodeUtf8(requireRecv(sock.recv(peer, 64, 0))),
        'wake',
        'wake bytes remain consumable',
      );
    } finally {
      loop.unregisterWakeSource(peer);
      closeAll(peer, client, server);
    }
  });
  it('vnode reports file writes on macOS and throws explicitly elsewhere', async (t) => {
    const path = `/tmp/fino-loop-vnode-${Math.floor(Math.random() * 1e6)}.txt`;
    const fd = fileBindings.lib.symbols.open(
      fileBindings.cstr(path),
      fileBindings.O_CREAT | fileBindings.O_RDWR | fileBindings.O_TRUNC,
      384,
    );
    if (fd < 0) throw new Error('open vnode fixture failed');
    try {
      if (!fileBindings.isDarwin) {
        t.throws(
          () => loop.vnode(fd, NOTE_WRITE, () => {}),
          /not supported/,
          'vnode throws when unsupported',
        );
        return;
      }
      let fflags = 0;
      let resolveVnode!: () => void;
      const vnodeReady = new Promise<void>((resolve) => {
        resolveVnode = resolve;
      });
      // Await the install: the watch is armed by the realm that owns the
      // process backend, so writing before it resolves races the arming and
      // drops the event.
      await loop.vnode(fd, NOTE_WRITE | NOTE_EXTEND, (event) => {
        fflags |= event.fflags;
        resolveVnode();
      });
      const bytes = encodeUtf8('vnode');
      const written = fileBindings.lib.symbols.write(fd, bytes, bytes.byteLength);
      t.equal(Number(written), bytes.byteLength, 'fixture write succeeded');
      const timeout = loop.timeout(1e3);
      await Promise.race([
        vnodeReady,
        timeout.then(() => {
          throw new Error('vnode event timed out');
        }),
      ]);
      timeout.cancel();
      loop.removeVnode(fd);
      t.ok((fflags & (NOTE_WRITE | NOTE_EXTEND)) !== 0, 'vnode callback saw write or extend flag');
    } finally {
      loop.removeVnode(fd);
      fileBindings.lib.symbols.close(fd);
      fileBindings.lib.symbols.unlink(fileBindings.cstr(path));
    }
  });
  it('submit() has explicit platform behavior', async (t) => {
    if (backend.EVFILT_COMPLETION === undefined) {
      t.throws(
        () => loop.submit(() => {}),
        /not supported|unavailable/,
        'submit throws when completion backend is unavailable',
      );
      return;
    }
    t.ok(
      typeof loop.submit === 'function',
      'submit is exposed when completion backend is available',
    );
  });
});
describe('spin / run', () => {
  it('loop.spin() drives promise to completion synchronously', (t) => {
    let resolved = false;
    const p = new Promise<void>((resolve) => {
      loop.timeout(50).then(() => {
        resolved = true;
        resolve();
      });
    });
    loop.spin(p);
    t.ok(resolved, 'promise was resolved synchronously by spin()');
  });
  it('loop.run() spins until fn promise resolves', (t) => {
    let resolved = false;
    loop.run(() => {
      return loop.timeout(30).then(() => {
        resolved = true;
      });
    });
    t.ok(resolved, 'run() drove timeout to completion');
  });
});
describe('AbortSignal', () => {
  it('loop.spin() with AbortSignal — pre-aborted', (t) => {
    const sig = AbortSignal.abort(new Error('pre-aborted'));
    const p = new Promise(() => {});
    let threw = false;
    try {
      loop.spin(p, { signal: sig });
    } catch (e: unknown) {
      threw = true;
      t.equal(e instanceof Error ? e.message : String(e), 'pre-aborted', 'threw pre-abort reason');
    }
    t.ok(threw, 'spin() threw for pre-aborted signal');
  });
  it('loop.spin() with AbortSignal — fires during spin', (t) => {
    const ac = new AbortController();
    loop.timeout(30).then(() => ac.abort(new Error('aborted!')));
    const p = new Promise(() => {});
    let threw = false;
    try {
      loop.spin(p, { signal: ac.signal });
    } catch (e: unknown) {
      threw = true;
      t.equal(e instanceof Error ? e.message : String(e), 'aborted!', 'threw the abort reason');
    }
    t.ok(threw, 'spin() threw when signal aborted mid-spin');
  });
  it('loop.run() with AbortSignal', (t) => {
    const ac = new AbortController();
    let threw = false;
    try {
      loop.run(
        () => {
          const p = new Promise(() => {});
          loop.timeout(30).then(() => ac.abort(new Error('run aborted')));
          return p;
        },
        { signal: ac.signal },
      );
    } catch (e: unknown) {
      threw = true;
      t.equal(e instanceof Error ? e.message : String(e), 'run aborted', 'threw abort reason');
    }
    t.ok(threw, 'run() threw when signal aborted');
  });
});
describe('Registration rollback', () => {
  it('rolls back handle maps when backend registration throws synchronously', async (t) => {
    const throwingBackend = {
      kind: 'kqueue' as const,
      addRead() {
        throw new Error('addRead boom');
      },
      addWrite() {
        throw new Error('addWrite boom');
      },
      removeRead() {},
      removeWrite() {},
      addTimer() {
        throw new Error('addTimer boom');
      },
      removeTimer() {},
      addProc() {
        throw new Error('addProc boom');
      },
      addVnode() {
        throw new Error('addVnode boom');
      },
      poll: () => [],
      wait: () => [],
      destroy() {},
    };
    const before = loop._activeHandleCounts();
    loop._setTestBackend(throwingBackend);
    try {
      await t.rejects(() => loop.timeout(10), /addTimer boom/, 'timeout rejects on backend throw');
      t.equal(
        loop._activeHandleCounts().timers,
        before.timers,
        'timeout rolled back _timers entry on throw',
      );

      if (fileBindings.isDarwin) {
        await t.rejects(() => loop.proc(pid), /addProc boom/, 'proc rejects on backend throw');
        t.equal(
          loop._activeHandleCounts().procs,
          before.procs,
          'proc rolled back _procs entry on throw',
        );

        t.throws(
          () => loop.vnode(999, NOTE_WRITE, () => {}),
          /addVnode boom/,
          'vnode throws on backend throw',
        );
        t.equal(
          loop._activeHandleCounts().vnodes,
          before.vnodes,
          'vnode rolled back _vnodes entry on throw',
        );
      } else {
        await t.rejects(
          () =>
            loop.submit(() => {
              throw new Error('submitter boom');
            }),
          /submitter boom/,
          'submit rejects on submitter throw',
        );
        t.equal(
          loop._activeHandleCounts().completions,
          before.completions,
          'submit rolled back _completions entry on throw',
        );
      }
    } finally {
      loop._setTestBackend(null);
    }
  });
});
