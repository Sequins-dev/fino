/**
 * Focused W3C WebCrypto Level 1 / CFRG spec parity regression tests.
 *
 * Covers AES-CTR, AES-KW, X25519, full wrapKey/unwrapKey format & algorithm
 * matrix, all 10 WebCrypto spec bug fixes, and WebIDL interface conformance
 * for `Crypto`, `SubtleCrypto`, and `CryptoKey`.
 */
import { describe, it } from 'fino:test/test';

const { crypto } = globalThis;
const cryptoAvailable = (
  globalThis as typeof globalThis & {
    cryptoAvailable?: boolean;
  }
).cryptoAvailable;
const skip = !cryptoAvailable && 'OpenSSL not available';

function toHex(data: ArrayBuffer | Uint8Array): string {
  const bytes = data instanceof ArrayBuffer ? new Uint8Array(data) : data;
  return Array.from(bytes)
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

function fromHex(hex: string): Uint8Array<ArrayBuffer> {
  const clean = hex.replace(/\s+/g, '');
  const out = new Uint8Array(new ArrayBuffer(clean.length / 2));
  for (let i = 0; i < out.length; i++) {
    out[i] = parseInt(clean.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

function rejectsWithDomException(name: string): (err: unknown) => boolean {
  return (err: unknown) => err instanceof DOMException && err.name === name;
}

function rejectsWithTypeError(): (err: unknown) => boolean {
  return (err: unknown) => err instanceof TypeError;
}

// ---------------------------------------------------------------------------
// AES-CTR
// ---------------------------------------------------------------------------
describe('AES-CTR', { skip }, () => {
  it('matches NIST SP 800-38A F.5.1 AES-128-CTR known-answer vector', async (t) => {
    const key = await crypto.subtle.importKey(
      'raw',
      fromHex('2b7e151628aed2a6abf7158809cf4f3c'),
      'AES-CTR',
      true,
      ['encrypt', 'decrypt'],
    );
    const counter = fromHex('f0f1f2f3f4f5f6f7f8f9fafbfcfdfeff');
    const pt = fromHex(
      '6bc1bee22e409f96e93d7e117393172a' +
        'ae2d8a571e03ac9c9eb76fac45af8e51' +
        '30c81c46a35ce411e5fbc1191a0a52ef' +
        'f69f2445df4f9b17ad2b417be66c3710',
    );
    const expected =
      '874d6191b620e3261bef6864990db6ce' +
      '9806f66b7970fdff8617187bb9fffdff' +
      '5ae4df3edbd5d35e5b4f09020db03eab' +
      '1e031dda2fbe03d1792170a0f3009cee';
    const ct = await crypto.subtle.encrypt({ name: 'AES-CTR', counter, length: 64 }, key, pt);
    t.equal(toHex(ct), expected, 'NIST SP 800-38A AES-128-CTR ciphertext');
    const dt = await crypto.subtle.decrypt({ name: 'AES-CTR', counter, length: 64 }, key, ct);
    t.equal(toHex(dt), toHex(pt), 'NIST SP 800-38A AES-128-CTR decryption');
  });

  it('wraps only the rightmost `length` counter bits without carrying into the nonce prefix', async (t) => {
    const keyBytes = new Uint8Array(16).fill(0x42);
    const key = await crypto.subtle.importKey('raw', keyBytes, 'AES-CTR', true, [
      'encrypt',
      'decrypt',
    ]);
    // For length=1, counter starts at ...01 (block 0) and wraps to ...00 (block 1)
    // WITHOUT incrementing byte 15 bit 1 (i.e. 0xfe must stay 0xfe, not become 0x00).
    const counterStart = fromHex('00112233445566778899aabbccddeeff');
    const counterWrapped = fromHex('00112233445566778899aabbccddeefe');
    const pt = new Uint8Array(32).fill(0);
    const ctTwoBlocks = new Uint8Array(
      await crypto.subtle.encrypt({ name: 'AES-CTR', counter: counterStart, length: 1 }, key, pt),
    );
    const block0Expected = new Uint8Array(
      await crypto.subtle.encrypt(
        { name: 'AES-CTR', counter: counterStart, length: 128 },
        key,
        new Uint8Array(16),
      ),
    );
    const block1Expected = new Uint8Array(
      await crypto.subtle.encrypt(
        { name: 'AES-CTR', counter: counterWrapped, length: 128 },
        key,
        new Uint8Array(16),
      ),
    );
    t.equal(toHex(ctTwoBlocks.subarray(0, 16)), toHex(block0Expected), 'block 0 matches');
    t.equal(
      toHex(ctTwoBlocks.subarray(16, 32)),
      toHex(block1Expected),
      'block 1 wrapped modulo 2^1 without carrying into nonce prefix',
    );

    // Also test length=4 across wrap boundary (0xfe -> 0xff -> 0xf0 -> 0xf1)
    const counter4 = fromHex('aaaaaaaaaaaaaaaaaaaaaaaaaaaaaafe');
    const pt4 = new Uint8Array(64).fill(0x5a);
    const ct4 = await crypto.subtle.encrypt(
      { name: 'AES-CTR', counter: counter4, length: 4 },
      key,
      pt4,
    );
    const dt4 = await crypto.subtle.decrypt(
      { name: 'AES-CTR', counter: counter4, length: 4 },
      key,
      ct4,
    );
    t.equal(toHex(dt4), toHex(pt4), 'length=4 counter wrap round-trips');
    const expectedBlock2 = new Uint8Array(
      await crypto.subtle.encrypt(
        { name: 'AES-CTR', counter: fromHex('aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaf0'), length: 128 },
        key,
        pt4.subarray(32, 48),
      ),
    );
    t.equal(
      toHex(new Uint8Array(ct4).subarray(32, 48)),
      toHex(expectedBlock2),
      'length=4 block 2 wraps low nibble to 0x0 preserving high nibble 0xf',
    );
  });

  it('supports 128/192/256-bit generateKey, importKey, exportKey, deriveKey, and validates params', async (t) => {
    for (const length of [128, 192, 256] as const) {
      const key = (await crypto.subtle.generateKey({ name: 'AES-CTR', length }, true, [
        'encrypt',
        'decrypt',
      ])) as CryptoKey;
      const jwk = (await crypto.subtle.exportKey('jwk', key)) as JsonWebKey;
      t.equal(jwk.alg, `A${length}CTR`, `JWK alg for ${length}-bit AES-CTR`);
      const imported = await crypto.subtle.importKey('jwk', jwk, 'AES-CTR', true, [
        'encrypt',
        'decrypt',
      ]);
      const counter = crypto.getRandomValues(new Uint8Array(16));
      const msg = new TextEncoder().encode(`aes-ctr-${length}`);
      const ct = await crypto.subtle.encrypt(
        { name: 'AES-CTR', counter, length: 64 },
        imported,
        msg,
      );
      const dt = await crypto.subtle.decrypt({ name: 'AES-CTR', counter, length: 64 }, key, ct);
      t.equal(new TextDecoder().decode(dt), `aes-ctr-${length}`, `${length}-bit round-trip`);
    }

    const baseKey = await crypto.subtle.importKey(
      'raw',
      new Uint8Array(32).fill(9),
      'HKDF',
      false,
      ['deriveKey'],
    );
    const derived = await crypto.subtle.deriveKey(
      { name: 'HKDF', hash: 'SHA-256', salt: new Uint8Array(8), info: new Uint8Array(4) },
      baseKey,
      { name: 'AES-CTR', length: 192 },
      true,
      ['encrypt', 'decrypt'],
    );
    t.equal(derived.algorithm.name, 'AES-CTR', 'derived AES-CTR key name');
    t.equal((derived.algorithm as { length?: number }).length, 192, 'derived AES-CTR 192-bit');

    // Validation errors
    await t.rejects(
      () =>
        crypto.subtle.encrypt(
          { name: 'AES-CTR', counter: new Uint8Array(15), length: 64 },
          derived,
          new Uint8Array(16),
        ),
      rejectsWithDomException('OperationError'),
      'rejects counter != 16 bytes',
    );
    await t.rejects(
      () =>
        crypto.subtle.encrypt(
          { name: 'AES-CTR', counter: new Uint8Array(16), length: 0 },
          derived,
          new Uint8Array(16),
        ),
      rejectsWithDomException('OperationError'),
      'rejects length === 0',
    );
    await t.rejects(
      () =>
        crypto.subtle.encrypt(
          { name: 'AES-CTR', counter: new Uint8Array(16), length: 129 },
          derived,
          new Uint8Array(16),
        ),
      rejectsWithDomException('OperationError'),
      'rejects length === 129',
    );
    await t.rejects(
      () =>
        crypto.subtle.encrypt(
          { name: 'AES-CTR', counter: new Uint8Array(16), length: 1 },
          derived,
          new Uint8Array(33),
        ),
      rejectsWithDomException('OperationError'),
      'rejects plaintext exceeding 2^length counter blocks',
    );
  });
});

// ---------------------------------------------------------------------------
// AES-KW (RFC 3394)
// ---------------------------------------------------------------------------
describe('AES-KW', { skip }, () => {
  it('matches RFC 3394 §4.1 128-bit KEK wrapping 128-bit key data', async (t) => {
    const kek = await crypto.subtle.importKey(
      'raw',
      fromHex('000102030405060708090a0b0c0d0e0f'),
      'AES-KW',
      true,
      ['wrapKey', 'unwrapKey'],
    );
    const target = await crypto.subtle.importKey(
      'raw',
      fromHex('00112233445566778899aabbccddeeff'),
      'AES-GCM',
      true,
      ['encrypt'],
    );
    const wrapped = await crypto.subtle.wrapKey('raw', target, kek, 'AES-KW');
    t.equal(
      toHex(wrapped),
      '1fa68b0a8112b447aef34bd8fb5a7b829d3e862371d2cfe5',
      'RFC 3394 §4.1 wrapped ciphertext matches',
    );
    const unwrapped = await crypto.subtle.unwrapKey(
      'raw',
      wrapped,
      kek,
      'AES-KW',
      'AES-GCM',
      true,
      ['encrypt'],
    );
    const rawUnwrapped = await crypto.subtle.exportKey('raw', unwrapped);
    t.equal(
      toHex(rawUnwrapped as ArrayBuffer),
      '00112233445566778899aabbccddeeff',
      'RFC 3394 §4.1 unwrapped key matches',
    );
  });

  it('enforces AES-KW usages, JWK alg, block-size bounds, and integrity checks', async (t) => {
    for (const length of [128, 192, 256] as const) {
      const kek = (await crypto.subtle.generateKey({ name: 'AES-KW', length }, true, [
        'wrapKey',
        'unwrapKey',
      ])) as CryptoKey;
      const jwk = (await crypto.subtle.exportKey('jwk', kek)) as JsonWebKey;
      t.equal(jwk.alg, `A${length}KW`, `JWK alg for ${length}-bit AES-KW`);
      const reimported = await crypto.subtle.importKey('jwk', jwk, 'AES-KW', true, [
        'wrapKey',
        'unwrapKey',
      ]);
      const dek = (await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, true, [
        'encrypt',
      ])) as CryptoKey;
      const wrapped = await crypto.subtle.wrapKey('raw', dek, reimported, 'AES-KW');
      t.equal(wrapped.byteLength, 40, 'wrapped 32-byte key is 40 bytes');
      const unwrapped = await crypto.subtle.unwrapKey(
        'raw',
        wrapped,
        kek,
        'AES-KW',
        'AES-GCM',
        true,
        ['encrypt'],
      );
      t.equal(
        toHex((await crypto.subtle.exportKey('raw', unwrapped)) as ArrayBuffer),
        toHex((await crypto.subtle.exportKey('raw', dek)) as ArrayBuffer),
        `${length}-bit AES-KW wrap/unwrap round-trip`,
      );
    }

    await t.rejects(
      () => crypto.subtle.generateKey({ name: 'AES-KW', length: 128 }, true, ['encrypt']),
      rejectsWithDomException('SyntaxError'),
      'AES-KW rejects encrypt usage',
    );

    const kek = (await crypto.subtle.generateKey({ name: 'AES-KW', length: 128 }, true, [
      'wrapKey',
      'unwrapKey',
    ])) as CryptoKey;
    const shortHmac = await crypto.subtle.importKey(
      'raw',
      new Uint8Array(12).fill(1),
      { name: 'HMAC', hash: 'SHA-256' },
      true,
      ['sign'],
    );
    await t.rejects(
      () => crypto.subtle.wrapKey('raw', shortHmac, kek, 'AES-KW'),
      rejectsWithDomException('OperationError'),
      'AES-KW rejects plaintext < 16 bytes or not multiple of 8',
    );
    await t.rejects(
      () =>
        crypto.subtle.unwrapKey('raw', new Uint8Array(16), kek, 'AES-KW', 'AES-GCM', true, [
          'encrypt',
        ]),
      rejectsWithDomException('OperationError'),
      'AES-KW rejects wrapped key < 24 bytes',
    );
    await t.rejects(
      () =>
        crypto.subtle.unwrapKey('raw', new Uint8Array(24), kek, 'AES-KW', 'AES-GCM', true, [
          'encrypt',
        ]),
      rejectsWithDomException('OperationError'),
      'AES-KW rejects tampered/invalid wrapped key with OperationError',
    );
  });
});

// ---------------------------------------------------------------------------
// X25519 (RFC 7748)
// ---------------------------------------------------------------------------
describe('X25519', { skip }, () => {
  it('matches RFC 7748 §6.1 shared secret known-answer vector', async (t) => {
    const alicePrivJwk: JsonWebKey = {
      kty: 'OKP',
      crv: 'X25519',
      d: 'dwj442fW0989aN_j8i_M8iV6f_hT-kL3uU6E9o_hYFo',
      x: 'hSDwCYkwp1R0i33ctD73Wg2_Og0mOBr066SpjqqbTmo',
    };
    // Verify with exact RFC 7748 §6.1 hex keys via PKCS#8 + raw
    const alicePrivSeed = fromHex(
      '77076d0a7318a57d3c16c17251b26645df4c2f87ebc0992ab177fba51db92c2a',
    );
    const alicePubRaw = fromHex('8520f0098930a754748b7ddcb43ef75a0dbf3a0d26381af4eba4a98eaa9b4e6a');
    const bobPubRaw = fromHex('de9edb7d7b7dc1b4d35b61c2ece435373f8343c85b78674dadfc7e146f882b4f');
    const expectedSecret = '4a5d9d5ba4ce2de1728e3bf480350f25e07e21c947d19e3376f09b3c1e161742';

    const pkcs8Header = fromHex('302e020100300506032b656e04220420');
    const alicePkcs8 = new Uint8Array(pkcs8Header.length + 32);
    alicePkcs8.set(pkcs8Header);
    alicePkcs8.set(alicePrivSeed, pkcs8Header.length);

    const alicePriv = await crypto.subtle.importKey('pkcs8', alicePkcs8, 'X25519', true, [
      'deriveBits',
      'deriveKey',
    ]);
    const bobPub = await crypto.subtle.importKey('raw', bobPubRaw, 'X25519', true, []);
    const secret = await crypto.subtle.deriveBits(
      { name: 'X25519', public: bobPub },
      alicePriv,
      256,
    );
    t.equal(toHex(secret), expectedSecret, 'RFC 7748 §6.1 X25519 shared secret matches');

    // Verify public JWK export matches expected Alice public key
    const exportedJwk = (await crypto.subtle.exportKey('jwk', alicePriv)) as JsonWebKey;
    t.equal(exportedJwk.kty, 'OKP', 'X25519 JWK kty is OKP');
    t.equal(exportedJwk.crv, 'X25519', 'X25519 JWK crv is X25519');
    t.equal(exportedJwk.alg, undefined, 'X25519 JWK omits alg');
    t.equal(exportedJwk.x, alicePubRaw ? alicePrivJwk.x : '', 'X25519 JWK x matches RFC 7748');
  });

  it('round-trips generateKey, raw/spki/pkcs8/jwk, deriveBits/deriveKey, and rejects all-zero secret', async (t) => {
    const kpA = (await crypto.subtle.generateKey('X25519', false, [
      'deriveBits',
      'deriveKey',
    ])) as CryptoKeyPair;
    const kpB = (await crypto.subtle.generateKey('X25519', true, [
      'deriveBits',
      'deriveKey',
    ])) as CryptoKeyPair;

    t.equal(kpA.publicKey.extractable, true, 'X25519 public key is always extractable');
    t.deepEqual([...kpA.publicKey.usages], [], 'X25519 public key has empty usages');

    const rawPubB = await crypto.subtle.exportKey('raw', kpB.publicKey);
    const spkiPubB = await crypto.subtle.exportKey('spki', kpB.publicKey);
    const pkcs8PrivB = await crypto.subtle.exportKey('pkcs8', kpB.privateKey);
    const jwkPrivB = (await crypto.subtle.exportKey('jwk', kpB.privateKey)) as JsonWebKey;

    const impRaw = await crypto.subtle.importKey('raw', rawPubB as ArrayBuffer, 'X25519', true, []);
    const impSpki = await crypto.subtle.importKey(
      'spki',
      spkiPubB as ArrayBuffer,
      'X25519',
      true,
      [],
    );
    const impPkcs8 = await crypto.subtle.importKey(
      'pkcs8',
      pkcs8PrivB as ArrayBuffer,
      'X25519',
      false,
      ['deriveBits'],
    );
    const impJwk = await crypto.subtle.importKey('jwk', jwkPrivB, 'X25519', false, ['deriveKey']);

    const s1 = await crypto.subtle.deriveBits(
      { name: 'X25519', public: impRaw },
      kpA.privateKey,
      256,
    );
    const s2 = await crypto.subtle.deriveBits({ name: 'X25519', public: impSpki }, kpA.privateKey);
    const s3 = await crypto.subtle.deriveBits(
      { name: 'X25519', public: kpA.publicKey },
      impPkcs8,
      null as unknown as number,
    );
    t.equal(toHex(s1), toHex(s2), 'raw and spki public keys derive identical secret');
    t.equal(toHex(s1), toHex(s3), 'pkcs8 private key derives identical secret');

    // deriveKey works with deriveKey-only key, but deriveBits rejects it
    const derivedAes = await crypto.subtle.deriveKey(
      { name: 'X25519', public: kpA.publicKey },
      impJwk,
      { name: 'AES-GCM', length: 256 },
      true,
      ['encrypt'],
    );
    t.equal(
      toHex((await crypto.subtle.exportKey('raw', derivedAes)) as ArrayBuffer),
      toHex(s1),
      'X25519 deriveKey matches deriveBits',
    );
    await t.rejects(
      () => crypto.subtle.deriveBits({ name: 'X25519', public: kpA.publicKey }, impJwk, 256),
      rejectsWithDomException('InvalidAccessError'),
      'X25519 deriveBits rejects key with only deriveKey usage',
    );

    // Small-order all-zero public point MUST reject with OperationError (RFC 7748 §6.1)
    const zeroPub = await crypto.subtle.importKey('raw', new Uint8Array(32), 'X25519', true, []);
    await t.rejects(
      () => crypto.subtle.deriveBits({ name: 'X25519', public: zeroPub }, kpA.privateKey, 256),
      rejectsWithDomException('OperationError'),
      'X25519 rejects all-zero shared secret with OperationError',
    );
  });
});

// ---------------------------------------------------------------------------
// wrapKey / unwrapKey full algorithm & format matrix + Bug #1 (AES-CBC unwrap)
// ---------------------------------------------------------------------------
describe('wrapKey / unwrapKey — full matrix and Bug #1', { skip }, () => {
  it('wraps and unwraps with AES-CBC without slicing a 16-byte GCM tag (Bug #1)', async (t) => {
    const kek = (await crypto.subtle.generateKey({ name: 'AES-CBC', length: 256 }, false, [
      'wrapKey',
      'unwrapKey',
    ])) as CryptoKey;
    const dek = (await crypto.subtle.generateKey({ name: 'AES-GCM', length: 128 }, true, [
      'encrypt',
      'decrypt',
    ])) as CryptoKey;
    const iv = crypto.getRandomValues(new Uint8Array(16));
    const wrapped = await crypto.subtle.wrapKey('raw', dek, kek, { name: 'AES-CBC', iv });
    t.equal(wrapped.byteLength, 32, 'AES-CBC wrapped 16-byte key with PKCS#7 padding is 32 bytes');
    const unwrapped = await crypto.subtle.unwrapKey(
      'raw',
      wrapped,
      kek,
      { name: 'AES-CBC', iv },
      'AES-GCM',
      true,
      ['encrypt', 'decrypt'],
    );
    t.equal(
      toHex((await crypto.subtle.exportKey('raw', unwrapped)) as ArrayBuffer),
      toHex((await crypto.subtle.exportKey('raw', dek)) as ArrayBuffer),
      'AES-CBC unwrapKey preserves exact key material',
    );
  });

  it('supports RSA-OAEP, AES-CTR, AES-KW, AES-GCM, AES-CBC and pkcs8/spki unwrap formats', async (t) => {
    const rsaKek = (await crypto.subtle.generateKey(
      {
        name: 'RSA-OAEP',
        modulusLength: 2048,
        publicExponent: new Uint8Array([1, 0, 1]),
        hash: 'SHA-256',
      },
      true,
      ['wrapKey', 'unwrapKey'],
    )) as CryptoKeyPair;
    const ctrKek = (await crypto.subtle.generateKey({ name: 'AES-CTR', length: 256 }, false, [
      'wrapKey',
      'unwrapKey',
    ])) as CryptoKey;
    const gcmKek = (await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, [
      'wrapKey',
      'unwrapKey',
    ])) as CryptoKey;
    const ecdsaPair = (await crypto.subtle.generateKey(
      { name: 'ECDSA', namedCurve: 'P-256' },
      true,
      ['sign', 'verify'],
    )) as CryptoKeyPair;
    const aesTarget = (await crypto.subtle.generateKey({ name: 'AES-GCM', length: 128 }, true, [
      'encrypt',
    ])) as CryptoKey;

    // RSA-OAEP wrap/unwrap raw key
    const rsaWrapped = await crypto.subtle.wrapKey('raw', aesTarget, rsaKek.publicKey, {
      name: 'RSA-OAEP',
      label: new Uint8Array([1, 2, 3]),
    });
    const rsaUnwrapped = await crypto.subtle.unwrapKey(
      'raw',
      rsaWrapped,
      rsaKek.privateKey,
      { name: 'RSA-OAEP', label: new Uint8Array([1, 2, 3]) },
      'AES-GCM',
      true,
      ['encrypt'],
    );
    t.equal(
      toHex((await crypto.subtle.exportKey('raw', rsaUnwrapped)) as ArrayBuffer),
      toHex((await crypto.subtle.exportKey('raw', aesTarget)) as ArrayBuffer),
      'RSA-OAEP wrap/unwrap raw key',
    );

    // AES-CTR wrap/unwrap pkcs8 private key
    const counter = crypto.getRandomValues(new Uint8Array(16));
    const ctrWrappedPkcs8 = await crypto.subtle.wrapKey('pkcs8', ecdsaPair.privateKey, ctrKek, {
      name: 'AES-CTR',
      counter,
      length: 64,
    });
    const unwrappedPriv = await crypto.subtle.unwrapKey(
      'pkcs8',
      ctrWrappedPkcs8,
      ctrKek,
      { name: 'AES-CTR', counter, length: 64 },
      { name: 'ECDSA', namedCurve: 'P-256' },
      true,
      ['sign'],
    );
    t.equal(unwrappedPriv.type, 'private', 'unwrapped pkcs8 key is private');

    // AES-GCM wrap/unwrap spki public key
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const gcmWrappedSpki = await crypto.subtle.wrapKey('spki', ecdsaPair.publicKey, gcmKek, {
      name: 'AES-GCM',
      iv,
    });
    const unwrappedPub = await crypto.subtle.unwrapKey(
      'spki',
      gcmWrappedSpki,
      gcmKek,
      { name: 'AES-GCM', iv },
      { name: 'ECDSA', namedCurve: 'P-256' },
      true,
      ['verify'],
    );
    t.equal(unwrappedPub.type, 'public', 'unwrapped spki key is public');

    const msg = new TextEncoder().encode('wrapped ecdsa round-trip');
    const sig = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, unwrappedPriv, msg);
    t.equal(
      await crypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, unwrappedPub, sig, msg),
      true,
      'unwrapped pkcs8 and spki keys sign/verify together',
    );
  });
});

