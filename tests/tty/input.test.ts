import { describe, it } from 'fino:test/test';
import {
  TerminalInputDecoder,
  TuiInput,
  decodeCsi,
  decodeInputText,
  decodeTuiInput,
  type TerminalInputSource,
} from 'internal:tty/input';

const encoder = new TextEncoder();

describe('internal:tty/input decoding', () => {
  it('decodes printable ASCII, non-BMP UTF-8, control keys, and Alt combinations', (t) => {
    t.deepEqual(decodeTuiInput(encoder.encode('a😀中')), [
      { type: 'key', key: 'a', text: 'a' },
      { type: 'key', key: '😀', text: '😀' },
      { type: 'key', key: '中', text: '中' },
    ]);
    t.deepEqual(decodeTuiInput(Uint8Array.of(1, 3, 4, 8, 9, 10, 13, 26, 127)), [
      { type: 'key', key: 'a', ctrl: true },
      { type: 'key', key: 'c', ctrl: true },
      { type: 'key', key: 'd', ctrl: true },
      { type: 'key', key: 'backspace' },
      { type: 'key', key: 'tab' },
      { type: 'key', key: 'enter' },
      { type: 'key', key: 'enter' },
      { type: 'key', key: 'z', ctrl: true },
      { type: 'key', key: 'backspace' },
    ]);
    t.deepEqual(decodeTuiInput(encoder.encode('\x1Bx\x1B😀')), [
      { type: 'key', key: 'x', alt: true },
      { type: 'key', key: '😀', alt: true },
    ]);
    t.deepEqual(decodeTuiInput(encoder.encode('\x1B')), [{ type: 'key', key: 'escape' }]);
  });

  it('decodes CSI arrow, navigation, tilde, and SGR mouse sequences', (t) => {
    const seqs = [
      '\x1B[A',
      '\x1B[B',
      '\x1B[C',
      '\x1B[D',
      '\x1B[H',
      '\x1B[F',
      '\x1B[Z',
      '\x1B[1~',
      '\x1B[3~',
      '\x1B[4~',
      '\x1B[5~',
      '\x1B[6~',
    ];
    t.deepEqual(
      seqs.map((s) => decodeCsi(s)),
      [
        { type: 'key', key: 'up' },
        { type: 'key', key: 'down' },
        { type: 'key', key: 'right' },
        { type: 'key', key: 'left' },
        { type: 'key', key: 'home' },
        { type: 'key', key: 'end' },
        { type: 'key', key: 'tab', shift: true },
        { type: 'key', key: 'home' },
        { type: 'key', key: 'delete' },
        { type: 'key', key: 'end' },
        { type: 'key', key: 'pageup' },
        { type: 'key', key: 'pagedown' },
      ],
    );
    t.equal(decodeCsi('\x1B[99~'), null, 'unknown tilde sequence returns null');
    t.deepEqual(decodeCsi('\x1B[<29;4;9m'), {
      type: 'mouse',
      action: 'release',
      button: 'middle',
      x: 3,
      y: 8,
      shift: true,
      alt: true,
      ctrl: true,
    });
    t.deepEqual(decodeCsi('\x1B[<34;0;0M'), {
      type: 'mouse',
      action: 'drag',
      button: 'right',
      x: 0,
      y: 0,
      shift: false,
      alt: false,
      ctrl: false,
    });
    t.deepEqual(decodeCsi('\x1B[<65;2;3M'), {
      type: 'mouse',
      action: 'wheel',
      button: 'wheel-down',
      x: 1,
      y: 2,
      shift: false,
      alt: false,
      ctrl: false,
    });
  });

  it('reassembles split UTF-8 and partial CSI escapes across chunks', (t) => {
    const decoder = new TerminalInputDecoder();
    const emoji = encoder.encode('😀');
    t.deepEqual(decoder.push(emoji.slice(0, 2)), [], 'incomplete UTF-8 waits for continuation');
    t.deepEqual(decoder.push(emoji.slice(2)), [{ type: 'key', key: '😀', text: '😀' }]);

    t.deepEqual(decoder.push(encoder.encode('\x1B')), [], 'bare ESC held in streaming mode');
    t.equal(decoder.hasPendingEscape, true);
    t.deepEqual(decoder.push(encoder.encode('[3')), [], 'partial CSI held');
    t.deepEqual(decoder.push(encoder.encode('~')), [{ type: 'key', key: 'delete' }]);
    t.equal(decoder.hasPendingEscape, false);

    // Flushing an escape hold does not drop an active multi-byte UTF-8 sequence.
    t.deepEqual(decoder.push(encoder.encode('\x1B')), []);
    t.deepEqual(decoder.flushEscape(), [{ type: 'key', key: 'escape' }]);
    t.equal(decoder.hasPendingEscape, false);

    // Malformed UTF-8 yields U+FFFD without swallowing the following key.
    t.deepEqual(decoder.push(new Uint8Array([0xc3, 0x0a])), [
      { type: 'key', key: '\uFFFD', text: '\uFFFD' },
      { type: 'key', key: 'enter' },
    ]);

    // End-of-stream flush emits both held escape and truncated UTF-8 replacement.
    t.deepEqual(decoder.push(new Uint8Array([0x1b])), []);
    t.deepEqual(decoder.flush(), [{ type: 'key', key: 'escape' }]);
    t.deepEqual(decoder.push(new Uint8Array([0xf0, 0x9f])), []);
    t.deepEqual(decoder.flush(), [{ type: 'key', key: '\uFFFD', text: '\uFFFD' }]);

    const streaming = decodeInputText('a\x1B[<0;', true);
    t.deepEqual(streaming.events, [{ type: 'key', key: 'a', text: 'a' }]);
    t.equal(streaming.rest, '\x1B[<0;');
  });

  it('drives TuiInput with an injected source, hold window, mouse toggling, and disposal', async (t) => {
    const writes: string[] = [];
    let rawRestored = 0;
    const chunks: Array<Uint8Array | null> = [
      encoder.encode('\x1B'),
      encoder.encode('[A'),
      encoder.encode('\x1B'),
    ];
    let index = 0;
    const source: TerminalInputSource = {
      async read({ signal } = {}) {
        if (index < 2) {
          const value = chunks[index++]!;
          return { done: false, value };
        }
        if (index === 2) {
          const value = chunks[index++]!;
          return { done: false, value };
        }
        // Stay pending until escape hold fires or reader closes.
        return await new Promise((resolve, reject) => {
          if (signal?.aborted) {
            reject(signal.reason);
            return;
          }
          signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
        });
      },
    };

    const input = new TuiInput({
      source,
      mouse: false,
      escapeTimeoutMs: 10,
      write: (text) => {
        writes.push(text);
      },
      enterRaw: () => () => {
        rawRestored++;
      },
    });
    t.equal(input.isRaw, true, 'raw mode entered');
    t.deepEqual(writes, [], 'mouse disabled initially');

    t.equal(input.setMouse(true), true, 'mouse enabled');
    t.equal(input.setMouse(true), true, 'idempotent enable writes once');
    t.equal(writes.length, 1);

    t.deepEqual(await input.read(), { type: 'key', key: 'up' }, 'split CSI reassembled');
    t.deepEqual(
      await input.read(),
      { type: 'key', key: 'escape' },
      'held bare ESC delivers after escapeTimeoutMs',
    );

    const blocked = input.read();
    input.close();
    input.close();
    t.equal(await blocked, null, 'closing resolves a blocked read with null');
    t.equal(rawRestored, 1, 'raw mode restored exactly once');
    t.equal(writes.length, 2, 'mouse mode exited on close');
    t.equal(input.isRaw, false);
  });

  it('clears pending read after a transient source error so subsequent reads succeed', async (t) => {
    let calls = 0;
    const source: TerminalInputSource = {
      async read() {
        calls++;
        if (calls === 1) throw new Error('transient read error');
        if (calls === 2) return { done: false, value: encoder.encode('a') };
        if (calls === 3) return { done: false, value: encoder.encode('\x1B') };
        if (calls === 4) throw new Error('transient error during pending escape');
        if (calls === 5) return { done: false, value: encoder.encode('[A') };
        return { done: true, value: undefined };
      },
    };

    const input = new TuiInput({
      source,
      raw: false,
      mouse: false,
      escapeTimeoutMs: 50,
    });

    await t.rejects(() => input.read(), /transient read error/);
    t.deepEqual(
      await input.read(),
      { type: 'key', key: 'a', text: 'a' },
      'recovers after transient read error',
    );
    await t.rejects(() => input.read(), /transient error during pending escape/);
    t.deepEqual(
      await input.read(),
      { type: 'key', key: 'up' },
      'recovers after transient error during pending escape without leaking timer',
    );
    t.equal(await input.read(), null);
    input.close();
  });
});
