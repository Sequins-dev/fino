/**
 * internal:wasm/arena hands out aligned, zero-filled ranges of a shared Wasm
 * memory, reuses and merges freed ranges, grows the memory without
 * invalidating earlier views, and refuses what it cannot do.
 */
import { describe, it } from 'fino:test/test';
import { WasmArena } from 'internal:wasm/arena';

describe('internal:wasm/arena', () => {
  it('aligns, zero fills, and accounts for allocations', (t) => {
    const arena = new WasmArena({ initialPages: 1, maximumPages: 4, reserved: 100 });
    t.ok(arena.memory.buffer instanceof SharedArrayBuffer);
    const a = arena.allocate(10);
    t.equal(a, 112, 'after the reserved bytes, rounded up to 16');
    const b = arena.allocate(1, 64);
    t.equal(b % 64, 0);
    t.equal(arena.used, 32);
    arena.view(a, 10).fill(7);
    arena.free(a);
    const c = arena.allocate(10);
    t.equal(c, a, 'the freed range is reused');
    t.deepEqual(Array.from(arena.view(c, 10)), new Array(10).fill(0), 'and zero filled');
    const empty = arena.allocate(0);
    t.notEqual(empty, c, 'a zero-byte allocation is still distinct');
  });

  it('merges neighbouring free ranges', (t) => {
    const arena = new WasmArena({ initialPages: 1, maximumPages: 1 });
    const third = 65536 / 4;
    const a = arena.allocate(third);
    const b = arena.allocate(third);
    const c = arena.allocate(third);
    t.throws(() => arena.allocate(2 * third), /maximum of 1 pages/);
    arena.free(b);
    arena.free(a);
    t.equal(arena.allocate(2 * third), a, 'a and b merged into one range');
    arena.free(c);
    t.throws(() => arena.free(c), /no allocation starts at/);
  });

  it('grows the memory and keeps earlier views valid', (t) => {
    const arena = new WasmArena({ initialPages: 1, maximumPages: 8 });
    const a = arena.allocate(1000);
    const view = arena.view(a, 1000);
    view[0] = 42;
    const big = arena.allocate(3 * 65536);
    t.ok(arena.capacity >= 4 * 65536, `grew to ${arena.capacity}`);
    t.equal(view[0], 42);
    view[1] = 43;
    t.equal(arena.view(a, 2)[1], 43, 'the old view writes the same memory');
    t.ok(big >= a + 1000, 'past the first allocation');
  });

  it('refuses bad requests', (t) => {
    t.throws(() => new WasmArena({ initialPages: 0 }), /initialPages/);
    t.throws(() => new WasmArena({ initialPages: 1, reserved: 65536 }), /do not fit/);
    const arena = new WasmArena({ initialPages: 1, maximumPages: 2 });
    t.throws(() => arena.allocate(-1), /invalid allocation size/);
    t.throws(() => arena.allocate(8, 24), /power of two/);
    t.throws(() => arena.allocate(4 * 65536), /cannot fit|maximum/);
  });
});
