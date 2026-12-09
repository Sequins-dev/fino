/**
 * internal:mime/encoding: quoted-printable (RFC 2045 §6.7), encoded words
 * (RFC 2047), RFC 2231 parameters, mailbox parsing and formatting, line-break
 * normalization, folding, and the 998-octet line limit — tested directly,
 * independent of fino:email.
 */
import { describe, it } from 'fino:test/test';
import { decodeBase64 } from 'fino:bytes';
import {
  assertLineLengths,
  encodeHeaderText,
  encodeParameter,
  encodeQuotedPrintable,
  foldHeaderLine,
  formatMailbox,
  is7bitSafe,
  normalizeLineBreaks,
  parseMailbox,
} from 'internal:mime/encoding';

function decodeQuotedPrintable(text: string): string {
  const joined = text.replace(/=\r\n/g, '');
  const bytes: number[] = [];
  for (let i = 0; i < joined.length; i++) {
    if (joined[i] === '=') {
      bytes.push(parseInt(joined.slice(i + 1, i + 3), 16));
      i += 2;
    } else {
      bytes.push(joined.charCodeAt(i));
    }
  }
  return new TextDecoder().decode(new Uint8Array(bytes));
}

function decodeWords(text: string): Uint8Array {
  return text
    .split(/\r\n /)
    .map((word) => {
      const match = /^=\?UTF-8\?B\?([A-Za-z0-9+/=]*)\?=$/.exec(word);
      if (match === null) throw new Error(`not an encoded word: ${word}`);
      return decodeBase64(match[1]!);
    })
    .reduce((all, bytes) => {
      const next = new Uint8Array(all.length + bytes.length);
      next.set(all);
      next.set(bytes, all.length);
      return next;
    }, new Uint8Array(0));
}

describe('quoted-printable', () => {
  it('escapes non-ASCII, =, and trailing whitespace, and round-trips', (t) => {
    t.equal(encodeQuotedPrintable('a=b'), 'a=3Db');
    t.equal(encodeQuotedPrintable('tail \nnext\t'), 'tail=20\r\nnext=09');
    const text = 'Grüße, 你好 — ok\r\nsecond line';
    const encoded = encodeQuotedPrintable(text);
    t.notOk(/[^\x00-\x7f]/.test(encoded));
    t.equal(decodeQuotedPrintable(encoded), text);
  });

  it('soft-breaks long lines at 76 characters', (t) => {
    const text = 'é'.repeat(200) + ' ' + 'x'.repeat(300);
    const encoded = encodeQuotedPrintable(text);
    const lines = encoded.split('\r\n');
    t.ok(lines.length > 5);
    t.ok(
      lines.every((line) => line.length <= 76),
      `${lines.map((l) => l.length)}`,
    );
    t.ok(
      lines.slice(0, -1).every((line) => line.endsWith('=')),
      'soft breaks',
    );
    t.equal(decodeQuotedPrintable(encoded), text);
  });

  it('is7bitSafe accepts short ASCII lines only', (t) => {
    t.ok(is7bitSafe('ascii\nlines'));
    t.notOk(is7bitSafe('ü'));
    t.notOk(is7bitSafe('x'.repeat(999)));
    t.notOk(is7bitSafe('nul\0'));
  });
});

describe('RFC 2047 encoded words', () => {
  it('leaves printable ASCII alone and encodes everything else', (t) => {
    t.equal(encodeHeaderText('Hello world'), 'Hello world');
    t.ok(encodeHeaderText('looks =?like?= a word').startsWith('=?UTF-8?B?'));
    const text = 'Grüße aus Köln — '.repeat(10);
    const encoded = encodeHeaderText(text);
    const words = encoded.split('\r\n ');
    t.ok(words.length > 1, 'long text spans several words');
    t.ok(
      words.every((word) => word.length <= 75),
      'each word is at most 75 characters',
    );
    t.equal(new TextDecoder().decode(decodeWords(encoded)), text);
    for (const word of words) {
      const bytes = decodeWords(word);
      t.equal(
        new TextDecoder('utf-8', { fatal: true }).decode(bytes).length > 0,
        true,
        'no word splits a UTF-8 sequence',
      );
    }
  });
});

describe('RFC 2231 parameters', () => {
  it('quotes short safe values and extends the rest', (t) => {
    t.equal(encodeParameter('filename', 'report.pdf'), 'filename="report.pdf"');
    t.equal(encodeParameter('filename', 'a"b\\c'), "filename*=UTF-8''a%22b%5Cc");
    t.equal(encodeParameter('filename', 'ü.txt'), "filename*=UTF-8''%C3%BC.txt");
    const long = encodeParameter('filename', 'é'.repeat(40));
    const parts = long.split(';\r\n ');
    t.ok(parts.length > 1);
    t.ok(parts[0]!.startsWith("filename*0*=UTF-8''"));
    t.ok(parts[1]!.startsWith('filename*1*=%'));
    t.ok(
      parts.every((part) => !/%[0-9A-F]?$/.test(part)),
      'no %XX is split',
    );
    t.equal(
      decodeURIComponent(
        parts.map((part) => part.replace(/^filename\*\d+\*=(UTF-8'')?/, '')).join(''),
      ),
      'é'.repeat(40),
    );
    t.throws(() => encodeParameter('bad name', 'x'), /parameter name/);
  });
});

describe('mailboxes', () => {
  it('parses the last angle-bracketed address and unquotes names', (t) => {
    t.deepEqual(parseMailbox('ada@example.test'), { name: null, address: 'ada@example.test' });
    t.deepEqual(parseMailbox('"Smith, \\"J\\"" <j@example.test>'), {
      name: 'Smith, "J"',
      address: 'j@example.test',
    });
    t.equal(parseMailbox('Evil <x@evil.test> <ok@example.test>').address, 'ok@example.test');
  });

  it('formats names safely', (t) => {
    t.equal(formatMailbox('Ada <ada@example.test>'), 'Ada <ada@example.test>');
    t.equal(formatMailbox('Smith, Jane <j@example.test>'), '"Smith, Jane" <j@example.test>');
    t.equal(formatMailbox('a"b <c@example.test>'), '"a\\"b" <c@example.test>');
    t.ok(formatMailbox('Jörg <j@example.test>').startsWith('=?UTF-8?B?'));
  });
});

describe('line handling', () => {
  it('normalizes CR, LF, and CRLF to CRLF', (t) => {
    t.equal(normalizeLineBreaks('a\rb\nc\r\nd'), 'a\r\nb\r\nc\r\nd');
  });

  it('folds long header lines at spaces', (t) => {
    const folded = foldHeaderLine('Subject: ' + 'word '.repeat(40).trim());
    const lines = folded.split('\r\n');
    t.ok(lines.length > 1);
    t.ok(lines.every((line) => line.length <= 78));
    t.ok(lines.slice(1).every((line) => line.startsWith(' ')));
    t.equal(foldHeaderLine('Subject: short'), 'Subject: short');
  });

  it('enforces 998 octets per line, counting UTF-8 bytes', (t) => {
    assertLineLengths('x'.repeat(998));
    t.throws(() => assertLineLengths('x'.repeat(999)), /998/);
    t.throws(() => assertLineLengths('é'.repeat(500)), /998/, '1000 octets');
  });
});
