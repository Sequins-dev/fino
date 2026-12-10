/**
 * internal:wasm/pool: a range split across the caller and worker Realms runs
 * every index exactly once, gives the same result for any number of workers,
 * and finishes on the caller alone when no worker helps.
 */
import { describe, it } from 'fino:test/test';
import { WasmPool } from 'internal:wasm/pool';
import { WasmModule } from 'internal:wasm/writer';

const PAGES = 16;

function sharedMemory(): WebAssembly.Memory {
  return new WebAssembly.Memory({ initial: 1, maximum: PAGES, shared: true });
}

// count(out, lo, hi, work): out[i] += i * 3 + 1 for i in [lo, hi), after `work`
// idle iterations per index so chunks take long enough for workers to claim some.
function countingModule(): Uint8Array {
  const module = new WasmModule();
  module.importMemory('env', 'memory', { initial: 1, maximum: PAGES, shared: true });
  module.function('count', ['i32', 'i32', 'i32', 'i32'], [], (c) => {
    const i = c.local('i32');
    const k = c.local('i32');
    const at = c.local('i32');
    c.for(i, { local: 1 }, { local: 2 }, 1, () => {
      c.for(k, 0, { local: 3 }, 1, () => {});
      c.get(0).get(i).i32(2).op('i32.shl').op('i32.add').set(at);
      c.get(at)
        .get(at)
        .mem('i32.load')
        .get(i)
        .i32(3)
        .op('i32.mul')
        .op('i32.add')
        .i32(1)
        .op('i32.add')
        .mem('i32.store');
    });
  });
  module.function('other', [], [], () => {});
  return module.encode();
}

describe('internal:wasm/pool', () => {
  for (const workers of [0, 1, 3]) {
    it(`runs every index of a range exactly once with ${workers} workers`, async (t) => {
      const memory = sharedMemory();
      using pool = new WasmPool({ memory, modules: [countingModule()], workers });
      const id = pool.id(0, 'count');
      const out = new Int32Array(memory.buffer, 0, 1001);
      // Several jobs in a row, with turns of the event loop between, so the
      // workers start and join in.
      for (let round = 0; round < 20; round++) {
        pool.run(id, [0, 0, 0, 200], { lo: 1, hi: 2, count: 1001, step: 4 });
        await new Promise((resolve) => setTimeout(resolve, 1));
      }
      t.ok(
        out.every((value, i) => value === 20 * (i * 3 + 1)),
        'each index ran once per job',
      );
      const { chunks, callerChunks } = pool.stats;
      if (workers === 0) t.equal(chunks, 0, 'a pool without workers never splits a job');
      else
        t.ok(
          chunks > 0 && callerChunks <= chunks,
          `the caller ran ${callerChunks} of ${chunks} chunks`,
        );
    });
  }

  it('lets workers take part once they are running', async (t) => {
    const memory = sharedMemory();
    using pool = new WasmPool({ memory, modules: [countingModule()], workers: 2 });
    const id = pool.id(0, 'count');
    // Bounded: workers on a busy machine may take a while to be scheduled.
    for (let round = 0; round < 500; round++) {
      pool.run(id, [64, 0, 0, 20_000], { lo: 1, hi: 2, count: 64 });
      const { chunks, callerChunks } = pool.stats;
      if (callerChunks < chunks) break;
      await new Promise((resolve) => setTimeout(resolve, 2));
    }
    const { chunks, callerChunks } = pool.stats;
    t.ok(callerChunks < chunks, `workers ran ${chunks - callerChunks} of ${chunks} chunks`);
  });

  it('passes each chunk its bounds, aligned to the step, ending at the count', async (t) => {
    const memory = sharedMemory();
    using pool = new WasmPool({ memory, modules: [countingModule()], workers: 2 });
    const id = pool.id(0, 'count');
    const out = new Int32Array(memory.buffer, 0, 10);
    pool.run(id, [0, 0, 0, 0], { lo: 1, hi: 2, count: 10, step: 4 });
    pool.run(id, [0, 0, 0, 0], { lo: 1, hi: 2, count: 0 });
    t.deepEqual(Array.from(out), [1, 4, 7, 10, 13, 16, 19, 22, 25, 28]);
  });

  it('refuses bad requests', (t) => {
    const memory = sharedMemory();
    t.throws(
      () => new WasmPool({ memory, modules: [], workers: -1 }),
      /non-negative whole number of workers/,
    );
    t.throws(
      () => new WasmPool({ memory, modules: [], workers: 1.5 }),
      /non-negative whole number of workers/,
    );
    const pool = new WasmPool({ memory, modules: [countingModule()], workers: 1 });
    t.throws(() => pool.id(0, 'missing'), /module 0 exports no function 'missing'/);
    t.throws(() => pool.id(1, 'count'), /module 1 exports no function 'count'/);
    t.equal(pool.id(0, 'other'), pool.id(0, 'count') + 1, 'ids follow export order');
    t.throws(() => pool.run(99, [], { lo: 0, hi: 1, count: 1 }), /no pool function 99/);
    t.throws(
      () => pool.run(0, new Array(17).fill(0), { lo: 0, hi: 1, count: 1 }),
      /at most 16 arguments/,
    );
    pool.close();
    pool.close();
    t.throws(
      () => pool.run(0, [0, 0, 0, 0], { lo: 1, hi: 2, count: 1 }),
      /the Wasm pool was closed/,
    );
  });
});
