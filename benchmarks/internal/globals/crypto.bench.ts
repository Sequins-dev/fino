/**
 * Benchmarks for the Web Crypto (`globalThis.crypto`) global.
 *
 * Pre-imports `CryptoKey`s in async `setup()` so sign/verify/encrypt/decrypt
 * measurements reflect steady-state cryptographic throughput rather than
 * key-import overhead. Key generation and import are benchmarked separately.
 *
 * Run with: ./target/release/fino bench benchmarks/internal/globals/crypto.bench.ts
 */
import { bench } from 'fino:bench';

const crypto = globalThis.crypto;

const HMAC_KEY_BYTES = new Uint8Array(32);
crypto.getRandomValues(HMAC_KEY_BYTES);
const AES_KEY_BYTES = new Uint8Array(32);
crypto.getRandomValues(AES_KEY_BYTES);
const IV_12 = new Uint8Array(12);
crypto.getRandomValues(IV_12);
const IV_16 = new Uint8Array(16);
crypto.getRandomValues(IV_16);
const SALT = new Uint8Array(16);
crypto.getRandomValues(SALT);

const DATA_64 = new Uint8Array(64).fill(0x61);
const DATA_1KB = new Uint8Array(1024).fill(0x62);
const DATA_64KB = new Uint8Array(65536).fill(0x63);
const DATA_1MB = new Uint8Array(1024 * 1024).fill(0x64);

bench('random', (b) => {
  const buf16 = new Uint8Array(16);
  const buf64 = new Uint8Array(64);
  const buf256 = new Uint8Array(256);
  b.group('getRandomValues by size', (g) => {
    g.measure('16 bytes', () => crypto.getRandomValues(buf16));
    g.measure('64 bytes', () => crypto.getRandomValues(buf64));
    g.measure('256 bytes', () => crypto.getRandomValues(buf256));
  });
  b.measure('randomUUID', () => crypto.randomUUID());
});

bench('digest', (b) => {
  b.group('SHA-256 by size', (g) => {
    g.measure('64 bytes', () => crypto.subtle.digest('SHA-256', DATA_64));
    g.measure('1KB', () => crypto.subtle.digest('SHA-256', DATA_1KB));
    g.measure('64KB', () => crypto.subtle.digest('SHA-256', DATA_64KB));
    g.measure('1MB', () => crypto.subtle.digest('SHA-256', DATA_1MB));
  });
  b.group('algorithm comparison (1KB)', (g) => {
    g.measure('SHA-1', () => crypto.subtle.digest('SHA-1', DATA_1KB));
    g.measure('SHA-256', () => crypto.subtle.digest('SHA-256', DATA_1KB));
    g.measure('SHA-384', () => crypto.subtle.digest('SHA-384', DATA_1KB));
    g.measure('SHA-512', () => crypto.subtle.digest('SHA-512', DATA_1KB));
  });
});

bench('HMAC (pre-imported key)', (b) => {
  b.measure('sign 64B', {
    setup: () =>
      crypto.subtle.importKey('raw', HMAC_KEY_BYTES, { name: 'HMAC', hash: 'SHA-256' }, false, [
        'sign',
      ]),
    fn: (key) => crypto.subtle.sign('HMAC', key, DATA_64),
  });

  b.measure('sign 1KB', {
    setup: () =>
      crypto.subtle.importKey('raw', HMAC_KEY_BYTES, { name: 'HMAC', hash: 'SHA-256' }, false, [
        'sign',
      ]),
    fn: (key) => crypto.subtle.sign('HMAC', key, DATA_1KB),
  });

  b.measure('sign 64KB', {
    setup: () =>
      crypto.subtle.importKey('raw', HMAC_KEY_BYTES, { name: 'HMAC', hash: 'SHA-256' }, false, [
        'sign',
      ]),
    fn: (key) => crypto.subtle.sign('HMAC', key, DATA_64KB),
  });

  b.measure('verify 1KB', {
    async setup() {
      const key = await crypto.subtle.importKey(
        'raw',
        HMAC_KEY_BYTES,
        { name: 'HMAC', hash: 'SHA-256' },
        false,
        ['sign', 'verify'],
      );
      const sig = await crypto.subtle.sign('HMAC', key, DATA_1KB);
      return { key, sig };
    },
    fn: ({ key, sig }) => crypto.subtle.verify('HMAC', key, sig, DATA_1KB),
  });
});

