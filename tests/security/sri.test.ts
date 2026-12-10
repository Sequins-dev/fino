/**
 * Focused unit and integration tests for internal:security/sri (W3C SRI) and
 * its adoption in global fetch().
 */
import { describe, it } from 'fino:test/test';
import {
  assertFetchIntegrity,
  computeSriDigest,
  isSupportedSriAlgorithm,
  parseSriMetadata,
  parseSriToken,
  strongestSriMetadata,
  verifySri,
} from 'internal:security/sri';
import * as openssl from 'internal:openssl';
import { serveHttp } from 'fino:net/http/server';
import { Response as WireResponse } from 'internal:net/http/wire';

const PAYLOAD = new TextEncoder().encode('fino W3C subresource integrity payload');

describe('internal:security/sri — parsing and strongest selection', () => {
  it('parses single, multi-token, case-insensitive, and option-bearing SRI tokens', (t) => {
    const withOpts = parseSriToken('SHA384-abc123==?ct=application/javascript');
    t.equal(withOpts.algorithm, 'sha384');
    t.equal(withOpts.digest, 'abc123==');
    t.equal(withOpts.options, 'ct=application/javascript');

    const parsed = parseSriMetadata('md5-bad  SHA256-aaa=  notvalid  sha512-bbb= sha512-ccc=');
    t.equal(parsed.malformed, true);
    t.equal(parsed.tokens.length, 4);
    t.equal(parsed.unsupported.length, 1);
    t.equal(parsed.unsupported[0]!.algorithm, 'md5');
    t.equal(parsed.supported.length, 3);

    const strongest = strongestSriMetadata(parsed.supported);
    t.equal(strongest.length, 2, 'all tokens tied at strongest algorithm are returned');
    t.deepEqual(
      strongest.map((item) => item.digest),
      ['bbb=', 'ccc='],
    );
  });

  it('rejects malformed single tokens', (t) => {
    for (const bad of ['', 'sha256', 'sha256-', '-abc', 'sha256-abc def', 'sha256-abc?bad\x01']) {
      t.throws(() => parseSriToken(bad), /malformed integrity token/);
    }
    t.equal(isSupportedSriAlgorithm('sha256'), true);
    t.equal(isSupportedSriAlgorithm('sha384'), true);
    t.equal(isSupportedSriAlgorithm('sha512'), true);
    t.equal(isSupportedSriAlgorithm('md5'), false);
    t.equal(isSupportedSriAlgorithm('sha1'), false);
  });
});

describe('internal:security/sri — verification & fetch integration', () => {
  it('implements W3C SRI strongest-algorithm and multi-token semantics', (t) => {
    if (!openssl.cryptoAvailable) {
      t.ok(true, 'OpenSSL unavailable — skipping');
      return;
    }
    const sha256Ok = `sha256-${computeSriDigest('sha256', PAYLOAD)}`;
    const sha384Ok = `sha384-${computeSriDigest('sha384', PAYLOAD)}`;
    const sha512Ok = `sha512-${computeSriDigest('sha512', PAYLOAD)}`;

    t.equal(verifySri(PAYLOAD, sha256Ok).outcome, 'match');
    t.equal(verifySri(PAYLOAD, sha384Ok).outcome, 'match');
    t.equal(verifySri(PAYLOAD, sha512Ok).outcome, 'match');

    // Multiple tokens at the same strongest algorithm: any match succeeds (W3C SRI §3.3.3).
    t.equal(
      verifySri(PAYLOAD, `sha512-wrongdigest= ${sha512Ok}`).outcome,
      'match',
      'second token at strongest algorithm matches',
    );

    // Stronger algorithm mismatch overrides weaker algorithm match (prevents downgrade).
    t.equal(
      verifySri(PAYLOAD, `${sha256Ok} sha512-wrongdigest=`).outcome,
      'mismatch',
      'matching sha256 cannot override mismatched sha512',
    );

    // Stronger algorithm match succeeds even if weaker algorithm is wrong.
    t.equal(
      verifySri(PAYLOAD, `sha256-wrongdigest= ${sha512Ok}`).outcome,
      'match',
      'matching sha512 wins over mismatched sha256',
    );

    // Unknown algorithm alongside valid supported algorithm is ignored.
    t.equal(verifySri(PAYLOAD, `md5-ignored ${sha384Ok}?ct=text/plain`).outcome, 'match');

    // Only unsupported or malformed tokens yield no-supported.
    t.equal(verifySri(PAYLOAD, 'md5-abc sha1-def').outcome, 'no-supported');
    t.equal(verifySri(PAYLOAD, 'not-a-valid-token').outcome, 'no-supported');

    // assertFetchIntegrity follows W3C SRI §3.3.3 step 2 (no-supported passes; mismatch throws TypeError).
    assertFetchIntegrity(PAYLOAD, 'md5-only');
    assertFetchIntegrity(PAYLOAD, `sha512-wrong= ${sha512Ok}`);
    t.throws(() => assertFetchIntegrity(PAYLOAD, `${sha256Ok} sha512-wrong=`), TypeError);
  });

  it('upgrades global fetch() to full multi-token W3C SRI semantics', async (t) => {
    if (!openssl.cryptoAvailable) {
      t.ok(true, 'OpenSSL unavailable — skipping');
      return;
    }
    const sha256Ok = `sha256-${computeSriDigest('sha256', PAYLOAD)}`;
    const sha384Ok = `sha384-${computeSriDigest('sha384', PAYLOAD)}`;
    const sha512Ok = `sha512-${computeSriDigest('sha512', PAYLOAD)}`;
    const server = serveHttp({ port: 0, hostname: '127.0.0.1' }, () => new WireResponse(PAYLOAD));
    const url = `http://127.0.0.1:${server.port}/asset`;
    try {
      const multiSame = await fetch(url, { integrity: `sha512-wrong= ${sha512Ok}` });
      t.equal(await multiSame.text(), new TextDecoder().decode(PAYLOAD));

      const strongerWins = await fetch(url, { integrity: `sha256-wrong= ${sha512Ok}` });
      t.equal(await strongerWins.text(), new TextDecoder().decode(PAYLOAD));

      const withUnknownAndOptions = await fetch(url, {
        integrity: `sha1-ignored ${sha384Ok}?ct=text/plain`,
      });
      t.equal(await withUnknownAndOptions.text(), new TextDecoder().decode(PAYLOAD));

      const unknownOnly = await fetch(url, { integrity: 'md5-futurealg=' });
      t.equal(await unknownOnly.text(), new TextDecoder().decode(PAYLOAD));

      await t.rejects(
        () => fetch(url, { integrity: `${sha256Ok} sha512-wrong=` }),
        TypeError,
        'strongest algorithm mismatch rejects even when weaker algorithm matches',
      );
    } finally {
      await server.close();
    }
  });
});
