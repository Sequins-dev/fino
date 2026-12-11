/** internal:net/punycode — RFC 3492 encoder/decoder and IDNA domain helpers. */
import { describe, it } from 'fino:test/test';
import {
  decodeIdnaLabel,
  domainToAscii,
  domainToUnicode,
  encodeIdnaLabel,
  punycodeDecode,
  punycodeEncode,
  tryDomainToAscii,
  tryDomainToUnicode,
} from 'internal:net/punycode';
import { _encodeName } from 'internal:net/dns-wire';

describe('internal:net/punycode', () => {
  it('encodes and decodes RFC 3492 sample vectors', (t) => {
    const vectors: Array<[string, string]> = [
      ['café', 'caf-dma'],
      ['münchen', 'mnchen-3ya'],
      ['bücher', 'bcher-kva'],
      ['日本語', 'wgv71a119e'],
      ['💩', 'ls8h'],
      // RFC 3492 Section 7.1 sample strings
      ['ليهمابتكلموشعربي؟', 'egbpdaj6bu4bxfgehfvwxn'],
      ['他们为什么不说中文', 'ihqwcrb4cv8a8dqg056pqjye'],
      ['Pročprostěnemluvíčesky', 'Proprostnemluvesky-uyb24dma41a'],
      ['-> $1.00 <-', '-> $1.00 <--'],
    ];

    for (const [unicode, ascii] of vectors) {
      t.equal(punycodeEncode(unicode), ascii, `encode ${unicode}`);
      t.equal(punycodeDecode(ascii), unicode, `decode ${ascii}`);
    }
  });

  it('handles ASCII and Unicode IDNA labels and full domains', (t) => {
    t.equal(encodeIdnaLabel('Example'), 'Example', 'preserves ASCII case by default');
    t.equal(
      encodeIdnaLabel('Example', { lowercaseAscii: true }),
      'example',
      'lowercases ASCII when requested',
    );
    t.equal(encodeIdnaLabel('CAFé'), 'xn--caf-dma', 'lowercases basic ASCII in non-ASCII label');
    t.equal(decodeIdnaLabel('xn--caf-dma'), 'café');
    t.equal(decodeIdnaLabel('XN--CAF-DMA'), 'café', 'case-insensitive ACE prefix');
    t.equal(decodeIdnaLabel('example'), 'example', 'plain ASCII label passes through');

    t.equal(domainToAscii('Example.COM', { lowercaseAscii: true }), 'example.com');
    t.equal(domainToAscii('Example.COM'), 'Example.COM');
    t.equal(
      domainToAscii('café.bücher.EXAMPLE', { lowercaseAscii: true }),
      'xn--caf-dma.xn--bcher-kva.example',
    );
    t.equal(domainToUnicode('xn--caf-dma.xn--bcher-kva.example'), 'café.bücher.example');
    t.equal(domainToUnicode('plain.example.com'), 'plain.example.com');
  });

  it('rejects invalid inputs, truncated encodings, overflow, and illegal code points', (t) => {
    t.throws(() => punycodeDecode('bad!char'), RangeError, 'invalid digit rejected');
    t.throws(() => punycodeDecode('café-dma'), RangeError, 'non-ASCII basic char rejected');
    t.throws(() => punycodeDecode('a-z'), RangeError, 'truncated delta rejected');
    t.throws(() => punycodeDecode('9999999999'), RangeError, 'integer overflow rejected');
    t.throws(
      () => punycodeDecode('zzzzzzzz'),
      RangeError,
      'out-of-range code point or overflow rejected',
    );
  });

  it('stays consistent across URL host serialization and DNS wire encoding', (t) => {
    const url = new URL('https://café.münchen.example/path');
    t.equal(url.hostname, 'xn--caf-dma.xn--mnchen-3ya.example');

    const encodedUnicode = _encodeName('café.münchen.example');
    const encodedAscii = _encodeName('xn--caf-dma.xn--mnchen-3ya.example');
    t.deepEqual(encodedUnicode, encodedAscii);
  });

  it('implements UTS #46 fullwidth/ideographic dot splitting, mapping, ignored chars, and NFC', (t) => {
    t.equal(domainToAscii('example。com', { lowercaseAscii: true }), 'example.com');
    t.equal(domainToAscii('example．com', { lowercaseAscii: true }), 'example.com');
    t.equal(domainToAscii('example｡com', { lowercaseAscii: true }), 'example.com');

    // Non-transitional deviation characters preserved (ß, ς)
    t.equal(domainToAscii('Faß.de'), 'xn--fa-hia.de');
    t.equal(domainToAscii('βόλος.com'), 'xn--nxasmm1c.com');

    // NFC normalization: decomposed e + combining acute === precomposed é
    t.equal(domainToAscii('cafe\u0301.example'), 'xn--caf-dma.example');
    t.equal(domainToAscii('A\u0300.\u05d0\u0308'), 'xn--0ca.xn--ssa73l');

    // Ignored code points (e.g. soft hyphen U+00AD) are stripped
    t.equal(domainToAscii('ex\u00adample.com'), 'example.com');

    // Disallowed code points (e.g. U+FFFD, U+2FF0) fail
    t.equal(tryDomainToAscii('bad\ufffd.example'), null);
    t.equal(tryDomainToAscii('bad\u2ff0.example'), null);
    t.throws(() => domainToAscii('bad\ufffd.example'), RangeError);
  });

  it('validates xn-- labels via decode-and-reverify per UTS #46 §4', (t) => {
    t.equal(tryDomainToAscii('xn--fa-hia.de'), 'xn--fa-hia.de');
    t.equal(tryDomainToAscii('XN--FA-HIA.DE'), 'xn--fa-hia.de');
    // Invalid punycode, empty payload, pure ASCII, non-ASCII in xn--, dot inside decoded
    t.equal(tryDomainToAscii('xn--'), null);
    t.equal(tryDomainToAscii('xn--a'), null);
    t.equal(tryDomainToAscii('xn--abc-'), null);
    t.equal(tryDomainToAscii('xn--tešla'), null);
    t.equal(tryDomainToAscii('xn--ls8h='), null);
    // Label starting with combining mark fails V6
    t.equal(tryDomainToAscii('\u0301a.example'), null);
    t.equal(tryDomainToAscii('xn--' + punycodeEncode('\u0301a') + '.example'), null);
  });

  it('enforces CheckHyphens, CheckJoiners, CheckBidi, UseSTD3ASCIIRules, and VerifyDnsLength', (t) => {
    // CheckHyphens
    t.equal(tryDomainToAscii('-foo.example', { checkHyphens: false }), '-foo.example');
    t.equal(tryDomainToAscii('-foo.example', { checkHyphens: true }), null);
    t.equal(tryDomainToAscii('foo-.example', { checkHyphens: true }), null);
    t.equal(tryDomainToAscii('ab--cd.example', { checkHyphens: false }), 'ab--cd.example');
    t.equal(tryDomainToAscii('ab--cd.example', { checkHyphens: true }), null);
    // Valid xn-- label is NOT rejected by CheckHyphens
    t.equal(tryDomainToAscii('xn--caf-dma.example', { checkHyphens: true }), 'xn--caf-dma.example');

    // CheckJoiners (ContextJ)
    t.equal(tryDomainToAscii('a\u200db.example', { checkJoiners: true }), null);
    t.equal(
      tryDomainToAscii('\u0915\u094d\u200d.example', { checkJoiners: true }),
      'xn--11b6iy14e.example',
    );
    t.equal(tryDomainToAscii('a\u200cb.example', { checkJoiners: true }), null);
    // Arabic dual-joining + ZWNJ + dual-joining passes ContextJ
    t.notEqual(tryDomainToAscii('\u0628\u200c\u0628.example', { checkJoiners: true }), null);

    // CheckBidi (RFC 5893)
    // Leading digit in LTR label of Bidi domain fails Rule 1
    t.equal(tryDomainToAscii('1a.\u05d0', { checkBidi: true }), null);
    // Mixing EN and AN in RTL label fails Rule 4
    t.equal(tryDomainToAscii('\u06280\u0660\u0628.example', { checkBidi: true }), null);
    // Valid RTL + LTR domain passes
    t.notEqual(tryDomainToAscii('\u05d0.example', { checkBidi: true }), null);

    // UseSTD3ASCIIRules
    t.equal(tryDomainToAscii('a_b.example', { useSTD3ASCIIRules: false }), 'a_b.example');
    t.equal(tryDomainToAscii('a_b.example', { useSTD3ASCIIRules: true }), null);

    // VerifyDnsLength
    t.equal(
      tryDomainToAscii('a'.repeat(63) + '.com', { verifyDnsLength: true }),
      'a'.repeat(63) + '.com',
    );
    t.equal(tryDomainToAscii('a'.repeat(64) + '.com', { verifyDnsLength: true }), null);
    t.equal(tryDomainToAscii('a..b', { verifyDnsLength: true }), null);
    t.equal(tryDomainToAscii('', { verifyDnsLength: true }), null);
    t.equal(tryDomainToAscii('a.example.', { verifyDnsLength: true }), 'a.example.');

    // beStrict shorthand
    t.equal(tryDomainToAscii('a_b.example', { beStrict: true }), null);
    t.equal(tryDomainToAscii('-a.example', { beStrict: true }), null);
    t.equal(tryDomainToAscii('Example.COM', { beStrict: true }), 'example.com');

    // domainToUnicode & tryDomainToUnicode
    t.equal(domainToUnicode('xn--fa-hia.de'), 'faß.de');
    t.equal(domainToUnicode('xn--caf-dma。example'), 'café.example');
    const badUnicode = tryDomainToUnicode('xn--a.example');
    t.equal(badUnicode.valid, false);
  });
});
