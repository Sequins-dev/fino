/**
 * Tests for internal:shutdown — registerShutdownHook and runShutdownHooks.
 */
import { describe, it } from 'fino:test/test';
import { registerShutdownHook, runShutdownHooks } from 'internal:shutdown';
describe('runShutdownHooks — no-op on empty', () => {
  it('does not throw when no hooks are registered', async (t) => {
    // Drain any hooks left by previous suites, then confirm a fresh run is clean.
    await runShutdownHooks();
    let threw = false;
    try {
      await runShutdownHooks();
    } catch (_) {
      threw = true;
    }
    t.ok(!threw, 'runShutdownHooks with no hooks does not throw');
  });
});
describe('runShutdownHooks — reverse order', () => {
  it('executes hooks in reverse registration order (B before A)', async (t) => {
    const order: string[] = [];
    registerShutdownHook(() => {
      order.push('A');
    });
    registerShutdownHook(() => {
      order.push('B');
    });
    await runShutdownHooks();
    t.deepEqual(order, ['B', 'A'], 'later-registered hook runs first');
  });
});
describe('runShutdownHooks — error isolation', () => {
  it('a throwing hook does not prevent subsequent hooks from running', async (t) => {
    const ran: string[] = [];
    registerShutdownHook(() => {
      ran.push('first');
    });
    registerShutdownHook(() => {
      throw new Error('hook failure');
    });
    registerShutdownHook(() => {
      ran.push('third');
    });
    // runShutdownHooks runs in reverse, so order is: third, throws, first.
    let caught: unknown;
    try {
      await runShutdownHooks();
    } catch (err) {
      caught = err;
    }
    t.ok(caught instanceof Error, 'error is propagated');
    t.deepEqual(ran, ['third', 'first'], 'non-throwing hooks still ran');
  });
  it('multiple throwing hooks are collected into an aggregate error', async (t) => {
    registerShutdownHook(() => {
      throw new Error('err-A');
    });
    registerShutdownHook(() => {
      throw new Error('err-B');
    });
    let caught: unknown;
    try {
      await runShutdownHooks();
    } catch (err) {
      caught = err;
    }
    t.ok(caught instanceof Error, 'aggregate error thrown');
    const agg = caught as Error & {
      errors?: unknown[];
    };
    t.ok(Array.isArray(agg.errors), 'aggregate.errors is an array');
    t.equal(agg.errors!.length, 2, 'both errors captured');
  });
});
describe('registerShutdownHook — dispose / deregistration', () => {
  it('dispose() prevents the hook from running', async (t) => {
    let called = false;
    const handle = registerShutdownHook(() => {
      called = true;
    });
    handle.dispose();
    await runShutdownHooks();
    t.ok(!called, 'disposed hook was not called');
  });
  it('dispose() is idempotent — calling it twice does not throw', (t) => {
    const handle = registerShutdownHook(() => {});
    handle.dispose();
    let threw = false;
    try {
      handle.dispose();
    } catch (_) {
      threw = true;
    }
    t.ok(!threw, 'second dispose() does not throw');
  });
  it('dispose() only removes the specific registration, not others', async (t) => {
    const ran: string[] = [];
    const handleA = registerShutdownHook(() => {
      ran.push('A');
    });
    registerShutdownHook(() => {
      ran.push('B');
    });
    handleA.dispose();
    await runShutdownHooks();
    t.deepEqual(ran, ['B'], 'only the non-disposed hook ran');
  });
});
describe('runShutdownHooks — async hooks', () => {
  it('awaits async hooks before continuing', async (t) => {
    let resolved = false;
    registerShutdownHook(async () => {
      await new Promise<void>((resolve) => setTimeout(resolve, 5));
      resolved = true;
    });
    await runShutdownHooks();
    t.ok(resolved, 'async hook was awaited to completion');
  });
});
describe('B2 regression: hooks registered during shutdown are also executed', () => {
  it('a hook registered inside another hook still runs', async (t) => {
    const ran: string[] = [];
    registerShutdownHook(() => {
      ran.push('outer');
      // Register a new hook while shutdown is already in progress.
      registerShutdownHook(() => {
        ran.push('inner');
      });
    });
    await runShutdownHooks();
    t.ok(ran.includes('outer'), 'outer hook ran');
    t.ok(ran.includes('inner'), 'inner hook registered during shutdown also ran');
  });
  it('inner hooks run after the outer hook that registered them (LIFO within batch)', async (t) => {
    const order: string[] = [];
    registerShutdownHook(() => {
      order.push('A');
      registerShutdownHook(() => {
        order.push('C');
      });
      registerShutdownHook(() => {
        order.push('B');
      });
    });
    await runShutdownHooks();
    // A runs first (it was the only hook in the original batch).
    // B and C are registered during A's run and execute in reverse order in the next batch.
    t.equal(order[0], 'A', 'outer hook ran first');
    t.ok(order.includes('B') && order.includes('C'), 'both inner hooks ran');
    t.ok(order.indexOf('A') < order.indexOf('B'), 'A before B');
    t.ok(order.indexOf('A') < order.indexOf('C'), 'A before C');
  });
});
describe('runShutdownHooks — bounded hookTimeoutMs via withDeadline', () => {
  it('completes hooks that finish before hookTimeoutMs without calling onTimeout', async (t) => {
    let forced = false;
    let finished = false;
    registerShutdownHook(
      async () => {
        await new Promise<void>((resolve) => setTimeout(resolve, 5));
        finished = true;
      },
      {
        onTimeout() {
          forced = true;
        },
      },
    );
    await runShutdownHooks({ hookTimeoutMs: 500 });
    t.equal(finished, true, 'hook completed');
    t.equal(forced, false, 'onTimeout was not invoked');
  });

  it('rejects hooks that miss hookTimeoutMs and continues draining remaining hooks', async (t) => {
    const ran: string[] = [];
    let releaseStalled!: () => void;
    registerShutdownHook(() => {
      ran.push('after-stalled');
    });
    registerShutdownHook(
      () =>
        new Promise<void>((resolve) => {
          releaseStalled = resolve;
        }),
    );
    await t.rejects(
      () => runShutdownHooks({ hookTimeoutMs: 25 }),
      /did not finish within 25ms$/,
      'timed-out hook reports bounded deadline error',
    );
    releaseStalled();
    t.deepEqual(ran, ['after-stalled'], 'remaining hooks still drained after timeout');
  });

  it('invokes onTimeout once when a hook exceeds hookTimeoutMs and tolerates onTimeout throws', async (t) => {
    let forceCalls = 0;
    let rejectLate!: (err: Error) => void;
    registerShutdownHook(
      () =>
        new Promise<void>((_resolve, reject) => {
          rejectLate = reject;
        }),
      {
        onTimeout() {
          forceCalls++;
          throw new Error('force-stop failed');
        },
      },
    );
    await t.rejects(
      () => runShutdownHooks({ hookTimeoutMs: 25 }),
      /did not finish within 25ms and was forced to stop/,
      'timeout error mentions forced stop even when onTimeout throws',
    );
    t.equal(forceCalls, 1, 'onTimeout called exactly once');
    // Late rejection after deadline must not surface as an unhandled rejection.
    rejectLate(new Error('late failure'));
    await new Promise<void>((resolve) => setTimeout(resolve, 10));
  });

  it('propagates hook failure without invoking onTimeout', async (t) => {
    let forced = false;
    registerShutdownHook(
      async () => {
        throw new Error('hook boom');
      },
      {
        onTimeout() {
          forced = true;
        },
      },
    );
    await t.rejects(() => runShutdownHooks({ hookTimeoutMs: 500 }), /hook boom/);
    t.equal(forced, false, 'onTimeout not called on normal rejection');
  });
});
