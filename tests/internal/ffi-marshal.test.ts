/** internal:ffi/marshal — C strings, struct/pointer helpers, and nghttp nv arrays. */
import { describe, it } from 'fino:test/test';
import { Pointer } from 'fino:ffi';
import {
  NV_ENTRY_SIZE,
  NV_FLAGS,
  NV_NAME,
  NV_NAMELEN,
  NV_VALUE,
  NV_VALUELEN,
  NvArena,
  buildCStringArray,
  buildNvArray,
  copyFromPtr,
  cstr,
  ptrAddress,
  ptrField,
  readCStr,
  readI64,
  readU32,
  readU64,
  writeAddress,
  writeBufferPtr,
  writeI64,
  writePtr,
  writePtrIfPresent,
  writeU32,
  writeU64,
  writeU8,
} from 'internal:ffi/marshal';
import {
  O_CLOEXEC as CONST_O_CLOEXEC,
  O_CREAT as CONST_O_CREAT,
  O_RDONLY as CONST_O_RDONLY,
  O_TRUNC as CONST_O_TRUNC,
  O_WRONLY as CONST_O_WRONLY,
} from 'internal:file/constants';
import {
  O_CLOEXEC as SANDBOX_O_CLOEXEC,
  O_CREAT as SANDBOX_O_CREAT,
  O_RDONLY as SANDBOX_O_RDONLY,
  O_TRUNC as SANDBOX_O_TRUNC,
  O_WRONLY as SANDBOX_O_WRONLY,
  buildCStringArray as sandboxBuildCStringArray,
  cstr as sandboxCstr,
} from 'internal:security/sandbox/ffi';
import { cstr as fileCstr, readCStr as fileReadCStr } from 'internal:file/bindings';
import { cstr as sqliteCstr, readCStr as sqliteReadCStr } from 'internal:database/sqlite/bindings';
import {
  buildNvArray as h2BuildNvArray,
  readCStr as h2ReadCStr,
} from 'internal:net/http/h2/bindings';
import {
  buildNvArray as h3BuildNvArray,
  readCStr as h3ReadCStr,
} from 'internal:net/http/h3/bindings';
import { writePtr as quicWritePtr } from 'internal:net/quic/core';

function boxedPtr(addr: bigint): ArrayBuffer {
  const buf = new ArrayBuffer(8);
  new DataView(buf).setBigUint64(0, addr, true);
  return buf;
}

