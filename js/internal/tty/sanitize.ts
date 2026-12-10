/**
 * internal:tty/sanitize — strip terminal control sequences from text and bytes.
 *
 * Output from an untrusted source must not drive the terminal it reaches: an
 * escape sequence can retitle the window, rewrite earlier lines, plant
 * clipboard contents (OSC 52), or emit hyperlinks that disguise their target.
 * `stripTerminalControlBytes()` and `stripTerminalControls()` remove every
 * ECMA-48 control sequence and string (CSI, OSC, DCS, SOS, PM, APC, and other
 * escapes, in 7-bit and 8-bit form) and every other C0 and C1 control
 * character, keeping tab and newline, so only printable text remains.
 *
 * Everything here runs on intrinsics captured at module load time, with no
 * `RegExp` or `String.prototype.replace` calls, so prototype or global
 * tampering inside an untrusted Realm cannot disable sanitization.
 *
 * ```ts no_run
 * import { stripTerminalControls } from 'internal:tty/sanitize';
 *
 * stripTerminalControls('\x1b]0;title\x07ok\x1b[31m!'); // 'ok!'
 * ```
 *
 * @internal
 */
import { ObjectGetOwnPropertyDescriptor, ReflectApply, StringCtor } from 'internal:primordials';

const { bind, call } = Function.prototype;
const uncurry = bind.bind(call) as <F extends (this: never, ...args: never[]) => unknown>(
  fn: F,
) => F extends (this: infer T, ...args: infer A) => infer R ? (self: T, ...args: A) => R : never;

const Uint8ArrayCtor = Uint8Array;
const typedArrayProto = Object.getPrototypeOf(Uint8Array.prototype) as object;
const byteLengthGetter = ObjectGetOwnPropertyDescriptor(typedArrayProto, 'byteLength')!.get as (
  this: Uint8Array,
) => number;
const Uint8ArrayByteLength = uncurry(byteLengthGetter);
const bufferGetter = ObjectGetOwnPropertyDescriptor(typedArrayProto, 'buffer')!.get as (
  this: Uint8Array,
) => ArrayBuffer;
const Uint8ArrayBuffer = uncurry(bufferGetter);

const StringPrototypeCharCodeAt = uncurry(String.prototype.charCodeAt) as (
  text: string,
  index: number,
) => number;
const StringFromCharCode = String.fromCharCode;

/** Read a `Uint8Array`'s byte length without consulting tampered getters. @internal */
export function byteLengthOf(bytes: Uint8Array): number {
  return Uint8ArrayByteLength(bytes);
}

/**
 * Encode `text` as UTF-8 bytes using only captured intrinsics.
 *
 * @internal
 */
export function encodeUtf8Primordial(text: string): Uint8Array {
  const str = StringCtor(text);
  const len = str.length;
  const buf = new Uint8ArrayCtor(len * 4);
  let pos = 0;
  for (let i = 0; i < len; i++) {
    let cp = StringPrototypeCharCodeAt(str, i);
    if (cp >= 0xd800 && cp <= 0xdbff) {
      if (i + 1 < len) {
        const lo = StringPrototypeCharCodeAt(str, i + 1);
        if (lo >= 0xdc00 && lo <= 0xdfff) {
          cp = 0x10000 + ((cp - 0xd800) << 10) + (lo - 0xdc00);
          i++;
        } else {
          cp = 0xfffd;
        }
      } else {
        cp = 0xfffd;
      }
    } else if (cp >= 0xdc00 && cp <= 0xdfff) {
      cp = 0xfffd;
    }
    if (cp < 0x80) {
      buf[pos++] = cp;
    } else if (cp < 0x800) {
      buf[pos++] = 0xc0 | (cp >> 6);
      buf[pos++] = 0x80 | (cp & 0x3f);
    } else if (cp < 0x10000) {
      buf[pos++] = 0xe0 | (cp >> 12);
      buf[pos++] = 0x80 | ((cp >> 6) & 0x3f);
      buf[pos++] = 0x80 | (cp & 0x3f);
    } else {
      buf[pos++] = 0xf0 | (cp >> 18);
      buf[pos++] = 0x80 | ((cp >> 12) & 0x3f);
      buf[pos++] = 0x80 | ((cp >> 6) & 0x3f);
      buf[pos++] = 0x80 | (cp & 0x3f);
    }
  }
  return new Uint8ArrayCtor(Uint8ArrayBuffer(buf), 0, pos);
}

