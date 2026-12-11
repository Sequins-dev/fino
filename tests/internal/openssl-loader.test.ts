import { describe, it } from 'fino:test/test';
import { DiskFileSystem } from 'fino:file';
import { libraryCandidates } from 'internal:ffi/library';

const decodeUtf8 = (value: Uint8Array) => new TextDecoder().decode(value);
const encoder = new TextEncoder();
const adapterSpecifier = 'internal:net/quic/ngtcp2/crypto-ossl';
const nativeAdapter = (await import(
  adapterSpecifier
)) as typeof import('../../js/internal/net/quic/ngtcp2/crypto-ossl.ts');

async function withNativeFixture(
  sourcePath: string,
  mock: string,
  visit: (module: any, ffi: any) => void | Promise<void>,
  patch: (source: string) => string = (source) => source,
): Promise<void> {
  const fs = new DiskFileSystem();
  const dir = `/tmp/fino-openssl-loader-${Date.now()}-${Math.random().toString(16).slice(2)}`;
  await fs.mkdir(dir);
  const created: string[] = [];
  const write = async (rel: string, content: string) => {
    const full = `${dir}/${rel}`;
    await fs.writeFile(full, encoder.encode(content));
    created.push(full);
  };
  try {
    await write('ffi.ts', mock);
    if (sourcePath === 'js/internal/openssl.ts' || sourcePath.startsWith('js/internal/openssl/')) {
      await fs.mkdir(`${dir}/openssl`);
      const patchOpenSsl = (src: string) =>
        patch(src)
          .replace(/from 'fino:ffi'/g, `from '${dir}/ffi.ts'`)
          .replace(/from '\.\.\/encoding\.ts'/g, "from 'internal:encoding'")
          .replace(/from '\.\/encoding\.ts'/g, "from 'internal:encoding'");
      await write(
        'openssl/loader.ts',
        patchOpenSsl(decodeUtf8(await fs.readFile('js/internal/openssl/loader.ts'))),
      );
      await write(
        'openssl/crypto.ts',
        patchOpenSsl(decodeUtf8(await fs.readFile('js/internal/openssl/crypto.ts'))),
      );
      await write(
        'openssl/ssl.ts',
        patchOpenSsl(decodeUtf8(await fs.readFile('js/internal/openssl/ssl.ts'))),
      );
      await write(
        'openssl.ts',
        patchOpenSsl(decodeUtf8(await fs.readFile('js/internal/openssl.ts'))),
      );
      const ffi = await import(`${dir}/ffi.ts`);
      const entryRel = sourcePath.slice('js/internal/'.length);
      await visit(await import(`${dir}/${entryRel}`), ffi);
    } else {
      const source = patch(decodeUtf8(await fs.readFile(sourcePath)))
        .replace(/from 'fino:ffi'/g, `from '${dir}/ffi.ts'`)
        .replace(/from '\.\/encoding\.ts'/g, "from 'internal:encoding'")
        .replace(/from '\.\.\/\.\.\/\.\.\/openssl\/loader\.ts'/g, "from 'internal:openssl/loader'")
        .replace(/from '\.\.\/\.\.\/\.\.\/openssl\.ts'/g, "from 'internal:openssl'");
      await write('native.ts', source);
      const ffi = await import(`${dir}/ffi.ts`);
      await visit(await import(`${dir}/native.ts`), ffi);
    }
  } finally {
    for (const file of created.reverse()) {
      await fs.unlink(file).catch(() => {});
    }
    await fs.rmdir(`${dir}/openssl`).catch(() => {});
    await fs.rmdir(dir).catch(() => {});
  }
}

const mockHeader = `
export { Pointer, FfiCallback } from 'fino:ffi';
function address(value) {
  const bytes = new ArrayBuffer(8);
  new DataView(bytes).setBigUint64(0, value, true);
  return bytes;
}
`;

const fixturePaths = (source: string) =>
  source.replace(
    /const _cryptoPaths:[\s\S]*?;\nconst _sslPaths:[\s\S]*?;\n/,
    `
const _cryptoPaths = ['crypto-a'];
const _sslPaths = ['ssl-a', 'ssl-b'];
`,
  );

const fixtureProcess =
  (mockOs: string, mockEnv: Record<string, string | undefined> = {}) =>
  (source: string) =>
    fixturePaths(source).replace(
      "import { env, os } from 'internal:process';",
      `const os = ${JSON.stringify(mockOs)};\nconst env: Record<string, string | undefined> = ${JSON.stringify(mockEnv)};`,
    );

