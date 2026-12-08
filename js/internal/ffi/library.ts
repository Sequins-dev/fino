/**
 * internal:ffi/library — where optional native libraries live, and opening
 * the first one that loads.
 *
 * `LIBRARIES` is the single registry of search paths for the system libraries
 * builtins bind through `fino:ffi`. Each entry lists candidates per platform,
 * most specific first, plus any environment variables that add to or replace
 * them. A `null` candidate names the running process image, so a library
 * linked into the binary wins over a system copy.
 *
 * `loadFirst` is the generic search: it tries each candidate with a caller's
 * loader and keeps the first that succeeds. A loader may decline a candidate
 * that opened but is unusable by returning `null`; a thrown error is reported
 * as a failed attempt and the search continues. `openFirst` composes it with
 * `dlopen` for the common case. Neither throws when nothing loads: optional
 * libraries are an answer, and callers decide how to report their absence,
 * using `describeFailures` to list what was tried.
 *
 * Opened handles stay process-global like any `dlopen` handle.
 *
 * ```ts no_run
 * import { libraryCandidates, openFirst } from 'internal:ffi/library';
 *
 * const zstd = openFirst(libraryCandidates('zstd'), {
 *   ZSTD_versionNumber: { parameters: [], result: 'u32' },
 * });
 * ```
 *
 * @internal
 */
import { dlopen, type DynamicLibrary, type NativeSymbolMap } from 'fino:ffi';
import { env as processEnv, os } from 'internal:process';

/** A path or name `dlopen` accepts; `null` is the running process image. @internal */
export type LibraryCandidate = string | null;

/**
 * Where one library may be installed.
 *
 * `paths` is keyed by `internal:process` `os` value; `default` covers any
 * platform without its own list. `env` names variables read in order: with
 * `prepend` each non-empty value is tried before the platform list, and with
 * `replace` the first non-empty value is the only candidate.
 *
 * @internal
 */
export interface LibrarySpec {
  readonly paths: Readonly<Record<string, readonly LibraryCandidate[]>>;
  readonly env?: { readonly names: readonly string[]; readonly mode: 'prepend' | 'replace' };
}

/** One candidate that failed to load, and why. @internal */
export interface LoadFailure {
  readonly candidate: LibraryCandidate;
  readonly error: unknown;
}

/** The value a candidate produced, and which candidate it was. @internal */
export interface Loaded<T> {
  readonly value: T;
  readonly candidate: LibraryCandidate;
}

const libnames = (stem: string, linux: readonly LibraryCandidate[]): LibrarySpec => ({
  paths: {
    darwin: [`/opt/homebrew/lib/${stem}.dylib`, `/usr/local/lib/${stem}.dylib`, `${stem}.dylib`],
    default: linux,
  },
});

/**
 * Search paths for every optional system library a builtin binds.
 *
 * macOS lists cover Homebrew on arm64 (`/opt/homebrew`) and x86-64
 * (`/usr/local`), and MacPorts (`/opt/local`) where a library is commonly
 * installed there. Linux lists prefer versioned sonames, then the unversioned
 * development link, then multiarch directories. OpenSSL never falls back to a
 * bare name on macOS: dyld aborts when an unversioned system libcrypto or
 * libssl is loaded, and Homebrew keeps OpenSSL keg-only, so its opt paths come
 * before global links.
 *
 * @internal
 */
