/**
 * The stream-ordered buffer pool: bucketing, reuse, the ordering a reuse on
 * another stream needs, release of large buffers, and the counters tests
 * elsewhere rely on to show that a view allocates nothing.
 */
import { describe, it } from 'fino:test/test';
import { BufferPool, LARGE_THRESHOLD, MIN_BUCKET, bucketFor } from 'internal:tensor/pool';
import { FakeBackend, type FakeBuffer } from './fake-backend.ts';

const id = (buffer: unknown) => (buffer as FakeBuffer).id;

describe('tensor buffer pool', () => {
  it('rounds requests up to power-of-two buckets below the large threshold', (t) => {
    t.deepEqual(
      [0, 1, 256, 257, 1000, 4096, 4097].map(bucketFor),
      [256, 256, 256, 512, 1024, 4096, 8192],
    );
    t.equal(MIN_BUCKET, 256);
    t.equal(bucketFor(LARGE_THRESHOLD), LARGE_THRESHOLD);
    t.equal(bucketFor(LARGE_THRESHOLD + 1), LARGE_THRESHOLD + 1, 'large requests are exact');
  });

  it('reuses a released buffer of the same bucket and counts it', (t) => {
    const backend = new FakeBackend();
    const pool = new BufferPool(backend);
    const s = backend.defaultStream;
    const first = pool.take(300, s);
    t.deepEqual([first.bytes, first.requested], [512, 300]);
    t.ok(Object.isFrozen(first));
    pool.give(first);
    const second = pool.take(400, s);
    t.equal(id(second.buffer), id(first.buffer));
    t.ok(second !== first, 'each take is a new lease');
    const third = pool.take(100, s);
    t.notEqual(id(third.buffer), id(first.buffer), 'another bucket needs its own buffer');
    t.deepEqual(pool.stats(), { held: 768, inUse: 768, live: 2, hits: 1, misses: 2, leaked: 0 });
    pool.give(second);
    pool.give(third);
    t.deepEqual(pool.stats(), { held: 768, inUse: 0, live: 0, hits: 1, misses: 2, leaked: 0 });
    t.deepEqual(
      backend.log,
      ['alloc b1 512 s0', 'alloc b2 256 s0'],
      'reuse on one stream orders nothing',
    );
  });

  it('orders a reuse on another stream after the release it follows', (t) => {
    const backend = new FakeBackend();
    const pool = new BufferPool(backend);
    const a = backend.defaultStream;
    const b = backend.createStream();
    pool.give(pool.take(256, a));
    backend.log.length = 0;
    const moved = pool.take(256, b);
    t.deepEqual(backend.log, ['record e1 s0', 'wait s1 e1']);
    t.equal(moved.stream, b);
    pool.give(moved);
    backend.log.length = 0;
    pool.take(256, b);
    t.deepEqual(backend.log, [], 'the buffer now belongs to the stream it was released on');
  });

  it('prefers a buffer released on the requesting stream', (t) => {
    const backend = new FakeBackend();
    const pool = new BufferPool(backend);
    const a = backend.defaultStream;
    const b = backend.createStream();
    const onA = pool.take(256, a);
    const onB = pool.take(256, b);
    pool.give(onA);
    pool.give(onB);
    backend.log.length = 0;
    t.equal(id(pool.take(256, a).buffer), id(onA.buffer), 'skips the more recent release on b');
    t.deepEqual(backend.log, []);
  });

  it('orders a release on the stream it names', (t) => {
    const backend = new FakeBackend();
    const pool = new BufferPool(backend);
    const a = backend.defaultStream;
    const b = backend.createStream();
    // Taken on a, last read on b: a reuse on b needs no event, one on a does.
    pool.give(pool.take(256, a), b);
    backend.log.length = 0;
    pool.give(pool.take(256, b));
    t.deepEqual(backend.log, []);
    pool.take(256, a);
    t.deepEqual(backend.log, ['record e1 s1', 'wait s0 e1']);
  });

  it('returns large buffers to the device on release', (t) => {
    const backend = new FakeBackend();
    const pool = new BufferPool(backend);
    const s = backend.createStream();
    const big = pool.take(LARGE_THRESHOLD + 3, s);
    t.equal(big.bytes, LARGE_THRESHOLD + 3);
    pool.give(big);
    t.deepEqual(backend.log, [`alloc b1 ${LARGE_THRESHOLD + 3} s1`, 'free b1 s1']);
    t.deepEqual(pool.stats(), { held: 0, inUse: 0, live: 0, hits: 0, misses: 1, leaked: 0 });
  });

  it('trims free buffers on the streams they were released on, keeping those in use', (t) => {
    const backend = new FakeBackend();
    const pool = new BufferPool(backend);
    const a = backend.defaultStream;
    const b = backend.createStream();
    const kept = pool.take(256, a);
    pool.give(pool.take(1024, a), b);
    pool.give(pool.take(512, a));
    backend.log.length = 0;
    pool.trim();
    t.deepEqual(backend.log.sort(), ['free b2 s1', 'free b3 s0']);
    t.deepEqual(pool.stats(), { held: 256, inUse: 256, live: 1, hits: 0, misses: 3, leaked: 0 });
    pool.give(kept);
    backend.log.length = 0;
    t.equal(id(pool.take(256, a).buffer), id(kept.buffer), 'the pool still works after a trim');
    pool.take(1024, a);
    t.deepEqual(backend.log, ['alloc b4 1024 s0']);
  });

  it('refuses a second release and a lease from another pool', (t) => {
    const backend = new FakeBackend();
    const pool = new BufferPool(backend);
    const lease = pool.take(10, backend.defaultStream);
    pool.give(lease);
    t.throws(() => pool.give(lease), /already released, or is not from this pool/);
    const other = new BufferPool(backend).take(10, backend.defaultStream);
    t.throws(() => pool.give(other), /not from this pool/);
    t.equal(pool.stats().live, 0, 'a refused release changes nothing');
  });

  it('counts leaks and refuses invalid sizes', (t) => {
    const backend = new FakeBackend();
    const pool = new BufferPool(backend);
    pool.noteLeak();
    pool.noteLeak();
    t.equal(pool.stats().leaked, 2);
    t.throws(() => pool.take(-1, backend.defaultStream), /invalid buffer size -1/);
    t.throws(() => pool.take(1.5, backend.defaultStream), /invalid buffer size 1.5/);
    t.equal(
      pool.take(0, backend.defaultStream).bytes,
      MIN_BUCKET,
      'an empty tensor still gets a buffer',
    );
  });
});
