/**
 * internal:encoding/decoders — stateful WHATWG Encoding Standard decoders.
 *
 * Implements all 40 WHATWG Encoding Standard decoders with full streaming
 * support, exact error-recovery / prepend semantics, fatal mode, and BOM
 * handling for UTF-8, UTF-16LE, and UTF-16BE.
 *
 * - UTF-8 (Encoding §8.1.1)
 * - 28 legacy single-byte encodings (Encoding §9.1)
 * - GBK & GB18030 (Encoding §§11.1–11.2, shared GB18030 decoder)
 * - Big5 (Encoding §12.1.1, including 4 two-code-point pointers)
 * - EUC-JP (Encoding §13.1.1)
 * - ISO-2022-JP (Encoding §13.2.1)
 * - Shift_JIS (Encoding §13.3.1)
 * - EUC-KR (Encoding §14.1.1)
 * - replacement (Encoding §15.1.1)
 * - UTF-16BE / UTF-16LE (Encoding §§15.2–15.4)
 * - x-user-defined (Encoding §15.5.1)
 *
 * WHATWG Encoding Standard: https://encoding.spec.whatwg.org/
 *
 * @internal
 */
import { decodeUtf8 } from '../encoding.ts';
import { type EncodingName, isSingleByteEncoding } from './labels.ts';
import {
  getBig5Index,
  getEucKrIndex,
  getGb18030Index,
  getJis0208Index,
  getJis0212Index,
  getSingleByteIndex,
  lookupGb18030Range,
} from './tables.ts';

/** Chunk size for `String.fromCharCode` conversion (well under V8 argument limits). */
const CHUNK = 0x8000;

/** Stateful streaming decoder contract matching WHATWG Encoding §4.3. */
export interface EncodingDecoder {
  decode(bytes: Uint8Array, endOfQueue: boolean, fatal: boolean, ignoreBOM: boolean): string;
  reset(): void;
}

function codeUnitsToString(units: Uint16Array): string {
  if (units.length === 0) return '';
  if (units.length <= CHUNK) {
    return String.fromCharCode.apply(null, units as unknown as number[]);
  }
  const parts: string[] = [];
  for (let i = 0; i < units.length; i += CHUNK) {
    parts.push(
      String.fromCharCode.apply(null, units.subarray(i, i + CHUNK) as unknown as number[]),
    );
  }
  return parts.join('');
}

/**
 * Chunked UTF-16 code-unit output accumulator used by streaming decoders.
 * Avoids O(N) rope-node allocation on large inputs while supporting optional
 * initial U+FEFF BOM stripping for UTF-8 / UTF-16 decoders.
 */
class OutputWriter {
  #units: Uint16Array;
  #len = 0;
  #parts: string[] | null = null;
  #fatal: boolean;
  #stripBom: boolean;
  bomSeen: boolean;

  constructor(initialCapacity: number, fatal: boolean, stripBom: boolean, bomSeen: boolean) {
    this.#units = new Uint16Array(Math.max(4, Math.min(initialCapacity, CHUNK)));
    this.#fatal = fatal;
    this.#stripBom = stripBom;
    this.bomSeen = bomSeen;
  }

