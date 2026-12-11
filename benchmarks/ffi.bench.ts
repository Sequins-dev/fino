/**
 * Benchmarks for fino:ffi
 *
 * Covers Fast-API scalar/buffer calls (0/2/6 args), slow-path calls (pointer
 * return, float, variadic, fast: false), async FFI, Pointer memory helpers,
 * C-string marshaling (`cstr`/`readCStr`), `structType`, and `FfiCallback`.
 *
 * Run with: ./target/release/fino bench benchmarks/ffi.bench.ts
 */
import { dlopen, FfiCallback, Pointer, structType, type NativePointer } from 'fino:ffi';
import { os } from 'fino:process';
import { bench } from 'fino:bench';
import { cstr, readCStr } from 'internal:ffi/marshal';
import { LIBC } from 'internal:io/platform';

const libc = dlopen(LIBC, {
  getpid: { parameters: [], result: 'i32' },
  abs: { parameters: ['i32'], result: 'i32' },
  strcmp: { parameters: ['buffer', 'buffer'], result: 'i32' },
  memcmp: { parameters: ['buffer', 'buffer', 'usize'], result: 'i32' },
  strlen: { parameters: ['buffer'], result: 'usize' },
  memchr: { parameters: ['buffer', 'i32', 'usize'], result: 'pointer' },
  sendto: {
    parameters: ['i32', 'buffer', 'usize', 'i32', 'pointer', 'u32'],
    result: 'isize',
  },
  malloc: { parameters: ['usize'], result: 'pointer' },
  free: { parameters: ['pointer'], result: 'void' },
  snprintf: {
    parameters: ['buffer', 'usize', 'buffer', 'i32'],
    result: 'i32',
    variadic: 3,
  },
  qsort: {
    parameters: ['buffer', 'usize', 'usize', 'pointer'],
    result: 'void',
    fast: false,
  },
});

const libcSlow = dlopen(LIBC, {
  getpid: { parameters: [], result: 'i32', fast: false },
});

const libcAsync = dlopen(LIBC, {
  getpid: { parameters: [], result: 'i32', async: true },
});

const libm = (() => {
  try {
    return dlopen(os === 'linux' ? 'libm.so.6' : LIBC, {
      sin: { parameters: ['f64'], result: 'f64' },
      atan2: { parameters: ['f64', 'f64'], result: 'f64' },
    });
  } catch {
    return null;
  }
})();

const str16 = 'hello-fino-12345';
const str128 = 'abcdefgh'.repeat(16);
const str4k = '0123456789abcdef'.repeat(256);

const cstr16 = cstr(str16);
const cstr128 = cstr(str128);
const cstr4k = cstr(str4k);

const cmpA64 = cstr('a'.repeat(63));
const cmpB64 = cstr('a'.repeat(63));
const cmpA4k = cstr('b'.repeat(4095));
const cmpB4k = cstr('b'.repeat(4095));

const payload64 = new Uint8Array(64).fill(0x41);
const payload4k = new Uint8Array(4096).fill(0x42);
const payload64k = new Uint8Array(65536).fill(0x43);
const dst64 = new Uint8Array(64);
const dst4k = new Uint8Array(4096);
const dst64k = new Uint8Array(65536);

function allocNativeCopy(src: Uint8Array): NativePointer {
  const ptr = libc.symbols.malloc(src.byteLength) as NativePointer;
  Pointer.copyTo(ptr, src);
  return ptr;
}

const snprintfFmt = cstr('val=%d');
const snprintfOut = new Uint8Array(64);

const PointStruct = structType([
  ['x', 'f64'],
  ['y', 'f64'],
  ['id', 'u32'],
  ['flags', 'u32'],
]);

bench('ffi fast-api calls', (b) => {
  b.measure('0-arg getpid (fast)', () => libc.symbols.getpid());
  b.measure('1-arg abs (fast)', () => libc.symbols.abs(-42));
  b.measure('2-arg strcmp 64B (fast)', () => libc.symbols.strcmp(cmpA64, cmpB64));
  b.measure('3-arg memcmp 4KiB (fast)', () => libc.symbols.memcmp(cmpA4k, cmpB4k, 4096));
  b.measure('6-arg sendto EBADF (fast)', () => libc.symbols.sendto(-1, payload64, 0, 0, null, 0));
  b.measure('1-arg strlen 4KiB (fast)', () => libc.symbols.strlen(cstr4k));
});

bench('ffi slow-path & async calls', (b) => {
  b.measure('0-arg getpid (fast: false)', () => libcSlow.symbols.getpid());
  b.measure('pointer-returning memchr 64B', () => libc.symbols.memchr(cmpA64, 0, 64));
  b.measure('pointer-returning malloc + free (64B)', () => {
    const p = libc.symbols.malloc(64) as NativePointer;
    libc.symbols.free(p);
  });
  if (libm !== null) {
    b.measure('float f64 sin(1.0)', () => libm.symbols.sin(1.0));
    b.measure('float f64 atan2(1.0, 2.0)', () => libm.symbols.atan2(1.0, 2.0));
  }
  b.measure('variadic snprintf', () =>
    libc.symbols.snprintf(snprintfOut, snprintfOut.byteLength, snprintfFmt, 12345),
  );
  b.measure('async getpid single', async () => await libcAsync.symbols.getpid());
  b.measure('async getpid batch 16', async () => {
    const calls: Promise<unknown>[] = [];
    for (let i = 0; i < 16; i++) calls.push(libcAsync.symbols.getpid() as Promise<unknown>);
    await Promise.all(calls);
  });
});

