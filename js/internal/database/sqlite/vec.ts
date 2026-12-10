/**
 * internal:database/sqlite/vec — `sqlite-vec` float32 vector literal encoding
 * and little-endian BLOB decoding helpers.
 *
 * Re-exported publicly by `fino:database/sqlite`.
 *
 * @internal
 */

/**
 * Encode a Float32Array or number[] as the `'[x,y,z]'` text literal that
 * sqlite-vec's vec0 virtual table expects in INSERT and MATCH expressions.
 *
 * The returned string is not SQL-escaped; bind it as a parameter or use it only
 * where sqlite-vec expects a vector literal. Numbers are converted through
 * `Float32Array` when the input is a regular array, so values round to float32
 * precision.
 *
 * ```ts no_run
 * import { Database, vec } from 'fino:database/sqlite';
 *
 * const db = await Database.open(':memory:');
 * await db.exec('CREATE VIRTUAL TABLE docs USING vec0(embedding float[3])');
 * await db.prepare('INSERT INTO docs (rowid, embedding) VALUES (?, ?)')
 *   .run(1n, vec([0.1, 0.2, 0.3]));
 * await db.close();
 * ```
 */
export function vec(arr: Float32Array | number[]): string {
  const a = arr instanceof Float32Array ? arr : new Float32Array(arr);
  return '[' + Array.from(a).join(',') + ']';
}

/**
 * Decode a sqlite-vec BLOB column back to a Float32Array.
 * sqlite-vec stores vectors as little-endian float32 blobs.
 *
 * The returned array views a sliced copy of the input buffer, so it is aligned
 * for `Float32Array` use and independent of the original byte offset. Invalid
 * byte lengths that are not multiples of four follow `Float32Array`
 * construction rules and may throw.
 *
 * ```ts no_run
 * import { vecDecode } from 'fino:database/sqlite';
 *
 * const bytes = new Uint8Array(new Float32Array([1, 2]).buffer);
 * const vector = vecDecode(bytes);
 * console.log(vector[0]);
 * ```
 */
export function vecDecode(blob: Uint8Array): Float32Array {
  const buf = blob.buffer.slice(blob.byteOffset, blob.byteOffset + blob.byteLength);
  return new Float32Array(buf);
}
