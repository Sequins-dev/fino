/**
 * Tests for fino:format/ndjson — synchronous and streaming NDJSON parsing and serialization.
 */
import { describe, it } from 'fino:test/test';
import {
  DEFAULT_MAX_LINE_LENGTH,
  NdjsonParseError,
  parse,
  parseLines,
  parseStream,
  stringify,
  stringifyLine,
  stringifyStream,
} from 'fino:format/ndjson';

const enc = new TextEncoder();

describe('fino:format/ndjson', () => {
  it('parses strings and UTF-8 bytes with LF/CRLF endings and blank-line handling', (t) => {
    t.equal(DEFAULT_MAX_LINE_LENGTH, 64 * 1024 * 1024);
    t.deepEqual(parse(''), []);
    t.deepEqual(parse('{"a":1}\n\n{"a":2}\r\n  \r\n{"a":3}'), [{ a: 1 }, { a: 2 }, { a: 3 }]);
    t.deepEqual(parse(enc.encode('1\n"two"\ntrue\nnull\n')), [1, 'two', true, null]);

    // Reviver support
    t.deepEqual(
      parse<{ n: number }>('{"n":2}\n{"n":5}\n', {
        reviver: (k, v) => (k === 'n' ? (v as number) * 10 : v),
      }),
      [{ n: 20 }, { n: 50 }],
    );

    // skipEmptyLines: false rejects blank lines with accurate 1-based line number
    t.throws(
      () => parse('{"ok":1}\n\n{"ok":2}', { skipEmptyLines: false }),
      (e: unknown) => e instanceof NdjsonParseError && e instanceof SyntaxError && e.line === 2,
    );

    // Malformed JSON carries line number and cause
    t.throws(
      () => parse('{"ok":1}\n\n{"bad":\n'),
      (e: unknown) =>
        e instanceof NdjsonParseError &&
        e.line === 3 &&
        e.cause instanceof SyntaxError &&
        /^NDJSON line 3: /.test(e.message),
    );

    // maxLineLength enforcement
    t.throws(() => parse('{"x":"123456"}\n', { maxLineLength: 8 }), RangeError);
    t.deepEqual(parse('{"x":1}\n', { maxLineLength: 7 }), [{ x: 1 }]);

    // fatal UTF-8 mode
    t.throws(() => parse(Uint8Array.of(0x22, 0xff, 0x22), { fatal: true }), TypeError);
  });

  it('streams records across arbitrary byte and string chunk boundaries and closes on early return', async (t) => {
    // Split multi-byte UTF-8 ("é" = c3 a9) and JSON syntax across chunks.
    const full = enc.encode('{"s":"é"}\r\n{"s":"ü"}\n');
    const chunks = [full.subarray(0, 7), full.subarray(7, 13), full.subarray(13)];
    const rows: { s: string }[] = [];
    for await (const row of parseStream<{ s: string }>(chunks)) rows.push(row);
    t.deepEqual(rows, [{ s: 'é' }, { s: 'ü' }]);

    const fromLines: { k: number }[] = [];
    for await (const row of parseLines<{ k: number }>(['{"k":', '1}\n\n{"k":2}'])) {
      fromLines.push(row);
    }
    t.deepEqual(fromLines, [{ k: 1 }, { k: 2 }]);

    // Early break closes upstream generator.
    let closed = false;
    async function* endless(): AsyncGenerator<Uint8Array> {
      try {
        for (let i = 0; ; i++) yield enc.encode(`{"i":${i}}\n`);
      } finally {
        closed = true;
      }
    }
    const taken: number[] = [];
    for await (const item of parseStream<{ i: number }>(endless())) {
      taken.push(item.i);
      if (taken.length === 2) break;
    }
    t.deepEqual(taken, [0, 1]);
    t.equal(closed, true);
  });

  it('serializes records synchronously and lazily, rejecting non-JSON values', async (t) => {
    t.equal(stringify([]), '');
    t.equal(stringify([{ a: 1 }, { a: 2 }]), '{"a":1}\n{"a":2}\n');
    t.equal(stringify([{ a: 1 }, { a: 2 }], { trailingNewline: false }), '{"a":1}\n{"a":2}');
    t.equal(stringifyLine({ ok: true }), '{"ok":true}\n');
    t.equal(stringify([{ a: 1, b: 2 }], { replacer: ['a'] }), '{"a":1}\n');

    const streamed: string[] = [];
    for await (const line of stringifyStream([{ x: 1 }, { x: 2 }])) streamed.push(line);
    t.deepEqual(streamed, ['{"x":1}\n', '{"x":2}\n']);

    t.throws(() => stringifyLine(undefined), TypeError);
    t.throws(() => stringify([Symbol('s')]), TypeError);
  });
});
