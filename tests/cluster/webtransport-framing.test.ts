import { describe, it } from 'fino:test/test';
import {
  ClusterStreamFrameReader,
  canonicalPortPair,
  decodeClusterStreamMetadata,
  decodeClusterStreamFrame,
  encodeClusterStreamMetadata,
  encodeClusterStreamFrame,
  type ClusterStreamMetadata,
} from 'internal:cluster/webtransport-framing';
describe('cluster WebTransport stream framing', () => {
  it('round-trips length-prefixed protobuf metadata frames', (t) => {
    const meta: ClusterStreamMetadata = {
      v: 1,
      kind: 'port',
      pair: 'a/1|b/2',
      a: 'a/1',
      b: 'b/2',
    };
    const encoded = encodeClusterStreamFrame(encodeClusterStreamMetadata(meta));
    const decoded = decodeClusterStreamFrame(encoded);
    t.equal(decoded.bytesRead, encoded.byteLength, 'frame length includes prefix and payload');
    t.deepEqual(decodeClusterStreamMetadata(decoded.value), meta, 'protobuf metadata round-trips');
  });
  it('rejects truncated frames', (t) => {
    const encoded = encodeClusterStreamFrame(
      encodeClusterStreamMetadata({ v: 1, kind: 'control' }),
    );
    t.throws(
      () => decodeClusterStreamFrame(encoded.subarray(0, encoded.byteLength - 1)),
      /truncated/i,
      'short payload is rejected',
    );
  });
  it('rejects malformed protobuf metadata', (t) => {
    const malformed = new Uint8Array([255]);
    t.throws(
      () => decodeClusterStreamMetadata(malformed),
      /protobuf|truncated/i,
      'invalid protobuf is rejected',
    );
  });
  it('builds canonical port pair keys independent of direction', (t) => {
    t.equal(canonicalPortPair('node-b/p2', 'node-a/p1'), 'node-a/p1|node-b/p2');
    t.equal(canonicalPortPair('node-a/p1', 'node-b/p2'), 'node-a/p1|node-b/p2');
  });
  it('streams zero-copy single-chunk, multi-frame, and split-header chunks accurately', (t) => {
    const reader = new ClusterStreamFrameReader();
    const f1 = encodeClusterStreamFrame(new Uint8Array([1, 2, 3]));
    const f2 = encodeClusterStreamFrame(new Uint8Array([]));
    const f3 = encodeClusterStreamFrame(new Uint8Array([9, 8, 7, 6, 5]));
    const combined = new Uint8Array(f1.byteLength + f2.byteLength + f3.byteLength);
    combined.set(f1, 0);
    combined.set(f2, f1.byteLength);
    combined.set(f3, f1.byteLength + f2.byteLength);

    // Zero-copy multi-frame chunk.
    const fast = reader.push(combined);
    t.equal(fast.length, 3);
    t.deepEqual([...fast[0]!], [1, 2, 3]);
    t.deepEqual([...fast[1]!], []);
    t.deepEqual([...fast[2]!], [9, 8, 7, 6, 5]);
    reader.assertComplete();

    // Header and payload split across arbitrary 1-2 byte chunks.
    const pieces = [
      combined.subarray(0, 2),
      combined.subarray(2, 5),
      new Uint8Array(0),
      combined.subarray(5, 10),
      combined.subarray(10),
    ];
    const collected: number[][] = [];
    for (const chunk of pieces) {
      for (const frame of reader.push(chunk)) collected.push([...frame]);
    }
    t.deepEqual(collected, [[1, 2, 3], [], [9, 8, 7, 6, 5]]);
    reader.assertComplete();

    // Trailing partial frame triggers assertComplete error.
    reader.push(f1.subarray(0, 3));
    t.throws(() => reader.assertComplete(), /truncated/i);
  });
});
