/** Focused tests for `bytesIterable` in `internal:stream`. */
import { describe, it } from 'fino:test/test';
import { bytesIterable } from 'internal:stream';

describe('internal:stream bytesIterable', () => {
  it('yields a single chunk and supports re-iteration', async (t) => {
    const payload = new Uint8Array([1, 2, 3, 4]);
    const iterable = bytesIterable(payload);

    const firstPass: Uint8Array[] = [];
    for await (const chunk of iterable) firstPass.push(chunk);
    t.equal(firstPass.length, 1);
    t.equal(firstPass[0], payload);

    const secondPass: Uint8Array[] = [];
    for await (const chunk of iterable) secondPass.push(chunk);
    t.equal(secondPass.length, 1);
    t.deepEqual([...secondPass[0]!], [1, 2, 3, 4]);
  });

  it('yields an empty Uint8Array once before completing', async (t) => {
    const empty = new Uint8Array(0);
    const chunks: Uint8Array[] = [];
    for await (const chunk of bytesIterable(empty)) chunks.push(chunk);
    t.equal(chunks.length, 1);
    t.equal(chunks[0]!.byteLength, 0);
  });

  it('uses null-prototype iterator results immune to Object.prototype.then tampering', async (t) => {
    const original = Object.getOwnPropertyDescriptor(Object.prototype, 'then');
    let invoked = false;
    Object.defineProperty(Object.prototype, 'then', {
      configurable: true,
      get() {
        invoked = true;
        return undefined;
      },
    });
    try {
      const iter = bytesIterable(new Uint8Array([42]))[Symbol.asyncIterator]();
      const r1 = await iter.next();
      const r2 = await iter.next();
      t.equal(invoked, false, 'Object.prototype.then must not be consulted');
      t.equal(Object.getPrototypeOf(r1), null);
      t.equal(r1.done, false);
      t.deepEqual([...r1.value], [42]);
      t.equal(r2.done, true);
    } finally {
      if (original) Object.defineProperty(Object.prototype, 'then', original);
      else delete (Object.prototype as Record<string, unknown>).then;
    }
  });
});
