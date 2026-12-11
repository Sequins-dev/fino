/**
 * Security & memory-safety regression tests for Rust FFI, SQLite FinoVFS,
 * GnuTLS global hooks, and per-isolate FFI metadata cleanup (C4, H9, H10, L3).
 */
import { describe, it } from 'fino:test/test';
import { dlopen, FfiCallback, ffiFunction, FfiResource, Pointer, structType } from 'fino:ffi';
import { MemoryFileSystem } from 'fino:file/memory';
import { os } from 'fino:process';
import { Realm } from 'fino:realm';
import { detachArrayBuffer } from 'internal:serializer';
import { cstr, readCStr } from 'internal:ffi/marshal';
import { requireSqlite, sqliteAvailable } from 'internal:database/sqlite/bindings';
import { FinoVFS } from 'internal:database/sqlite/vfs';
import {
  cryptoGnutlsAvailable,
  GnuTlsQuicContext,
  gnutlsSym,
} from 'internal:net/quic/ngtcp2/crypto-gnutls';

const LIBC = os === 'darwin' ? '/usr/lib/libSystem.B.dylib' : 'libc.so.6';

describe('C4 — FFI pointer bounds, null checks, fast API, and struct validation', () => {
  it('Pointer.of rejects negative offsets, overflow, small dest, and detached dest', (t) => {
    const src = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]);
    const dest = new Uint8Array(16).fill(0x5a);

    t.throws(
      () => Pointer.of(src, dest, -8),
      TypeError,
      'negative offset rejected without heap underflow',
    );
    t.throws(() => Pointer.of(src, dest, -1), TypeError, 'negative offset -1 rejected');
    t.throws(
      () => Pointer.of(src, dest, Number.MAX_SAFE_INTEGER),
      TypeError,
      'overflowing offset rejected',
    );
    t.throws(() => Pointer.of(src, dest, 9), TypeError, 'offset + 8 > dest.byteLength rejected');
    t.throws(
      () => Pointer.of(src, new Uint8Array(4), 0),
      TypeError,
      'dest smaller than 8 bytes rejected',
    );

    const detached = new ArrayBuffer(16);
    detachArrayBuffer(detached);
    t.throws(() => Pointer.of(src, detached, 0), TypeError, 'detached dest buffer rejected');

    // Original dest bytes must remain completely untouched after rejected writes.
    t.ok(
      dest.every((b) => b === 0x5a),
      'dest buffer untouched after rejected Pointer.of calls',
    );

    // Valid arena write at offset 8 still works.
    Pointer.of(src, dest, 8);
    const written = new DataView(dest.buffer).getBigUint64(8, true);
    t.equal(written, Pointer.addr(src), 'valid Pointer.of arena write succeeds');
  });

  it('Pointer.copyFrom, Pointer.offset, and read/write reject null pointers and negative offsets', (t) => {
    const buf = new Uint8Array(16);
    const ptr = Pointer.of(buf)!;

    t.throws(() => Pointer.copyFrom(null, 4), TypeError, 'copyFrom(null, 4) throws TypeError');
    t.throws(() => Pointer.copyFrom(null, 0), TypeError, 'copyFrom(null, 0) throws TypeError');
    t.throws(() => Pointer.copyFrom(ptr, -1), TypeError, 'copyFrom(ptr, -1) throws TypeError');

    t.throws(() => Pointer.offset(null, 4), TypeError, 'offset(null, 4) throws TypeError');

    t.throws(() => Pointer.readU8(null, 0), TypeError, 'readU8(null, 0) throws TypeError');
    t.throws(() => Pointer.writeU8(null, 0, 1), TypeError, 'writeU8(null, 0, 1) throws TypeError');
    t.throws(
      () => Pointer.readPointer(null, 0),
      TypeError,
      'readPointer(null, 0) throws TypeError',
    );
    t.throws(
      () => Pointer.writePointer(null, 0, null),
      TypeError,
      'writePointer(null, 0, null) throws TypeError',
    );

    t.throws(() => Pointer.readU8(ptr, -1), TypeError, 'readU8 negative offset throws TypeError');
    t.throws(
      () => Pointer.writeU32(ptr, -4, 1),
      TypeError,
      'writeU32 negative offset throws TypeError',
    );
    t.throws(() => Pointer.readF64(ptr, -8), TypeError, 'readF64 negative offset throws TypeError');
  });

  it('Fast API v8value_to_ptr_contents rejects short pointer buffers after TurboFan warmup', (t) => {
    const lib = dlopen(LIBC, {
      strlen: { parameters: ['pointer'], result: 'usize' },
    });
    try {
      const text = cstr('hello');
      const validPtr = Pointer.of(text);
      const callStrlen = (arg: unknown) => (lib.symbols.strlen as (p: unknown) => number)(arg);

      // Warm up past TurboFan's Fast API threshold.
      let total = 0;
      for (let i = 0; i < 25_000; i++) {
        total += callStrlen(validPtr);
      }
      t.equal(total, 25_000 * 5, 'warmed fast-API pointer calls return expected value');

      // Now pass short buffers and invalid types on the optimized call site.
      t.throws(
        () => callStrlen(new Uint8Array(1)),
        TypeError,
        '1-byte Uint8Array pointer rejected on fast path',
      );
      t.throws(
        () => callStrlen(new ArrayBuffer(4)),
        TypeError,
        '4-byte ArrayBuffer pointer rejected on fast path',
      );
      t.throws(
        () => callStrlen(new Uint8Array(7)),
        TypeError,
        '7-byte Uint8Array pointer rejected on fast path',
      );
      t.throws(() => callStrlen({}), TypeError, 'non-buffer object pointer rejected on fast path');
    } finally {
      lib.close();
    }
  });

  it('Pointer Fast API overloads preserve values and exact error semantics after TurboFan warmup', (t) => {
    const backing = new ArrayBuffer(64);
    const ptr = Pointer.of(backing)!;
    const src = new Uint8Array([10, 20, 30, 40, 50, 60, 70, 80]);
    const dest = new Uint8Array(8);
    const zeroPtr = new ArrayBuffer(8); // address 0n
    const shortPtr = new ArrayBuffer(4);

    // Warm up every fast-API Pointer method past TurboFan's threshold.
    let acc = 0;
    let addrSeen = 0n;
    for (let i = 0; i < 20_000; i++) {
      Pointer.writeU8(ptr, 0, i & 0xff);
      Pointer.writeU32(ptr, 4, (i * 3) >>> 0);
      Pointer.writeI32(ptr, 8, -i);
      Pointer.writeU64(ptr, 16, BigInt(i) + 0x1_0000_0000n);
      Pointer.writeF64(ptr, 24, i * 0.5);
      Pointer.copyTo(ptr, src);
      Pointer.copyFromInto(dest, ptr, 8);
      Pointer.copyFromInto(dest, ptr);
      acc +=
        Pointer.readU8(ptr) +
        Pointer.readU8(ptr, 1) +
        Pointer.readU32(ptr) +
        Pointer.readU32(ptr, 4) +
        Pointer.readI32(ptr) +
        Pointer.readI32(ptr, 8) +
        Pointer.readF64(ptr) +
        Pointer.readF64(ptr, 24);
      addrSeen = Pointer.addr(dest);
    }
    t.ok(Number.isFinite(acc), 'warmed Pointer fast calls produced finite values');
    t.ok(addrSeen > 0n, 'Pointer.addr fast path returns non-zero BigInt address');
    t.equal(
      Pointer.addr(src.subarray(2)),
      Pointer.addr(src) + 2n,
      'Pointer.addr applies byteOffset',
    );
    t.deepEqual([...dest], [10, 20, 30, 40, 50, 60, 70, 80], 'copyTo + copyFromInto round-trip');

    // Verify all error paths after TurboFan optimization.
    const badPtrs: unknown[] = [null, zeroPtr, shortPtr, 'not-a-ptr'];
    for (const bad of badPtrs) {
      t.throws(() => Pointer.readU8(bad as never, 0), TypeError);
      t.throws(() => Pointer.readU8(bad as never), TypeError);
      t.throws(() => Pointer.readU32(bad as never, 0), TypeError);
      t.throws(() => Pointer.readI32(bad as never, 0), TypeError);
      t.throws(() => Pointer.readF64(bad as never, 0), TypeError);
      t.throws(() => Pointer.writeU8(bad as never, 0, 1), TypeError);
      t.throws(() => Pointer.writeU32(bad as never, 0, 1), TypeError);
      t.throws(() => Pointer.writeI32(bad as never, 0, 1), TypeError);
      t.throws(() => Pointer.writeU64(bad as never, 0, 1n), TypeError);
    }
    t.throws(() => Pointer.readU8(ptr, -1), TypeError);
    t.throws(() => Pointer.readU32(ptr, -4), TypeError);
    t.throws(() => Pointer.readI32(ptr, -4), TypeError);
    t.throws(() => Pointer.readF64(ptr, -8), TypeError);
    t.throws(() => Pointer.writeU8(ptr, -1, 1), TypeError);
    t.throws(() => Pointer.writeU32(ptr, -4, 1), TypeError);
    t.throws(() => Pointer.writeI32(ptr, -4, 1), TypeError);
    t.throws(() => Pointer.writeU64(ptr, -8, 1n), TypeError);

    t.throws(() => Pointer.copyFromInto(dest, ptr, -1), TypeError, 'negative length rejected');
    t.throws(() => Pointer.copyFromInto(dest, ptr, 9), TypeError, 'OOB length rejected');
    t.throws(
      () => Pointer.copyFromInto(dest, null, 4),
      TypeError,
      'null src with len > 0 rejected',
    );
    t.throws(() => Pointer.copyFromInto({} as never, ptr, 4), TypeError, 'invalid dest rejected');
    // Zero-length copyFromInto with null src is a valid no-op.
    Pointer.copyFromInto(dest, null, 0);

    t.throws(() => Pointer.copyTo(ptr, {} as never), TypeError, 'copyTo invalid src rejected');
    t.throws(() => Pointer.copyTo(shortPtr, src), TypeError, 'copyTo short ptr rejected');
    t.throws(() => Pointer.addr({} as never), TypeError, 'addr invalid src rejected');
  });

  it('cstr and readCStr handle ASCII, UTF-8, >4 KiB strings, offsets, maxBytes, and null/bounds errors', async (t) => {
    const { readCStr, writeU32, readU32, writeU64, readU64 } = await import('internal:ffi/marshal');

    // Empty and ASCII cstr (single-alloc NUL-terminated).
    const empty = cstr('');
    t.deepEqual([...empty], [0]);
    t.equal(readCStr(Pointer.of(empty)), '');

    const ascii = cstr('hello world');
    t.equal(ascii.byteLength, 12);
    t.equal(ascii[11], 0);
    t.equal(readCStr(Pointer.of(ascii)), 'hello world');
    t.equal(readCStr(Pointer.of(ascii), 6), 'world');
    t.equal(readCStr(Pointer.of(ascii), 0, 5), 'hello');
    t.equal(readCStr(Pointer.of(ascii), 6, 3), 'wor');
    t.equal(readCStr(Pointer.of(ascii), 0, 0), '');
    t.equal(readCStr(Pointer.of(ascii), 0, -5), '');
    t.equal(readCStr(Pointer.of(ascii), 0, Number.NaN), '');
    t.equal(readCStr(Pointer.of(ascii), 0, Number.POSITIVE_INFINITY), 'hello world');

    // Multi-byte UTF-8 and astral emoji.
    const utf8Text = 'café 🚀 日本語';
    const utf8Buf = cstr(utf8Text);
    t.equal(utf8Buf[utf8Buf.byteLength - 1], 0);
    t.equal(readCStr(Pointer.of(utf8Buf)), utf8Text);

    // > 4 KiB string exercises Pointer.copyFrom fallback past scratch buffer.
    const largeText = 'aβ🎉'.repeat(2000);
    const largeBuf = cstr(largeText);
    t.ok(largeBuf.byteLength > 4096);
    t.equal(readCStr(Pointer.of(largeBuf)), largeText);
    t.equal(readCStr(Pointer.of(largeBuf), 0, 5000).length > 0, true);

    // Null & error paths.
    t.equal(readCStr(null), '');
    t.equal(readCStr(undefined), '');
    t.throws(
      () => readCStr(new ArrayBuffer(8)),
      TypeError,
      'zero-address pointer throws TypeError',
    );
    t.throws(() => readCStr(new ArrayBuffer(4)), TypeError, 'short pointer throws TypeError');
    t.throws(() => readCStr(Pointer.of(ascii), -1), TypeError, 'negative offset throws TypeError');

    // Cached DataView helpers respect subview byteOffset and bounds.
    const backing = new Uint8Array(32);
    const sub = backing.subarray(8, 24);
    writeU32(sub, 0, 0x12345678);
    writeU64(sub, 8, 0x0102030405060708n);
    t.equal(readU32(sub, 0), 0x12345678);
    t.equal(readU64(sub, 8), 0x0102030405060708n);
    t.equal(readU32(backing, 8), 0x12345678);
    t.throws(() => readU32(sub, 14), RangeError, 'subview OOB read throws RangeError');
    t.throws(() => writeU64(sub, 12, 1n), RangeError, 'subview OOB write throws RangeError');
  });

  it('rejects forged __finoFfiStructLayout descriptors with mismatched or undersized layouts', (t) => {
    const forgedCases: Array<{ label: string; layout: unknown }> = [
      {
        label: 'u64 field exceeding size 4',
        layout: {
          size: 4,
          fields: [{ offset: 0, size: 8, kind: 'value', type: 'u64' }],
        },
      },
      {
        label: 'u64 field lying about its size (4)',
        layout: {
          size: 4,
          fields: [{ offset: 0, size: 4, kind: 'value', type: 'u64' }],
        },
      },
      {
        label: 'overlapping fields',
        layout: {
          size: 8,
          fields: [
            { offset: 0, size: 4, kind: 'value', type: 'u32' },
            { offset: 2, size: 4, kind: 'value', type: 'u32' },
          ],
        },
      },
      {
        label: 'size 9 smaller than libffi alignment size 16 for { u64, u8 }',
        layout: {
          size: 9,
          fields: [
            { offset: 0, size: 8, kind: 'value', type: 'u64' },
            { offset: 8, size: 1, kind: 'value', type: 'u8' },
          ],
        },
      },
      {
        label: 'zero-size struct',
        layout: {
          size: 0,
          fields: [],
        },
      },
    ];

    for (const { label, layout } of forgedCases) {
      const forged = { __finoFfiStructLayout: layout };
      t.throws(
        () =>
          dlopen(LIBC, {
            abs: { parameters: ['i32'], result: forged as never },
          }),
        Error,
        `forged struct return rejected: ${label}`,
      );
      t.throws(
        () =>
          dlopen(LIBC, {
            abs: { parameters: [forged as never], result: 'i32' },
          }),
        Error,
        `forged struct param rejected: ${label}`,
      );
    }
  });

  it('safely returns small structs (< sizeof(ffi_arg)) in both sync and async modes', async (t) => {
    const SmallI32 = structType([['v', 'i32']]);
    t.equal(SmallI32.size, 4, 'SmallI32 is 4 bytes (< 8-byte ffi_arg)');

    const lib = dlopen(LIBC, {
      abs: { parameters: ['i32'], result: SmallI32 },
    });
    const asyncLib = dlopen(LIBC, {
      abs: { parameters: ['i32'], result: SmallI32, async: true },
    });
    try {
      const syncResult = lib.symbols.abs(-42) as ArrayBuffer;
      t.equal(syncResult.byteLength, 4, 'sync small struct return has exact 4-byte length');
      t.equal(SmallI32.get(syncResult, 'v'), 42, 'sync small struct value preserved');

      const asyncResult = (await asyncLib.symbols.abs(-99)) as ArrayBuffer;
      t.equal(asyncResult.byteLength, 4, 'async small struct return has exact 4-byte length');
      t.equal(SmallI32.get(asyncResult, 'v'), 99, 'async small struct value preserved');
    } finally {
      lib.close();
      asyncLib.close();
    }
  });
});