bench('ffi pointers & memory copy', (b) => {
  b.measure('Pointer.of', () => Pointer.of(payload4k));
  b.measure('Pointer read/write u32', {
    setup: () => libc.symbols.malloc(8) as NativePointer,
    fn(ptr) {
      Pointer.writeU32(ptr, 0, 0x12345678);
      return Pointer.readU32(ptr, 0);
    },
    teardown: (ptr) => libc.symbols.free(ptr),
  });
  b.measure('Pointer.copyFrom 64B', {
    setup: () => allocNativeCopy(payload64),
    fn: (ptr) => Pointer.copyFrom(ptr, 64),
    teardown: (ptr) => libc.symbols.free(ptr),
  });
  b.measure('Pointer.copyFrom 4KiB', {
    setup: () => allocNativeCopy(payload4k),
    fn: (ptr) => Pointer.copyFrom(ptr, 4096),
    teardown: (ptr) => libc.symbols.free(ptr),
  });
  b.measure('Pointer.copyFrom 64KiB', {
    setup: () => allocNativeCopy(payload64k),
    fn: (ptr) => Pointer.copyFrom(ptr, 65536),
    teardown: (ptr) => libc.symbols.free(ptr),
  });
  b.measure('Pointer.copyFromInto 64B', {
    setup: () => allocNativeCopy(payload64),
    fn: (ptr) => Pointer.copyFromInto(dst64, ptr),
    teardown: (ptr) => libc.symbols.free(ptr),
  });
  b.measure('Pointer.copyFromInto 4KiB', {
    setup: () => allocNativeCopy(payload4k),
    fn: (ptr) => Pointer.copyFromInto(dst4k, ptr),
    teardown: (ptr) => libc.symbols.free(ptr),
  });
  b.measure('Pointer.copyFromInto 64KiB', {
    setup: () => allocNativeCopy(payload64k),
    fn: (ptr) => Pointer.copyFromInto(dst64k, ptr),
    teardown: (ptr) => libc.symbols.free(ptr),
  });
  b.measure('Pointer.copyTo 4KiB', {
    setup: () => allocNativeCopy(payload4k),
    fn: (ptr) => Pointer.copyTo(ptr, payload4k),
    teardown: (ptr) => libc.symbols.free(ptr),
  });
  b.measure('Pointer.view 4KiB (zero-copy)', {
    setup: () => allocNativeCopy(payload4k),
    fn(ptr) {
      const view = Pointer.view(ptr, 4096);
      return view.byteLength;
    },
    teardown: (ptr) => libc.symbols.free(ptr),
  });
});

bench('ffi cstr & readCStr', (b) => {
  b.measure('cstr 16B', () => cstr(str16));
  b.measure('cstr 128B', () => cstr(str128));
  b.measure('cstr 4KiB', () => cstr(str4k));
  b.measure('readCStr 16B', {
    setup: () => allocNativeCopy(cstr16),
    fn: (ptr) => readCStr(ptr),
    teardown: (ptr) => libc.symbols.free(ptr),
  });
  b.measure('readCStr 128B', {
    setup: () => allocNativeCopy(cstr128),
    fn: (ptr) => readCStr(ptr),
    teardown: (ptr) => libc.symbols.free(ptr),
  });
  b.measure('readCStr 4KiB', {
    setup: () => allocNativeCopy(cstr4k),
    fn: (ptr) => readCStr(ptr),
    teardown: (ptr) => libc.symbols.free(ptr),
  });
});

bench('ffi structType', (b) => {
  const buf = PointStruct.alloc();
  b.measure('structType.alloc', () => PointStruct.alloc());
  b.measure('structType.set + get', () => {
    PointStruct.set(buf, 'x', 1.5);
    PointStruct.set(buf, 'y', -2.5);
    PointStruct.set(buf, 'id', 42);
    return (
      (PointStruct.get(buf, 'x') as number) +
      (PointStruct.get(buf, 'y') as number) +
      (PointStruct.get(buf, 'id') as number)
    );
  });
});

bench('ffi FfiCallback', (b) => {
  const unsorted = new Int32Array([7, 2, 9, 1, 5, 8, 3, 6]);
  const work = new Int32Array(8);
  b.measure('qsort 8 i32 via FfiCallback', {
    setup() {
      const cb = new FfiCallback({ parameters: ['pointer', 'pointer'], result: 'i32' }, (a, b) => {
        const av = Pointer.readI32(a as NativePointer, 0) as number;
        const bv = Pointer.readI32(b as NativePointer, 0) as number;
        return av - bv;
      });
      return cb;
    },
    fn(cb) {
      work.set(unsorted);
      libc.symbols.qsort(work, work.length, 4, cb.pointer);
    },
    teardown(cb) {
      cb.close();
    },
  });
});