// ---------------------------------------------------------------------------
// Bugs #2–#9 regression tests
// ---------------------------------------------------------------------------
describe('WebCrypto spec bug fixes (#2–#9)', { skip }, () => {
  it('Bug #2: RSA-OAEP JWK alg maps SHA-1 to "RSA-OAEP" (not "RSA-OAEP-512")', async (t) => {
    const kp = (await crypto.subtle.generateKey(
      {
        name: 'RSA-OAEP',
        modulusLength: 1024,
        publicExponent: new Uint8Array([1, 0, 1]),
        hash: 'SHA-1',
      },
      true,
      ['encrypt', 'decrypt'],
    )) as CryptoKeyPair;
    const pubJwk = (await crypto.subtle.exportKey('jwk', kp.publicKey)) as JsonWebKey;
    const privJwk = (await crypto.subtle.exportKey('jwk', kp.privateKey)) as JsonWebKey;
    t.equal(pubJwk.alg, 'RSA-OAEP', 'RSA-OAEP SHA-1 public JWK alg is "RSA-OAEP"');
    t.equal(privJwk.alg, 'RSA-OAEP', 'RSA-OAEP SHA-1 private JWK alg is "RSA-OAEP"');

    const reimported = await crypto.subtle.importKey(
      'jwk',
      pubJwk,
      { name: 'RSA-OAEP', hash: 'SHA-1' },
      true,
      ['encrypt'],
    );
    t.equal(
      (reimported.algorithm as { hash?: { name: string } }).hash?.name,
      'SHA-1',
      'reimported RSA-OAEP SHA-1 hash',
    );
  });

  it('Bug #3: RSA-PSS enforces saltLength on verify() and validates saltLength on sign()', async (t) => {
    const kp = (await crypto.subtle.generateKey(
      {
        name: 'RSA-PSS',
        modulusLength: 1024,
        publicExponent: new Uint8Array([1, 0, 1]),
        hash: 'SHA-256',
      },
      true,
      ['sign', 'verify'],
    )) as CryptoKeyPair;
    const msg = new TextEncoder().encode('pss salt length test');
    const sig32 = await crypto.subtle.sign({ name: 'RSA-PSS', saltLength: 32 }, kp.privateKey, msg);
    t.equal(
      await crypto.subtle.verify({ name: 'RSA-PSS', saltLength: 32 }, kp.publicKey, sig32, msg),
      true,
      'verify succeeds with matching saltLength=32',
    );
    t.equal(
      await crypto.subtle.verify({ name: 'RSA-PSS', saltLength: 16 }, kp.publicKey, sig32, msg),
      false,
      'verify returns false when saltLength mismatches (16 vs 32)',
    );
    t.equal(
      await crypto.subtle.verify({ name: 'RSA-PSS', saltLength: 0 }, kp.publicKey, sig32, msg),
      false,
      'verify returns false when saltLength mismatches (0 vs 32)',
    );

    const sig0 = await crypto.subtle.sign({ name: 'RSA-PSS', saltLength: 0 }, kp.privateKey, msg);
    t.equal(
      await crypto.subtle.verify({ name: 'RSA-PSS', saltLength: 0 }, kp.publicKey, sig0, msg),
      true,
      'verify succeeds with saltLength=0',
    );
    t.equal(
      await crypto.subtle.verify({ name: 'RSA-PSS', saltLength: 32 }, kp.publicKey, sig0, msg),
      false,
      'verify rejects saltLength=0 signature when verifying with saltLength=32',
    );

    await t.rejects(
      () => crypto.subtle.sign({ name: 'RSA-PSS' } as Algorithm, kp.privateKey, msg),
      rejectsWithTypeError(),
      'sign rejects missing saltLength',
    );
    await t.rejects(
      () => crypto.subtle.sign({ name: 'RSA-PSS', saltLength: -1 }, kp.privateKey, msg),
      rejectsWithTypeError(),
      'sign rejects negative saltLength',
    );
    await t.rejects(
      () => crypto.subtle.sign({ name: 'RSA-PSS', saltLength: 1000 }, kp.privateKey, msg),
      rejectsWithDomException('OperationError'),
      'sign rejects saltLength exceeding max salt length',
    );
  });

  it('Bug #4: AES-GCM validates tagLength and empty IV in wrapKey/unwrapKey too', async (t) => {
    const kek = (await crypto.subtle.generateKey({ name: 'AES-GCM', length: 128 }, false, [
      'wrapKey',
      'unwrapKey',
    ])) as CryptoKey;
    const dek = (await crypto.subtle.generateKey({ name: 'AES-GCM', length: 128 }, true, [
      'encrypt',
    ])) as CryptoKey;
    await t.rejects(
      () => crypto.subtle.wrapKey('raw', dek, kek, { name: 'AES-GCM', iv: new Uint8Array(0) }),
      rejectsWithDomException('OperationError'),
      'wrapKey rejects empty AES-GCM IV',
    );
    await t.rejects(
      () =>
        crypto.subtle.wrapKey('raw', dek, kek, {
          name: 'AES-GCM',
          iv: new Uint8Array(12),
          tagLength: 40,
        }),
      rejectsWithDomException('OperationError'),
      'wrapKey rejects invalid AES-GCM tagLength',
    );
  });

  it('Bug #5: generateKey sets publicKey.extractable=true and validates usages, hash, modulusLength, publicExponent', async (t) => {
    const ecPair = (await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, [
      'sign',
    ])) as CryptoKeyPair;
    t.equal(ecPair.privateKey.extractable, false, 'ECDSA privateKey follows extractable=false');
    t.equal(ecPair.publicKey.extractable, true, 'ECDSA publicKey is always extractable=true');

    const ecdhPair = (await crypto.subtle.generateKey(
      { name: 'ECDH', namedCurve: 'P-256' },
      false,
      ['deriveBits'],
    )) as CryptoKeyPair;
    t.equal(ecdhPair.publicKey.extractable, true, 'ECDH publicKey is always extractable=true');

    const rsaPair = (await crypto.subtle.generateKey(
      {
        name: 'RSA-OAEP',
        modulusLength: 1024,
        publicExponent: new Uint8Array([1, 0, 1]),
        hash: 'SHA-256',
      },
      false,
      ['decrypt'],
    )) as CryptoKeyPair;
    t.equal(rsaPair.publicKey.extractable, true, 'RSA publicKey is always extractable=true');

    await t.rejects(
      () => crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, []),
      rejectsWithDomException('SyntaxError'),
      'ECDSA rejects empty usages',
    );
    await t.rejects(
      () => crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, []),
      rejectsWithDomException('SyntaxError'),
      'ECDH rejects empty usages',
    );
    await t.rejects(
      () =>
        crypto.subtle.generateKey(
          {
            name: 'RSA-OAEP',
            modulusLength: 1024,
            publicExponent: new Uint8Array([1, 0, 1]),
          } as Algorithm,
          true,
          ['encrypt', 'decrypt'],
        ),
      rejectsWithTypeError(),
      'RSA generateKey rejects missing hash',
    );
    await t.rejects(
      () => crypto.subtle.generateKey({ name: 'HMAC' } as Algorithm, true, ['sign']),
      rejectsWithTypeError(),
      'HMAC generateKey rejects missing hash',
    );
    await t.rejects(
      () =>
        crypto.subtle.generateKey(
          {
            name: 'RSA-OAEP',
            modulusLength: 128,
            publicExponent: new Uint8Array([1, 0, 1]),
            hash: 'SHA-256',
          },
          true,
          ['encrypt', 'decrypt'],
        ),
      rejectsWithDomException('OperationError'),
      'RSA generateKey rejects modulusLength < 256',
    );
    await t.rejects(
      () =>
        crypto.subtle.generateKey(
          {
            name: 'RSA-OAEP',
            modulusLength: 1024,
            publicExponent: new Uint8Array([1]),
            hash: 'SHA-256',
          },
          true,
          ['encrypt', 'decrypt'],
        ),
      rejectsWithDomException('OperationError'),
      'RSA generateKey rejects publicExponent=1',
    );
    await t.rejects(
      () =>
        crypto.subtle.generateKey(
          {
            name: 'RSA-OAEP',
            modulusLength: 1024,
            publicExponent: new Uint8Array([1, 0, 0]),
            hash: 'SHA-256',
          },
          true,
          ['encrypt', 'decrypt'],
        ),
      rejectsWithDomException('OperationError'),
      'RSA generateKey rejects even publicExponent',
    );
  });

  it('Bug #6: HMAC rejects length=0 in generateKey and defaults deriveKey length to hash block size', async (t) => {
    await t.rejects(
      () => crypto.subtle.generateKey({ name: 'HMAC', hash: 'SHA-256', length: 0 }, true, ['sign']),
      rejectsWithDomException('OperationError'),
      'HMAC generateKey rejects length=0',
    );

    const baseKey = await crypto.subtle.importKey(
      'raw',
      new Uint8Array(32).fill(3),
      'HKDF',
      false,
      ['deriveKey'],
    );
    for (const [hash, expectedBits] of [
      ['SHA-1', 512],
      ['SHA-256', 512],
      ['SHA-384', 1024],
      ['SHA-512', 1024],
    ] as const) {
      const derived = await crypto.subtle.deriveKey(
        { name: 'HKDF', hash: 'SHA-256', salt: new Uint8Array(8), info: new Uint8Array(4) },
        baseKey,
        { name: 'HMAC', hash },
        true,
        ['sign', 'verify'],
      );
      t.equal(
        (derived.algorithm as { length?: number }).length,
        expectedBits,
        `derived HMAC-${hash} defaults to block size ${expectedBits} bits`,
      );
      const raw = (await crypto.subtle.exportKey('raw', derived)) as ArrayBuffer;
      t.equal(raw.byteLength, expectedBits / 8, `derived HMAC-${hash} raw byte length`);
    }
  });

  it('Bug #7: Ed25519 sign/verify rejects keys from other algorithms', async (t) => {
    const ecdsa = (await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, [
      'sign',
      'verify',
    ])) as CryptoKeyPair;
    await t.rejects(
      () => crypto.subtle.sign('Ed25519', ecdsa.privateKey, new Uint8Array([1, 2, 3])),
      rejectsWithDomException('InvalidAccessError'),
      'Ed25519 sign rejects ECDSA private key',
    );
    await t.rejects(
      () =>
        crypto.subtle.verify(
          'Ed25519',
          ecdsa.publicKey,
          new Uint8Array(64),
          new Uint8Array([1, 2, 3]),
        ),
      rejectsWithDomException('InvalidAccessError'),
      'Ed25519 verify rejects ECDSA public key',
    );
  });

  it('Bug #8: HKDF/PBKDF2 enforce algorithm name, exact usage, salt/info presence, and iterations > 0', async (t) => {
    const hkdfKeyOnly = await crypto.subtle.importKey('raw', new Uint8Array(16), 'HKDF', false, [
      'deriveKey',
    ]);
    const pbkdf2KeyOnly = await crypto.subtle.importKey(
      'raw',
      new Uint8Array(16),
      'PBKDF2',
      false,
      ['deriveKey'],
    );
    const hkdfBitsOnly = await crypto.subtle.importKey('raw', new Uint8Array(16), 'HKDF', false, [
      'deriveBits',
    ]);
    const pbkdf2BitsOnly = await crypto.subtle.importKey(
      'raw',
      new Uint8Array(16),
      'PBKDF2',
      false,
      ['deriveBits'],
    );

    // Mismatched algorithm name
    await t.rejects(
      () =>
        crypto.subtle.deriveBits(
          { name: 'HKDF', hash: 'SHA-256', salt: new Uint8Array(0), info: new Uint8Array(0) },
          pbkdf2BitsOnly,
          128,
        ),
      rejectsWithDomException('InvalidAccessError'),
      'HKDF rejects PBKDF2 baseKey',
    );
    await t.rejects(
      () =>
        crypto.subtle.deriveBits(
          { name: 'PBKDF2', hash: 'SHA-256', salt: new Uint8Array(0), iterations: 10 },
          hkdfBitsOnly,
          128,
        ),
      rejectsWithDomException('InvalidAccessError'),
      'PBKDF2 rejects HKDF baseKey',
    );

    // deriveBits requires 'deriveBits' usage (not 'deriveKey')
    await t.rejects(
      () =>
        crypto.subtle.deriveBits(
          { name: 'HKDF', hash: 'SHA-256', salt: new Uint8Array(0), info: new Uint8Array(0) },
          hkdfKeyOnly,
          128,
        ),
      rejectsWithDomException('InvalidAccessError'),
      'HKDF deriveBits rejects deriveKey-only key',
    );
    await t.rejects(
      () =>
        crypto.subtle.deriveBits(
          { name: 'PBKDF2', hash: 'SHA-256', salt: new Uint8Array(0), iterations: 10 },
          pbkdf2KeyOnly,
          128,
        ),
      rejectsWithDomException('InvalidAccessError'),
      'PBKDF2 deriveBits rejects deriveKey-only key',
    );

    // Missing salt / info on HKDF
    await t.rejects(
      () =>
        crypto.subtle.deriveBits(
          { name: 'HKDF', hash: 'SHA-256', info: new Uint8Array(0) } as Algorithm,
          hkdfBitsOnly,
          128,
        ),
      rejectsWithTypeError(),
      'HKDF rejects missing salt',
    );
    await t.rejects(
      () =>
        crypto.subtle.deriveBits(
          { name: 'HKDF', hash: 'SHA-256', salt: new Uint8Array(0) } as Algorithm,
          hkdfBitsOnly,
          128,
        ),
      rejectsWithTypeError(),
      'HKDF rejects missing info',
    );

    // PBKDF2 iterations === 0
    await t.rejects(
      () =>
        crypto.subtle.deriveBits(
          { name: 'PBKDF2', hash: 'SHA-256', salt: new Uint8Array(8), iterations: 0 },
          pbkdf2BitsOnly,
          128,
        ),
      rejectsWithDomException('OperationError'),
      'PBKDF2 rejects iterations === 0',
    );
  });

  it('Bug #9: JWK importKey validates ext, key_ops, use, alg, crv, usages, and exact EC coordinate lengths', async (t) => {
    const ecPair = (await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, [
      'sign',
      'verify',
    ])) as CryptoKeyPair;
    const ecPubJwk = (await crypto.subtle.exportKey('jwk', ecPair.publicKey)) as JsonWebKey;
    const ecPrivJwk = (await crypto.subtle.exportKey('jwk', ecPair.privateKey)) as JsonWebKey;

    // ext: false cannot be imported as extractable: true
    await t.rejects(
      () =>
        crypto.subtle.importKey(
          'jwk',
          { ...ecPubJwk, ext: false },
          { name: 'ECDSA', namedCurve: 'P-256' },
          true,
          ['verify'],
        ),
      rejectsWithDomException('DataError'),
      'rejects ext:false when extractable:true',
    );
    // key_ops must be superset of keyUsages
    await t.rejects(
      () =>
        crypto.subtle.importKey(
          'jwk',
          { ...ecPubJwk, key_ops: [] },
          { name: 'ECDSA', namedCurve: 'P-256' },
          true,
          ['verify'],
        ),
      rejectsWithDomException('DataError'),
      'rejects key_ops missing requested usage',
    );
    // use must match 'sig' vs 'enc'
    await t.rejects(
      () =>
        crypto.subtle.importKey(
          'jwk',
          { ...ecPubJwk, use: 'enc' },
          { name: 'ECDSA', namedCurve: 'P-256' },
          true,
          ['verify'],
        ),
      rejectsWithDomException('DataError'),
      'rejects ECDSA JWK with use:"enc"',
    );
    // crv must match namedCurve
    await t.rejects(
      () =>
        crypto.subtle.importKey(
          'jwk',
          { ...ecPubJwk, crv: 'P-384' },
          { name: 'ECDSA', namedCurve: 'P-256' },
          true,
          ['verify'],
        ),
      rejectsWithDomException('DataError'),
      'rejects mismatched jwk.crv',
    );
    // public vs private keyUsages
    await t.rejects(
      () =>
        crypto.subtle.importKey('jwk', ecPubJwk, { name: 'ECDSA', namedCurve: 'P-256' }, true, [
          'sign',
        ]),
      rejectsWithDomException('SyntaxError'),
      'rejects sign usage on public EC JWK',
    );
    await t.rejects(
      () =>
        crypto.subtle.importKey('jwk', ecPrivJwk, { name: 'ECDSA', namedCurve: 'P-256' }, true, [
          'verify',
        ]),
      rejectsWithDomException('SyntaxError'),
      'rejects verify usage on private EC JWK',
    );
    // Short EC coordinates rejected instead of left-padded
    await t.rejects(
      () =>
        crypto.subtle.importKey(
          'jwk',
          { ...ecPubJwk, x: 'AQ' },
          { name: 'ECDSA', namedCurve: 'P-256' },
          true,
          ['verify'],
        ),
      rejectsWithDomException('DataError'),
      'rejects short EC x coordinate instead of left-padding',
    );
  });
});

