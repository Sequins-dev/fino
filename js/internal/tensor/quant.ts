/**
 * internal:tensor/quant — computing on ggml block-quantized weights.
 *
 * A quantized matrix is not a new dtype. A ggml block type packs a run of 32
 * or 256 values as small integers plus scales, so one element cannot be
 * indexed, sliced, or broadcast on its own, and no elementwise operation could
 * accept it. Instead, a quantized matrix is an ordinary `u8` tensor of shape
 * `[rows, rowBytes]` holding the blocks exactly as a GGUF file stores them.
 * Three operations understand those blocks, given the ggml type and the
 * values per row:
 *
 * - `quantMatmul(x, w, spec)`: `x[..., k] · dequantize(w)ᵀ`, giving
 *   `[..., rows]` in `f32`. That is ggml's `mul_mat` orientation and the
 *   `[out, in]` layout of `Linear`.
 * - `quantRows(w, ids, spec)`: whole rows by `i32` index, giving
 *   `[...ids, k]` in `f32`, as for a token embedding.
 * - `dequantize(w, spec)`: the whole matrix as `f32 [rows, k]`.
 *
 * Because the weight is a `u8` tensor, every device can hold it, and pooling,
 * plan hashing, capture and replay, and moving between devices need nothing
 * new. A device computes on it only if its backend provides
 * {@link QuantKernels} listing the type. Otherwise composing the operation
 * throws, naming the device and the types it does support, so a loader can
 * choose to dequantize on the host instead. The CPU reference backend
 * supports every type `fino:format/gguf` can decode, and is the oracle.
 *
 * None of these operations has a gradient. They exist for inference.
 *
 * @internal
 */
import { produce, type DeviceArray } from 'internal:tensor/array';
import { formatDevice, type DeviceBackend } from 'internal:tensor/backend';
import { ggmlByteLength, ggmlTypeByName } from 'internal:format/gguf/quants';
import { defineOp, type Attrs, type Meta } from 'internal:tensor/graph';
import { compose, fromBytes, type Tensor } from 'internal:tensor/tensor';

/** Which ggml type a quantized matrix holds, and how many values each row has. */
export interface QuantSpec {
  /** The ggml type name, such as `'Q4_K'`. */
  readonly type: string;
  /** Values per row; a whole number of the type's blocks. */
  readonly k: number;
}

/** The bytes one row of `spec` occupies; throws for an unknown type or a partial block. */
export function quantRowBytes(spec: QuantSpec): number {
  const info = ggmlTypeByName(spec.type);
  if (!info) throw new TypeError(`unknown ggml type ${JSON.stringify(spec.type)}`);
  if (!Number.isSafeInteger(spec.k) || spec.k <= 0) {
    throw new RangeError(`a quantized row needs a positive integer length, not ${spec.k}`);
  }
  const bytes = ggmlByteLength(info, spec.k);
  if (bytes === null) {
    throw new RangeError(
      `${spec.k} values is not a whole number of ${spec.type} blocks of ${info.blockSize}`,
    );
  }
  return bytes;
}

/**
 * A quantized matrix of `rows` rows on `backend` from its ggml block bytes,
 * as a `u8 [rows, rowBytes]` tensor. `bytes` must be exactly that long, and
 * is copied.
 */
export function quantWeight(
  backend: DeviceBackend,
  bytes: Uint8Array,
  rows: number,
  spec: QuantSpec,
): Tensor {
  const rowBytes = quantRowBytes(spec);
  if (bytes.byteLength !== rows * rowBytes) {
    throw new RangeError(
      `${rows} rows of ${spec.k} ${spec.type} values take ${rows * rowBytes} bytes, not ${bytes.byteLength}`,
    );
  }
  return fromBytes(backend, bytes, [rows, rowBytes], 'u8');
}

function specOf(attrs: Attrs): QuantSpec {
  return { type: attrs.type as string, k: attrs.k as number };
}