bench('AES-GCM (pre-imported key)', (b) => {
  b.group('encrypt by size', (g) => {
    g.measure('64 bytes', {
      setup: () =>
        crypto.subtle.importKey('raw', AES_KEY_BYTES, { name: 'AES-GCM' }, false, ['encrypt']),
      fn: (key) => crypto.subtle.encrypt({ name: 'AES-GCM', iv: IV_12 }, key, DATA_64),
    });
    g.measure('1KB', {
      setup: () =>
        crypto.subtle.importKey('raw', AES_KEY_BYTES, { name: 'AES-GCM' }, false, ['encrypt']),
      fn: (key) => crypto.subtle.encrypt({ name: 'AES-GCM', iv: IV_12 }, key, DATA_1KB),
    });
    g.measure('64KB', {
      setup: () =>
        crypto.subtle.importKey('raw', AES_KEY_BYTES, { name: 'AES-GCM' }, false, ['encrypt']),
      fn: (key) => crypto.subtle.encrypt({ name: 'AES-GCM', iv: IV_12 }, key, DATA_64KB),
    });
    g.measure('1MB', {
      setup: () =>
        crypto.subtle.importKey('raw', AES_KEY_BYTES, { name: 'AES-GCM' }, false, ['encrypt']),
      fn: (key) => crypto.subtle.encrypt({ name: 'AES-GCM', iv: IV_12 }, key, DATA_1MB),
    });
  });

  b.group('decrypt by size', (g) => {
    g.measure('1KB', {
      async setup() {
        const key = await crypto.subtle.importKey(
          'raw',
          AES_KEY_BYTES,
          { name: 'AES-GCM' },
          false,
          ['encrypt', 'decrypt'],
        );
        const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv: IV_12 }, key, DATA_1KB);
        return { key, ct };
      },
      fn: ({ key, ct }) => crypto.subtle.decrypt({ name: 'AES-GCM', iv: IV_12 }, key, ct),
    });
    g.measure('64KB', {
      async setup() {
        const key = await crypto.subtle.importKey(
          'raw',
          AES_KEY_BYTES,
          { name: 'AES-GCM' },
          false,
          ['encrypt', 'decrypt'],
        );
        const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv: IV_12 }, key, DATA_64KB);
        return { key, ct };
      },
      fn: ({ key, ct }) => crypto.subtle.decrypt({ name: 'AES-GCM', iv: IV_12 }, key, ct),
    });
  });
});

bench('AES-CBC & ECDSA & HKDF (pre-imported key)', (b) => {
  b.measure('AES-CBC encrypt 64KB', {
    setup: () =>
      crypto.subtle.importKey('raw', AES_KEY_BYTES, { name: 'AES-CBC' }, false, ['encrypt']),
    fn: (key) => crypto.subtle.encrypt({ name: 'AES-CBC', iv: IV_16 }, key, DATA_64KB),
  });

  b.measure('ECDSA P-256 sign 1KB', {
    setup: () =>
      crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign', 'verify']),
    fn: (pair) => crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, pair.privateKey, DATA_1KB),
  });

  b.measure('ECDSA P-256 verify 1KB', {
    async setup() {
      const pair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, [
        'sign',
        'verify',
      ]);
      const sig = await crypto.subtle.sign(
        { name: 'ECDSA', hash: 'SHA-256' },
        pair.privateKey,
        DATA_1KB,
      );
      return { publicKey: pair.publicKey, sig };
    },
    fn: ({ publicKey, sig }) =>
      crypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, publicKey, sig, DATA_1KB),
  });

  b.measure('HKDF-SHA256 deriveBits 256', {
    setup: () => crypto.subtle.importKey('raw', HMAC_KEY_BYTES, 'HKDF', false, ['deriveBits']),
    fn: (key) =>
      crypto.subtle.deriveBits(
        { name: 'HKDF', hash: 'SHA-256', salt: SALT, info: DATA_64 },
        key,
        256,
      ),
  });
});

bench('key management', (b) => {
  b.measure('importKey raw HMAC-SHA256', () =>
    crypto.subtle.importKey('raw', HMAC_KEY_BYTES, { name: 'HMAC', hash: 'SHA-256' }, false, [
      'sign',
    ]),
  );
  b.measure('importKey raw AES-GCM', () =>
    crypto.subtle.importKey('raw', AES_KEY_BYTES, { name: 'AES-GCM' }, false, ['encrypt']),
  );
  b.measure('generateKey HMAC-SHA256', () =>
    crypto.subtle.generateKey({ name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify']),
  );
  b.measure('generateKey AES-GCM-256', () =>
    crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']),
  );
});