const caVerifyMock =
  mockHeader +
  `
const dec = new TextDecoder();
function decodeCString(buf) {
  if (buf === null || buf === undefined) return null;
  const view = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
  const end = view.indexOf(0);
  return dec.decode(end >= 0 ? view.subarray(0, end) : view);
}
export const events = [];
export const state = {
  defaultVerifyRc: 1,
  workingFiles: new Set(),
  workingDirs: new Set(),
  errorQueue: [],
};
export function dlopen(path) {
  const value = path === 'ssl-b' ? 2n : 1n;
  return {
    symbols: {
      SSL_CTX_set_default_verify_paths: () => {
        events.push('SSL_CTX_set_default_verify_paths');
        if (state.defaultVerifyRc !== 1) state.errorQueue.push(1n);
        return state.defaultVerifyRc;
      },
      SSL_CTX_load_verify_locations: (_ctx, fileBuf, dirBuf) => {
        const file = decodeCString(fileBuf);
        const dir = decodeCString(dirBuf);
        events.push(\`load:\${file ?? 'null'}:\${dir ?? 'null'}\`);
        if (file !== null && state.workingFiles.has(file)) return 1;
        if (dir !== null && state.workingDirs.has(dir)) return 1;
        state.errorQueue.push(2n);
        return 0;
      },
      ERR_clear_error: () => {
        events.push('ERR_clear_error');
        state.errorQueue.length = 0;
      },
      ERR_get_error: () => {
        events.push('ERR_get_error');
        return state.errorQueue.length > 0 ? state.errorQueue.shift() : 0n;
      },
      ERR_error_string_n: (code, buf) => {
        const msg = \`mock-err-\${code}\`;
        const out = new Uint8Array(buf);
        for (let i = 0; i < msg.length; i++) out[i] = msg.charCodeAt(i);
        out[msg.length] = 0;
      },
    },
    pointers: { SSL_new: address(value), SSL_CTX_new: address(value), EVP_PKEY_free: address(value) },
  };
}
`;

