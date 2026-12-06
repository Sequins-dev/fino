/**
 * Sandbox launcher frame bounds and socket framing tests.
 */
import { describe, it } from 'fino:test/test';
import {
  encodeFrame,
  FrameDecoder,
  MAX_SANDBOX_FRAME_BYTES,
  readFrame,
  writeFrame,
} from 'internal:security/sandbox/frame';
import { AF_UNIX, libc, SOCK_STREAM } from 'internal:security/sandbox/ffi';

function socketpair(): [number, number] {
  const descriptors = new ArrayBuffer(8);
  const status = Number(libc.symbols.socketpair(AF_UNIX, SOCK_STREAM, 0, descriptors));
  if (status !== 0) throw new Error(`socketpair failed with status ${status}`);
  const view = new DataView(descriptors);
  return [view.getInt32(0, true), view.getInt32(4, true)];
}

function closePair(pair: [number, number]): void {
  libc.symbols.close(pair[0]);
  libc.symbols.close(pair[1]);
}

describe('sandbox launcher frames', () => {
  it('round-trips an ordinary frame', (t) => {
    const pair = socketpair();
    try {
      writeFrame(pair[0], { type: 'report', installed: [] });
      t.deepEqual(
        readFrame(pair[1]),
        { type: 'report', installed: [] },
        'frame payload survives the socket boundary',
      );
    } finally {
      closePair(pair);
    }
  });

  it('rejects oversized local payloads before allocating a frame', (t) => {
    t.throws(
      () => encodeFrame('x'.repeat(MAX_SANDBOX_FRAME_BYTES)),
      /sandbox frame payload exceeds/i,
      'JSON string overhead crosses the payload limit',
    );
  });

  it('rejects an oversized peer header before reading its payload', (t) => {
    const pair = socketpair();
    try {
      const header = new ArrayBuffer(4);
      new DataView(header).setUint32(0, MAX_SANDBOX_FRAME_BYTES + 1, true);
      t.equal(
        Number(libc.symbols.write(pair[0], header, 4)),
        4,
        'oversized header is written without a payload',
      );
      t.throws(
        () => readFrame(pair[1]),
        /sandbox frame payload exceeds/i,
        'declared length fails without waiting for or allocating a body',
      );
    } finally {
      closePair(pair);
    }
  });
});

describe('sandbox frame decoder', () => {
  it('decodes frames split across arbitrary chunks', (t) => {
    const first = encodeFrame({ type: 'report', installed: ['a'] });
    const second = encodeFrame({ type: 'error', stage: 'chdir' });
    const bytes = new Uint8Array(first.byteLength + second.byteLength);
    bytes.set(first);
    bytes.set(second, first.byteLength);
    const decoder = new FrameDecoder();
    const frames: unknown[] = [];
    for (let i = 0; i < bytes.byteLength; i++) {
      decoder.push(bytes.subarray(i, i + 1));
      for (let frame = decoder.next(); frame !== undefined; frame = decoder.next()) {
        frames.push(frame);
      }
    }
    t.deepEqual(
      frames,
      [
        { type: 'report', installed: ['a'] },
        { type: 'error', stage: 'chdir' },
      ],
      'both frames arrive whole and in order',
    );
    decoder.finish();
  });

  it('decodes several frames from one chunk and an empty payload as {}', (t) => {
    const empty = new Uint8Array(4);
    const value = encodeFrame([1, 2]);
    const bytes = new Uint8Array(empty.byteLength + value.byteLength);
    bytes.set(value);
    bytes.set(empty, value.byteLength);
    const decoder = new FrameDecoder();
    decoder.push(bytes);
    t.deepEqual(decoder.next(), [1, 2], 'first frame');
    t.deepEqual(decoder.next(), {}, 'zero-length frame');
    t.equal(decoder.next(), undefined, 'nothing further');
  });

  it('copies pushed bytes so the caller may reuse its buffer', (t) => {
    const frame = encodeFrame({ ok: true });
    const chunk = frame.slice(0, 6);
    const decoder = new FrameDecoder();
    decoder.push(chunk);
    chunk.fill(0);
    decoder.push(frame.subarray(6));
    t.deepEqual(decoder.next(), { ok: true }, 'earlier bytes were retained');
  });

  it('distinguishes a clean end of input from a truncated frame', (t) => {
    const frame = encodeFrame({ type: 'report' });
    const clean = new FrameDecoder();
    clean.push(frame);
    clean.next();
    clean.finish();
    t.ok(true, 'end of input between frames is clean');
    const header = new FrameDecoder();
    header.push(frame.subarray(0, 2));
    t.throws(() => header.finish(), /truncated by peer/, 'partial header');
    const body = new FrameDecoder();
    body.push(frame.subarray(0, 6));
    t.equal(body.next(), undefined, 'incomplete body is not a frame');
    t.throws(() => body.finish(), /header without body/, 'partial body');
  });

  it('rejects an oversized declared length once its header arrives', (t) => {
    const header = new Uint8Array(4);
    new DataView(header.buffer).setUint32(0, MAX_SANDBOX_FRAME_BYTES + 1, true);
    const decoder = new FrameDecoder();
    decoder.push(header.subarray(0, 3));
    t.equal(decoder.next(), undefined, 'an incomplete header waits');
    decoder.push(header.subarray(3));
    t.throws(() => decoder.next(), /sandbox frame payload exceeds/i, 'oversized length');
  });
});
