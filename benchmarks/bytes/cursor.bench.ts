/**
 * Benchmarks for fino:bytes/cursor readers, writers, varints, and bit packing.
 *
 * Run with: fino bench benchmarks/bytes/cursor.bench.ts
 */
import { BitReader, BitWriter, ByteReader, ByteWriter } from 'fino:bytes/cursor';
import { bench } from 'fino:bench';

const COUNT = 1024;
const values = Array.from({ length: COUNT }, (_, i) => (i * 2654435761) >>> 12);
const big = values.map((v) => BigInt(v) * 4099n);

function encoded(write: (w: ByteWriter, i: number) => void): Uint8Array {
  const w = new ByteWriter();
  for (let i = 0; i < COUNT; i++) write(w, i);
  return w.bytes().slice();
}

const varints = encoded((w, i) => w.writeVarUint(values[i]!));
const bigVarints = encoded((w, i) => w.writeVarUint(big[i]!));
const zigzags = encoded((w, i) => w.writeZigZag32(values[i]! - 0x40000));
const quic = encoded((w, i) => w.writeQuicVarint(values[i]!));
const fixed = encoded((w, i) => w.writeUint32(values[i]!, true));
const bitWriter = new ByteWriter();
const bits = new BitWriter(bitWriter);
for (const v of values) bits.write(v, 20);
bits.flush();
const packed = bitWriter.bytes().slice();

function drain(bytes: Uint8Array, read: (r: ByteReader) => unknown): void {
  const r = new ByteReader(bytes);
  while (!r.done) read(r);
}

bench('bytes/cursor read x1024', (b) => {
  b.measure('readVarUint', () => drain(varints, (r) => r.readVarUint()));
  b.measure('readVarUint32', () => drain(varints, (r) => r.readVarUint32()));
  b.measure('readBigVarUint', () => drain(bigVarints, (r) => r.readBigVarUint()));
  b.measure('readZigZag32', () => drain(zigzags, (r) => r.readZigZag32()));
  b.measure('readQuicVarint', () => drain(quic, (r) => r.readQuicVarint()));
  b.measure('readUint32 LE', () => drain(fixed, (r) => r.readUint32(true)));
  b.measure('BitReader.read 20-bit', () => {
    const r = new BitReader(new ByteReader(packed));
    for (let i = 0; i < COUNT; i++) r.read(20);
  });
});

bench('bytes/cursor write x1024', (b) => {
  const w = new ByteWriter(16 * COUNT);
  b.measure('writeVarUint', () => {
    w.reset();
    for (let i = 0; i < COUNT; i++) w.writeVarUint(values[i]!);
  });
  b.measure('writeVarUint bigint', () => {
    w.reset();
    for (let i = 0; i < COUNT; i++) w.writeVarUint(big[i]!);
  });
  b.measure('writeZigZag32', () => {
    w.reset();
    for (let i = 0; i < COUNT; i++) w.writeZigZag32(values[i]! - 0x40000);
  });
  b.measure('writeQuicVarint', () => {
    w.reset();
    for (let i = 0; i < COUNT; i++) w.writeQuicVarint(values[i]!);
  });
  b.measure('writeUint32 LE', () => {
    w.reset();
    for (let i = 0; i < COUNT; i++) w.writeUint32(values[i]!, true);
  });
  b.measure('BitWriter.write 20-bit', () => {
    w.reset();
    const out = new BitWriter(w);
    for (let i = 0; i < COUNT; i++) out.write(values[i]!, 20);
    out.flush();
  });
});
