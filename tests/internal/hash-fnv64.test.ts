/**
 * 64-bit FNV-1a: the split-half implementation against the bigint
 * definition, the published vectors, and the framing of text and words.
 */
import { describe, it } from 'fino:test/test';
import { Fnv64 } from 'internal:hash/fnv64';

/** FNV-1a 64 as defined, a bigint per byte: the oracle for {@link Fnv64}. */
function slowFnv(bytes: Uint8Array): bigint {
  let hash = 0xcbf29ce484222325n;
  for (const byte of bytes) {
    hash ^= BigInt(byte);
    hash = BigInt.asUintN(64, hash * 0x100000001b3n);
  }
  return hash;
}

const encoder = new TextEncoder();

describe('FNV-1a 64', () => {
  it('matches the published vectors', (t) => {
    t.equal(new Fnv64().value, 0xcbf29ce484222325n);
    t.equal(new Fnv64().bytes(encoder.encode('a')).value, 0xaf63dc4c8601ec8cn);
    t.equal(new Fnv64().bytes(encoder.encode('foobar')).value, 0x85944171f73967e8n);
  });

  it('folds exactly as the bigint definition does, across carries', (t) => {
    const bytes = Uint8Array.from({ length: 4096 }, (_, k) => (k * 2654435761) >>> 24);
    const wrong: number[] = [];
    for (let length = 0; length <= 4096; length += 97) {
      const prefix = bytes.subarray(0, length);
      if (new Fnv64().bytes(prefix).value !== slowFnv(prefix)) wrong.push(length);
    }
    t.deepEqual(wrong, []);
    const split = new Fnv64().bytes(bytes.subarray(0, 1000)).bytes(bytes.subarray(1000));
    t.equal(split.value, slowFnv(bytes), 'folding in pieces equals folding at once');
  });

  it('frames text so adjacent strings cannot run together', (t) => {
    t.equal(new Fnv64().text('ab').value, slowFnv(Uint8Array.of(0x61, 0x62, 0xff)));
    t.notEqual(new Fnv64().text('ab').text('c').value, new Fnv64().text('a').text('bc').value);
  });

  it('folds a word as its eight little-endian bytes', (t) => {
    t.equal(
      new Fnv64().word(0x0102030405060708n).value,
      slowFnv(Uint8Array.of(8, 7, 6, 5, 4, 3, 2, 1)),
    );
    t.equal(new Fnv64().word(-1n).value, slowFnv(new Uint8Array(8).fill(0xff)));
  });
});
