import { describe, it } from 'fino:test/test';
import { WPT_CATEGORIES } from './fixtures/wpt/categories.ts';
import { WPT_MANIFEST } from './fixtures/wpt/manifest.generated.ts';
const entryByPath = new Map(WPT_MANIFEST.entries.map((entry) => [entry.path, entry]));
describe('WPT generated manifest', () => {
  it('marks compression media fetch tests runnable through local WPT resources', (t) => {
    for (const path of [
      'compression/compression-output-length.any.js',
      'compression/compression-stream.any.js',
    ]) {
      const entry = entryByPath.get(path);
      t.ok(entry !== undefined, `${path} exists in manifest`);
      t.equal(entry?.runnable, true, `${path} is runnable`);
      t.equal(entry?.reason, null, `${path} has no skip reason`);
    }
  });
  it('marks URLPattern data-driven and tentative WPT suites runnable', (t) => {
    for (const path of [
      'urlpattern/urlpattern.any.js',
      'urlpattern/urlpattern.https.any.js',
      'urlpattern/urlpattern-generate.tentative.any.js',
      'urlpattern/urlpattern-compare.tentative.any.js',
      'urlpattern/urlpattern-compare.tentative.https.any.js',
    ]) {
      const entry = entryByPath.get(path);
      t.ok(entry !== undefined, `${path} exists in manifest`);
      t.equal(entry?.runnable, true, `${path} is runnable`);
      t.equal(entry?.reason, null, `${path} has no skip reason`);
    }
  });
  it('marks URL constructor, origin, setter, idlharness, and IDNA suites runnable', (t) => {
    for (const path of [
      'url/url-constructor.any.js',
      'url/url-origin.any.js',
      'url/url-setters.any.js',
      'url/idlharness.any.js',
      'url/IdnaTestV2.any.js',
      'url/IdnaTestV2-removed.any.js',
    ]) {
      const entry = entryByPath.get(path);
      t.ok(entry !== undefined, `${path} exists in manifest`);
      t.equal(entry?.runnable, true, `${path} is runnable`);
      t.equal(entry?.reason, null, `${path} has no skip reason`);
    }
  });
  it('enables core Level 1 and CFRG WebCrypto WPT suites while tracking tentative/remaining debt', (t) => {
    for (const path of [
      'WebCryptoAPI/crypto_key_cached_slots.https.any.js',
      'WebCryptoAPI/derive_bits_keys/cfrg_curves_bits_curve25519.https.any.js',
      'WebCryptoAPI/derive_bits_keys/cfrg_curves_keys_curve25519.https.any.js',
      'WebCryptoAPI/derive_bits_keys/derive_key_and_encrypt.https.any.js',
      'WebCryptoAPI/derive_bits_keys/derived_bits_length.https.any.js',
      'WebCryptoAPI/derive_bits_keys/ecdh_bits.https.any.js',
      'WebCryptoAPI/derive_bits_keys/ecdh_keys.https.any.js',
      'WebCryptoAPI/derive_bits_keys/hkdf.https.any.js',
      'WebCryptoAPI/derive_bits_keys/pbkdf2.https.any.js',
      'WebCryptoAPI/digest/digest.https.any.js',
      'WebCryptoAPI/encrypt_decrypt/aes_cbc.https.any.js',
      'WebCryptoAPI/encrypt_decrypt/aes_ctr.https.any.js',
      'WebCryptoAPI/encrypt_decrypt/aes_gcm.https.any.js',
      'WebCryptoAPI/encrypt_decrypt/aes_gcm_256_iv.https.any.js',
      'WebCryptoAPI/encrypt_decrypt/rsa_oaep.https.any.js',
      'WebCryptoAPI/generateKey/successes_AES-KW.https.any.js',
      'WebCryptoAPI/generateKey/successes_RSA-OAEP.https.any.js',
      'WebCryptoAPI/generateKey/successes_X25519.https.any.js',
      'WebCryptoAPI/getRandomValues.any.js',
      'WebCryptoAPI/idlharness.https.any.js',
      'WebCryptoAPI/import_export/okp_importKey_X25519.https.any.js',
      'WebCryptoAPI/import_export/rsa_importKey.https.any.js',
      'WebCryptoAPI/import_export/symmetric_importKey.https.any.js',
      'WebCryptoAPI/normalize-algorithm-name.https.any.js',
      'WebCryptoAPI/randomUUID.https.any.js',
      'WebCryptoAPI/serialization/aes-gcm.https.any.js',
      'WebCryptoAPI/serialization/x25519.https.any.js',
      'WebCryptoAPI/sign_verify/ecdsa.https.any.js',
      'WebCryptoAPI/sign_verify/eddsa_curve25519.https.any.js',
      'WebCryptoAPI/sign_verify/hmac.https.any.js',
      'WebCryptoAPI/sign_verify/rsa_pkcs.https.any.js',
      'WebCryptoAPI/sign_verify/rsa_pss.https.any.js',
      'WebCryptoAPI/wrapKey_unwrapKey/wrapKey_unwrapKey.https.any.js',
    ]) {
      const entry = entryByPath.get(path);
      t.ok(entry !== undefined, `${path} exists in manifest`);
      t.equal(entry?.runnable, true, `${path} is runnable`);
      t.equal(entry?.reason, null, `${path} has no skip reason`);
    }
    for (const path of [
      'WebCryptoAPI/import_export/ec_importKey.https.any.js',
      'WebCryptoAPI/sign_verify/eddsa_small_order_points.https.any.js',
    ]) {
      const entry = entryByPath.get(path);
      t.ok(entry !== undefined, `${path} exists in manifest`);
      t.equal(entry?.runnable, false, `${path} is skipped`);
      t.equal(
        entry?.reason,
        'requires broader WebCrypto algorithm and key-format WPT parity beyond the current release subset',
        `${path} has conformance-debt reason`,
      );
    }
  });
  it('enables Web Streams idlharness and behavioral coverage', (t) => {
    for (const path of [
      'streams/idlharness.any.js',
      'streams/readable-streams/general.any.js',
      'streams/transform-streams/general.any.js',
      'streams/writable-streams/general.any.js',
    ]) {
      const entry = entryByPath.get(path);
      t.ok(entry !== undefined, `${path} exists in manifest`);
      t.equal(entry?.runnable, true, `${path} is runnable`);
      t.equal(entry?.reason, null, `${path} has no skip reason`);
    }
  });
  it('has no dead 0/0 categories and registers navigator, structured-clone, and atob', (t) => {
    const countsByCategory = new Map<string, number>();
    for (const entry of WPT_MANIFEST.entries) {
      countsByCategory.set(entry.category, (countsByCategory.get(entry.category) ?? 0) + 1);
    }
    for (const category of WPT_CATEGORIES) {
      const count = countsByCategory.get(category.path) ?? 0;
      t.ok(count > 0, `category ${category.path} has at least one WPT entry (found ${count})`);
    }
    const atobEntry = entryByPath.get('html/webappapis/atob/base64.any.js');
    t.ok(atobEntry !== undefined, 'atob/base64.any.js exists in manifest');
    t.equal(atobEntry?.runnable, true, 'atob/base64.any.js is runnable');
    t.equal(atobEntry?.reason, null, 'atob/base64.any.js has no skip reason');

    const cloneEntry = entryByPath.get('html/webappapis/structured-clone/structured-clone.any.js');
    t.ok(cloneEntry !== undefined, 'structured-clone.any.js exists in manifest');
    t.equal(cloneEntry?.runnable, false, 'structured-clone.any.js remains explicitly skipped');
    t.equal(
      cloneEntry?.reason,
      'requires HTML structuredClone conformance for full battery-of-tests cases',
      'structured-clone.any.js has conformance-debt reason',
    );

    const navEntry = entryByPath.get(
      'html/webappapis/system-state-and-capabilities/the-navigator-object/navigator.any.js',
    );
    t.ok(navEntry !== undefined, 'navigator.any.js exists under corrected navigator path');
  });
  it('does not misclassify URL IDNA tests as document/window N/A', (t) => {
    for (const path of ['url/IdnaTestV2.any.js', 'url/IdnaTestV2-removed.any.js']) {
      const entry = entryByPath.get(path);
      t.ok(entry !== undefined, `${path} exists in manifest`);
      t.equal(entry?.runnable, true, `${path} is runnable`);
      t.notEqual(
        entry?.reason,
        'requires document/window navigation',
        `${path} is not misclassified as document/window navigation`,
      );
    }
  });
  it('does not misclassify HTTP Cache-Control tests as Cache API globals', (t) => {
    for (const path of [
      'eventsource/request-cache-control.any.js',
      'fetch/api/request/request-cache-default.any.js',
      'fetch/http-cache/cache-mode.any.js',
    ]) {
      const entry = entryByPath.get(path);
      t.ok(entry !== undefined, `${path} exists in manifest`);
      t.equal(
        entry?.reason,
        'requires upstream WPT server and host setup',
        `${path} is classified as WPT server gap rather than Cache API`,
      );
    }
    const realCacheEntry = entryByPath.get('fetch/api/abort/cache.https.any.js');
    t.ok(realCacheEntry !== undefined, 'fetch/api/abort/cache.https.any.js exists in manifest');
    t.equal(
      realCacheEntry?.reason,
      'requires Cache API globals, which Fino does not install',
      'genuine Cache API test remains classified as Cache API',
    );
  });
});