// Check the weight operand and the device's support; returns the row count.
function checkWeight(
  op: string,
  w: Meta | number | undefined,
  spec: QuantSpec,
  backend: DeviceBackend,
): number {
  const rowBytes = quantRowBytes(spec);
  if (
    typeof w !== 'object' ||
    w.dtype !== 'u8' ||
    w.shape.length !== 2 ||
    w.shape[1] !== rowBytes
  ) {
    const got = typeof w === 'object' ? `${w.dtype} [${w.shape.join(', ')}]` : String(w);
    throw new TypeError(
      `${op} takes a ${spec.type} matrix of ${spec.k} columns as u8 [rows, ${rowBytes}], not ${got}`,
    );
  }
  const types = backend.quant?.types ?? [];
  if (!types.includes(spec.type)) {
    throw new TypeError(
      `device ${formatDevice(backend.device)} does not support ${spec.type} weights` +
        (types.length ? `; it supports ${types.join(', ')}` : '; it supports no quantized types'),
    );
  }
  return w.shape[0]!;
}

function attrsOf(spec: QuantSpec): Attrs {
  return { type: spec.type, k: spec.k };
}

/** `x[..., k] · dequantize(w)ᵀ` in `f32`, giving `[..., rows]`. */
export function quantMatmul(x: Tensor, w: Tensor, spec: QuantSpec): Tensor {
  return compose('quantMatmul', [x, w], attrsOf(spec));
}

/** Rows of `w` at the `i32` indices `ids`, decoded to `f32`, giving `[...ids, k]`. */
export function quantRows(w: Tensor, ids: Tensor, spec: QuantSpec): Tensor {
  return compose('quantRows', [w, ids], attrsOf(spec));
}

/** The whole of `w` decoded to `f32 [rows, k]`. */
export function dequantize(w: Tensor, spec: QuantSpec): Tensor {
  return compose('dequantize', [w], attrsOf(spec));
}

defineOp('quantMatmul', {
  infer(operands, attrs, backend) {
    const spec = specOf(attrs);
    const [x, w] = operands;
    if (operands.length !== 2) throw new TypeError('quantMatmul takes an input and a weight');
    const rows = checkWeight('quantMatmul', w, spec, backend);
    if (
      typeof x !== 'object' ||
      x.dtype !== 'f32' ||
      x.shape.length < 1 ||
      x.shape.at(-1) !== spec.k
    ) {
      const got = typeof x === 'object' ? `${x.dtype} [${x.shape.join(', ')}]` : String(x);
      throw new TypeError(`quantMatmul takes an f32 input of [..., ${spec.k}], not ${got}`);
    }
    return { shape: [...x.shape.slice(0, -1), rows], dtype: 'f32', attrs: attrsOf(spec) };
  },
  run(node, operands) {
    const [x, w] = operands as DeviceArray[];
    const { backend } = node;
    const spec = specOf(node.attrs);
    return produce(backend, node.shape, 'f32', (into) =>
      backend.quant!.matmul(
        x!.describe(),
        w!.describe(),
        into.describe(),
        spec.type,
        spec.k,
        backend.defaultStream,
      ),
    );
  },
});

defineOp('quantRows', {
  infer(operands, attrs, backend) {
    const spec = specOf(attrs);
    const [w, ids] = operands;
    if (operands.length !== 2) throw new TypeError('quantRows takes a weight and indices');
    checkWeight('quantRows', w, spec, backend);
    if (typeof ids !== 'object' || ids.dtype !== 'i32') {
      throw new TypeError(
        `quantRows takes i32 indices, not ${typeof ids === 'object' ? ids.dtype : ids}`,
      );
    }
    return { shape: [...ids.shape, spec.k], dtype: 'f32', attrs: attrsOf(spec) };
  },
  run(node, operands) {
    const [w, ids] = operands as DeviceArray[];
    const { backend } = node;
    const spec = specOf(node.attrs);
    return produce(backend, node.shape, 'f32', (into) =>
      backend.quant!.rows(
        w!.describe(),
        ids!.describe(),
        into.describe(),
        spec.type,
        spec.k,
        backend.defaultStream,
      ),
    );
  },
});

defineOp('dequantize', {
  infer(operands, attrs, backend) {
    const spec = specOf(attrs);
    if (operands.length !== 1) throw new TypeError('dequantize takes one weight');
    const rows = checkWeight('dequantize', operands[0], spec, backend);
    return { shape: [rows, spec.k], dtype: 'f32', attrs: attrsOf(spec) };
  },
  run(node, operands) {
    const [w] = operands as DeviceArray[];
    const { backend } = node;
    const spec = specOf(node.attrs);
    return produce(backend, node.shape, 'f32', (into) =>
      backend.quant!.dequantize(
        w!.describe(),
        into.describe(),
        spec.type,
        spec.k,
        backend.defaultStream,
      ),
    );
  },
});
