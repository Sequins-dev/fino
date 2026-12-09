/**
 * internal:tty/sanitize strips terminal control sequences from untrusted
 * text, and internal:runtime/untrusted-libc applies it to console output.
 */
import { describe, it } from 'fino:test/test';
import { stripTerminalControls } from 'internal:tty/sanitize';
import { freeNative, getpid, writeBytes } from 'internal:runtime/untrusted-libc';

describe('stripTerminalControls', () => {
  it('removes control sequences and strings in 7-bit and 8-bit form', (t) => {
    for (const [input, expected] of [
      ['a\x1b[31mb\x1b[0m', 'ab'],
      ['a\x1b[?25lb', 'ab'],
      ['a\x1b]0;title\x07b', 'ab'],
      ['a\x1b]8;;https://evil.example\x1b\\link\x1b]8;;\x1b\\b', 'alinkb'],
      ['a\x1b]52;c;Y2xpcA==\x07b', 'ab'],
      ['a\x1bP1$r\x1b\\b', 'ab'],
      ['a\x1b_apc\x1b\\b', 'ab'],
      ['a\x1b(Bb', 'ab'],
      ['a\x1bcb', 'ab'],
      ['a\x9b2Jb', 'ab'],
      ['a\x9d0;title\x9cb', 'ab'],
      ['a\x1b]0;never terminated', 'a'],
      ['a\x1b', 'a'],
    ] as const) {
      t.equal(stripTerminalControls(input), expected, JSON.stringify(input));
    }
  });

  it('removes other control characters but keeps tab, newline, and text', (t) => {
    t.equal(stripTerminalControls('a\rb\bc\x00d\x7fe\x85f'), 'abcdef');
    t.equal(stripTerminalControls('tab\there\nnext line'), 'tab\there\nnext line');
    t.equal(stripTerminalControls('café — 日本 🎉'), 'café — 日本 🎉');
  });
});

describe('internal:runtime/untrusted-libc', () => {
  it('writes only to stdout and stderr', (t) => {
    t.throws(() => writeBytes(3, new Uint8Array([104, 105])), /descriptor 3 is unavailable/);
  });

  it('refuses to free native memory', (t) => {
    t.throws(() => freeNative(new ArrayBuffer(8)), /freeNative is unavailable/);
  });

  it('reports the fixed process id', (t) => {
    t.equal(getpid(), 1);
  });
});
