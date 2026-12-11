/** The internal:io family boundary between builtins and host I/O. */
import { describe, it } from 'fino:test/test';
import { Realm, ImportMap } from 'fino:realm';
import { mintEntryToken } from 'internal:realm-native';
import { normaliseRules } from 'internal:realm/entry-authority';
import { DiskFileSystem } from 'fino:file';

const decoder = new TextDecoder();
const JS_ROOT = new URL('../../js/', import.meta.url).pathname;

// Builtins that may bind the C library outside internal:io, and why. Anything
// else reaching host I/O must go through a family so simulations can close it.
const DIRECT_LIBC_ALLOWED: Record<string, string> = {
  'internal/runtime/epoll.ts': 'readiness backend',
  'internal/runtime/io_uring.ts': 'readiness backend',
  'internal/runtime/kqueue.ts': 'readiness backend',
  'internal/runtime/poll.ts': 'readiness backend',
  'internal/runtime/host-libc.ts': 'diagnostic output and processor count',
  'internal/runtime/output-capture.ts': 'fino test CLI output capture',
};

// The one module that reads errno; every other caller goes through readErrno.
const ERRNO_READER = 'internal/io/platform.ts';
// Re-deriving the errno symbol name, or reaching the bound getter through a
// library's symbols in any form, re-implements it. Family declarations bind
// the symbol as an object key and stay allowed.
const ERRNO_GETTER =
  /['"](?:__error|__errno_location)['"]|\.(?:__error|__errno_location)\b|\bsymbols\s*(?:\?\.)?\[\s*errnoFn\s*\]/;
// Only the io families and allowed direct-libc runtime modules declare the
// errno getter, so only they may name errnoFn.
const ERRNO_SYMBOL = /\berrnoFn\b/;
const IO_FAMILIES = 'internal/io/';
// Opening a C library by name, directly or through internal:ffi/library.
const OPENS_LIBRARY = /\b(?:dlopen|openFirst|loadFirst)\(/;
const NAMES_LIBC = /libSystem|libc\.so|\bLIBC\b/;

async function sources(fs: DiskFileSystem, dir: string, prefix = ''): Promise<string[]> {
  const found: string[] = [];
  for (const entry of await (await fs.dir(dir)).entries()) {
    const relative = `${prefix}${entry.name}`;
    if (entry.isDirectory()) {
      found.push(...(await sources(fs, `${dir}${entry.name}/`, `${relative}/`)));
    } else if (/\.tsx?$/.test(entry.name)) {
      found.push(relative);
    }
  }
  return found;
}

describe('internal:io families', () => {
  it('carry every stream byte transfer, so a replacement observes them all', async (t) => {
    // fstat is answered for a real regular file so the reader reads without
    // waiting for readiness; every byte then comes from this replacement.
    const stream = `
      import { lib as file } from 'internal:io/file';
      const bytes = (b) => (ArrayBuffer.isView(b) ? new Uint8Array(b.buffer, b.byteOffset, b.byteLength) : new Uint8Array(b));
      export const calls = [];
      export const lib = { symbols: {
        fstat(fd, buffer) { calls.push(['fstat', fd]); return file.symbols.fstat(fd, buffer); },
        fcntl(fd) { calls.push(['fcntl', fd]); return 0; },
        read(fd, buffer, length) {
          calls.push(['read', fd, length]);
          bytes(buffer).set([4, 5]);
          return 2;
        },
        write(fd, buffer, length) {
          calls.push(['write', fd, ...bytes(buffer).subarray(0, length)]);
          return length;
        },
      }};
    `;
    const entry = `
      import { FdReader, FdWriter } from 'internal:stream';
      import { calls } from 'internal:io/stream';
      import { lib as file } from 'internal:io/file';
      export default async function (path) {
        const name = new TextEncoder().encode(path + '\\0');
        const fd = file.symbols.open(name.buffer, 0, 0);
        try {
          const reader = new FdReader(fd, () => {});
          const writer = new FdWriter(fd, () => {});
          const buffer = new Uint8Array([9, 9, 9, 9]);
          const read = await reader.readInto(buffer.subarray(1, 3));
          await writer.write(new Uint8Array([7, 8]));
          await writer.flush();
          return { fd, buffer: [...buffer], count: read.value, calls };
        } finally {
          file.symbols.close(fd);
        }
      }
    `;
    // Realm-authored source carries its author's import authority, never a
    // builtin's, so the replacement and probe take file identities that this
    // test runner lets reach internal:* modules.
    // Replacing a private builtin takes a builtin's entry token.
    const replacement = new URL('./io-stream-replacement.ts', import.meta.url).pathname;
    const specifier = new URL('./io-probe.ts', import.meta.url).pathname;
    const overrides = ImportMap.inherit([
      {
        pattern: 'internal:io/stream',
        directive: { type: 'remap', target: replacement },
      },
      {
        pattern: replacement,
        directive: { type: 'source', code: stream, source_map: '' },
      },
    ]);
    using realm = Realm.fromSource(entry, {
      specifier,
      entryToken: mintEntryToken('test-rules', specifier, normaliseRules(overrides.toRules())),
    });
    const result = (await realm.call(new URL(import.meta.url).pathname)) as {
      fd: number;
      buffer: number[];
      count: number;
      calls: [string, ...number[]][];
    };
    t.ok(result.fd >= 0, 'the probe opened its descriptor');
    t.deepEqual(result.buffer, [9, 4, 5, 9], 'readInto fills only the caller view');
    t.equal(result.count, 2);
    t.ok(
      result.calls.some(([op, fd]) => op === 'read' && fd === result.fd),
      'reads reach the replacement',
    );
    t.ok(
      result.calls.some((call) => call[0] === 'write' && call[2] === 7 && call[3] === 8),
      'writes reach the replacement',
    );
  });

  it('are the only builtins that bind the C library for host I/O', async (t) => {
    const fs = new DiskFileSystem();
    const unexpected: string[] = [];
    for (const file of await sources(fs, JS_ROOT)) {
      if (file.startsWith('internal/io/') || file in DIRECT_LIBC_ALLOWED) continue;
      const text = decoder.decode(await fs.readFile(`${JS_ROOT}${file}`));
      if (OPENS_LIBRARY.test(text) && NAMES_LIBC.test(text)) {
        unexpected.push(file);
      }
    }
    t.deepEqual(unexpected, [], 'bind host libc through an internal:io family');
  });

  it('read errno only through internal:io/platform', async (t) => {
    const fs = new DiskFileSystem();
    const unexpected: string[] = [];
    for (const file of await sources(fs, JS_ROOT)) {
      if (file === ERRNO_READER) continue;
      const text = decoder.decode(await fs.readFile(`${JS_ROOT}${file}`));
      const namesSymbol =
        !file.startsWith(IO_FAMILIES) && !(file in DIRECT_LIBC_ALLOWED) && ERRNO_SYMBOL.test(text);
      if (ERRNO_GETTER.test(text) || namesSymbol) unexpected.push(file);
    }
    t.deepEqual(unexpected, [], 'call readErrno(lib) instead of re-deriving the errno getter');
  });

  it('recognize the patterns they guard against', (t) => {
    t.ok(ERRNO_GETTER.test("const errnoFn = os === 'darwin' ? '__error' : '__errno_location';"));
    t.ok(ERRNO_GETTER.test('return Pointer.readI32(lib.symbols.__errno_location(), 0);'));
    t.ok(ERRNO_GETTER.test('Pointer.readI32(lib.symbols[errnoFn]!() as ArrayBuffer, 0)'));
    t.notOk(ERRNO_GETTER.test('  __errno_location: { parameters: [], result: "pointer" },'));
    t.notOk(ERRNO_GETTER.test('  [errnoFn]: { parameters: [], result: "pointer" },'));
    t.ok(ERRNO_GETTER.test('const getErrno = lib.symbols[errnoFn] as () => object;'));
    t.ok(ERRNO_GETTER.test('const getErrno = lib.symbols?.[ errnoFn ];'));
    t.ok(ERRNO_GETTER.test('const { __error } = lib.symbols; f(lib.symbols.__error);'));
    t.ok(ERRNO_SYMBOL.test("import { LIBC, errnoFn } from 'internal:io/platform';"));
    t.notOk(ERRNO_SYMBOL.test('return readErrno(lib);'));
    t.ok(OPENS_LIBRARY.test("openFirst(['libc.so.6'], symbols)"));
    t.ok(OPENS_LIBRARY.test('const lib = dlopen(LIBC, {'));
  });

  it('let a Realm replace the monotonic clock behind performance', async (t) => {
    // Each reading advances 5ms, so performance.now() reports exactly the
    // replacement's elapsed time since the platform clock was installed.
    const clock = `
      let ticks = 0;
      export function monotonicNanos() { ticks += 1; return ticks * 5e6; }
    `;
    const entry = `
      export default function () {
        const first = performance.now();
        const second = performance.now();
        return [first, second];
      }
    `;
    const specifier = 'io-clock-probe';
    const overrides = ImportMap.inherit([
      {
        pattern: 'internal:io/clock',
        directive: { type: 'source', code: clock, source_map: '' },
      },
    ]);
    using realm = Realm.fromSource(entry, {
      specifier,
      entryToken: mintEntryToken('test-rules', specifier, normaliseRules(overrides.toRules())),
    });
    const [first, second] = (await realm.call()) as [number, number];
    t.equal(second - first, 5, 'performance.now() reads the replacement clock');
  });
});