  emit(cp: number): void {
    if (!this.bomSeen) {
      this.bomSeen = true;
      if (this.#stripBom && cp === 0xfeff) return;
    }
    if (this.#len > this.#units.length - 2) {
      if (this.#parts === null) this.#parts = [];
      this.#parts.push(codeUnitsToString(this.#units.subarray(0, this.#len)));
      this.#len = 0;
    }
    if (cp <= 0xffff) {
      this.#units[this.#len++] = cp;
    } else {
      const adj = cp - 0x10000;
      this.#units[this.#len++] = 0xd800 + (adj >>> 10);
      this.#units[this.#len++] = 0xdc00 + (adj & 0x3ff);
    }
  }

  emitError(): void {
    if (this.#fatal) {
      throw new TypeError('TextDecoder: invalid byte sequence');
    }
    this.emit(0xfffd);
  }

  finish(): string {
    if (this.#parts === null) {
      return codeUnitsToString(this.#units.subarray(0, this.#len));
    }
    if (this.#len > 0) {
      this.#parts.push(codeUnitsToString(this.#units.subarray(0, this.#len)));
    }
    return this.#parts.join('');
  }
}

/**
 * Return the largest end index `<= len` where `bytes[start..end]` has no
 * trailing valid incomplete multi-byte UTF-8 sequence that could be completed
 * by a subsequent streaming chunk.
 */
function findCompleteUtf8End(bytes: Uint8Array, start: number): number {
  const len = bytes.byteLength;
  if (start >= len) return start;
  const last = bytes[len - 1]!;
  if (last < 0x80) return len;
  if (last >= 0xc2 && last <= 0xf4) return len - 1;
  if ((last & 0xc0) !== 0x80) return len;

  if (len - 2 < start) return len;
  const b0 = bytes[len - 2]!;
  if (b0 >= 0xe0 && b0 <= 0xef) {
    if ((b0 === 0xe0 && last < 0xa0) || (b0 === 0xed && last > 0x9f)) return len;
    return len - 2;
  }
  if (b0 >= 0xf0 && b0 <= 0xf4) {
    if ((b0 === 0xf0 && last < 0x90) || (b0 === 0xf4 && last > 0x8f)) return len;
    return len - 2;
  }
  if ((b0 & 0xc0) === 0x80 && len - 3 >= start) {
    const lead = bytes[len - 3]!;
    if (lead >= 0xf0 && lead <= 0xf4) {
      if ((lead === 0xf0 && b0 < 0x90) || (lead === 0xf4 && b0 > 0x8f)) return len;
      return len - 3;
    }
  }
  return len;
}

// ---------------------------------------------------------------------------
// UTF-8 decoder (Encoding §8.1.1)
// ---------------------------------------------------------------------------
class Utf8Decoder implements EncodingDecoder {
  #codePoint = 0;
  #bytesSeen = 0;
  #bytesNeeded = 0;
  #lowerBoundary = 0x80;
  #upperBoundary = 0xbf;
  #bomSeen = false;

  reset(): void {
    this.#codePoint = 0;
    this.#bytesSeen = 0;
    this.#bytesNeeded = 0;
    this.#lowerBoundary = 0x80;
    this.#upperBoundary = 0xbf;
    this.#bomSeen = false;
  }

  decode(bytes: Uint8Array, endOfQueue: boolean, fatal: boolean, ignoreBOM: boolean): string {
    const len = bytes.byteLength;
    // Fast path when no partial multi-byte sequence is pending from a prior chunk.
    if (this.#bytesNeeded === 0) {
      if (len === 0) {
        if (endOfQueue) this.reset();
        return '';
      }
      if (endOfQueue) {
        const skipBom = !this.#bomSeen && !ignoreBOM;
        this.reset();
        return decodeUtf8(bytes, fatal, skipBom);
      }
      const completeEnd = findCompleteUtf8End(bytes, 0);
      let prefixText = '';
      if (completeEnd > 0) {
        const slice = completeEnd === len ? bytes : bytes.subarray(0, completeEnd);
        prefixText = decodeUtf8(slice, fatal, !this.#bomSeen && !ignoreBOM);
        this.#bomSeen = true;
      }
      if (completeEnd === len) return prefixText;
      // Feed only the 1..3 trailing incomplete bytes into the state machine.
      for (let i = completeEnd; i < len; i++) {
        const b = bytes[i]!;
        if (this.#bytesNeeded === 0) {
          if (b >= 0xc2 && b <= 0xdf) {
            this.#bytesNeeded = 1;
            this.#codePoint = b & 0x1f;
          } else if (b >= 0xe0 && b <= 0xef) {
            if (b === 0xe0) this.#lowerBoundary = 0xa0;
            else if (b === 0xed) this.#upperBoundary = 0x9f;
            this.#bytesNeeded = 2;
            this.#codePoint = b & 0x0f;
          } else {
            if (b === 0xf0) this.#lowerBoundary = 0x90;
            else if (b === 0xf4) this.#upperBoundary = 0x8f;
            this.#bytesNeeded = 3;
            this.#codePoint = b & 0x07;
          }
        } else {
          this.#lowerBoundary = 0x80;
          this.#upperBoundary = 0xbf;
          this.#codePoint = (this.#codePoint << 6) | (b & 0x3f);
          this.#bytesSeen++;
        }
      }
      return prefixText;
    }

    const out = new OutputWriter(len + 2, fatal, !ignoreBOM, this.#bomSeen);
    try {
      let i = 0;
      while (i < len) {
        const b = bytes[i++]!;
        if (this.#bytesNeeded === 0) {
          if (b <= 0x7f) {
            out.emit(b);
          } else if (b >= 0xc2 && b <= 0xdf) {
            this.#bytesNeeded = 1;
            this.#codePoint = b & 0x1f;
          } else if (b >= 0xe0 && b <= 0xef) {
            if (b === 0xe0) this.#lowerBoundary = 0xa0;
            else if (b === 0xed) this.#upperBoundary = 0x9f;
            this.#bytesNeeded = 2;
            this.#codePoint = b & 0x0f;
          } else if (b >= 0xf0 && b <= 0xf4) {
            if (b === 0xf0) this.#lowerBoundary = 0x90;
            else if (b === 0xf4) this.#upperBoundary = 0x8f;
            this.#bytesNeeded = 3;
            this.#codePoint = b & 0x07;
          } else {
            out.emitError();
          }
          continue;
        }
        if (b < this.#lowerBoundary || b > this.#upperBoundary) {
          this.#codePoint = 0;
          this.#bytesNeeded = 0;
          this.#bytesSeen = 0;
          this.#lowerBoundary = 0x80;
          this.#upperBoundary = 0xbf;
          i--; // Prepend byte so it is reprocessed from the initial state.
          out.emitError();
          continue;
        }
        this.#lowerBoundary = 0x80;
        this.#upperBoundary = 0xbf;
        this.#codePoint = (this.#codePoint << 6) | (b & 0x3f);
        this.#bytesSeen++;
        if (this.#bytesSeen === this.#bytesNeeded) {
          const cp = this.#codePoint;
          this.#codePoint = 0;
          this.#bytesNeeded = 0;
          this.#bytesSeen = 0;
          out.emit(cp);
        }
      }
      if (endOfQueue) {
        if (this.#bytesNeeded !== 0) {
          this.#bytesNeeded = 0;
          this.#bytesSeen = 0;
          this.#codePoint = 0;
          this.#lowerBoundary = 0x80;
          this.#upperBoundary = 0xbf;
          out.emitError();
        }
        this.reset();
      } else {
        this.#bomSeen = out.bomSeen;
      }
      return out.finish();
    } catch (err) {
      if (endOfQueue) this.reset();
      throw err;
    }
  }
}

// ---------------------------------------------------------------------------
// UTF-16LE / UTF-16BE decoder (Encoding §§15.2–15.4)
// ---------------------------------------------------------------------------
class Utf16Decoder implements EncodingDecoder {
  #bigEndian: boolean;
  #leadByte = -1;
  #leadSurrogate = -1;
  #bomSeen = false;

  constructor(bigEndian: boolean) {
    this.#bigEndian = bigEndian;
  }

  reset(): void {
    this.#leadByte = -1;
    this.#leadSurrogate = -1;
    this.#bomSeen = false;
  }

  decode(bytes: Uint8Array, endOfQueue: boolean, fatal: boolean, ignoreBOM: boolean): string {
    const out = new OutputWriter((bytes.byteLength >>> 1) + 2, fatal, !ignoreBOM, this.#bomSeen);
    try {
      const len = bytes.byteLength;
      for (let i = 0; i < len; i++) {
        const b = bytes[i]!;
        if (this.#leadByte === -1) {
          this.#leadByte = b;
          continue;
        }
        const codeUnit = this.#bigEndian ? (this.#leadByte << 8) | b : (b << 8) | this.#leadByte;
        this.#leadByte = -1;

        if (this.#leadSurrogate !== -1) {
          const lead = this.#leadSurrogate;
          this.#leadSurrogate = -1;
          if (codeUnit >= 0xdc00 && codeUnit <= 0xdfff) {
            out.emit(0x10000 + ((lead - 0xd800) << 10) + (codeUnit - 0xdc00));
            continue;
          }
          // Unpaired lead surrogate: emit error, then re-handle `codeUnit`.
          out.emitError();
        }

        if (codeUnit >= 0xd800 && codeUnit <= 0xdbff) {
          this.#leadSurrogate = codeUnit;
          continue;
        }
        if (codeUnit >= 0xdc00 && codeUnit <= 0xdfff) {
          out.emitError();
          continue;
        }
        out.emit(codeUnit);
      }
      if (endOfQueue) {
        if (this.#leadByte !== -1 || this.#leadSurrogate !== -1) {
          this.#leadByte = -1;
          this.#leadSurrogate = -1;
          out.emitError();
        }
        this.reset();
      } else {
        this.#bomSeen = out.bomSeen;
      }
      return out.finish();
    } catch (err) {
      if (endOfQueue) this.reset();
      throw err;
    }
  }
}

// ---------------------------------------------------------------------------
// replacement decoder (Encoding §15.1.1)
// ---------------------------------------------------------------------------
class ReplacementDecoder implements EncodingDecoder {
  #errorReturned = false;

  reset(): void {
    this.#errorReturned = false;
  }

  decode(bytes: Uint8Array, endOfQueue: boolean, fatal: boolean, _ignoreBOM: boolean): string {
    if (bytes.byteLength === 0) {
      if (endOfQueue) this.reset();
      return '';
    }
    if (!this.#errorReturned) {
      this.#errorReturned = true;
      if (fatal) {
        this.reset();
        throw new TypeError('TextDecoder: replacement encoding error');
      }
      if (endOfQueue) this.reset();
      return '\ufffd';
    }
    if (endOfQueue) this.reset();
    return '';
  }
}

// ---------------------------------------------------------------------------
// x-user-defined decoder (Encoding §15.5.1)
// ---------------------------------------------------------------------------
class XUserDefinedDecoder implements EncodingDecoder {
  reset(): void {}

  decode(bytes: Uint8Array, _endOfQueue: boolean, _fatal: boolean, _ignoreBOM: boolean): string {
    if (bytes.byteLength === 0) return '';
    const out = new OutputWriter(bytes.byteLength, false, false, true);
    for (let i = 0; i < bytes.byteLength; i++) {
      const b = bytes[i]!;
      out.emit(b <= 0x7f ? b : 0xf780 + b - 0x80);
    }
    return out.finish();
  }
}

// ---------------------------------------------------------------------------
// Single-byte legacy decoder (Encoding §9.1)
// ---------------------------------------------------------------------------
class SingleByteDecoder implements EncodingDecoder {
  #table: Uint16Array;

  constructor(table: Uint16Array) {
    this.#table = table;
  }

  reset(): void {}

  decode(bytes: Uint8Array, _endOfQueue: boolean, fatal: boolean, _ignoreBOM: boolean): string {
    if (bytes.byteLength === 0) return '';
    const out = new OutputWriter(bytes.byteLength, fatal, false, true);
    const table = this.#table;
    for (let i = 0; i < bytes.byteLength; i++) {
      const b = bytes[i]!;
      if (b <= 0x7f) {
        out.emit(b);
      } else {
        const cp = table[b - 0x80]!;
        if (cp === 0) {
          out.emitError();
        } else {
          out.emit(cp);
        }
      }
    }
    return out.finish();
  }
}

// ---------------------------------------------------------------------------
// GB18030 & GBK decoder (Encoding §§11.1–11.2)
// ---------------------------------------------------------------------------
class Gb18030Decoder implements EncodingDecoder {
  #first = 0;
  #second = 0;
  #third = 0;

  reset(): void {
    this.#first = 0;
    this.#second = 0;
    this.#third = 0;
  }

  decode(bytes: Uint8Array, endOfQueue: boolean, fatal: boolean, _ignoreBOM: boolean): string {
    const out = new OutputWriter(bytes.byteLength + 2, fatal, false, true);
    const table = getGb18030Index();
    // Small LIFO prepend stack (at most 3 bytes prepended at once).
    const prepend: number[] = [];
    let i = 0;
    const len = bytes.byteLength;
    try {
      while (prepend.length > 0 || i < len) {
        const b = prepend.length > 0 ? prepend.pop()! : bytes[i++]!;
        if (this.#third !== 0) {
          if (b < 0x30 || b > 0x39) {
            // Prepend [second, third, b] in order so second is read first.
            prepend.push(b, this.#third, this.#second);
            this.#first = 0;
            this.#second = 0;
            this.#third = 0;
            out.emitError();
            continue;
          }
          const pointer =
            ((this.#first - 0x81) * 10 + (this.#second - 0x30)) * 1260 +
            (this.#third - 0x81) * 10 +
            (b - 0x30);
          this.#first = 0;
          this.#second = 0;
          this.#third = 0;
          const cp = lookupGb18030Range(pointer);
          if (cp === null) {
            out.emitError();
          } else {
            out.emit(cp);
          }
          continue;
        }
        if (this.#second !== 0) {
          if (b >= 0x81 && b <= 0xfe) {
            this.#third = b;
            continue;
          }
          prepend.push(b, this.#second);
          this.#first = 0;
          this.#second = 0;
          out.emitError();
          continue;
        }
        if (this.#first !== 0) {
          if (b >= 0x30 && b <= 0x39) {
            this.#second = b;
            continue;
          }
          const lead = this.#first;
          this.#first = 0;
          const offset = b < 0x7f ? 0x40 : 0x41;
          let cp = 0;
          if ((b >= 0x40 && b <= 0x7e) || (b >= 0x80 && b <= 0xfe)) {
            const pointer = (lead - 0x81) * 190 + (b - offset);
            cp = table[pointer] ?? 0;
          }
          if (cp !== 0) {
            out.emit(cp);
          } else {
            if (b <= 0x7f) prepend.push(b);
            out.emitError();
          }
          continue;
        }
        if (b <= 0x7f) {
          out.emit(b);
        } else if (b === 0x80) {
          out.emit(0x20ac);
        } else if (b >= 0x81 && b <= 0xfe) {
          this.#first = b;
        } else {
          out.emitError();
        }
      }
      if (endOfQueue) {
        if (this.#first !== 0 || this.#second !== 0 || this.#third !== 0) {
          this.reset();
          out.emitError();
        } else {
          this.reset();
        }
      }
      return out.finish();
    } catch (err) {
      if (endOfQueue) this.reset();
      throw err;
    }
  }
}

// ---------------------------------------------------------------------------
// Big5 decoder (Encoding §12.1.1)
// ---------------------------------------------------------------------------
class Big5Decoder implements EncodingDecoder {
  #lead = 0;

  reset(): void {
    this.#lead = 0;
  }

  decode(bytes: Uint8Array, endOfQueue: boolean, fatal: boolean, _ignoreBOM: boolean): string {
    const out = new OutputWriter(bytes.byteLength + 2, fatal, false, true);
    const table = getBig5Index();
    let i = 0;
    const len = bytes.byteLength;
    try {
      while (i < len) {
        const b = bytes[i++]!;
        if (this.#lead !== 0) {
          const lead = this.#lead;
          this.#lead = 0;
          const offset = b < 0x7f ? 0x40 : 0x62;
          let pointer = -1;
          if ((b >= 0x40 && b <= 0x7e) || (b >= 0xa1 && b <= 0xfe)) {
            pointer = (lead - 0x81) * 157 + (b - offset);
          }
          // Four pointers in Big5 map to two Unicode code points (Encoding §12.1.1).
          if (pointer === 1133) {
            out.emit(0x00ca);
            out.emit(0x0304);
            continue;
          }
          if (pointer === 1135) {
            out.emit(0x00ca);
            out.emit(0x030c);
            continue;
          }
          if (pointer === 1164) {
            out.emit(0x00ea);
            out.emit(0x0304);
            continue;
          }
          if (pointer === 1166) {
            out.emit(0x00ea);
            out.emit(0x030c);
            continue;
          }
          const cp = pointer >= 0 ? (table[pointer] ?? 0) : 0;
          if (cp !== 0) {
            out.emit(cp);
          } else {
            if (b <= 0x7f) i--;
            out.emitError();
          }
          continue;
        }
        if (b <= 0x7f) {
          out.emit(b);
        } else if (b >= 0x81 && b <= 0xfe) {
          this.#lead = b;
        } else {
          out.emitError();
        }
      }
      if (endOfQueue) {
        if (this.#lead !== 0) {
          this.#lead = 0;
          out.emitError();
        }
      }
      return out.finish();
    } catch (err) {
      if (endOfQueue) this.reset();
      throw err;
    }
  }
}

// ---------------------------------------------------------------------------
// EUC-JP decoder (Encoding §13.1.1)
// ---------------------------------------------------------------------------
class EucJpDecoder implements EncodingDecoder {
  #jis0212 = false;
  #lead = 0;

  reset(): void {
    this.#jis0212 = false;
    this.#lead = 0;
  }

  decode(bytes: Uint8Array, endOfQueue: boolean, fatal: boolean, _ignoreBOM: boolean): string {
    const out = new OutputWriter(bytes.byteLength + 2, fatal, false, true);
    const jis0208 = getJis0208Index();
    let jis0212: Uint16Array | null = null;
    let i = 0;
    const len = bytes.byteLength;
    try {
      while (i < len) {
        const b = bytes[i++]!;
        if (this.#lead === 0x8e && b >= 0xa1 && b <= 0xdf) {
          this.#lead = 0;
          out.emit(0xff61 - 0xa1 + b);
          continue;
        }
        if (this.#lead === 0x8f && b >= 0xa1 && b <= 0xfe) {
          this.#jis0212 = true;
          this.#lead = b;
          continue;
        }
        if (this.#lead !== 0) {
          const lead = this.#lead;
          this.#lead = 0;
          let cp = 0;
          if (lead >= 0xa1 && lead <= 0xfe && b >= 0xa1 && b <= 0xfe) {
            const pointer = (lead - 0xa1) * 94 + b - 0xa1;
            if (this.#jis0212) {
              if (jis0212 === null) jis0212 = getJis0212Index();
              cp = jis0212[pointer] ?? 0;
            } else {
              cp = jis0208[pointer] ?? 0;
            }
          }
          this.#jis0212 = false;
          if (cp !== 0) {
            out.emit(cp);
          } else {
            if (b <= 0x7f) i--;
            out.emitError();
          }
          continue;
        }
        if (b <= 0x7f) {
          out.emit(b);
        } else if (b === 0x8e || b === 0x8f || (b >= 0xa1 && b <= 0xfe)) {
          this.#lead = b;
        } else {
          out.emitError();
        }
      }
      if (endOfQueue) {
        if (this.#lead !== 0) {
          this.reset();
          out.emitError();
        } else {
          this.reset();
        }
      }
      return out.finish();
    } catch (err) {
      if (endOfQueue) this.reset();
      throw err;
    }
  }
}

// ---------------------------------------------------------------------------
// ISO-2022-JP decoder (Encoding §13.2.1)
// ---------------------------------------------------------------------------
const ISO_ASCII = 0;
const ISO_ROMAN = 1;
const ISO_KATAKANA = 2;
const ISO_LEAD = 3;
const ISO_TRAIL = 4;
const ISO_ESCAPE_START = 5;
const ISO_ESCAPE = 6;

class Iso2022JpDecoder implements EncodingDecoder {
  #state = ISO_ASCII;
  #outputState = ISO_ASCII;
  #lead = 0;
  #outputFlag = false;

  reset(): void {
    this.#state = ISO_ASCII;
    this.#outputState = ISO_ASCII;
    this.#lead = 0;
    this.#outputFlag = false;
  }

  decode(bytes: Uint8Array, endOfQueue: boolean, fatal: boolean, _ignoreBOM: boolean): string {
    const out = new OutputWriter(bytes.byteLength + 2, fatal, false, true);
    let jis0208: Uint16Array | null = null;
    // LIFO prepend stack for escape error recovery (at most 2 bytes).
    const prepend: number[] = [];
    let i = 0;
    const len = bytes.byteLength;
    const EOF = -1;
    let eofSent = false;

    try {
      while (true) {
        let b: number;
        if (prepend.length > 0) {
          b = prepend.pop()!;
        } else if (i < len) {
          b = bytes[i++]!;
        } else if (endOfQueue && !eofSent) {
          b = EOF;
          eofSent = true;
        } else {
          break;
        }

        switch (this.#state) {
          case ISO_ASCII:
            if (b === 0x1b) {
              this.#state = ISO_ESCAPE_START;
            } else if (b >= 0x00 && b <= 0x7f && b !== 0x0e && b !== 0x0f) {
              this.#outputFlag = false;
              out.emit(b);
            } else if (b === EOF) {
              this.reset();
              return out.finish();
            } else {
              this.#outputFlag = false;
              out.emitError();
            }
            break;

          case ISO_ROMAN:
            if (b === 0x1b) {
              this.#state = ISO_ESCAPE_START;
            } else if (b === 0x5c) {
              this.#outputFlag = false;
              out.emit(0x00a5);
            } else if (b === 0x7e) {
              this.#outputFlag = false;
              out.emit(0x203e);
            } else if (b >= 0x00 && b <= 0x7f && b !== 0x0e && b !== 0x0f) {
              this.#outputFlag = false;
              out.emit(b);
            } else if (b === EOF) {
              this.reset();
              return out.finish();
            } else {
              this.#outputFlag = false;
              out.emitError();
            }
            break;

          case ISO_KATAKANA:
            if (b === 0x1b) {
              this.#state = ISO_ESCAPE_START;
            } else if (b >= 0x21 && b <= 0x5f) {
              this.#outputFlag = false;
              out.emit(0xff61 - 0x21 + b);
            } else if (b === EOF) {
              this.reset();
              return out.finish();
            } else {
              this.#outputFlag = false;
              out.emitError();
            }
            break;

          case ISO_LEAD:
            if (b === 0x1b) {
              this.#state = ISO_ESCAPE_START;
            } else if (b >= 0x21 && b <= 0x7e) {
              this.#outputFlag = false;
              this.#lead = b;
              this.#state = ISO_TRAIL;
            } else if (b === EOF) {
              this.reset();
              return out.finish();
            } else {
              this.#outputFlag = false;
              out.emitError();
            }
            break;

          case ISO_TRAIL:
            if (b === 0x1b) {
              this.#state = ISO_ESCAPE_START;
              out.emitError();
            } else if (b >= 0x21 && b <= 0x7e) {
              this.#state = ISO_LEAD;
              if (jis0208 === null) jis0208 = getJis0208Index();
              const pointer = (this.#lead - 0x21) * 94 + b - 0x21;
              const cp = jis0208[pointer] ?? 0;
              if (cp === 0) {
                out.emitError();
              } else {
                out.emit(cp);
              }
            } else if (b === EOF) {
              this.#state = ISO_LEAD;
              eofSent = false; // Prepend EOF so ISO_LEAD terminates cleanly.
              out.emitError();
            } else {
              this.#state = ISO_LEAD;
              out.emitError();
            }
            break;

          case ISO_ESCAPE_START:
            if (b === 0x24 || b === 0x28) {
              this.#lead = b;
              this.#state = ISO_ESCAPE;
            } else {
              if (b !== EOF) prepend.push(b);
              else eofSent = false;
              this.#outputFlag = false;
              this.#state = this.#outputState;
              out.emitError();
            }
            break;

          case ISO_ESCAPE: {
            const lead = this.#lead;
            this.#lead = 0;
            let nextState = -1;
            if (lead === 0x28 && b === 0x42) nextState = ISO_ASCII;
            else if (lead === 0x28 && b === 0x4a) nextState = ISO_ROMAN;
            else if (lead === 0x28 && b === 0x49) nextState = ISO_KATAKANA;
            else if (lead === 0x24 && (b === 0x40 || b === 0x42)) nextState = ISO_LEAD;

            if (nextState !== -1) {
              this.#state = nextState;
              this.#outputState = nextState;
              const wasOutput = this.#outputFlag;
              this.#outputFlag = true;
              if (wasOutput) {
                out.emitError();
              }
            } else {
              if (b !== EOF) {
                prepend.push(b, lead);
              } else {
                prepend.push(lead);
                eofSent = false;
              }
              this.#outputFlag = false;
              this.#state = this.#outputState;
              out.emitError();
            }
            break;
          }
        }
      }
      return out.finish();
    } catch (err) {
      if (endOfQueue) this.reset();
      throw err;
    }
  }
}

// ---------------------------------------------------------------------------
// Shift_JIS decoder (Encoding §13.3.1)
// ---------------------------------------------------------------------------
class ShiftJisDecoder implements EncodingDecoder {
  #lead = 0;

  reset(): void {
    this.#lead = 0;
  }

  decode(bytes: Uint8Array, endOfQueue: boolean, fatal: boolean, _ignoreBOM: boolean): string {
    const out = new OutputWriter(bytes.byteLength + 2, fatal, false, true);
    const jis0208 = getJis0208Index();
    let i = 0;
    const len = bytes.byteLength;
    try {
      while (i < len) {
        const b = bytes[i++]!;
        if (this.#lead !== 0) {
          const lead = this.#lead;
          this.#lead = 0;
          const offset = b < 0x7f ? 0x40 : 0x41;
          const leadOffset = lead < 0xa0 ? 0x81 : 0xc1;
          let pointer = -1;
          if ((b >= 0x40 && b <= 0x7e) || (b >= 0x80 && b <= 0xfc)) {
            pointer = (lead - leadOffset) * 188 + b - offset;
          }
          if (pointer >= 8836 && pointer <= 10715) {
            out.emit(0xe000 - 8836 + pointer);
            continue;
          }
          const cp = pointer >= 0 ? (jis0208[pointer] ?? 0) : 0;
          if (cp !== 0) {
            out.emit(cp);
          } else {
            if (b <= 0x7f) i--;
            out.emitError();
          }
          continue;
        }
        if (b <= 0x80) {
          out.emit(b);
        } else if (b >= 0xa1 && b <= 0xdf) {
          out.emit(0xff61 - 0xa1 + b);
        } else if ((b >= 0x81 && b <= 0x9f) || (b >= 0xe0 && b <= 0xfc)) {
          this.#lead = b;
        } else {
          out.emitError();
        }
      }
      if (endOfQueue) {
        if (this.#lead !== 0) {
          this.#lead = 0;
          out.emitError();
        }
      }
      return out.finish();
    } catch (err) {
      if (endOfQueue) this.reset();
      throw err;
    }
  }
}

// ---------------------------------------------------------------------------
// EUC-KR decoder (Encoding §14.1.1)
// ---------------------------------------------------------------------------
class EucKrDecoder implements EncodingDecoder {
  #lead = 0;

  reset(): void {
    this.#lead = 0;
  }

  decode(bytes: Uint8Array, endOfQueue: boolean, fatal: boolean, _ignoreBOM: boolean): string {
    const out = new OutputWriter(bytes.byteLength + 2, fatal, false, true);
    const table = getEucKrIndex();
    let i = 0;
    const len = bytes.byteLength;
    try {
      while (i < len) {
        const b = bytes[i++]!;
        if (this.#lead !== 0) {
          const lead = this.#lead;
          this.#lead = 0;
          let cp = 0;
          if (b >= 0x41 && b <= 0xfe) {
            const pointer = (lead - 0x81) * 190 + (b - 0x41);
            cp = table[pointer] ?? 0;
          }
          if (cp !== 0) {
            out.emit(cp);
          } else {
            if (b <= 0x7f) i--;
            out.emitError();
          }
          continue;
        }
        if (b <= 0x7f) {
          out.emit(b);
        } else if (b >= 0x81 && b <= 0xfe) {
          this.#lead = b;
        } else {
          out.emitError();
        }
      }
      if (endOfQueue) {
        if (this.#lead !== 0) {
          this.#lead = 0;
          out.emitError();
        }
      }
      return out.finish();
    } catch (err) {
      if (endOfQueue) this.reset();
      throw err;
    }
  }
}

/** Create a stateful WHATWG decoder instance for `encoding`. */
export function createDecoder(encoding: EncodingName): EncodingDecoder {
  if (encoding === 'utf-8') return new Utf8Decoder();
  if (encoding === 'utf-16le') return new Utf16Decoder(false);
  if (encoding === 'utf-16be') return new Utf16Decoder(true);
  if (encoding === 'replacement') return new ReplacementDecoder();
  if (encoding === 'x-user-defined') return new XUserDefinedDecoder();
  if (isSingleByteEncoding(encoding)) return new SingleByteDecoder(getSingleByteIndex(encoding));
  if (encoding === 'gbk' || encoding === 'gb18030') return new Gb18030Decoder();
  if (encoding === 'big5') return new Big5Decoder();
  if (encoding === 'euc-jp') return new EucJpDecoder();
  if (encoding === 'iso-2022-jp') return new Iso2022JpDecoder();
  if (encoding === 'shift_jis') return new ShiftJisDecoder();
  if (encoding === 'euc-kr') return new EucKrDecoder();
  throw new RangeError(`Unsupported encoding '${encoding}'`);
}
