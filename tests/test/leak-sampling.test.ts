/**
 * The test worker's leak sampling, under the timing of a slow machine.
 */
import { describe, it } from 'fino:test/test';
import * as loop from 'internal:runtime/loop';
import { settledHeldHandles } from 'internal:test-worker';

describe('test worker leak sampling', () => {
  it('counts an interval that fired but has not re-armed yet', async (t) => {
    const baseline = loop._activeHandleCounts();
    const cell = new Int32Array(new SharedArrayBuffer(4));
    // Armed before the interval, so in a turn where both are due this
    // continuation resumes first: the interval has fired and left the handle
    // counts, and its re-arm is still queued behind it.
    const first = loop.timeout(5);
    // After every tick re-arms, the turn stalls past the period, as on a
    // loaded CI machine, so each later turn fires the interval alongside
    // whatever the sampler armed meanwhile.
    const id = setInterval(() => queueMicrotask(() => Atomics.wait(cell, 0, 0, 20)), 5);
    try {
      Atomics.wait(cell, 0, 0, 20);
      await first;
      t.deepEqual(await settledHeldHandles(baseline), ['timers=1'], 'the live interval is held');
    } finally {
      clearInterval(id);
    }
    t.deepEqual(await settledHeldHandles(baseline), [], 'and nothing once it is cleared');
  });
});