describe('internal:ffi/marshal', () => {
  it('encodes NUL-terminated UTF-8 C strings with cstr()', (t) => {
    const empty = cstr('');
    t.equal(empty.byteLength, 1);
    t.equal(empty[0], 0);

    const ascii = cstr('hello');
    t.deepEqual([...ascii], [104, 101, 108, 108, 111, 0]);

    const utf8 = cstr('café 🚀');
    t.equal(utf8[utf8.byteLength - 1], 0);
    t.equal(new TextDecoder().decode(utf8.subarray(0, utf8.byteLength - 1)), 'café 🚀');

    const embedded = cstr('a\0b');
    t.deepEqual([...embedded], [97, 0, 98, 0]);
  });

  it('reads NUL-terminated UTF-8 strings with readCStr() across null, empty, offsets, and maxBytes', (t) => {
    t.equal(readCStr(null), '', 'null pointer returns empty string');

    const empty = cstr('');
    t.equal(readCStr(Pointer.of(empty)), '', 'empty C string');

    const text = cstr('hello café 🌍');
    const ptr = Pointer.of(text);
    t.equal(readCStr(ptr), 'hello café 🌍', 'full UTF-8 C string');
    t.equal(readCStr(ptr, 6), 'café 🌍', 'non-zero byte offset');
    t.equal(readCStr(ptr, 0, 5), 'hello', 'bounded maxBytes stops before NUL');
    t.equal(readCStr(ptr, 0, 0), '', 'maxBytes=0 returns empty string');
    t.equal(readCStr(ptr, 0, -4), '', 'negative maxBytes returns empty string');
  });

  it('builds NUL-terminated char** arrays with buildCStringArray()', (t) => {
    const empty = buildCStringArray([]);
    t.equal(empty.bufs.length, 0);
    t.equal(empty.ptrBuf.byteLength, 8);
    t.equal(readU64(empty.ptrBuf, 0), 0n);

    const argv = buildCStringArray(['/bin/echo', 'héllo', '']);
    t.equal(argv.bufs.length, 3);
    t.equal(argv.ptrBuf.byteLength, 32);

    const p0 = ptrField(argv.ptrBuf, 0);
    const p1 = ptrField(argv.ptrBuf, 8);
    const p2 = ptrField(argv.ptrBuf, 16);
    const p3 = ptrField(argv.ptrBuf, 24);
    t.equal(readCStr(p0), '/bin/echo');
    t.equal(readCStr(p1), 'héllo');
    t.equal(readCStr(p2), '');
    t.equal(p3, null, 'trailing sentinel pointer is null');
  });

  it('reads and writes struct integers, pointers, and views', (t) => {
    const backing = new ArrayBuffer(64);
    const view = new Uint8Array(backing, 8, 48);

    writeU8(view, 0, 0xab);
    writeU32(view, 4, 0x12345678);
    writeU64(view, 8, 0x0102030405060708n);
    writeI64(view, 16, -42n);

    t.equal(view[0], 0xab);
    t.equal(readU32(view, 4), 0x12345678);
    t.equal(readU64(view, 8), 0x0102030405060708n);
    t.equal(readI64(view, 16), -42n);

    // Ensure offset respected in underlying ArrayBuffer
    t.equal(readU32(backing, 12), 0x12345678);

    const payload = new Uint8Array([10, 20, 30, 40]);
    const payloadAddr = Pointer.addr(payload) as bigint;
    const handle = boxedPtr(payloadAddr);

    t.equal(ptrAddress(null), 0n);
    t.equal(ptrAddress(handle), payloadAddr);

    writePtr(view, 24, handle);
    t.equal(readU64(view, 24), payloadAddr);
    t.equal(ptrAddress(ptrField(view, 24)), payloadAddr);

    writeAddress(view, 32, 0n);
    t.equal(ptrField(view, 32), null);

    writePtrIfPresent(view, 40, handle);
    t.equal(readU64(view, 40), payloadAddr);
    // Out-of-bounds writePtrIfPresent must be a no-op rather than throwing.
    writePtrIfPresent(view, 44, handle);
    t.equal(readU64(view, 40), payloadAddr);

    const ptrStruct = new ArrayBuffer(24);
    writeBufferPtr(ptrStruct, 0, payload);
    writeBufferPtr(ptrStruct, 8, 0xdeadbeefn);
    writeBufferPtr(ptrStruct, 16, null);
    t.equal(readU64(ptrStruct, 0), payloadAddr);
    t.equal(readU64(ptrStruct, 8), 0xdeadbeefn);
    t.equal(readU64(ptrStruct, 16), 0n);

    t.deepEqual([...copyFromPtr(handle, 4)], [10, 20, 30, 40]);
    t.equal(copyFromPtr(null, 4).byteLength, 0);
    t.equal(copyFromPtr(handle, 0).byteLength, 0);
  });

  it('packs nghttp2_nv / nghttp3_nv arrays with expected layout, lowercasing, and flags', (t) => {
    const empty = buildNvArray([]);
    t.equal(empty.nv, 0);
    t.equal(empty.buf.byteLength, 0);

    const headers: Array<[string, string]> = [
      [':Status', '200'],
      ['Content-Type', 'text/plain; charset=utf-8'],
      ['X-Utf8', 'café'],
    ];
    const { buf, nv } = buildNvArray(headers, 1);
    t.equal(nv, 3);

    const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
    const baseAddr = Pointer.addr(buf) as bigint;
    const expected: Array<[string, string]> = [
      [':status', '200'],
      ['content-type', 'text/plain; charset=utf-8'],
      ['x-utf8', 'café'],
    ];

    for (let i = 0; i < expected.length; i++) {
      const off = i * NV_ENTRY_SIZE;
      const nameAddr = dv.getBigUint64(off + NV_NAME, true);
      const valueAddr = dv.getBigUint64(off + NV_VALUE, true);
      const nameLen = Number(dv.getBigUint64(off + NV_NAMELEN, true));
      const valueLen = Number(dv.getBigUint64(off + NV_VALUELEN, true));
      const flags = buf[off + NV_FLAGS];

      t.equal(flags, 1, `entry ${i} flags`);
      t.ok(nameAddr >= baseAddr + BigInt(nv * NV_ENTRY_SIZE), `entry ${i} name ptr in data area`);
      t.ok(valueAddr >= nameAddr + BigInt(nameLen), `entry ${i} value ptr after name`);

      const nameBytes = copyFromPtr(boxedPtr(nameAddr), nameLen);
      const valueBytes = copyFromPtr(boxedPtr(valueAddr), valueLen);
      t.equal(new TextDecoder().decode(nameBytes), expected[i]![0]);
      t.equal(new TextDecoder().decode(valueBytes), expected[i]![1]);
    }
  });

  it('preserves canonical re-exports across consumer modules', (t) => {
    t.equal(fileCstr, cstr);
    t.equal(fileReadCStr, readCStr);
    t.equal(sqliteCstr, cstr);
    t.equal(sqliteReadCStr, readCStr);
    t.equal(sandboxCstr, cstr);
    t.equal(sandboxBuildCStringArray, buildCStringArray);
    t.equal(h2ReadCStr, readCStr);
    t.equal(h3ReadCStr, readCStr);
    t.equal(quicWritePtr, writePtr);

    t.equal(SANDBOX_O_CLOEXEC, CONST_O_CLOEXEC);
    t.equal(SANDBOX_O_RDONLY, CONST_O_RDONLY);
    t.equal(SANDBOX_O_WRONLY, CONST_O_WRONLY);
    t.equal(SANDBOX_O_CREAT, CONST_O_CREAT);
    t.equal(SANDBOX_O_TRUNC, CONST_O_TRUNC);

    const h2Built = h2BuildNvArray([['X-Test', '1']]);
    const h3Built = h3BuildNvArray([['X-Test', '1']]);
    t.equal(h2Built.nv, 1);
    t.equal(h3Built.nv, 1);
    t.equal(h2Built.buf[NV_FLAGS], 0);
    t.equal(h3Built.buf[NV_FLAGS], 0);
  });

  it('NvArena packs ASCII/UTF-8 headers, lowercases names, grows dynamically, and reuses buffers', (t) => {
    const arena = new NvArena(4, 32);

    // Empty header list.
    const empty = arena.pack([], 0);
    t.equal(empty.nv, 0);

    // Basic mixed ASCII + uppercase + UTF-8 packing.
    const packed = arena.pack(
      [
        [':Status', '200'],
        ['Content-Type', 'application/json'],
        ['X-Unicode', 'héllo-🚀'],
      ],
      3,
    );
    t.equal(packed.nv, 3);
    const readEntries = (buf: Uint8Array, count: number): Array<[string, string, number]> => {
      const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
      const out: Array<[string, string, number]> = [];
      const dec = new TextDecoder();
      for (let i = 0; i < count; i++) {
        const off = i * NV_ENTRY_SIZE;
        const nameAddr = dv.getBigUint64(off + NV_NAME, true);
        const valueAddr = dv.getBigUint64(off + NV_VALUE, true);
        const nameLen = Number(dv.getBigUint64(off + NV_NAMELEN, true));
        const valueLen = Number(dv.getBigUint64(off + NV_VALUELEN, true));
        const flags = buf[off + NV_FLAGS]!;
        out.push([
          dec.decode(copyFromPtr(boxedPtr(nameAddr), nameLen)),
          dec.decode(copyFromPtr(boxedPtr(valueAddr), valueLen)),
          flags,
        ]);
      }
      return out;
    };
    t.deepEqual(readEntries(packed.buf, packed.nv), [
      [':status', '200', 3],
      ['content-type', 'application/json', 3],
      ['x-unicode', 'héllo-🚀', 3],
    ]);

    // Exceed both initial entry capacity (4) and byte capacity (32) to force growth.
    const many: Array<[string, string]> = [];
    for (let i = 0; i < 80; i++) {
      many.push([`X-Header-${i}`, `value-${i}-${'a'.repeat(60)}`]);
    }
    const grown = arena.pack(many, 1);
    t.equal(grown.nv, 80);
    const decodedMany = readEntries(grown.buf, grown.nv);
    t.equal(decodedMany[0]![0], 'x-header-0');
    t.equal(decodedMany[79]![0], 'x-header-79');
    t.equal(decodedMany[79]![1], `value-79-${'a'.repeat(60)}`);

    // Subsequent pack reuses grown buffers cleanly without leaking previous data.
    const reused = arena.pack([['X-After', 'ok']], 0);
    t.equal(reused.nv, 1);
    t.equal(reused.buf, grown.buf, 'reuses the same struct backing buffer after growth');
    t.deepEqual(readEntries(reused.buf, reused.nv), [['x-after', 'ok', 0]]);
  });
});
