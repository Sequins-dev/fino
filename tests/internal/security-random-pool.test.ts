/** Focused tests for `internal:security/random-pool` (`CsprngPool`). */
import { describe, it } from 'fino:test/test';
import {
  CsprngPool,
  fillPooledRandomBytes,
  pooledRandomBytes,
  pooledRandomUint32,
} from 'internal:security/random-pool';
import { randomOverride, setRandomOverride } from 'internal:runtime/random';

describe('internal:security/random-pool CsprngPool', () => {
  it('refills lazily across pool boundaries, zeroes consumed bytes, and bypasses oversized requests', (t) => {
    let refillCount = 0;
    let directCount = 0;
    let lastPoolBuf: ArrayBuffer | null = null;
    let seq = 1;

    const pool = new CsprngPool(32, 16, (buf, len) => {
      const u8 = new Uint8Array(buf, 0, len);
      for (let i = 0; i < len; i++) u8[i] = seq++ & 0xff;
      if (len === 32) {
        refillCount++;
        lastPoolBuf = buf;
      } else {
        directCount++;
      }
    });

    t.equal(pool.available, 0, 'starts empty');

    const a = new Uint8Array(8);
    pool.fill(a);
    t.equal(refillCount, 1, 'triggers first refill');
    t.equal(pool.available, 24);
    t.deepEqual([...a], [1, 2, 3, 4, 5, 6, 7, 8]);
    // Consumed bytes [0..8) must be zeroed immediately in the backing slab.
    t.deepEqual([...new Uint8Array(lastPoolBuf!, 0, 8)], [0, 0, 0, 0, 0, 0, 0, 0]);
    t.notEqual(new Uint8Array(lastPoolBuf!)[8], 0, 'unconsumed bytes remain ready');

    // nextUint32 reads big-endian 4 bytes and zeroes them.
    const u32 = pool.nextUint32();
    t.equal(u32, (9 << 24) | (10 << 16) | (11 << 8) | 12);
    t.equal(pool.available, 20);
    t.deepEqual([...new Uint8Array(lastPoolBuf!, 8, 4)], [0, 0, 0, 0]);

    // Exhaust pool and force a second refill.
    const b = new Uint8Array(16);
    pool.fill(b);
    t.equal(refillCount, 1);
    t.equal(pool.available, 4);

    const c = new Uint8Array(8);
    pool.fill(c);
    t.equal(refillCount, 2, 'refills when remaining bytes < request length');
    t.equal(pool.available, 24);

    // Oversized (> maxPooled=16) request bypasses pool directly without consuming buffered bytes.
    const big = new Uint8Array(24);
    pool.fill(big);
    t.equal(directCount, 1, 'oversized request called fillFn directly');
    t.equal(pool.available, 24, 'pool available count unchanged');

    // Oversized subarray with non-zero byteOffset also works without touching guard bytes.
    const backing = new Uint8Array(30).fill(0xee);
    const slice = backing.subarray(3, 27);
    pool.fill(slice);
    t.equal(directCount, 2);
    t.equal(backing[2], 0xee, 'guard byte before slice untouched');
    t.equal(backing[27], 0xee, 'guard byte after slice untouched');

    pool.clear();
    t.equal(pool.available, 0);
    t.deepEqual([...new Uint8Array(lastPoolBuf!, 0, 32)], new Array(32).fill(0));
  });

  it('bypasses the pool when deterministic randomOverride is installed', (t) => {
    const prev = randomOverride();
    setRandomOverride({
      fillBytes(target) {
        for (let i = 0; i < target.byteLength; i++) target[i] = 0xa0 + i;
      },
      nextUint32() {
        return 0xa0a1a2a3;
      },
      nextFloat() {
        return 0.5;
      },
    });
    try {
      const b = pooledRandomBytes(4);
      t.deepEqual([...b], [0xa0, 0xa1, 0xa2, 0xa3]);
      const out = new Uint8Array(3);
      fillPooledRandomBytes(out);
      t.deepEqual([...out], [0xa0, 0xa1, 0xa2]);
      t.equal(pooledRandomUint32(), 0xa0a1a2a3);
    } finally {
      setRandomOverride(prev);
    }
  });
});