// ---------------------------------------------------------------------------
// Bug #10: WebIDL (Crypto, SubtleCrypto, CryptoKey)
// ---------------------------------------------------------------------------
describe('WebIDL — Crypto, SubtleCrypto, CryptoKey (Bug #10)', () => {
  it('exposes Crypto, SubtleCrypto, and CryptoKey constructors on globalThis', (t) => {
    const g = globalThis as Record<string, unknown>;
    t.equal(typeof g.Crypto, 'function', 'globalThis.Crypto is a function');
    t.equal(typeof g.SubtleCrypto, 'function', 'globalThis.SubtleCrypto is a function');
    t.equal(typeof g.CryptoKey, 'function', 'globalThis.CryptoKey is a function');
    t.ok(crypto instanceof Crypto, 'crypto instanceof Crypto');
    t.ok(crypto.subtle instanceof SubtleCrypto, 'crypto.subtle instanceof SubtleCrypto');
    t.equal(crypto.subtle, crypto.subtle, '[SameObject] crypto.subtle');
  });

  it('throws TypeError: Illegal constructor on direct instantiation', (t) => {
    t.throws(
      () => new (Crypto as unknown as new () => unknown)(),
      TypeError,
      'new Crypto() throws',
    );
    t.throws(
      () => new (SubtleCrypto as unknown as new () => unknown)(),
      TypeError,
      'new SubtleCrypto() throws',
    );
    t.throws(
      () => new (CryptoKey as unknown as new () => unknown)(),
      TypeError,
      'new CryptoKey() throws',
    );
  });

  it('installs WebIDL descriptors, Symbol.toStringTag data properties, and method lengths', (t) => {
    for (const [ctor, tag, members] of [
      [Crypto, 'Crypto', ['subtle', 'getRandomValues', 'randomUUID']],
      [
        SubtleCrypto,
        'SubtleCrypto',
        [
          'encrypt',
          'decrypt',
          'sign',
          'verify',
          'digest',
          'generateKey',
          'deriveKey',
          'deriveBits',
          'importKey',
          'exportKey',
          'wrapKey',
          'unwrapKey',
        ],
      ],
      [CryptoKey, 'CryptoKey', ['type', 'extractable', 'algorithm', 'usages']],
    ] as const) {
      t.equal(ctor.length, 0, `${tag}.length === 0`);
      const tagDesc = Object.getOwnPropertyDescriptor(ctor.prototype, Symbol.toStringTag);
      t.deepEqual(
        tagDesc,
        { value: tag, writable: false, enumerable: false, configurable: true },
        `${tag}.prototype[Symbol.toStringTag] WebIDL data descriptor`,
      );
      for (const member of members) {
        const desc = Object.getOwnPropertyDescriptor(ctor.prototype, member);
        t.ok(
          desc !== undefined && desc.enumerable === true,
          `${tag}.prototype.${member} enumerable`,
        );
      }
    }
    t.equal(Crypto.prototype.getRandomValues.length, 1, 'getRandomValues.length');
    t.equal(Crypto.prototype.randomUUID.length, 0, 'randomUUID.length');
    t.equal(SubtleCrypto.prototype.deriveBits.length, 2, 'deriveBits.length');
    t.equal(SubtleCrypto.prototype.unwrapKey.length, 7, 'unwrapKey.length');
  });
});