/** Skip CSI parameters, intermediates, and optional final byte starting at `i`. */
function skipCsi(bytes: Uint8Array, i: number, len: number): number {
  while (i < len) {
    const b = bytes[i]!;
    if (b >= 0x30 && b <= 0x3f) i++;
    else break;
  }
  while (i < len) {
    const b = bytes[i]!;
    if (b >= 0x20 && b <= 0x2f) i++;
    else break;
  }
  if (i < len) {
    const b = bytes[i]!;
    if (b >= 0x40 && b <= 0x7e) i++;
  }
  return i;
}

/**
 * Skip a control string (OSC when `allowBel` is true; DCS/SOS/PM/APC
 * otherwise) until BEL, 7-bit ST (`ESC \\`), 8-bit ST (UTF-8 `C2 9C` or
 * raw `9C`), another `ESC` (left unconsumed), or end of input.
 */
function skipString(bytes: Uint8Array, i: number, len: number, allowBel: boolean): number {
  while (i < len) {
    const b = bytes[i]!;
    if (allowBel && b === 0x07) return i + 1;
    if (b === 0x1b) {
      if (i + 1 < len && bytes[i + 1] === 0x5c) return i + 2;
      return i;
    }
    if (b === 0xc2 && i + 1 < len && bytes[i + 1] === 0x9c) return i + 2;
    if (b === 0x9c) return i + 1;
    i++;
  }
  return i;
}

/** Valid UTF-8 multi-byte sequence length at `i`, or `0` if not valid >= U+00A0. */
function utf8NonControlLen(bytes: Uint8Array, i: number, len: number): number {
  const b0 = bytes[i]!;
  if (b0 >= 0xc2 && b0 <= 0xdf) {
    if (i + 1 >= len) return 0;
    const b1 = bytes[i + 1]!;
    if ((b1 & 0xc0) !== 0x80) return 0;
    // C2 80..9F is U+0080..U+009F (C1 controls).
    if (b0 === 0xc2 && b1 <= 0x9f) return 0;
    return 2;
  }
  if (b0 >= 0xe0 && b0 <= 0xef) {
    if (i + 2 >= len) return 0;
    const b1 = bytes[i + 1]!;
    const b2 = bytes[i + 2]!;
    if ((b1 & 0xc0) !== 0x80 || (b2 & 0xc0) !== 0x80) return 0;
    if (b0 === 0xe0 && b1 < 0xa0) return 0;
    if (b0 === 0xed && b1 > 0x9f) return 0;
    return 3;
  }
  if (b0 >= 0xf0 && b0 <= 0xf4) {
    if (i + 3 >= len) return 0;
    const b1 = bytes[i + 1]!;
    const b2 = bytes[i + 2]!;
    const b3 = bytes[i + 3]!;
    if ((b1 & 0xc0) !== 0x80 || (b2 & 0xc0) !== 0x80 || (b3 & 0xc0) !== 0x80) return 0;
    if (b0 === 0xf0 && b1 < 0x90) return 0;
    if (b0 === 0xf4 && b1 > 0x8f) return 0;
    return 4;
  }
  return 0;
}

/**
 * Remove terminal control sequences and control characters directly from UTF-8
 * bytes, keeping tab (`0x09`), newline (`0x0a`), printable ASCII, and valid
 * non-control UTF-8 characters.
 *
 * Uses only captured intrinsics so prototype or global mutations cannot bypass
 * sanitization.
 *
 * @internal
 */