export const LIBRARIES = {
  zlib: {
    paths: {
      darwin: ['/usr/lib/libz.1.dylib', '/opt/homebrew/lib/libz.dylib', 'libz.dylib'],
      default: ['libz.so.1', 'libz.so'],
    },
  },
  brotlienc: libnames('libbrotlienc', ['libbrotlienc.so.1', 'libbrotlienc.so']),
  brotlidec: libnames('libbrotlidec', ['libbrotlidec.so.1', 'libbrotlidec.so']),
  zstd: libnames('libzstd', ['libzstd.so.1', 'libzstd.so']),
  lz4: libnames('liblz4', ['liblz4.so.1', 'liblz4.so']),
  snappy: libnames('libsnappy', ['libsnappy.so.1', 'libsnappy.so']),
  libcrypto: {
    paths: {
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
      default: [null, 'libcrypto.so.4', 'libcrypto.so.3', 'libcrypto.so.1.1', 'libcrypto.so'],
    },
  },
  libssl: {
    paths: {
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
      default: [null, 'libssl.so.4', 'libssl.so.3', 'libssl.so.1.1', 'libssl.so'],
    },
  },
  sqlite3: {
    paths: {
      darwin: [
        '/opt/homebrew/opt/sqlite/lib/libsqlite3.dylib',
        '/usr/local/opt/sqlite/lib/libsqlite3.dylib',
        '/opt/local/lib/libsqlite3.dylib',
        '/usr/lib/libsqlite3.dylib',
      ],
      default: [
        'libsqlite3.so.0',
        '/usr/lib/x86_64-linux-gnu/libsqlite3.so.0',
        '/usr/lib/aarch64-linux-gnu/libsqlite3.so.0',
        '/usr/lib/libsqlite3.so.0',
        '/usr/local/lib/libsqlite3.so',
      ],
    },
    env: { names: ['FINO_SQLITE_LIBRARY'], mode: 'prepend' },
  },
  nghttp2: {
    paths: {
      darwin: [
        '/opt/homebrew/opt/libnghttp2/lib/libnghttp2.dylib',
        '/opt/homebrew/lib/libnghttp2.dylib',
        '/usr/local/lib/libnghttp2.dylib',
        '/opt/local/lib/libnghttp2.dylib',
      ],
      default: [
        null,
        'libnghttp2.so.14',
        '/usr/lib/x86_64-linux-gnu/libnghttp2.so.14',
        '/usr/lib/aarch64-linux-gnu/libnghttp2.so.14',
        '/usr/lib/libnghttp2.so.14',
        '/usr/local/lib/libnghttp2.so',
      ],
    },
  },
  nghttp3: {
    paths: {
      darwin: [
        '/opt/homebrew/opt/libnghttp3/lib/libnghttp3.dylib',
        '/opt/homebrew/lib/libnghttp3.dylib',
        '/usr/local/lib/libnghttp3.dylib',
        '/opt/local/lib/libnghttp3.dylib',
      ],
      default: [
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
  },
  ngtcp2: {
    paths: {
      darwin: [
        '/opt/homebrew/opt/libngtcp2/lib/libngtcp2.dylib',
        '/opt/homebrew/lib/libngtcp2.dylib',
        '/usr/local/opt/libngtcp2/lib/libngtcp2.dylib',
        '/usr/local/lib/libngtcp2.dylib',
        '/opt/local/lib/libngtcp2.dylib',
      ],
      default: [
        null,
        'libngtcp2.so.16',
        'libngtcp2.so',
        '/usr/lib/x86_64-linux-gnu/libngtcp2.so.16',
        '/usr/lib/aarch64-linux-gnu/libngtcp2.so.16',
        '/usr/local/lib/libngtcp2.so',
      ],
    },
  },
  ngtcp2_crypto_ossl: {
    paths: {
      darwin: [
        '/opt/homebrew/opt/libngtcp2/lib/libngtcp2_crypto_ossl.dylib',
        '/opt/homebrew/lib/libngtcp2_crypto_ossl.dylib',
        '/usr/local/opt/libngtcp2/lib/libngtcp2_crypto_ossl.dylib',
        '/usr/local/lib/libngtcp2_crypto_ossl.dylib',
        '/opt/local/lib/libngtcp2_crypto_ossl.dylib',
      ],
      default: [
        null,
        'libngtcp2_crypto_ossl.so.0',
        'libngtcp2_crypto_ossl.so',
        '/usr/lib/x86_64-linux-gnu/libngtcp2_crypto_ossl.so.0',
        '/usr/lib/aarch64-linux-gnu/libngtcp2_crypto_ossl.so.0',
        '/usr/local/lib/libngtcp2_crypto_ossl.so',
      ],
    },
  },
  ngtcp2_crypto_gnutls: {
    paths: {
      darwin: [
        '/opt/homebrew/opt/libngtcp2/lib/libngtcp2_crypto_gnutls.dylib',
        '/opt/homebrew/lib/libngtcp2_crypto_gnutls.dylib',
        '/usr/local/opt/libngtcp2/lib/libngtcp2_crypto_gnutls.dylib',
        '/usr/local/lib/libngtcp2_crypto_gnutls.dylib',
        '/opt/local/lib/libngtcp2_crypto_gnutls.dylib',
      ],
      default: [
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
  },
  gnutls: {
    paths: {
      darwin: [
        '/opt/homebrew/opt/gnutls/lib/libgnutls.dylib',
        '/opt/homebrew/lib/libgnutls.dylib',
        '/usr/local/opt/gnutls/lib/libgnutls.dylib',
        '/usr/local/lib/libgnutls.dylib',
        '/opt/local/lib/libgnutls.dylib',
      ],
      default: [
        'libgnutls.so.30',
        'libgnutls.so',
        '/usr/lib/x86_64-linux-gnu/libgnutls.so.30',
        '/usr/lib/aarch64-linux-gnu/libgnutls.so.30',
        '/usr/local/lib/libgnutls.so',
      ],
    },
  },
  vulkan: {
    // One list on every platform: the loader's name differs by OS, and a
    // name that does not exist on this one simply fails to open.
    paths: {
      default: [
        'libvulkan.so.1',
        'libvulkan.1.dylib',
        '/usr/local/lib/libvulkan.1.dylib',
        '/opt/homebrew/lib/libvulkan.1.dylib',
      ],
    },
    env: { names: ['FINO_VULKAN_LIBRARY'], mode: 'replace' },
  },
  blas: {
    paths: {
      darwin: ['/System/Library/Frameworks/Accelerate.framework/Accelerate'],
      default: ['libopenblas.so.0', 'libopenblas.so', 'libcblas.so.3', 'libblas.so.3'],
    },
  },
  llama: {
    paths: {
      darwin: [
        'libllama.dylib',
        '/opt/homebrew/lib/libllama.dylib',
        '/usr/local/lib/libllama.dylib',
      ],
      linux: [
        'libllama.so',
        '/usr/local/lib/libllama.so',
        '/usr/lib/libllama.so',
        '/usr/lib/x86_64-linux-gnu/libllama.so',
        '/usr/lib/aarch64-linux-gnu/libllama.so',
      ],
      default: ['llama.dll'],
    },
    env: { names: ['LLAMA_CPP_LIBRARY', 'FINO_LLAMA_LIBRARY'], mode: 'prepend' },
  },
  ggml: {
    paths: {
      darwin: ['libggml.dylib', '/opt/homebrew/lib/libggml.dylib', '/usr/local/lib/libggml.dylib'],
      linux: [
        'libggml.so',
        '/usr/local/lib/libggml.so',
        '/usr/lib/libggml.so',
        '/usr/lib/x86_64-linux-gnu/libggml.so',
        '/usr/lib/aarch64-linux-gnu/libggml.so',
      ],
    },
  },
} as const satisfies Record<string, LibrarySpec>;

/** A library the registry knows how to find. @internal */
export type LibraryName = keyof typeof LIBRARIES;

/**
 * The platform search list for `spec`, ignoring environment overrides.
 *
 * @internal
 */
export function platformCandidates(spec: LibrarySpec, platform: string = os): LibraryCandidate[] {
  return [...(spec.paths[platform] ?? spec.paths.default ?? [])];
}

/**
 * The candidates to try for a library, in order, including environment
 * overrides. `name` is a registry key or an explicit spec; `platform` and
 * `environment` default to this process.
 *
 * @internal
 */
export function libraryCandidates(
  name: LibraryName | LibrarySpec,
  platform: string = os,
  environment: Readonly<Record<string, string | undefined>> = processEnv,
): LibraryCandidate[] {
  const spec: LibrarySpec = typeof name === 'string' ? LIBRARIES[name] : name;
  const platformList = platformCandidates(spec, platform);
  if (spec.env === undefined) return platformList;
  const overrides: string[] = [];
  for (const variable of spec.env.names) {
    const value = environment[variable];
    if (value) overrides.push(value);
  }
  if (spec.env.mode === 'replace') return overrides.length > 0 ? [overrides[0]!] : platformList;
  return [...overrides, ...platformList];
}

/**
 * Try `load` on each candidate in order and keep the first value it returns.
 *
 * `load` returns `null` to decline a candidate without recording a failure,
 * for example a library that opened but is the wrong build. A thrown error is
 * passed to `onFailure` and the search moves on. Returns `null` when no
 * candidate produced a value.
 *
 * @internal
 */
export function loadFirst<T, C extends LibraryCandidate = LibraryCandidate>(
  candidates: Iterable<C>,
  load: (candidate: C) => T | null,
  onFailure?: (failure: LoadFailure) => void,
): Loaded<T> | null {
  for (const candidate of candidates) {
    let value: T | null;
    try {
      value = load(candidate);
    } catch (error) {
      onFailure?.({ candidate, error });
      continue;
    }
    if (value !== null) return { value, candidate };
  }
  return null;
}

/**
 * Open the first candidate that `dlopen` accepts with every symbol in
 * `symbols`, or return `null`. A candidate missing a symbol counts as a
 * failure, like one that does not exist.
 *
 * @internal
 */
export function openFirst<TSymbols extends NativeSymbolMap>(
  candidates: Iterable<LibraryCandidate>,
  symbols: TSymbols,
  onFailure?: (failure: LoadFailure) => void,
): Loaded<DynamicLibrary<TSymbols>> | null {
  return loadFirst(candidates, (candidate) => dlopen(candidate, symbols), onFailure);
}

/**
 * Render failed attempts as `candidate: message` entries joined by `; `, with
 * the process image shown as `(process)`.
 *
 * @internal
 */
export function describeFailures(failures: readonly LoadFailure[]): string {
  return failures.map(describeFailure).join('; ');
}

/** Name a candidate in messages; the process image is `(process)`. @internal */
export function candidateLabel(candidate: LibraryCandidate): string {
  return candidate ?? '(process)';
}

/** Render one failed attempt as `candidate: message`. @internal */
export function describeFailure({ candidate, error }: LoadFailure): string {
  const message = error instanceof Error ? error.message : String(error);
  return `${candidateLabel(candidate)}: ${message}`;
}