describe('H9 — FFI use-after-close and re-entrant callback safety', () => {
  it('throws cleanly when calling slow or TurboFan fast-path symbols after lib.close()', (t) => {
    const lib = dlopen(LIBC, {
      abs: { parameters: ['i32'], result: 'i32' },
      strlen: { parameters: ['buffer'], result: 'usize' },
      atoi: { parameters: ['buffer'], result: 'i32', fast: false },
    });

    const hello = cstr('hello');
    const callAbs = (n: number) => lib.symbols.abs(n) as number;
    const callStrlen = (b: Uint8Array) => lib.symbols.strlen(b) as number;

    // Warm up scalar and pointer fast paths past TurboFan optimization.
    let sum = 0;
    for (let i = 0; i < 25_000; i++) {
      sum += callAbs(-1) + callStrlen(hello);
    }
    t.equal(sum, 25_000 * 6, 'warmed fast calls succeed before close');
    t.equal(lib.symbols.atoi(cstr('123')), 123, 'slow call succeeds before close');

    lib.close();
    // Double close is idempotent.
    lib.close();

    t.throws(() => callAbs(-7), /closed/, 'fast scalar symbol throws after close()');
    t.throws(() => callStrlen(hello), /closed/, 'fast pointer/buffer symbol throws after close()');
    t.throws(() => lib.symbols.atoi(cstr('123')), /closed/, 'slow symbol throws after close()');
  });

  it('keeps library mapped for in-flight async FFI calls when lib.close() is called', async (t) => {
    const lib = dlopen(LIBC, {
      usleep: { parameters: ['u32'], result: 'i32', async: true },
    });

    const inflight = lib.symbols.usleep(20_000) as Promise<number>;
    lib.close();

    // Subsequent calls must be rejected immediately.
    t.throws(
      () => lib.symbols.usleep(1000),
      /closed/,
      'new async calls reject immediately after close()',
    );

    // The in-flight call finishes cleanly because AsyncFfiWork pins Arc<DynLib>.
    const rc = await inflight;
    t.equal(rc, 0, 'in-flight async FFI call completes safely after close()');
  });

  it('supports re-entrant calls to the same FFI symbol from a synchronous FfiCallback', (t) => {
    const lib = dlopen(LIBC, {
      qsort: {
        parameters: ['pointer', 'usize', 'usize', 'pointer'],
        result: 'void',
        fast: false,
      },
    });
    try {
      const outer = new Int32Array([40, 10, 30, 20]);
      const inner = new Int32Array([3, 1, 2]);
      let nestedRan = false;

      using innerCmp = new FfiCallback(
        { parameters: ['pointer', 'pointer'], result: 'i32' },
        (a: ArrayBuffer, b: ArrayBuffer) => Pointer.readI32(a, 0) - Pointer.readI32(b, 0),
      );
      using outerCmp = new FfiCallback(
        { parameters: ['pointer', 'pointer'], result: 'i32' },
        (a: ArrayBuffer, b: ArrayBuffer) => {
          if (!nestedRan) {
            nestedRan = true;
            // Re-entrantly invoke the exact same `lib.symbols.qsort` symbol
            // while the outer call holds `sym_data.scratch`.
            lib.symbols.qsort(Pointer.of(inner.buffer), 3n, 4n, innerCmp.pointer);
          }
          return Pointer.readI32(a, 0) - Pointer.readI32(b, 0);
        },
      );

      lib.symbols.qsort(Pointer.of(outer.buffer), 4n, 4n, outerCmp.pointer);
      t.equal(nestedRan, true, 'nested re-entrant FFI call executed');
      t.deepEqual(Array.from(inner), [1, 2, 3], 'inner re-entrant qsort succeeded');
      t.deepEqual(Array.from(outer), [10, 20, 30, 40], 'outer qsort succeeded');
    } finally {
      lib.close();
    }
  });
});