export function stripTerminalControlBytes(input: Uint8Array): Uint8Array {
  const len = Uint8ArrayByteLength(input);
  const out = new Uint8ArrayCtor(len);
  let pos = 0;
  let i = 0;
  while (i < len) {
    const b = input[i]!;
    // Printable ASCII, tab, and LF pass straight through.
    if ((b >= 0x20 && b <= 0x7e) || b === 0x09 || b === 0x0a) {
      out[pos++] = b;
      i++;
      continue;
    }
    // 7-bit ESC sequences.
    if (b === 0x1b) {
      if (i + 1 >= len) {
        i++;
        continue;
      }
      const next = input[i + 1]!;
      if (next === 0x5b) {
        // CSI: ESC [
        i = skipCsi(input, i + 2, len);
        continue;
      }
      if (next === 0x5d) {
        // OSC: ESC ]
        i = skipString(input, i + 2, len, true);
        continue;
      }
      if (next === 0x50 || next === 0x58 || next === 0x5e || next === 0x5f) {
        // DCS (P), SOS (X), PM (^), APC (_)
        i = skipString(input, i + 2, len, false);
        continue;
      }
      // Other ESC sequence: ESC [ -/]* [0-~]?
      i++;
      while (i < len) {
        const c = input[i]!;
        if (c >= 0x20 && c <= 0x2f) i++;
        else break;
      }
      if (i < len) {
        const c = input[i]!;
        if (c >= 0x30 && c <= 0x7e) i++;
      }
      continue;
    }
    // Remaining C0 controls and DEL.
    if (b < 0x20 || b === 0x7f) {
      i++;
      continue;
    }
    // UTF-8 encoded C1 controls: C2 80..9F.
    if (b === 0xc2 && i + 1 < len) {
      const b1 = input[i + 1]!;
      if (b1 >= 0x80 && b1 <= 0x9f) {
        if (b1 === 0x9b) {
          i = skipCsi(input, i + 2, len);
        } else if (b1 === 0x9d) {
          i = skipString(input, i + 2, len, true);
        } else if (b1 === 0x90 || b1 === 0x98 || b1 === 0x9e || b1 === 0x9f) {
          i = skipString(input, i + 2, len, false);
        } else {
          i += 2;
        }
        continue;
      }
    }
    // Valid multi-byte UTF-8 >= U+00A0: copy complete character intact.
    const seqLen = utf8NonControlLen(input, i, len);
    if (seqLen > 0) {
      for (let k = 0; k < seqLen; k++) out[pos++] = input[i + k]!;
      i += seqLen;
      continue;
    }
    // Raw 8-bit C1 controls (orphan 80..9F bytes).
    if (b >= 0x80 && b <= 0x9f) {
      if (b === 0x9b) {
        i = skipCsi(input, i + 1, len);
      } else if (b === 0x9d) {
        i = skipString(input, i + 1, len, true);
      } else if (b === 0x90 || b === 0x98 || b === 0x9e || b === 0x9f) {
        i = skipString(input, i + 1, len, false);
      } else {
        i++;
      }
      continue;
    }
    // Other non-control high bytes pass through.
    out[pos++] = b;
    i++;
  }
  return new Uint8ArrayCtor(Uint8ArrayBuffer(out), 0, pos);
}

function decodeUtf8Primordial(bytes: Uint8Array): string {
  const len = Uint8ArrayByteLength(bytes);
  let out = '';
  let i = 0;
  while (i < len) {
    const b0 = bytes[i]!;
    if (b0 < 0x80) {
      out += ReflectApply(StringFromCharCode, null, [b0]);
      i++;
      continue;
    }
    const seqLen = utf8NonControlLen(bytes, i, len);
    if (seqLen === 2) {
      const cp = ((b0 & 0x1f) << 6) | (bytes[i + 1]! & 0x3f);
      out += ReflectApply(StringFromCharCode, null, [cp]);
      i += 2;
      continue;
    }
    if (seqLen === 3) {
      const cp = ((b0 & 0x0f) << 12) | ((bytes[i + 1]! & 0x3f) << 6) | (bytes[i + 2]! & 0x3f);
      out += ReflectApply(StringFromCharCode, null, [cp]);
      i += 3;
      continue;
    }
    if (seqLen === 4) {
      const cp =
        (((b0 & 0x07) << 18) |
          ((bytes[i + 1]! & 0x3f) << 12) |
          ((bytes[i + 2]! & 0x3f) << 6) |
          (bytes[i + 3]! & 0x3f)) -
        0x10000;
      out += ReflectApply(StringFromCharCode, null, [0xd800 + (cp >> 10), 0xdc00 + (cp & 0x3ff)]);
      i += 4;
      continue;
    }
    out += '\ufffd';
    i++;
  }
  return out;
}

/**
 * Remove terminal control sequences and control characters from `text`,
 * keeping tab and newline.
 *
 * @internal
 */
export function stripTerminalControls(text: string): string {
  return decodeUtf8Primordial(stripTerminalControlBytes(encodeUtf8Primordial(text)));
}
