/**
 * internal:tty/sanitize strips terminal control sequences from untrusted
 * text, and internal:runtime/untrusted-libc applies it to console output.
 */
import { describe, it } from 'fino:test/test';
import { stripTerminalControlBytes, stripTerminalControls } from 'internal:tty/sanitize';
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

  it('strips raw 8-bit C1 bytes and resists String/RegExp prototype tampering', (t) => {
    // Raw 0x9b (8-bit CSI) followed by "2J" around ASCII "ab".
    const raw = new Uint8Array([0x61, 0x9b, 0x32, 0x4a, 0x62]);
    t.deepEqual([...stripTerminalControlBytes(raw)], [0x61, 0x62]);

    const origReplace = String.prototype.replace;
    const origRegExpReplace = RegExp.prototype[Symbol.replace];
    try {
      String.prototype.replace = function () {
        return String(this);
      };
      RegExp.prototype[Symbol.replace] = function (s: string) {
        return String(s);
      };
      t.equal(stripTerminalControls('\x1b]0;title\x07safe\x1b[31m!'), 'safe!');
      const utf8 = new TextEncoder().encode('\x1b]52;c;YQ==\x07café\x9b2J🎉');
      t.equal(new TextDecoder().decode(stripTerminalControlBytes(utf8)), 'café🎉');
    } finally {
      String.prototype.replace = origReplace;
      RegExp.prototype[Symbol.replace] = origRegExpReplace;
    }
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
