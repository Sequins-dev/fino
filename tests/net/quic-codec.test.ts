/**
 * QUIC byte helpers on fino:bytes: packet varints, connection-id keys, and
 * DATAGRAM text payload decoding.
 */
import { describe, it } from 'fino:test/test';
import {
  cidKey,
  decodeBase64Datagram,
  decodeHexDatagram,
  maxDatagramPayload,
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
    const maxSafe = new Uint8Array([0xc0, 0x1f, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff]);
    t.deepEqual(readPacketVarint(maxSafe, 0), { value: Number.MAX_SAFE_INTEGER, offset: 8 });
    const pastSafe = new Uint8Array([0xc0, 0x20, 0, 0, 0, 0, 0, 0]);
    t.equal(readPacketVarint(pastSafe, 0), null, '2^53 is rejected');
    t.equal(readPacketVarint(packet, -1), null, 'negative offset');
  });

  it('sizes varints at each boundary', (t) => {
    t.deepEqual(
      [0, 63, 64, 16383, 16384, 2 ** 30 - 1, 2 ** 30].map(quicVarintLength),
      [1, 1, 2, 2, 4, 4, 8],
    );
    t.equal(quicVarintLength(Number(2n ** 62n - 1n)), 8, 'rounded peer values do not throw');
  });

  it('sizes DATAGRAM payloads for peer limits up to the varint ceiling', (t) => {
    t.equal(maxDatagramPayload(0), 0);
    t.equal(maxDatagramPayload(1), 0);
    t.equal(maxDatagramPayload(2), 0);
    t.equal(maxDatagramPayload(65), 63, 'one-byte length prefix');
    t.equal(maxDatagramPayload(66), 63, 'prefix grows to two bytes');
    t.equal(maxDatagramPayload(1200), 1197);
    // A legal max_datagram_frame_size of 2^62 - 1 rounds up to 2^62 as a number.
    for (const raw of [2n ** 62n - 1n, 2n ** 62n - 300n, 2n ** 62n - 512n]) {
      const limit = maxDatagramPayload(Number(raw));
      t.ok(Number.isFinite(limit) && limit > 2 ** 61, `peer limit ${raw} yields a payload size`);
    }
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
