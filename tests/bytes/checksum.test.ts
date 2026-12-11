/**
 * fino:bytes/checksum: CRC-32 and CRC-32C against published check values and
 * a bitwise oracle, chaining, and FNV-1a against the bigint definition.
 */
import { describe, it } from 'fino:test/test';
import {
  crc32,
  crc32c,
  FNV1A32_OFFSET,
  FNV1A64_OFFSET,
  Fnv1a64,
  fnv1a32,
  fnv1a32Text,
  fnv1a64,
  fnv1a64Text,
} from 'fino:bytes/checksum';

const encoder = new TextEncoder();
const CHECK = encoder.encode('123456789');

function bitwiseCrc(bytes: Uint8Array, polynomial: number): number {
  let crc = 0xffffffff;
  for (const byte of bytes) {
    crc ^= byte;
    for (let k = 0; k < 8; k++) crc = crc & 1 ? (crc >>> 1) ^ polynomial : crc >>> 1;
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function slowFnv64(bytes: Uint8Array): bigint {
  let hash = 0xcbf29ce484222325n;
  for (const byte of bytes) hash = BigInt.asUintN(64, (hash ^ BigInt(byte)) * 0x100000001b3n);
  return hash;
}

const sample = Uint8Array.from({ length: 4096 }, (_, k) => (k * 2654435761) >>> 24);

describe('fino:bytes/checksum CRC', () => {
  it('matches the catalogued check values', (t) => {
    t.equal(crc32(CHECK), 0xcbf43926);
    t.equal(crc32c(CHECK), 0xe3069283);
    t.equal(crc32(new Uint8Array()), 0);
    t.equal(crc32c(new Uint8Array()), 0);
    t.equal(crc32('123456789'), 0xcbf43926, 'strings hash as UTF-8');
    t.equal(crc32c(new Uint8Array(32)), 0x8a9136aa, 'RFC 3720 B.4 zeros');
    t.equal(crc32c(new Uint8Array(32).fill(0xff)), 0x62a8ab43, 'RFC 3720 B.4 ones');
  });

  it('agrees with a bitwise oracle across every tail length', (t) => {
    const wrong: number[] = [];
    for (let length = 0; length <= 64; length++) {
      const bytes = sample.subarray(3, 3 + length);
      if (crc32(bytes) !== bitwiseCrc(bytes, 0xedb88320)) wrong.push(length);
      if (crc32c(bytes) !== bitwiseCrc(bytes, 0x82f63b78)) wrong.push(-length);
    }
    t.deepEqual(wrong, []);
    t.equal(crc32(sample), bitwiseCrc(sample, 0xedb88320));
  });

  it('chains through the previous value', (t) => {
    for (const split of [0, 1, 7, 8, 9, 1000, sample.length]) {
      t.equal(crc32(sample.subarray(split), crc32(sample.subarray(0, split))), crc32(sample));
      t.equal(crc32c(sample.subarray(split), crc32c(sample.subarray(0, split))), crc32c(sample));
    }
  });

  it('rejects previous values outside the unsigned 32-bit range', (t) => {
    t.throws(() => crc32(CHECK, -1), RangeError);
    t.throws(() => crc32c(CHECK, 2 ** 32), RangeError);
    t.throws(() => crc32(CHECK, 1.5), RangeError);
  });
});

describe('fino:bytes/checksum FNV-1a', () => {
  it('matches the published vectors', (t) => {
    t.equal(fnv1a32(new Uint8Array()), FNV1A32_OFFSET);
    t.equal(fnv1a32('a'), 0xe40c292c);
    t.equal(fnv1a32('foobar'), 0xbf9cf968);
    t.equal(fnv1a64(new Uint8Array()), FNV1A64_OFFSET);
    t.equal(fnv1a64('a'), 0xaf63dc4c8601ec8cn);
    t.equal(fnv1a64('foobar'), 0x85944171f73967e8n);
  });

  it('folds exactly as the bigint definition does, across carries', (t) => {
    const wrong: number[] = [];
    for (let length = 0; length <= 4096; length += 97) {
      const prefix = sample.subarray(0, length);
      if (fnv1a64(prefix) !== slowFnv64(prefix)) wrong.push(length);
    }
    t.deepEqual(wrong, []);
    const split = new Fnv1a64().update(sample.subarray(0, 1000)).update(sample.subarray(1000));
    t.equal(split.value, slowFnv64(sample), 'folding in pieces equals folding at once');
    t.equal(fnv1a64(sample.subarray(1000), fnv1a64(sample.subarray(0, 1000))), slowFnv64(sample));
    t.equal(fnv1a32(sample.subarray(9), fnv1a32(sample.subarray(0, 9))), fnv1a32(sample));
  });

  it('frames text so adjacent strings cannot run together', (t) => {
    t.equal(new Fnv1a64().updateText('ab').value, slowFnv64(Uint8Array.of(0x61, 0x62, 0xff)));
    t.notEqual(
      new Fnv1a64().updateText('ab').updateText('c').value,
      new Fnv1a64().updateText('a').updateText('bc').value,
    );
  });

  it('folds UTF-16 code units for the text variants', (t) => {
    t.equal(fnv1a32Text('foobar'), fnv1a32('foobar'), 'ASCII agrees with the byte form');
    t.equal(fnv1a64Text('foobar'), fnv1a64('foobar'));
    t.notEqual(fnv1a32Text('é'), fnv1a32('é'), 'non-ASCII differs from UTF-8');
    t.equal(fnv1a32Text('é'), Math.imul(FNV1A32_OFFSET ^ 0xe9, 0x01000193) >>> 0);
    t.equal(fnv1a64Text('€'), BigInt.asUintN(64, (FNV1A64_OFFSET ^ 0x20acn) * 0x100000001b3n));

    const oracleFnv64Text = (text: string, seed = FNV1A64_OFFSET): bigint => {
      let hash = BigInt.asUintN(64, seed);
      for (let i = 0; i < text.length; i++) {
        hash = BigInt.asUintN(64, (hash ^ BigInt(text.charCodeAt(i))) * 0x100000001b3n);
      }
      return hash;
    };
    const samples = [
      '',
      'hello world',
      'café € 😀 \uffff \u0000',
      'a'.repeat(500) + '🚀'.repeat(50),
    ];
    for (const text of samples) {
      t.equal(fnv1a64Text(text), oracleFnv64Text(text), `fnv1a64Text default seed: ${text.length}`);
      t.equal(
        fnv1a64Text(text, 0xffffffffffffffffn),
        oracleFnv64Text(text, 0xffffffffffffffffn),
        `fnv1a64Text high seed: ${text.length}`,
      );
      t.equal(
        fnv1a64Text(text, -1n),
        oracleFnv64Text(text, -1n),
        `fnv1a64Text negative seed: ${text.length}`,
      );
    }
  });
});
