/**
 * Focused unit tests for internal:mime/multipart.
 */
import { describe, it } from 'fino:test/test';
import {
  createMultipartBoundary,
  escapeDispositionParameter,
  formatContentDisposition,
  isValidMultipartBoundary,
  parseContentDisposition,
  parseHeaderParameter,
  parseMultipart,
  parseMultipartBoundary,
  serializeMultipart,
  serializeMultipartText,
} from 'internal:mime/multipart';

const decode = (b: Uint8Array) => new TextDecoder().decode(b);
const encode = (s: string) => new TextEncoder().encode(s);

describe('internal:mime/multipart — boundaries', () => {
  it('generates cryptographically unique base64url and hex boundaries', (t) => {
    const b64Set = new Set<string>();
    const hexSet = new Set<string>();
    for (let i = 0; i < 16; i++) {
      const b64 = createMultipartBoundary();
      t.ok(b64.startsWith('----fino-multipart-'), 'default prefix applied');
      t.equal(isValidMultipartBoundary(b64), true, 'generated boundary is RFC 2046 valid');
      b64Set.add(b64);

      const hex = createMultipartBoundary({ prefix: 'fino-', byteLength: 16, encoding: 'hex' });
      t.match(hex, /^fino-[0-9a-f]{32}$/, 'hex boundary matches expected format');
      t.equal(isValidMultipartBoundary(hex, 66), true);
      hexSet.add(hex);
    }
    t.equal(b64Set.size, 16, 'all base64url boundaries are unique');
    t.equal(hexSet.size, 16, 'all hex boundaries are unique');
  });

  it('validates boundary characters and length bounds', (t) => {
    t.equal(isValidMultipartBoundary(''), false, 'empty boundary rejected');
    t.equal(isValidMultipartBoundary('a'.repeat(70)), true, '70-char boundary accepted');
    t.equal(isValidMultipartBoundary('a'.repeat(71)), false, '71-char boundary rejected');
    t.equal(isValidMultipartBoundary('a'.repeat(66), 66), true, 'custom maxLength accepted');
    t.equal(isValidMultipartBoundary('a'.repeat(67), 66), false, 'custom maxLength enforced');
    t.equal(isValidMultipartBoundary('bad boundary'), false, 'spaces rejected');
    t.equal(isValidMultipartBoundary('bad\r\nboundary'), false, 'CRLF rejected');
  });
});

describe('internal:mime/multipart — header parameters & Content-Disposition', () => {
  it('escapes and formats Content-Disposition without header injection', (t) => {
    const escaped = escapeDispositionParameter('a"\r\nX-Evil: 1\nnext');
    t.equal(escaped.includes('\r'), false);
    t.equal(escaped.includes('\n'), false);
    t.equal(escaped.includes('"'), false);

    const header = formatContentDisposition('form-data', {
      name: 'field',
      filename: 'report "2026"\n.csv',
      omitted: undefined,
    });
    t.equal(header.includes('omitted'), false);
    const parsed = parseContentDisposition(header);
    t.equal(parsed.type, 'form-data');
    t.equal(parsed.name, 'field');
    t.equal(parsed.filename, 'report "2026"\r\n.csv');
  });

  it('parses quoted, unquoted, and semicolon-containing parameters', (t) => {
    t.equal(
      parseMultipartBoundary('multipart/form-data; boundary="abc;def"'),
      'abc;def',
      'semicolon inside quoted boundary is preserved',
    );
    t.equal(
      parseMultipartBoundary('multipart/mixed; BOUNDARY=plain-123; charset=utf-8'),
      'plain-123',
      'case-insensitive parameter lookup',
    );
    t.equal(parseHeaderParameter('form-data; name="a\\"b"', 'name'), 'a"b');
    t.equal(parseHeaderParameter('text/plain', 'boundary'), null);
  });
});

describe('internal:mime/multipart — serialize & parse round-trips', () => {
  it('round-trips text and binary parts including NUL and high bytes', (t) => {
    const binary = new Uint8Array([0, 1, 13, 10, 45, 45, 127, 128, 254, 255]);
    const { boundary, body } = serializeMultipart(
      [
        {
          headers: [
            ['Content-Disposition', formatContentDisposition('form-data', { name: 'note' })],
          ],
          body: 'hello world\r\nline 2',
        },
        {
          headers: [
            [
              'Content-Disposition',
              formatContentDisposition('form-data', { name: 'bin', filename: 'data.bin' }),
            ],
            ['Content-Type', 'application/octet-stream'],
          ],
          body: binary,
        },
      ],
      'fixed-test-boundary',
    );
    t.equal(boundary, 'fixed-test-boundary');
    const parsed = parseMultipart(body, boundary);
    t.equal(parsed.length, 2);
    t.equal(decode(parsed[0]!.body), 'hello world\r\nline 2');
    t.deepEqual(Array.from(parsed[1]!.body), Array.from(binary));
    t.equal(parsed[1]!.headers.get('content-type'), 'application/octet-stream');
    const disp = parseContentDisposition(parsed[1]!.headers.get('content-disposition') ?? '');
    t.equal(disp.name, 'bin');
    t.equal(disp.filename, 'data.bin');
  });

  it('handles empty parts list and allowEmpty option', (t) => {
    const zero = serializeMultipart([], 'b1', { emptyAsZeroBytes: true });
    t.equal(zero.body.byteLength, 0);
    t.deepEqual(parseMultipart(zero.body, 'b1', { allowEmpty: true }), []);
    t.throws(() => parseMultipart(zero.body, 'b1'), TypeError);

    const closed = serializeMultipart([], 'b1');
    t.equal(decode(closed.body), '--b1--\r\n');
    t.deepEqual(parseMultipart(closed.body, 'b1'), []);
  });

  it('round-trips serializeMultipartText with parseMultipart', (t) => {
    const raw = serializeMultipartText(
      [
        'Content-Type: text/plain\r\n\r\nplain body\r\n',
        'Content-Type: text/html\r\n\r\n<p>html</p>\r\n',
      ],
      'email-b',
    );
    const parts = parseMultipart(encode(raw), 'email-b');
    t.equal(parts.length, 2);
    t.equal(parts[0]!.headers.get('content-type'), 'text/plain');
    t.equal(decode(parts[0]!.body), 'plain body');
    t.equal(parts[1]!.headers.get('content-type'), 'text/html');
    t.equal(decode(parts[1]!.body), '<p>html</p>');
  });

  it('rejects malformed boundaries and framing', (t) => {
    t.throws(() => parseMultipart(encode('--b--\r\n'), ''), TypeError, 'empty boundary');
    t.throws(
      () => parseMultipart(encode('--b\r\nX: 1\r\n\r\nhi'), 'b'),
      TypeError,
      'missing closing boundary',
    );
    t.throws(
      () => parseMultipart(encode('--b\r\nX: 1\r\n\r\nhi\r\n--b--junk'), 'b'),
      TypeError,
      'trailing junk after closing boundary',
    );
    t.throws(
      () => parseMultipart(encode('preamble\r\n--b--\r\n'), 'b'),
      TypeError,
      'missing opening boundary',
    );
  });
});