describe('internal OpenSSL loader', () => {
  it('rejects an adapter from a different OpenSSL instance before exposing native calls', async (t) => {
    await withNativeFixture(
      'js/internal/net/quic/ngtcp2/crypto-ossl.ts',
      mockHeader +
        `
export function dlopen() {
  return { symbols: {}, pointers: { SSL_new: address(0n), EVP_PKEY_free: address(0n) } };
}
`,
      (module) => {
        t.equal(module.cryptoOsslAvailable, false);
        t.equal(module.sym, null);
        t.equal(module.ptr, null);
        t.throws(() => module.requireCryptoOssl(), /incompatible OpenSSL/i);
      },
    );
  });

  it(
    'accepts matching native identities and rejects either mismatched identity',
    {
      skip: !nativeAdapter.cryptoOsslAvailable,
    },
    async (t) => {
      const openssl = await import('internal:openssl/loader');
      const pointers = nativeAdapter.requireCryptoOssl().pointers;
      t.equal(openssl.isOpenSslLibraryCompatible(pointers), true);
      t.equal(
        openssl.isOpenSslLibraryCompatible({ ...pointers, SSL_new: new ArrayBuffer(8) }),
        false,
      );
      t.equal(
        openssl.isOpenSslLibraryCompatible({ ...pointers, EVP_PKEY_free: new ArrayBuffer(8) }),
        false,
      );
    },
  );

  it(
    'rejects a backend missing the native QUIC TLS integration API',
    {
      skip: !nativeAdapter.cryptoOsslAvailable,
    },
    async (t) => {
      await withNativeFixture(
        'js/internal/net/quic/ngtcp2/crypto-ossl.ts',
        mockHeader +
          `
import { dlopen as realOpen } from 'fino:ffi';
export function dlopen(path, definitions) {
  if ('SSL_set_quic_tls_cbs' in definitions) throw Error('missing QUIC TLS integration API');
  return realOpen(path, definitions);
}
`,
        (module) => {
          t.equal(module.cryptoOsslAvailable, false);
          t.throws(() => module.requireCryptoOssl(), /not found/);
        },
      );
    },
  );

  it('does not dlopen libssl when importing internal:openssl/crypto', async (t) => {
    await withNativeFixture(
      'js/internal/openssl/crypto.ts',
      mockHeader +
        `
export const opened = [];
export function dlopen(path) {
  opened.push(path);
  return {
    symbols: { RAND_bytes: () => 1 },
    pointers: { EVP_PKEY_free: address(1n) },
  };
}
`,
      async (cryptoMod, ffi) => {
        t.equal(cryptoMod.cryptoAvailable, true);
        t.deepEqual(ffi.opened, ['crypto-a'], 'crypto import opens only libcrypto, never libssl');
        cryptoMod.randBytes(new ArrayBuffer(8), 8);
        t.deepEqual(ffi.opened, ['crypto-a'], 'crypto calls never open libssl');
      },
      fixturePaths,
    );
  });

  it('defers libssl dlopen until the first SSL call inside internal:openssl/ssl', async (t) => {
    await withNativeFixture(
      'js/internal/openssl/ssl.ts',
      mockHeader +
        `
export const opened = [];
export function dlopen(path) {
  opened.push(path);
  const value = path === 'ssl-b' ? 2n : 1n;
  return {
    symbols: {
      TLS_client_method: () => address(value),
      SSL_CTX_new: () => address(value),
      SSL_CTX_free: () => {},
    },
    pointers: { SSL_new: address(value), SSL_CTX_new: address(value), EVP_PKEY_free: address(value) },
  };
}
`,
      (sslMod, ffi) => {
        t.equal(sslMod.isSslLoaded(), false, 'module evaluation does not load libssl');
        t.deepEqual(ffi.opened, [], 'zero dlopen calls at module evaluation time');
        t.equal(sslMod.isTlsAvailable(), true, 'first SSL availability check loads libssl lazily');
        t.equal(sslMod.isSslLoaded(), true);
        t.deepEqual(ffi.opened, ['ssl-a']);
      },
      fixturePaths,
    );
  });

  it('selects TLS and crypto as one complete provider', async (t) => {
    await withNativeFixture(
      'js/internal/openssl.ts',
      mockHeader +
        `
export function dlopen(path, definitions) {
  if (path === 'ssl-a' && 'RAND_bytes' in definitions) throw Error('incomplete crypto API');
  const value = path === 'ssl-b' ? 2n : 1n;
  return {
    symbols: { TLS_client_method: () => address(value), SSL_CTX_new: () => address(value) },
    pointers: { SSL_new: address(value), SSL_CTX_new: address(value), EVP_PKEY_free: address(value) },
  };
}
`,
      (module) => {
        t.equal(module.cryptoAvailable, true);
        t.equal(module.tlsAvailable, true);
        t.equal(new DataView(module.sslCtxNewClient()).getBigUint64(0, true), 2n);
      },
      fixturePaths,
    );
  });

  it('keeps crypto-only installations available when TLS cannot load', async (t) => {
    await withNativeFixture(
      'js/internal/openssl.ts',
      mockHeader +
        `
export function dlopen(path) {
  if (path !== 'crypto-a') throw Error('no TLS');
  return { symbols: {}, pointers: {} };
}
`,
      (module) => {
        t.equal(module.cryptoAvailable, true);
        t.equal(module.tlsAvailable, false);
      },
      fixturePaths,
    );
  });

  it('searches versioned libraries in keg-only Homebrew OpenSSL installations', (t) => {
    for (const prefix of ['/opt/homebrew', '/usr/local']) {
      for (const library of ['crypto', 'ssl'] as const) {
        t.ok(
          libraryCandidates(`lib${library}`, 'darwin', {}).includes(
            `${prefix}/opt/openssl@3/lib/lib${library}.3.dylib`,
          ),
          `finds ${library} in the ${prefix} OpenSSL keg without brew link`,
        );
      }
    }
  });

  it('does not use unversioned macOS OpenSSL dylib candidates', (t) => {
    for (const library of ['crypto', 'ssl'] as const) {
      const candidates = libraryCandidates(`lib${library}`, 'darwin', {});
      for (const prefix of ['/opt/homebrew', '/usr/local']) {
        t.notOk(
          candidates.includes(`${prefix}/lib/lib${library}.dylib`),
          `omits ${prefix} unversioned lib${library}`,
        );
      }
      t.notOk(candidates.includes(`lib${library}.dylib`), `omits bare lib${library}`);
    }
  });

  it('probes Linux CA bundle files in order, clears failed-probe errors, caches, and re-probes on failure', async (t) => {
    await withNativeFixture(
      'js/internal/openssl/ssl.ts',
      caVerifyMock,
      (module, ffi) => {
        const ctx = {};
        ffi.state.workingFiles.add('/etc/ssl/ca-bundle.pem');

        module.sslCtxSetDefaultVerifyPaths(ctx);
        t.deepEqual(ffi.events, [
          'SSL_CTX_set_default_verify_paths',
          'load:/etc/ssl/certs/ca-certificates.crt:null',
          'ERR_clear_error',
          'load:/etc/pki/tls/certs/ca-bundle.crt:null',
          'ERR_clear_error',
          'load:/etc/ssl/ca-bundle.pem:null',
        ]);
        t.equal(ffi.state.errorQueue.length, 0, 'failed probes leave the error queue empty');

        ffi.events.length = 0;
        module.sslCtxSetDefaultVerifyPaths(ctx);
        t.deepEqual(ffi.events, [
          'SSL_CTX_set_default_verify_paths',
          'load:/etc/ssl/ca-bundle.pem:null',
        ]);

        ffi.events.length = 0;
        ffi.state.workingFiles.clear();
        ffi.state.workingFiles.add('/etc/ssl/cert.pem');
        module.sslCtxSetDefaultVerifyPaths(ctx);
        t.deepEqual(ffi.events, [
          'SSL_CTX_set_default_verify_paths',
          'load:/etc/ssl/ca-bundle.pem:null',
          'ERR_clear_error',
          'load:/etc/ssl/certs/ca-certificates.crt:null',
          'ERR_clear_error',
          'load:/etc/pki/tls/certs/ca-bundle.crt:null',
          'ERR_clear_error',
          'load:/etc/pki/tls/cacert.pem:null',
          'ERR_clear_error',
          'load:/etc/pki/ca-trust/extracted/pem/tls-ca-bundle.pem:null',
          'ERR_clear_error',
          'load:/etc/ssl/cert.pem:null',
        ]);
        t.equal(ffi.state.errorQueue.length, 0, 're-probe clears errors after failed attempts');

        ffi.events.length = 0;
        module.sslCtxSetDefaultVerifyPaths(ctx);
        t.deepEqual(ffi.events, [
          'SSL_CTX_set_default_verify_paths',
          'load:/etc/ssl/cert.pem:null',
        ]);
      },
      fixtureProcess('linux', {}),
    );
  });

  it('skips Linux CA fallback probing when SSL_CERT_FILE or SSL_CERT_DIR is non-empty', async (t) => {
    for (const envCase of [
      { SSL_CERT_FILE: '/custom/ca.pem' },
      { SSL_CERT_DIR: '/custom/certs' },
      { SSL_CERT_FILE: '/custom/ca.pem', SSL_CERT_DIR: '/custom/certs' },
    ]) {
      await withNativeFixture(
        'js/internal/openssl/ssl.ts',
        caVerifyMock,
        (module, ffi) => {
          module.sslCtxSetDefaultVerifyPaths({});
          t.deepEqual(
            ffi.events,
            ['SSL_CTX_set_default_verify_paths'],
            `env ${JSON.stringify(envCase)} skips fallback probing`,
          );
        },
        fixtureProcess('linux', envCase),
      );
    }

    await withNativeFixture(
      'js/internal/openssl/ssl.ts',
      caVerifyMock,
      (module, ffi) => {
        ffi.state.workingFiles.add('/etc/ssl/certs/ca-certificates.crt');
        module.sslCtxSetDefaultVerifyPaths({});
        t.deepEqual(ffi.events, [
          'SSL_CTX_set_default_verify_paths',
          'load:/etc/ssl/certs/ca-certificates.crt:null',
        ]);
      },
      fixtureProcess('linux', { SSL_CERT_FILE: '', SSL_CERT_DIR: '' }),
    );
  });

  it('falls back to Linux CA directories when no bundle file loads', async (t) => {
    await withNativeFixture(
      'js/internal/openssl/ssl.ts',
      caVerifyMock,
      (module, ffi) => {
        ffi.state.workingDirs.add('/etc/pki/tls/certs');
        module.sslCtxSetDefaultVerifyPaths({});
        t.deepEqual(ffi.events, [
          'SSL_CTX_set_default_verify_paths',
          'load:/etc/ssl/certs/ca-certificates.crt:null',
          'ERR_clear_error',
          'load:/etc/pki/tls/certs/ca-bundle.crt:null',
          'ERR_clear_error',
          'load:/etc/ssl/ca-bundle.pem:null',
          'ERR_clear_error',
          'load:/etc/pki/tls/cacert.pem:null',
          'ERR_clear_error',
          'load:/etc/pki/ca-trust/extracted/pem/tls-ca-bundle.pem:null',
          'ERR_clear_error',
          'load:/etc/ssl/cert.pem:null',
          'ERR_clear_error',
          'load:/etc/certs/ca-certificates.crt:null',
          'ERR_clear_error',
          'load:null:/etc/ssl/certs',
          'ERR_clear_error',
          'load:null:/etc/pki/tls/certs',
          'load:null:/etc/ca-certificates',
          'ERR_clear_error',
        ]);
        t.equal(ffi.state.errorQueue.length, 0, 'failed directory probes clear the error queue');
      },
      fixtureProcess('linux', {}),
    );
  });

  it('does not probe Linux CA paths on darwin and throws if default verify paths fail', async (t) => {
    await withNativeFixture(
      'js/internal/openssl/ssl.ts',
      caVerifyMock,
      (module, ffi) => {
        module.sslCtxSetDefaultVerifyPaths({});
        t.deepEqual(ffi.events, ['SSL_CTX_set_default_verify_paths']);

        ffi.events.length = 0;
        ffi.state.defaultVerifyRc = 0;
        t.throws(
          () => module.sslCtxSetDefaultVerifyPaths({}),
          /SSL_CTX_set_default_verify_paths failed: mock-err-1/,
        );
        t.equal(ffi.state.errorQueue.length, 0, 'failure drains the OpenSSL error queue');
      },
      fixtureProcess('darwin', {}),
    );
  });

  it('clears the OpenSSL error queue before handshake/shutdown, lazily on SSL_read/SSL_write, and drains trailing errors in getErrorString', async (t) => {
    await withNativeFixture(
      'js/internal/openssl/ssl.ts',
      mockHeader +
        `
export const events = [];
export const errorQueue = [];
export let readReturn = 4;
export let writeReturn = 4;
export function setReadReturn(v) { readReturn = v; }
export function setWriteReturn(v) { writeReturn = v; }
export function dlopen() {
  return {
    symbols: {
      ERR_clear_error: () => {
        events.push('ERR_clear_error');
        errorQueue.length = 0;
      },
      ERR_get_error: () => {
        events.push('ERR_get_error');
        return errorQueue.length > 0 ? errorQueue.shift() : 0n;
      },
      ERR_error_string_n: (code, buf) => {
        const msg = \`err-\${code}\`;
        const out = new Uint8Array(buf);
        for (let i = 0; i < msg.length; i++) out[i] = msg.charCodeAt(i);
        out[msg.length] = 0;
      },
      SSL_connect: () => {
        events.push('SSL_connect');
        return 1;
      },
      SSL_accept: () => {
        events.push('SSL_accept');
        return 1;
      },
      SSL_read: () => {
        events.push('SSL_read');
        return readReturn;
      },
      SSL_write: () => {
        events.push('SSL_write');
        return writeReturn;
      },
      SSL_shutdown: () => {
        events.push('SSL_shutdown');
        return 1;
      },
    },
    pointers: { SSL_new: address(1n), SSL_CTX_new: address(1n), EVP_PKEY_free: address(1n) },
  };
}
`,
      (module, ffi) => {
        const ssl = {};
        const buf = new ArrayBuffer(8);
        t.equal(module.sslConnect(ssl), 1);
        const acceptResult = module.sslAccept(ssl);
        t.equal(typeof acceptResult, 'number', 'sslAccept returns a synchronous number');
        t.equal(acceptResult, 1);
        t.equal(module.sslRead(ssl, buf, 8), 4);
        t.equal(module.sslWrite(ssl, buf, 8), 4);
        t.equal(module.sslShutdown(ssl), 1);
        t.deepEqual(ffi.events, [
          'ERR_clear_error',
          'SSL_connect',
          'ERR_clear_error',
          'SSL_accept',
          'SSL_read',
          'SSL_write',
          'ERR_clear_error',
          'SSL_shutdown',
        ]);

        // Zero returns clear the queue lazily without an eager pre-call FFI transition.
        ffi.events.length = 0;
        ffi.setReadReturn(0);
        ffi.setWriteReturn(0);
        t.equal(module.sslRead(ssl, buf, 8), 0);
        t.equal(module.sslWrite(ssl, buf, 8), 0);
        t.deepEqual(ffi.events, ['SSL_read', 'ERR_clear_error', 'SSL_write', 'ERR_clear_error']);

        ffi.events.length = 0;
        ffi.errorQueue.push(101n, 102n, 103n);
        t.equal(module.getErrorString(), 'err-101');
        t.equal(ffi.errorQueue.length, 0, 'getErrorString drains secondary queued errors');
        t.equal(module.getErrorString(), 'no error');
      },
      fixturePaths,
    );
  });
});
