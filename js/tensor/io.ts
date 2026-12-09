/**
 * fino:tensor/io — saving and loading tensors as safetensors files and bytes.
 *
 * A model's weights are saved as a [safetensors](https://github.com/safetensors/safetensors)
 * file: an 8-byte header length, a JSON header naming each tensor's dtype,
 * shape, and byte range, and then the raw little-endian bytes, row-major.
 * It is the format published models already use, it holds exactly the
 * values a tensor's device storage does, so loading is a copy rather than
 * a decode, and it cannot execute anything, unlike pickled checkpoints.
 *
 * - `await saveSafetensors(path, model.stateDict())` writes a file;
 *   `await encodeSafetensors(state)` returns the same bytes.
 * - `await loadSafetensors(path, { device })` reads one;
 *   `decodeSafetensors(bytes, { device })` reads bytes already in memory.
 *   Both return a {@link SafetensorsContents} that owns its tensors.
 *
 * ## Loading into a module
 *
 * Pass the tensors to `Module.loadStateDict` from `fino:tensor/nn`, then
 * dispose them; the module keeps views of their storage, not the tensors.
 * Nothing is cast or moved on load, so read the file onto the module's
 * device, and a file in a different dtype is refused by name:
 *
 * ```ts no_run
 * import { loadSafetensors, saveSafetensors } from 'fino:tensor/io';
 * import type { Module } from 'fino:tensor/nn';
 * declare const model: Module;
 *
 * await saveSafetensors('model.safetensors', model.stateDict(), {
 *   metadata: { step: '1000' },
 * });
 *
 * using loaded = await loadSafetensors('model.safetensors', { device: model.device! });
 * await model.loadStateDict(loaded.tensors);
 * console.log(loaded.metadata.step);
 * ```
 *
 * The load stays atomic end to end. A file that cannot be read fails before
 * the module is touched, and `loadStateDict` checks every tensor against the
 * module and replaces nothing unless all of them fit.
 *
 * ## Untrusted files
 *
 * Every file is read as hostile input, and nothing is allocated from a size
 * the file states until that size has been checked against the file itself:
 *
 * - the file may be at most `maxBytes` (unlimited by default) and its header
 *   at most `maxHeaderBytes` (100 MiB by default), both checked first;
 * - the header text is scanned before it is parsed and refused at the first
 *   byte that a header could not hold: nesting deeper than an entry's
 *   arrays, an object or array inside an array, an array of more than 64
 *   values, more than 2,097,152 tensors, or a number with a
 *   fraction or exponent (`1.0` and `1e0` included). A header the scan
 *   passes builds a bounded number of objects, so a 100 MiB header cannot
 *   exhaust the heap;
 * - the header must be UTF-8 JSON beginning with `{` that names no member
 *   twice, holding only tensor entries and an optional `__metadata__` object
 *   of strings, each entry with exactly `dtype`, `shape`, and `data_offsets`,
 *   and no name or string holding an unpaired surrogate;
 * - every dtype must be one fino:tensor has (`F64`, `F32`, `F16`, `BF16`,
 *   `I64`, `I32`, `U8`, and `BOOL`), every shape at most rank 8 with a byte
 *   size that is a safe integer, and every byte range exactly that size;
 * - the ranges must cover the data section exactly, with no gap, no overlap,
 *   and nothing before the first or after the last, so every byte belongs to
 *   one tensor and the file ends where its header says; and
 * - a `BOOL` tensor's bytes must each be 0 or 1.
 *
 * A file that breaks any rule throws a {@link SafetensorsError} whose `code`
 * names the rule, and no tensor is left behind. A file read from disk is
 * streamed once, in order, through the file system's asynchronous reader;
 * a file that changes size while it is read is refused.
 *
 * ## Writing
 *
 * `saveSafetensors` and `encodeSafetensors` realize every tensor as one
 * graph and read it back. Names must be non-empty, unique, and not
 * `__metadata__`, and metadata values must be strings. The file is
 * deterministic and aligned: tensors are laid out from the widest element
 * size to the narrowest and by name within a size, after a header padded to
 * a multiple of 8 bytes, so every tensor starts at a multiple of its element
 * size. A save writes a partial file beside the target, syncs it, renames
 * it into place, and then syncs the directory where the file system allows,
 * so a failure never leaves a half-written file at `path`. Names and
 * metadata holding an unpaired surrogate are refused, since UTF-8 cannot
 * hold one.
 *
 * The rename replaces whatever was at `path`: a symbolic link there becomes
 * a regular file rather than the file it pointed to being written, and the
 * new file has the file system's default permissions, not the old file's.
 *
 * Reading accepts any valid file, including one whose tensors are not aligned
 * or are in any order; each tensor's bytes are copied rather than viewed.
 *
 * ## Reading tensor by tensor, and sharded checkpoints
 *
 * `openSafetensors(path)` validates a file's header and returns a
 * {@link SafetensorsFile} that reads any one tensor with positioned reads,
 * into a new buffer or the caller's (`readTensor`), or into a new tensor
 * (`loadTensor`). Nothing but the header is read until a tensor is asked
 * for, so a large model can be placed one tensor at a time, straight into
 * its destination.
 *
 * `openSafetensorsCheckpoint(path)` opens a model's weights as transformers
 * saves them: one `.safetensors` file, or shards joined by a
 * `model.safetensors.index.json`. Given a directory, it uses
 * `model.safetensors` if present and the index otherwise. The index is
 * checked like a header:
 *
 * - each shard must be a plain `.safetensors` file name beside it;
 * - every shard's header is read and validated at open;
 * - each shard must hold exactly the tensors the index maps to it, so no
 *   tensor is missing, unlisted, or in two shards.
 *
 * ```ts no_run
 * import { openSafetensorsCheckpoint } from 'fino:tensor/io';
 *
 * await using checkpoint = await openSafetensorsCheckpoint('./my-model');
 * for (const info of checkpoint.tensors) console.log(info.name, info.dtype, info.shape);
 * using embed = await checkpoint.loadTensor('model.embed_tokens.weight');
 * ```
 *
 * ## Not supported
 *
 * Memory mapping, and the safetensors dtypes fino:tensor has no dtype for (`I8`, `I16`,
 * `U16`, `U32`, `U64`, and the 8-, 6-, and 4-bit floats) are not supported.
 * Optimizer state is plain data plus tensors: save its tensors here and the
 * rest as JSON.
 */
export {
  SafetensorsContents,
  decodeSafetensors,
  encodeSafetensors,
  loadSafetensors,
  saveSafetensors,
} from 'internal:tensor/io';
export type {
  EncodeSafetensorsOptions,
  LoadSafetensorsOptions,
  ReadSafetensorsOptions,
  SaveSafetensorsOptions,
} from 'internal:tensor/io';
export { SafetensorsError } from 'internal:tensor/safetensors';
export {
  INDEX_FILE,
  SINGLE_FILE,
  SafetensorsCheckpoint,
  SafetensorsFile,
  openSafetensors,
  openSafetensorsCheckpoint,
} from 'internal:tensor/checkpoint';
export type {
  LoadTensorOptions,
  OpenSafetensorsOptions,
  SafetensorsTensorInfo,
} from 'internal:tensor/checkpoint';
export type { SafetensorsErrorCode, SafetensorsLimits } from 'internal:tensor/safetensors';
