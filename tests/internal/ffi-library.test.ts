/** internal:ffi/library — the native library registry and first-match search. */
import { describe, it } from 'fino:test/test';
import { LIBC } from 'internal:io/platform';
import {
  LIBRARIES,
  describeFailures,
  libraryCandidates,
  loadFirst,
  openFirst,
  platformCandidates,
  type LibraryCandidate,
  type LoadFailure,
} from 'internal:ffi/library';

const spec = {
  paths: { darwin: ['/opt/a.dylib', 'a.dylib'], linux: ['a.so.1'], default: ['a.dll'] },
} as const;

describe('libraryCandidates', () => {
  it('selects the platform list, falling back to default', (t) => {
    t.deepEqual(libraryCandidates(spec, 'darwin', {}), ['/opt/a.dylib', 'a.dylib']);
    t.deepEqual(libraryCandidates(spec, 'linux', {}), ['a.so.1']);
    t.deepEqual(libraryCandidates(spec, 'freebsd', {}), ['a.dll']);
    t.deepEqual(platformCandidates({ paths: { darwin: ['x'] } }, 'linux'), [], 'no list is empty');
  });

  it('returns a copy callers may change', (t) => {
    const first = libraryCandidates('zstd', 'linux', {});
    first.push('extra');
    t.deepEqual(libraryCandidates('zstd', 'linux', {}), ['libzstd.so.1', 'libzstd.so']);
  });

  it('prepends set overrides in declaration order and skips empty ones', (t) => {
    const env = { LLAMA_CPP_LIBRARY: '/a/libllama.so', FINO_LLAMA_LIBRARY: '/b/libllama.so' };
    const linux = libraryCandidates('llama', 'linux', env);
    t.deepEqual(linux.slice(0, 3), ['/a/libllama.so', '/b/libllama.so', 'libllama.so']);
    t.deepEqual(
      libraryCandidates('llama', 'linux', { LLAMA_CPP_LIBRARY: '', FINO_LLAMA_LIBRARY: '/b' })[0],
      '/b',
    );
    t.deepEqual(libraryCandidates('llama', 'win32', {}), ['llama.dll']);
    t.deepEqual(libraryCandidates('sqlite3', 'darwin', { FINO_SQLITE_LIBRARY: '/x.dylib' }), [
      '/x.dylib',
      '/opt/homebrew/opt/sqlite/lib/libsqlite3.dylib',
      '/usr/local/opt/sqlite/lib/libsqlite3.dylib',
      '/opt/local/lib/libsqlite3.dylib',
      '/usr/lib/libsqlite3.dylib',
    ]);
  });

  it('lets a replace override stand alone', (t) => {
    t.deepEqual(libraryCandidates('vulkan', 'linux', { FINO_VULKAN_LIBRARY: '/v.so' }), ['/v.so']);
    t.deepEqual(
      libraryCandidates('vulkan', 'darwin', { FINO_VULKAN_LIBRARY: '' }),
      platformCandidates(LIBRARIES.vulkan, 'darwin'),
      'an empty override is unset',
    );
  });

  it('keeps the established search orders', (t) => {
    t.deepEqual(libraryCandidates('zlib', 'darwin', {}), [
      '/usr/lib/libz.1.dylib',
      '/opt/homebrew/lib/libz.dylib',
      'libz.dylib',
    ]);
    t.deepEqual(libraryCandidates('brotlidec', 'darwin', {}), [
      '/opt/homebrew/lib/libbrotlidec.dylib',
      '/usr/local/lib/libbrotlidec.dylib',
      'libbrotlidec.dylib',
    ]);
    t.deepEqual(libraryCandidates('libssl', 'linux', {}), [
      null,
      'libssl.so.4',
      'libssl.so.3',
      'libssl.so.1.1',
      'libssl.so',
    ]);
    t.deepEqual(libraryCandidates('ggml', 'win32', {}), [], 'ggml has no default list');
  });

  it('never tries an unversioned OpenSSL name on macOS', (t) => {
    for (const name of ['libcrypto', 'libssl'] as const) {
      for (const candidate of libraryCandidates(name, 'darwin', {})) {
        t.ok(candidate !== null && /\/lib\w+\.\d[\d.]*\.dylib$/.test(candidate), String(candidate));
      }
    }
  });
});

describe('loadFirst', () => {
  it('tries candidates in order and stops at the first value', (t) => {
    const tried: LibraryCandidate[] = [];
    const failures: LoadFailure[] = [];
    const loaded = loadFirst(
      ['missing', null, 'second', 'third'],
      (candidate) => {
        tried.push(candidate);
        if (candidate === 'missing') throw new Error('not found');
        if (candidate === null) return null;
        return `opened ${candidate}`;
      },
      (failure) => failures.push(failure),
    );
    t.deepEqual(loaded, { value: 'opened second', candidate: 'second' });
    t.deepEqual(tried, ['missing', null, 'second'], 'later candidates are not tried');
    t.equal(failures.length, 1, 'a declined candidate is not a failure');
    t.equal(failures[0]!.candidate, 'missing');
    t.equal((failures[0]!.error as Error).message, 'not found');
  });

  it('returns null when nothing loads, after trying everything', (t) => {
    const failures: LoadFailure[] = [];
    const loaded = loadFirst(
      ['a', 'b'],
      (candidate) => {
        throw new Error(`no ${candidate}`);
      },
      (failure) => failures.push(failure),
    );
    t.equal(loaded, null);
    t.deepEqual(
      failures.map((failure) => failure.candidate),
      ['a', 'b'],
    );
    t.equal(
      loadFirst([], () => 1),
      null,
      'no candidates load nothing',
    );
  });

  it('keeps searching without a failure observer', (t) => {
    const loaded = loadFirst(['a', 'b'], (candidate) => {
      if (candidate === 'a') throw new Error('no a');
      return candidate;
    });
    t.deepEqual(loaded, { value: 'b', candidate: 'b' });
  });
});

describe('openFirst', () => {
  const getpid = { getpid: { parameters: [], result: 'i32' } } as const;

  it('opens the first candidate that binds every symbol', (t) => {
    const failures: LoadFailure[] = [];
    const opened = openFirst(['/nonexistent/libnothing.so', LIBC], getpid, (failure) =>
      failures.push(failure),
    );
    t.ok(opened !== null);
    t.equal(opened!.candidate, LIBC);
    t.ok(Number(opened!.value.symbols.getpid()) > 0);
    t.deepEqual(
      failures.map((failure) => failure.candidate),
      ['/nonexistent/libnothing.so'],
    );
  });

  it('treats a missing symbol as a failed candidate', (t) => {
    const failures: LoadFailure[] = [];
    const opened = openFirst(
      [LIBC],
      { fino_no_such_symbol: { parameters: [], result: 'i32' } },
      (failure) => failures.push(failure),
    );
    t.equal(opened, null);
    t.equal(failures.length, 1);
    t.equal(failures[0]!.candidate, LIBC);
    t.ok(failures[0]!.error instanceof Error);
  });
});

describe('describeFailures', () => {
  it('lists each attempt with its reason', (t) => {
    t.equal(
      describeFailures([
        { candidate: '/a.so', error: new Error('not found') },
        { candidate: null, error: 'no symbol' },
      ]),
      '/a.so: not found; (process): no symbol',
    );
    t.equal(describeFailures([]), '');
  });
});
