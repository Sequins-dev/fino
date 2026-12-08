/**
 * QUIC byte helpers on fino:bytes: packet varints, connection-id keys, and
 * DATAGRAM text payload decoding.
 */
import { describe, it } from 'fino:test/test';
import {
  cidKey,
  decodeBase64Datagram,
  decodeHexDatagram,
  quicVarintLength,
  readPacketVarint,
} from 'internal:net/quic/core';

describe('QUIC packet byte helpers', () => {
  it('reads every varint length and returns null when truncated', (t) => {
    const packet = new Uint8Array([0x25, 0x7b, 0xbd, 0x9d, 0x7f, 0x3e, 0x7d]);
    t.deepEqual(readPacketVarint(packet, 0), { value: 37, offset: 1 });
    t.deepEqual(readPacketVarint(packet, 1), { value: 15293, offset: 3 });
    t.deepEqual(readPacketVarint(packet, 3), { value: 494878333, offset: 7 });
    t.equal(readPacketVarint(packet, 7), null, 'offset at the end');
    t.equal(readPacketVarint(packet.subarray(3, 5), 0), null, 'four-byte form cut short');
    const eight = new Uint8Array([0xc0, 0, 0, 0, 0, 0, 0x01, 0x00]);
    t.deepEqual(readPacketVarint(eight, 0), { value: 256, offset: 8 }, 'eight-byte form');
    const huge = new Uint8Array([0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff]);
    t.equal(readPacketVarint(huge, 0), null, 'unsafe eight-byte values are rejected');
  });

  it('sizes varints at each boundary', (t) => {
    t.deepEqual(
      [0, 63, 64, 16383, 16384, 2 ** 30 - 1, 2 ** 30].map(quicVarintLength),
      [1, 1, 2, 2, 4, 4, 8],
    );
    t.throws(() => quicVarintLength(2n ** 62n), RangeError);
  });

  it('keys connection ids by lowercase hex', (t) => {
    t.equal(cidKey(new Uint8Array([0x00, 0xab, 0xff])), '00abff');
    t.equal(cidKey('already-a-key'), 'already-a-key');
  });

  it('decodes hex and base64 DATAGRAM payloads with stable errors', (t) => {
    t.deepEqual(decodeHexDatagram(' 00Ff '), new Uint8Array([0, 255]));
    t.throws(() => decodeHexDatagram('abc'), /even length/);
    t.throws(() => decodeHexDatagram('zz'), /invalid characters/);
    t.deepEqual(decodeBase64Datagram('AP8='), new Uint8Array([0, 255]));
    t.throws(
      () => decodeBase64Datagram('A'),
      (e) => e instanceof TypeError,
    );
  });
});
