/**
 * Internal UTF-8 byte helpers shared by runtime modules.
 *
 * These helpers are deliberately outside `js/globals/encoding.ts` because
 * `encodeUtf8()` and `decodeUtf8()` are implementation primitives, not web
 * standard globals. Public code should use `TextEncoder` and `TextDecoder`.
 *
 * @internal
 */
import {
  decodeUtf8 as nativeDecodeUtf8,
  encodeUtf8 as nativeEncodeUtf8,
  encodeUtf8Into as nativeEncodeUtf8Into,
} from 'internal:encoding-native';

/**
 * Encode a JS string to a Uint8Array of UTF-8 bytes.
 *
 * When `nullTerminate` is `true`, appends a trailing `0x00` byte in the same
 * allocation (used by `cstr()`).
 */
export function encodeUtf8(str: string, nullTerminate: boolean = false): Uint8Array {
  return nativeEncodeUtf8(str, nullTerminate);
}

/**
 * Encode as many complete UTF-8 sequences from `str` into `dest` as fit without
 * writing partial sequences, storing `[read, written]` into `out`.
 */
export function encodeUtf8Into(str: string, dest: Uint8Array, out: Uint32Array): void {
  nativeEncodeUtf8Into(str, dest, out);
}

/**
 * Decode UTF-8 bytes to a JS string.
 *
 * In fatal mode malformed sequences throw `TypeError`; otherwise malformed
 * bytes are replaced with U+FFFD. When `skipBom` is true, an initial UTF-8 BOM
 * is omitted.
 */
export function decodeUtf8(
  bytes: Uint8Array,
  fatal: boolean = false,
  skipBom: boolean = true,
): string {
  return nativeDecodeUtf8(bytes, fatal, skipBom);
}
