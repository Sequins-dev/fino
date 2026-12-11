/**
 * Internal UTF-8 byte helpers shared by runtime modules.
 *
 * These helpers are deliberately outside `js/globals/encoding.ts` because
 * `encodeUtf8()` and `decodeUtf8()` are implementation primitives, not web
 * standard globals. Public code should use `TextEncoder` and `TextDecoder`.
 *
 * @internal
 */
/**
 * Encode a JS string to a Uint8Array of UTF-8 bytes.
 */
export function encodeUtf8(str: string): Uint8Array {
  let ascii = true;
  for (let i = 0; i < str.length; i++) {
    if (str.charCodeAt(i) >= 128) {
      ascii = false;
      break;
    }
  }
  if (ascii) {
    const buf = new Uint8Array(str.length);
    for (let i = 0; i < str.length; i++) buf[i] = str.charCodeAt(i);
    return buf;
  }
  const buf = new Uint8Array(str.length * 4);
  let pos = 0;
  for (let i = 0; i < str.length; i++) {
    let cp = str.charCodeAt(i);
    if (cp >= 55296 && cp <= 56319) {
      const lo = str.charCodeAt(i + 1);
      if (lo >= 56320 && lo <= 57343) {
        cp = 65536 + ((cp - 55296) << 10) + (lo - 56320);
        i++;
      } else {
        cp = 65533;
      }
    } else if (cp >= 56320 && cp <= 57343) {
      cp = 65533;
    }
    if (cp < 128) {
      buf[pos++] = cp;
    } else if (cp < 2048) {
      buf[pos++] = 192 | (cp >> 6);
      buf[pos++] = 128 | (cp & 63);
    } else if (cp < 65536) {
      buf[pos++] = 224 | (cp >> 12);
      buf[pos++] = 128 | ((cp >> 6) & 63);
      buf[pos++] = 128 | (cp & 63);
    } else {
      buf[pos++] = 240 | (cp >> 18);
      buf[pos++] = 128 | ((cp >> 12) & 63);
      buf[pos++] = 128 | ((cp >> 6) & 63);
      buf[pos++] = 128 | (cp & 63);
    }
  }
  return buf.subarray(0, pos);
}
/**
 * Decode UTF-8 bytes to a JS string.
 *
 * In fatal mode malformed sequences throw `TypeError`; otherwise malformed
 * bytes are replaced with U+FFFD. When `skipBom` is true, an initial UTF-8 BOM
 * is omitted.
 *
 * Output is built from fixed-size chunks of UTF-16 code units, so memory
 * stays proportional to the input: appending one character at a time would
 * make a rope node per character, which exhausts the heap on inputs of a few
 * tens of megabytes.
 */
export function decodeUtf8(
  bytes: Uint8Array,
  fatal: boolean = false,
  skipBom: boolean = true,
): string {
  // ASCII is valid UTF-8 and holds no BOM, whatever the mode.
  if (isAscii(bytes)) return codeUnitsToString(bytes);
  // A UTF-8 sequence never decodes to more UTF-16 units than it has bytes.
  const units = new Uint16Array(Math.max(2, Math.min(bytes.length, CHUNK)));
  const parts: string[] = [];
  let n = 0;
  let i = 0;
  let first = true;
  while (i < bytes.length) {
    // Leave room for a surrogate pair.
    if (n > units.length - 2) {
      parts.push(codeUnitsToString(units.subarray(0, n)));
      n = 0;
    }
    const b0 = bytes[i]!;
    if (b0 < 128 && !first) {
      // Copy an ASCII run up to the end of the buffer in one tight loop.
      const stop = Math.min(bytes.length, i + units.length - n);
      while (i < stop && bytes[i]! < 128) units[n++] = bytes[i++]!;
      continue;
    }
    let cp: number;
    let seqLen: number;
    if (b0 < 128) {
      cp = b0;
      seqLen = 1;
    } else if (b0 >= 194 && b0 <= 223) {
      cp = b0 & 31;
      seqLen = 2;
    } else if (b0 >= 224 && b0 <= 239) {
      cp = b0 & 15;
      seqLen = 3;
    } else if (b0 >= 240 && b0 <= 244) {
      cp = b0 & 7;
      seqLen = 4;
    } else {
      if (fatal)
        throw new TypeError(`TextDecoder: invalid byte 0x${b0.toString(16)} at index ${i}`);
      first = false;
      units[n++] = 0xfffd;
      i++;
      continue;
    }
    if (seqLen >= 3 && i + 1 < bytes.length) {
      const b1 = bytes[i + 1]!;
      const invalidSecond =
        (b1 & 192) === 128 &&
        ((b0 === 224 && b1 < 160) ||
          (b0 === 237 && b1 > 159) ||
          (b0 === 240 && b1 < 144) ||
          (b0 === 244 && b1 > 143));
      if (invalidSecond) {
        if (fatal)
          throw new TypeError(`TextDecoder: invalid byte 0x${b1.toString(16)} at index ${i + 1}`);
        first = false;
        units[n++] = 0xfffd;
        i++;
        continue;
      }
    }
    let valid = true;
    let missingContinuation = false;
    let invalidContinuationOffset = 1;
    for (let j = 1; j < seqLen; j++) {
      if (i + j >= bytes.length) {
        missingContinuation = true;
        valid = false;
        break;
      }
      if ((bytes[i + j]! & 192) !== 128) {
        invalidContinuationOffset = j;
        valid = false;
        break;
      }
      cp = (cp << 6) | (bytes[i + j]! & 63);
    }
    if (!valid) {
      if (fatal) throw new TypeError(`TextDecoder: incomplete sequence at index ${i}`);
      first = false;
      units[n++] = 0xfffd;
      i += missingContinuation ? bytes.length - i : invalidContinuationOffset;
      continue;
    }
    if (
      (seqLen === 2 && cp < 128) ||
      (seqLen === 3 && cp < 2048) ||
      (seqLen === 4 && cp < 65536) ||
      cp > 1114111 ||
      (cp >= 55296 && cp <= 57343)
    ) {
      if (fatal)
        throw new TypeError(`TextDecoder: invalid code point U+${cp.toString(16)} at index ${i}`);
      units[n++] = 0xfffd;
      i += seqLen;
      continue;
    }
    if (first && skipBom && cp === 65279) {
      i += seqLen;
      first = false;
      continue;
    }
    first = false;
    if (cp < 65536) {
      units[n++] = cp;
    } else {
      cp -= 65536;
      units[n++] = 55296 + (cp >> 10);
      units[n++] = 56320 + (cp & 1023);
    }
    i += seqLen;
  }
  parts.push(codeUnitsToString(units.subarray(0, n)));
  return parts.length === 1 ? parts[0]! : parts.join('');
}

/** Code units per `String.fromCharCode` call: well under engine argument limits. */
const CHUNK = 0x8000;

function isAscii(bytes: Uint8Array): boolean {
  for (let k = 0; k < bytes.length; k++) {
    if (bytes[k]! >= 128) return false;
  }
  return true;
}

/** A string of the code units in `units`, converted a chunk at a time. */
function codeUnitsToString(units: Uint8Array | Uint16Array): string {
  if (units.length <= CHUNK) return String.fromCharCode.apply(null, units as unknown as number[]);
  const parts: string[] = [];
  for (let k = 0; k < units.length; k += CHUNK) {
    parts.push(
      String.fromCharCode.apply(null, units.subarray(k, k + CHUNK) as unknown as number[]),
    );
  }
  return parts.join('');
}