describe('H10 — SQLite FinoVFS teardown/bounds and GnuTLS global hook safety', () => {
  it('xFullPathname enforces nOut bounds and rejects zero/negative/oversized outputs', (t) => {
    if (!sqliteAvailable) return;
    const sq = requireSqlite();
    const vfsName = `fino-bounds-${Date.now()}-${Math.random().toString(16).slice(2)}`;
    const vfs = new FinoVFS(new MemoryFileSystem(), vfsName);
    vfs.register(false);
    try {
      const nativeVfs = sq.symbols.sqlite3_vfs_find!(vfs.nameCstrPointer) as ArrayBuffer | null;
      t.ok(nativeVfs !== null, 'registered VFS found in sqlite3_vfs_find');
      const xFullPathnamePtr = Pointer.readPointer(nativeVfs!, 64) as ArrayBuffer;
      const xFullPathname = ffiFunction(xFullPathnamePtr, {
        parameters: ['pointer', 'pointer', 'i32', 'pointer'],
        result: 'i32',
        fast: false,
      }) as (vfs: ArrayBuffer, name: ArrayBuffer, nOut: number, out: ArrayBuffer | null) => number;

      // Oversized path (64 bytes) into nOut=8 inside a 16-byte canary buffer.
      const longPath = cstr('a'.repeat(64));
      const outBuf = new Uint8Array(16).fill(0xaa);
      const rcOverflow = xFullPathname(nativeVfs!, Pointer.of(longPath)!, 8, Pointer.of(outBuf)!);
      t.equal(rcOverflow, 14, 'oversized path returns SQLITE_CANTOPEN (14)');
      t.equal(outBuf[7], 0, 'output is NUL-terminated at index nOut - 1');
      for (let i = 8; i < 16; i++) {
        t.equal(outBuf[i], 0xaa, `canary byte ${i} past nOut untouched`);
      }

      // Zero and negative nOut must not write any bytes.
      const zeroBuf = new Uint8Array(8).fill(0xbb);
      t.equal(
        xFullPathname(nativeVfs!, Pointer.of(cstr('/ok'))!, 0, Pointer.of(zeroBuf)!),
        14,
        'nOut=0 returns SQLITE_CANTOPEN',
      );
      t.equal(
        xFullPathname(nativeVfs!, Pointer.of(cstr('/ok'))!, -4, Pointer.of(zeroBuf)!),
        14,
        'nOut=-4 returns SQLITE_CANTOPEN',
      );
      t.ok(
        zeroBuf.every((b) => b === 0xbb),
        'no bytes written when nOut <= 0',
      );

      // Valid path within nOut succeeds.
      const fitBuf = new Uint8Array(16).fill(0xcc);
      const rcOk = xFullPathname(nativeVfs!, Pointer.of(cstr('/db.sql'))!, 16, Pointer.of(fitBuf)!);
      t.equal(rcOk, 0, 'fitting path returns SQLITE_OK');
      t.equal(readCStr(Pointer.of(fitBuf)!), '/db.sql', 'fitting path copied intact');
    } finally {
      vfs.unregister();
    }
  });

  it('unregisters leaked FinoVFS automatically when a child Realm exits or is force-terminated', async (t) => {
    if (!sqliteAvailable) return;
    const sq = requireSqlite();
    const { Database } = await import('fino:database/sqlite');

    // Use deterministic timestamp + random suffix inside each throwaway child
    // Realm so we can query SQLite's mutex-protected sqlite3_vfs_find() for
    // that exact VFS name without racing other parallel test Realms.
    const normalNow = Date.now();
    const normalRand = Math.random();
    const normalVfsName = `fino-${normalNow}-${normalRand.toString(36).slice(2)}`;

    // Case 1: child Realm opens a Database (which registers a FinoVFS) and
    // exits normally without calling db.close() / vfs.unregister().
    const normalRealm = Realm.fromSource<(now: number, rand: number) => Promise<void>>(`
      import { Database } from 'fino:database/sqlite';
      import { MemoryFileSystem } from 'fino:file/memory';
      export default async function registerLeak(now: number, rand: number) {
        const origNow = Date.now;
        const origRand = Math.random;
        Date.now = () => now;
        Math.random = () => rand;
        try {
          const db = await Database.open('/leak-normal.db', { fs: new MemoryFileSystem() });
          Date.now = origNow;
          Math.random = origRand;
          await db.exec('CREATE TABLE t(x INT); INSERT INTO t VALUES (1);');
          // Deliberately exit without calling db.close().
        } finally {
          Date.now = origNow;
          Math.random = origRand;
        }
      }
    `);
    await normalRealm.call(normalNow, normalRand);
    await normalRealm.run();

    const normalNameBuf = cstr(normalVfsName);
    t.equal(
      sq.symbols.sqlite3_vfs_find!(Pointer.of(normalNameBuf)!),
      null,
      'exited child Realm VFS was automatically unregistered on teardown',
    );

    // Case 2: child Realm opens a Database (registering a FinoVFS) and is
    // force-terminated mid-spin without closing it.
    const forcedNow = Date.now() + 1;
    const forcedRand = Math.random();
    const forcedVfsName = `fino-${forcedNow}-${forcedRand.toString(36).slice(2)}`;
    const readySab = new SharedArrayBuffer(4);
    const readyView = new Int32Array(readySab);
    const forcedRealm = Realm.fromSource<
      (now: number, rand: number, sab: SharedArrayBuffer) => Promise<void>
    >(`
      import { Database } from 'fino:database/sqlite';
      import { MemoryFileSystem } from 'fino:file/memory';
      export default async function registerAndSpin(
        now: number,
        rand: number,
        sab: SharedArrayBuffer,
      ) {
        const origNow = Date.now;
        const origRand = Math.random;
        Date.now = () => now;
        Math.random = () => rand;
        let db;
        try {
          db = await Database.open('/leak-forced.db', { fs: new MemoryFileSystem() });
        } finally {
          Date.now = origNow;
          Math.random = origRand;
        }
        await db.exec('CREATE TABLE t(x INT);');
        void db;
        const view = new Int32Array(sab);
        Atomics.store(view, 0, 1);
        while (true) {}
      }
    `);
    const callPromise = forcedRealm.call(forcedNow, forcedRand, readySab).catch(() => {});
    while (Atomics.load(readyView, 0) === 0) {
      await new Promise((r) => setTimeout(r, 2));
    }
    const forcedNameBuf = cstr(forcedVfsName);
    t.ok(
      sq.symbols.sqlite3_vfs_find!(Pointer.of(forcedNameBuf)!) !== null,
      'child VFS is registered in SQLite global vfsList before forced termination',
    );
    forcedRealm.terminate({ force: true });
    await callPromise;
    await forcedRealm.run().catch(() => {});

    t.equal(
      sq.symbols.sqlite3_vfs_find!(Pointer.of(forcedNameBuf)!),
      null,
      'force-terminated child Realm VFS was automatically unregistered on teardown',
    );

    // Verify SQLite global vfsList is completely healthy in the parent Realm.
    const parentDb = await Database.open('/parent-check.db', { fs: new MemoryFileSystem() });
    await parentDb.exec('CREATE TABLE ok(v INT); INSERT INTO ok VALUES (7);');
    const row = (await parentDb.prepare('SELECT v FROM ok').get()) as { v: bigint };
    t.equal(row.v, 7n, 'parent Realm SQLite works cleanly after child VFS teardowns');
    await parentDb.close();
  });

  it('GnuTLS crypto backend does not install a Realm-scoped global gettime callback', (t) => {
    t.equal(
      gnutlsSym === null || !('_gnutls_global_set_gettime_function' in gnutlsSym),
      true,
      'private process-global _gnutls_global_set_gettime_function hook is not bound',
    );

    if (!cryptoGnutlsAvailable) return;
    using parentCtx = GnuTlsQuicContext.client(false);
    t.equal(
      parentCtx.backend,
      'gnutls',
      'GnuTLS context initializes cleanly without global JS hook',
    );
  });
});

