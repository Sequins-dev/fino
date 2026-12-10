/** internal:net/punycode — RFC 3492 encoder/decoder and IDNA domain helpers. */
import { describe, it } from 'fino:test/test';
import {
  decodeIdnaLabel,
  domainToAscii,
  domainToUnicode,
  encodeIdnaLabel,
  punycodeDecode,
  punycodeEncode,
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
});
