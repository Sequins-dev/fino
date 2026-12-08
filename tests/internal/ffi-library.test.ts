/** internal:ffi/library — the native library registry and first-match search. */
import { describe, it } from 'fino:test/test';
import { LIBC } from 'internal:io/platform';
import {
  LIBRARIES,
  candidateLabel,
  describeFailure,
  describeFailures,
  libraryCandidates,
  loadFirst,
  openFirst,
  platformCandidates,
  type LibraryCandidate,
  type LibraryName,
  type LoadFailure,
} from 'internal:ffi/library';

const spec = {
  paths: { darwin: ['/opt/a.dylib', 'a.dylib'], linux: ['a.so.1'], default: ['a.dll'] },
} as const;

// Every search list, exactly. A change here changes which library a host loads.
const PINNED: Record<LibraryName, { darwin: LibraryCandidate[]; linux: LibraryCandidate[] }> = {
  zlib: {
    darwin: ['/usr/lib/libz.1.dylib', '/opt/homebrew/lib/libz.dylib', 'libz.dylib'],
    linux: ['libz.so.1', 'libz.so'],
  },
  brotlienc: {
    darwin: [
      '/opt/homebrew/lib/libbrotlienc.dylib',
      '/usr/local/lib/libbrotlienc.dylib',
      'libbrotlienc.dylib',
    ],
    linux: ['libbrotlienc.so.1', 'libbrotlienc.so'],
  },
  brotlidec: {
    darwin: [
      '/opt/homebrew/lib/libbrotlidec.dylib',
      '/usr/local/lib/libbrotlidec.dylib',
      'libbrotlidec.dylib',
    ],
    linux: ['libbrotlidec.so.1', 'libbrotlidec.so'],
  },
  zstd: {
    darwin: ['/opt/homebrew/lib/libzstd.dylib', '/usr/local/lib/libzstd.dylib', 'libzstd.dylib'],
    linux: ['libzstd.so.1', 'libzstd.so'],
  },
  lz4: {
    darwin: ['/opt/homebrew/lib/liblz4.dylib', '/usr/local/lib/liblz4.dylib', 'liblz4.dylib'],
    linux: ['liblz4.so.1', 'liblz4.so'],
  },
  snappy: {
    darwin: [
      '/opt/homebrew/lib/libsnappy.dylib',
      '/usr/local/lib/libsnappy.dylib',
      'libsnappy.dylib',
    ],
    linux: ['libsnappy.so.1', 'libsnappy.so'],
  },
  libcrypto: {
    darwin: [
      '/opt/homebrew/opt/openssl@4/lib/libcrypto.4.dylib',
      '/usr/local/opt/openssl@4/lib/libcrypto.4.dylib',
      '/opt/homebrew/lib/libcrypto.4.dylib',
      '/usr/local/lib/libcrypto.4.dylib',
      '/opt/homebrew/opt/openssl@3/lib/libcrypto.3.dylib',
      '/usr/local/opt/openssl@3/lib/libcrypto.3.dylib',
      '/opt/homebrew/lib/libcrypto.3.dylib',
      '/usr/local/lib/libcrypto.3.dylib',
      '/usr/local/lib/libcrypto.1.1.dylib',
    ],
    linux: [null, 'libcrypto.so.4', 'libcrypto.so.3', 'libcrypto.so.1.1', 'libcrypto.so'],
  },
  libssl: {
    darwin: [
      '/opt/homebrew/opt/openssl@4/lib/libssl.4.dylib',
      '/usr/local/opt/openssl@4/lib/libssl.4.dylib',
      '/opt/homebrew/lib/libssl.4.dylib',
      '/usr/local/lib/libssl.4.dylib',
      '/opt/homebrew/opt/openssl@3/lib/libssl.3.dylib',
      '/usr/local/opt/openssl@3/lib/libssl.3.dylib',
      '/opt/homebrew/lib/libssl.3.dylib',
      '/usr/local/lib/libssl.3.dylib',
      '/usr/local/lib/libssl.1.1.dylib',
    ],
    linux: [null, 'libssl.so.4', 'libssl.so.3', 'libssl.so.1.1', 'libssl.so'],
  },
  sqlite3: {
    darwin: [
      '/opt/homebrew/opt/sqlite/lib/libsqlite3.dylib',
      '/usr/local/opt/sqlite/lib/libsqlite3.dylib',
      '/opt/local/lib/libsqlite3.dylib',
      '/usr/lib/libsqlite3.dylib',
    ],
    linux: [
      'libsqlite3.so.0',
      '/usr/lib/x86_64-linux-gnu/libsqlite3.so.0',
      '/usr/lib/aarch64-linux-gnu/libsqlite3.so.0',
      '/usr/lib/libsqlite3.so.0',
      '/usr/local/lib/libsqlite3.so',
    ],
  },
  nghttp2: {
    darwin: [
      '/opt/homebrew/opt/libnghttp2/lib/libnghttp2.dylib',
      '/opt/homebrew/lib/libnghttp2.dylib',
      '/usr/local/lib/libnghttp2.dylib',
      '/opt/local/lib/libnghttp2.dylib',
    ],
    linux: [
      null,
      'libnghttp2.so.14',
      '/usr/lib/x86_64-linux-gnu/libnghttp2.so.14',
      '/usr/lib/aarch64-linux-gnu/libnghttp2.so.14',
      '/usr/lib/libnghttp2.so.14',
      '/usr/local/lib/libnghttp2.so',
    ],
  },
  nghttp3: {
    darwin: [
      '/opt/homebrew/opt/libnghttp3/lib/libnghttp3.dylib',
      '/opt/homebrew/lib/libnghttp3.dylib',
      '/usr/local/lib/libnghttp3.dylib',
      '/opt/local/lib/libnghttp3.dylib',
    ],
    linux: [
      null,
      'libnghttp3.so.9',
      'libnghttp3.so',
      '/usr/lib64/libnghttp3.so.9',
      '/usr/lib/x86_64-linux-gnu/libnghttp3.so',
      '/usr/lib/aarch64-linux-gnu/libnghttp3.so',
      '/usr/lib/libnghttp3.so',
      '/usr/local/lib/libnghttp3.so',
    ],
  },
  ngtcp2: {
    darwin: [
      '/opt/homebrew/opt/libngtcp2/lib/libngtcp2.dylib',
      '/opt/homebrew/lib/libngtcp2.dylib',
      '/usr/local/opt/libngtcp2/lib/libngtcp2.dylib',
      '/usr/local/lib/libngtcp2.dylib',
      '/opt/local/lib/libngtcp2.dylib',
    ],
    linux: [
      null,
      'libngtcp2.so.16',
      'libngtcp2.so',
      '/usr/lib/x86_64-linux-gnu/libngtcp2.so.16',
      '/usr/lib/aarch64-linux-gnu/libngtcp2.so.16',
      '/usr/local/lib/libngtcp2.so',
    ],
  },
  ngtcp2_crypto_ossl: {
    darwin: [
      '/opt/homebrew/opt/libngtcp2/lib/libngtcp2_crypto_ossl.dylib',
      '/opt/homebrew/lib/libngtcp2_crypto_ossl.dylib',
      '/usr/local/opt/libngtcp2/lib/libngtcp2_crypto_ossl.dylib',
      '/usr/local/lib/libngtcp2_crypto_ossl.dylib',
      '/opt/local/lib/libngtcp2_crypto_ossl.dylib',
    ],
    linux: [
      null,
      'libngtcp2_crypto_ossl.so.0',
      'libngtcp2_crypto_ossl.so',
      '/usr/lib/x86_64-linux-gnu/libngtcp2_crypto_ossl.so.0',
      '/usr/lib/aarch64-linux-gnu/libngtcp2_crypto_ossl.so.0',
      '/usr/local/lib/libngtcp2_crypto_ossl.so',
    ],
  },
  ngtcp2_crypto_gnutls: {
    darwin: [
      '/opt/homebrew/opt/libngtcp2/lib/libngtcp2_crypto_gnutls.dylib',
      '/opt/homebrew/lib/libngtcp2_crypto_gnutls.dylib',
      '/usr/local/opt/libngtcp2/lib/libngtcp2_crypto_gnutls.dylib',
      '/usr/local/lib/libngtcp2_crypto_gnutls.dylib',
      '/opt/local/lib/libngtcp2_crypto_gnutls.dylib',
    ],
    linux: [
      'libngtcp2_crypto_gnutls.so.8',
      'libngtcp2_crypto_gnutls.so.2',
      'libngtcp2_crypto_gnutls.so',
      '/usr/lib/x86_64-linux-gnu/libngtcp2_crypto_gnutls.so.8',
      '/usr/lib/aarch64-linux-gnu/libngtcp2_crypto_gnutls.so.8',
      '/usr/lib/x86_64-linux-gnu/libngtcp2_crypto_gnutls.so.2',
      '/usr/lib/aarch64-linux-gnu/libngtcp2_crypto_gnutls.so.2',
      '/usr/local/lib/libngtcp2_crypto_gnutls.so',
    ],
  },
  gnutls: {
    darwin: [
      '/opt/homebrew/opt/gnutls/lib/libgnutls.dylib',
      '/opt/homebrew/lib/libgnutls.dylib',
      '/usr/local/opt/gnutls/lib/libgnutls.dylib',
      '/usr/local/lib/libgnutls.dylib',
      '/opt/local/lib/libgnutls.dylib',
    ],
    linux: [
      'libgnutls.so.30',
      'libgnutls.so',
      '/usr/lib/x86_64-linux-gnu/libgnutls.so.30',
      '/usr/lib/aarch64-linux-gnu/libgnutls.so.30',
      '/usr/local/lib/libgnutls.so',
    ],
  },
  vulkan: {
    darwin: [
      'libvulkan.so.1',
      'libvulkan.1.dylib',
      '/usr/local/lib/libvulkan.1.dylib',
      '/opt/homebrew/lib/libvulkan.1.dylib',
    ],
    linux: [
      'libvulkan.so.1',
      'libvulkan.1.dylib',
      '/usr/local/lib/libvulkan.1.dylib',
      '/opt/homebrew/lib/libvulkan.1.dylib',
    ],
  },
  blas: {
    darwin: ['/System/Library/Frameworks/Accelerate.framework/Accelerate'],
    linux: ['libopenblas.so.0', 'libopenblas.so', 'libcblas.so.3', 'libblas.so.3'],
  },
  llama: {
    darwin: ['libllama.dylib', '/opt/homebrew/lib/libllama.dylib', '/usr/local/lib/libllama.dylib'],
    linux: [
      'libllama.so',
      '/usr/local/lib/libllama.so',
      '/usr/lib/libllama.so',
      '/usr/lib/x86_64-linux-gnu/libllama.so',
      '/usr/lib/aarch64-linux-gnu/libllama.so',
    ],
  },
  ggml: {
    darwin: ['libggml.dylib', '/opt/homebrew/lib/libggml.dylib', '/usr/local/lib/libggml.dylib'],
    linux: [
      'libggml.so',
      '/usr/local/lib/libggml.so',
      '/usr/lib/libggml.so',
      '/usr/lib/x86_64-linux-gnu/libggml.so',
      '/usr/lib/aarch64-linux-gnu/libggml.so',
    ],
  },
};

describe('libraryCandidates', () => {
  it('pins every library search list on macOS and Linux', (t) => {
    t.deepEqual(
      Object.keys(PINNED).sort(),
      Object.keys(LIBRARIES).sort(),
      'every library is pinned',
    );
    for (const name of Object.keys(PINNED) as LibraryName[]) {
      for (const platform of ['darwin', 'linux'] as const) {
        t.deepEqual(
          libraryCandidates(name, platform, {}),
          PINNED[name][platform],
          `${name} on ${platform}`,
        );
      }
    }
  });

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

  it('labels the process image the same way for a single attempt', (t) => {
    t.equal(candidateLabel(null), '(process)');
    t.equal(candidateLabel('libx.so'), 'libx.so');
    t.equal(describeFailure({ candidate: null, error: new Error('gone') }), '(process): gone');
  });
});
