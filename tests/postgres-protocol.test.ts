import { describe, it } from 'fino:test/test';
import {
  MAX_POSTGRES_FRAME_LENGTH,
  decodeValue,
  readFrame,
  readFrameParts,
} from 'internal:database/postgres/codec';
import type { BufferedBytesReader } from 'internal:stream';
import {
  decodeBackendMessage,
  decodeBackendParts,
  decodeByteaText,
  encodeBind,
  encodeCancelRequest,
  encodeParse,
  encodePasswordMessage,
  encodeQuery,
  encodeSaslInitialResponse,
  encodeSaslResponse,
  encodeStartupMessage,
} from 'internal:database/postgres/protocol';
function hex(bytes: Uint8Array): string {
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
}
describe('Postgres protocol messages', () => {
  it('encodes StartupMessage with protocol 3.0 and null-terminated parameters', (t) => {
    t.equal(
      hex(encodeStartupMessage({ user: 'ada', database: 'app' })),
      '0000001f000300007573657200616461006461746162617365006170700000',
    );
  });
  it('encodes CancelRequest with process id and secret key', (t) => {
    t.equal(
      hex(encodeCancelRequest(1234, new Uint8Array([1, 2, 3, 4]))),
      '0000001004d2162e000004d201020304',
    );
  });
  it('encodes frontend query, parse, bind, and password messages', (t) => {
    t.equal(hex(encodeQuery('SELECT 1')), '510000000d53454c454354203100');
    t.equal(hex(encodePasswordMessage('secret')), '700000000b73656372657400');
    t.equal(
      hex(encodeParse('', 'SELECT $1', [23])),
      '50000000150053454c45435420243100000100000017',
    );
    t.equal(hex(encodeBind('', '', ['42'])), '42000000120000000000010000000234320000');
  });
  it('encodes Bind parameter format codes', (t) => {
    t.equal(
      hex(encodeBind('', '', [new Uint8Array([0, 255]), 'a'], [1, 0])),
      '420000001b000000020001000000020000000200ff00000001610000',
    );
  });
  it('decodes bytea text in hex and escape formats', (t) => {
    const bytes = (text: string) => [...decodeByteaText(new TextEncoder().encode(text))];
    t.deepEqual(bytes('\\x'), []);
    t.deepEqual(bytes('\\x00ff5C27'), [0, 255, 0x5c, 0x27]);
    t.deepEqual(bytes("a\\\\b\\000\\377'"), [0x61, 0x5c, 0x62, 0, 255, 0x27]);
    t.throws(() => bytes('\\x0'), /malformed bytea hex/);
    t.throws(() => bytes('\\xzz'), /malformed bytea hex/);
    t.throws(() => bytes('\\9'), /malformed bytea escape/);
  });
  it('encodes SASL initial and response password messages', (t) => {
    t.equal(
      hex(encodeSaslInitialResponse('SCRAM-SHA-256', 'n,,n=*,r=fyko')),
      '7000000023534352414d2d5348412d323536000000000d6e2c2c6e3d2a2c723d66796b6f',
    );
    t.equal(
      hex(encodeSaslResponse('c=biws,r=fyko,p=proof')),
      '7000000019633d626977732c723d66796b6f2c703d70726f6f66',
    );
  });
  it('rejects truncated backend frames instead of reading past them', (t) => {
    // DataRow claiming one 4-byte column but carrying only one byte.
    t.throws(
      () => decodeBackendMessage(new Uint8Array([0x44, 0, 0, 0, 11, 0, 1, 0, 0, 0, 4, 0x31])),
      /postgres protocol: unexpected end of input/,
    );
    t.throws(
      () => decodeBackendMessage(new Uint8Array([0x43, 0, 0, 0, 6, 0x53, 0x45])),
      /postgres protocol: unterminated string/,
    );
  });
  it('decodes row descriptions, data rows, command completion, ready state, and notifications', (t) => {
    const rowDescription = new Uint8Array([
      0x54, 0, 0, 0, 26, 0, 1, 0x6e, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 23, 0, 4, 0xff, 0xff, 0xff, 0xff,
      0, 0,
    ]);
    t.deepEqual(decodeBackendMessage(rowDescription), {
      type: 'RowDescription',
      fields: [
        {
          name: 'n',
          tableOid: 0,
          columnAttribute: 0,
          typeOid: 23,
          typeSize: 4,
          typeModifier: -1,
          format: 0,
        },
      ],
    });
    t.deepEqual(decodeBackendMessage(new Uint8Array([0x44, 0, 0, 0, 12, 0, 1, 0, 0, 0, 1, 0x31])), {
      type: 'DataRow',
      values: [new Uint8Array([0x31])],
    });
    t.deepEqual(
      decodeBackendMessage(
        new Uint8Array([0x43, 0, 0, 0, 13, 0x53, 0x45, 0x4c, 0x45, 0x43, 0x54, 0x20, 0x31, 0]),
      ),
      {
        type: 'CommandComplete',
        tag: 'SELECT 1',
      },
    );
    t.deepEqual(decodeBackendMessage(new Uint8Array([0x5a, 0, 0, 0, 5, 0x49])), {
      type: 'ReadyForQuery',
      status: 'I',
    });
    t.deepEqual(
      decodeBackendMessage(
        new Uint8Array([0x41, 0, 0, 0, 18, 0, 0, 0, 7, 0x63, 0x68, 0, 0x70, 0x61, 0x79, 0]),
      ),
      {
        type: 'NotificationResponse',
        processId: 7,
        channel: 'ch',
        payload: 'pay',
      },
    );
  });
  it('validates readFrame length bounds before allocating buffers', async (t) => {
    const readerFor = (bytes: Uint8Array): BufferedBytesReader => {
      let offset = 0;
      return {
        async readExactly(n: number) {
          if (offset + n > bytes.byteLength) return null;
          const slice = bytes.subarray(offset, offset + n);
          offset += n;
          return slice;
        },
      } as unknown as BufferedBytesReader;
    };

    for (const badHeader of [
      new Uint8Array([0x52, 0x00, 0x00, 0x00, 0x00]), // length 0
      new Uint8Array([0x52, 0x00, 0x00, 0x00, 0x02]), // length 2 (< 4)
      new Uint8Array([0x52, 0xff, 0xff, 0xff, 0xff]), // length -1
      new Uint8Array([0x52, 0x7f, 0xff, 0xff, 0xff]), // length > MAX_POSTGRES_FRAME_LENGTH
    ]) {
      const err = await readFrame(readerFor(badHeader)).catch((e: unknown) => e);
      t.ok(err instanceof Error, 'rejects with Error');
      t.equal(err instanceof RangeError, false, 'does not throw unstructured RangeError');
      t.match((err as Error).message, /invalid protocol frame length/i);
    }

    // Just over the upper bound also rejects cleanly.
    const overBound = new Uint8Array(5);
    overBound[0] = 0x52;
    new DataView(overBound.buffer).setInt32(1, MAX_POSTGRES_FRAME_LENGTH + 1, false);
    await t.rejects(() => readFrame(readerFor(overBound)), /invalid protocol frame length/i);

    // Minimum valid frame length (4 = length field only, 0-byte body) succeeds.
    const minFrame = new Uint8Array([0x4e, 0x00, 0x00, 0x00, 0x04]);
    t.deepEqual(await readFrame(readerFor(minFrame)), minFrame);

    // readFrameParts + decodeBackendParts zero-copy DataRow decoding
    const dataRowFrame = new Uint8Array([
      0x44,
      0,
      0,
      0,
      15, // 'D', length=15
      0,
      2, // 2 columns
      0,
      0,
      0,
      3,
      0x31,
      0x32,
      0x33, // "123"
      0xff,
      0xff,
      0xff,
      0xff, // NULL
    ]);
    dataRowFrame[4] = dataRowFrame.byteLength - 1;
    const parts = await readFrameParts(readerFor(dataRowFrame));
    t.ok(parts !== null);
    const decoded = decodeBackendParts(parts.tag, parts.payload, false);
    t.equal(decoded.type, 'DataRow');
    if (decoded.type === 'DataRow') {
      t.equal(decoded.values.length, 2);
      t.equal(decoded.values[0]!.buffer, parts.payload.buffer, 'zero-copy subarray shares buffer');
      t.equal(decoded.values[1], null);
    }
  });

  it('decodes bytea hex/escape and fast ASCII int2/int4/int8/bool values accurately', (t) => {
    const enc = new TextEncoder();
    t.deepEqual(
      Array.from(decodeByteaText(enc.encode('\\x00deadBEEFff'))),
      [0x00, 0xde, 0xad, 0xbe, 0xef, 0xff],
    );
    t.deepEqual(
      Array.from(decodeByteaText(enc.encode('a\\\\b\\000\\377'))),
      [0x61, 0x5c, 0x62, 0x00, 0xff],
    );
    t.throws(() => decodeByteaText(enc.encode('\\x0')), /malformed bytea hex/i);
    t.throws(() => decodeByteaText(enc.encode('\\xzz')), /malformed bytea hex/i);

    const field = (typeOid: number) => ({
      name: 'v',
      tableOid: 0,
      columnAttribute: 1,
      typeOid,
      typeSize: -1,
      typeModifier: -1,
      format: 0 as const,
    });
    t.equal(decodeValue(field(16), enc.encode('t')), true);
    t.equal(decodeValue(field(16), enc.encode('f')), false);
    t.equal(decodeValue(field(21), enc.encode('-32768')), -32768);
    t.equal(decodeValue(field(23), enc.encode('2147483647')), 2147483647);
    t.equal(decodeValue(field(23), enc.encode('-2147483648')), -2147483648);
    t.equal(decodeValue(field(20), enc.encode('9007199254740991')), 9007199254740991n);
    t.equal(decodeValue(field(20), enc.encode('-9223372036854775808')), -9223372036854775808n);
  });
});
