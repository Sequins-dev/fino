/**
 * Benchmarks for fino:parsing/scanner
 *
 * Covers delimited list / integer helpers, 16KiB–64KiB ASCII and UTF-8 text
 * scanning (`peek`, `eat`, `match`, `eatChar`, `eatWhile`, `skipWhitespace`,
 * `mark`+`text`), and binary fixed-width reads (`readU32BE`/`readF64LE`).
 *
 * Run with: ./target/release/fino bench benchmarks/parsing/scanner.bench.ts
 */
import { Scanner } from 'fino:parsing/scanner';
import { bench } from 'fino:bench';

const ASCII_KV_LINE = 'content_type = "application/json", cache_control = "max-age=3600";\n';
const ASCII_16K = ASCII_KV_LINE.repeat(250);
const UTF8_KV_LINE = 'label_α = "café-🚀", region_β = "東京-1";\n';
const UTF8_16K = UTF8_KV_LINE.repeat(350);

const BIN_4K = new Uint8Array(4096);
const binView = new DataView(BIN_4K.buffer);
for (let off = 0; off < BIN_4K.byteLength; off += 12) {
  if (off + 12 > BIN_4K.byteLength) break;
  binView.setUint32(off, off, false);
  binView.setFloat64(off + 4, off * 0.25, true);
}

const isIdent = (c: number) =>
  (c >= 97 && c <= 122) || (c >= 65 && c <= 90) || (c >= 48 && c <= 57) || c === 95 || c >= 128;

bench('scanner helpers', (b) => {
  b.measure('readDelimitedList', () =>
    new Scanner('text/html, application/json, */*').readDelimitedList(','),
  );
  b.measure('readStrictInt', () => new Scanner('12345').readStrictInt());
});

bench('scanner text hot paths (~16KiB)', (b) => {
  b.measure('construct Scanner(16KiB ASCII string)', () => new Scanner(ASCII_16K));

  b.measure('scan 16KiB ASCII kv pairs (eatWhile + match + skipWhitespace)', () => {
    const sc = new Scanner(ASCII_16K);
    let pairs = 0;
    while (!sc.done) {
      sc.skipWhitespace();
      if (sc.done) break;
      sc.eatWhile(isIdent);
      sc.skipWhitespace();
      sc.eatChar('=');
      sc.skipWhitespace();
      if (sc.eatChar('"')) {
        sc.eatUntil((c) => c === 34);
        sc.eatChar('"');
      }
      sc.skipWhitespace();
      if (!sc.eatChar(',')) sc.eatChar(';');
      pairs++;
    }
    return pairs;
  });

  b.measure('scan 16KiB UTF-8 kv pairs (mark + text + eatChar)', () => {
    const sc = new Scanner(UTF8_16K);
    let pairs = 0;
    while (!sc.done) {
      sc.skipWhitespace();
      if (sc.done) break;
      const start = sc.mark();
      sc.eatWhile(isIdent);
      void sc.text(start);
      sc.skipWhitespace();
      sc.match('=');
      sc.skipWhitespace();
      if (sc.eatChar('"')) {
        const valStart = sc.mark();
        sc.eatUntil((c) => c === 34);
        void sc.text(valStart);
        sc.eatChar('"');
      }
      sc.skipWhitespace();
      if (!sc.eatChar(',')) sc.eatChar(';');
      pairs++;
    }
    return pairs;
  });

  b.measure('char-by-char peek + eat (2KiB ASCII)', () => {
    const sc = new Scanner(ASCII_16K.slice(0, 2048));
    let count = 0;
    while (!sc.done) {
      if (sc.peek(1) === '=') count++;
      sc.eat(1);
    }
    return count;
  });
});

bench('scanner binary fixed-width reads (4KiB)', (b) => {
  b.measure('readU32BE + readF64LE x341 records', () => {
    const sc = new Scanner(BIN_4K);
    let sum = 0;
    while (sc.remainingBytes >= 12) {
      sum += sc.readU32BE() + sc.readF64LE();
    }
    return sum;
  });
});