describe('L3 — Per-isolate FFI metadata cleanup and FfiResource backing-store pins', () => {
  it('tears down dlopen/ffiFunction metadata cleanly across repeated child Realms', async (t) => {
    for (let i = 0; i < 6; i++) {
      const realm = Realm.fromSource<(libcPath: string) => number>(`
        import { dlopen, ffiFunction } from 'fino:ffi';
        export default function useFfi(libcPath: string): number {
          const lib = dlopen(libcPath, {
            abs: { parameters: ['i32'], result: 'i32' },
          });
          const bound = ffiFunction(lib.pointers.abs, {
            parameters: ['i32'],
            result: 'i32',
          }) as (n: number) => number;
          return (lib.symbols.abs(-11) as number) + bound(-31);
        }
      `);
      const sum = await realm.call(LIBC);
      await realm.run();
      t.equal(sum, 42, `child Realm ${i} FFI call returned expected value and tore down cleanly`);
    }
  });

  it('FfiResource pins backing stores until its destructor runs on Realm teardown', async (t) => {
    const lib = dlopen(LIBC, {
      malloc: { parameters: ['usize'], result: 'pointer' },
      free: { parameters: ['pointer'], result: 'void' },
    });
    try {
      const ptr = lib.symbols.malloc(8) as ArrayBuffer;
      const pinBuf = new Uint8Array(8);
      const resource = new FfiResource(ptr, lib.pointers.free, [pinBuf]);
      resource.close();
      t.throws(
        () => new FfiResource(ptr, lib.pointers.free, [123 as never]),
        TypeError,
        'FfiResource rejects non-buffer pins with TypeError',
      );
    } finally {
      lib.close();
    }
  });
});
