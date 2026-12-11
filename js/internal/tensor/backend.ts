/**
 * internal:tensor/backend — the device backend contract.
 *
 * A backend is deliberately thin. Tensor semantics such as promotion,
 * broadcasting, autodiff, pooling, and kernel generation live above it in
 * backend-neutral TypeScript; a backend supplies memory, ordering, and the
 * execution of primitive operations. This slice of the contract covers memory
 * and ordering. Operations join it as the reference backend implements them.
 *
 * Ordering is part of the contract even for a backend that executes inline:
 * its streams and events are simply inert. That keeps one dispatch path above
 * the contract instead of a branch per kind of device.
 *
 * @internal
 */
import { DTYPES, type DType } from 'internal:tensor/dtype';
import type { ElementwiseOp, IndexMode, IndexPer, NormKind, ReduceOp } from 'internal:tensor/ops';

export type { ElementwiseOp, IndexMode, IndexPer, NormKind, ReduceOp };

/** An elementwise input: a tensor broadcast to the output's shape, or a scalar. */
export type Operand = TensorDesc | number;

/** Which device a tensor lives on. */
export interface Device {
  /** The backend's name, such as `'cpu'`, `'metal'`, or `'vulkan'`; never a vendor. */
  readonly type: string;
  /** Index among the devices of this type. */
  readonly index: number;
}

const DEVICE_TYPE = /^[a-z][a-z0-9_-]*$/;

/** A frozen {@link Device}, after checking its type name and index. */
export function makeDevice(type: string, index = 0): Device {
  if (typeof type !== 'string' || !DEVICE_TYPE.test(type)) {
    throw new TypeError(`invalid device type ${JSON.stringify(type)}`);
  }
  if (!Number.isSafeInteger(index) || index < 0) {
    throw new RangeError(`invalid index ${index} for device type '${type}'`);
  }
  return Object.freeze({ type, index });
}

/** Parse `'type'` or `'type:index'`. */
export function parseDevice(spec: string): Device {
  const match = /^([^:]*)(?::(\d+))?$/.exec(spec);
  if (!match) throw new TypeError(`invalid device '${spec}'; expected 'type' or 'type:index'`);
  return makeDevice(match[1]!, match[2] === undefined ? 0 : Number(match[2]));
}

/** A device written as `'type:index'`. */
export function formatDevice(device: Device): string {
  return `${device.type}:${device.index}`;
}

/** Whether two devices are the same one. */
export function sameDevice(a: Device, b: Device): boolean {
  return a.type === b.type && a.index === b.index;
}

/** An opaque device allocation; only the backend that made it may look inside. */
export interface DeviceBuffer {
  /** Bytes the allocation spans. */
  readonly byteLength: number;
}

/** An ordered queue of device work. Work on one stream runs in submission order. */
export interface Stream {
  readonly id: number;
}

/** A point in a stream that other streams can wait for. */
export interface DeviceEvent {
  readonly id: number;
}

/**
 * A tensor as a backend sees it.
 *
 * Strides exist only here: `Tensor` exposes a logical shape and nothing more.
 * A backend must not keep a descriptor after the call it was passed to.
 */
export interface TensorDesc {
  readonly buffer: DeviceBuffer;
  readonly dtype: DType;
  readonly shape: readonly number[];
  /** Strides in elements. */
  readonly strides: readonly number[];
  /** Offset of the first element from the start of `buffer`, in elements. */
  readonly offset: number;
}

/** What a backend can do. */
export interface BackendCaps {
  /**
   * `'kernel'` devices take one operation at a time and compile this engine's
   * kernels; `'graph'` devices take a whole subgraph and compile it ahead of
   * running it.
   */
  readonly class: 'kernel' | 'graph';
  /** The dtypes the device can hold. Creating a tensor of any other dtype throws. */
  readonly dtypes: readonly DType[];
  /** Whether host and device share memory, which makes readback a copy rather than a transfer. */
  readonly unifiedMemory: boolean;
}

/** An operand of a {@link FusedStep}: an input tensor, an earlier step, or a weak scalar. */
export type FusedArg =
  | { readonly input: number }
  | { readonly step: number }
  | { readonly scalar: number };

/** One elementwise operation of a {@link FusedProgram}. */
export interface FusedStep {
  readonly op: ElementwiseOp;
  readonly args: readonly FusedArg[];
  /** The dtype it computes in, as the operation alone would. */
  readonly compute: DType;
  /** The dtype of its result, as the operation alone would store it. */
  readonly dtype: DType;
}

/**
 * Elementwise operations run as one, each step reading inputs, earlier
 * steps, and scalars; the last step is the result. Every step and input has
 * the result's shape, inputs by broadcasting. Plain data, so it keys a
 * compiled kernel exactly.
 */
export interface FusedProgram {
  readonly steps: readonly FusedStep[];
}

/**
 * What a backend that computes on ggml block-quantized weights provides.
 *
 * A quantized matrix is a `u8` tensor of shape `[rows, rowBytes]` holding
 * ggml blocks exactly as a GGUF file stores them; `type` names the ggml type
 * (such as `'Q4_K'`) and `k` the values per row. Each kernel must agree
 * with dequantizing the blocks as ggml does and then computing in `f32` or
 * wider, within the `matmul` tolerance. Kernels are only ever called for a
 * type listed in `types`.
 */
export interface QuantKernels {
  /** The ggml type names these kernels decode. */
  readonly types: readonly string[];
  /** `out[..., n] = x[..., k] · dequantize(w)ᵀ`, with `x` and `out` in `f32`. */
  matmul(
    x: TensorDesc,
    w: TensorDesc,
    out: TensorDesc,
    type: string,
    k: number,
    stream: Stream,
  ): void;
  /** `out[..., k] = dequantize(w)[ids[...]]`: whole rows, as an embedding lookup. */
  rows(
    w: TensorDesc,
    ids: TensorDesc,
    out: TensorDesc,
    type: string,
    k: number,
    stream: Stream,
  ): void;
  /** `out[n, k] = dequantize(w)` in `f32`. */
  dequantize(w: TensorDesc, out: TensorDesc, type: string, k: number, stream: Stream): void;
}

/**
 * What a backend that can fuse elementwise operations provides. Running a
 * program it accepts must store exactly what running its steps one at a
 * time would, every intermediate rounded to its dtype; fusion only saves
 * the launches and the memory in between.
 */
export interface ElementwiseFusion {
  /** Whether {@link run} can take `program` over inputs of `inputs` dtypes. */
  accepts(program: FusedProgram, inputs: readonly DType[]): boolean;
  /** Store `program`'s result in `out`, ordered on `stream`. */
  run(program: FusedProgram, inputs: readonly TensorDesc[], out: TensorDesc, stream: Stream): void;
}

/**
 * The device backend contract.
 *
 * Every method that enqueues work takes the stream it is ordered on and
 * returns without waiting. Only {@link read} and {@link sync} wait, and they
 * do so by returning a promise, never by blocking the event loop.
 */
export interface DeviceBackend {
  readonly device: Device;
  readonly caps: BackendCaps;
  /** Present where the backend runs chains of elementwise operations as one. */
  readonly fusion?: ElementwiseFusion;
  /** Present where the backend computes on ggml block-quantized weights. */
  readonly quant?: QuantKernels;

  /** Allocate `bytes` of device memory, usable by work ordered after this on `stream`. */
  alloc(bytes: number, stream: Stream): DeviceBuffer;
  /** Release `buffer` once the work already ordered on `stream` is done with it. */
  free(buffer: DeviceBuffer, stream: Stream): void;
  /** Copy `src` into `dst` at byte `offset`, ordered on `stream`; `src` may be reused on return. */
  write(dst: DeviceBuffer, offset: number, src: Uint8Array, stream: Stream): void;
  /** Copy bytes within the device, ordered on `stream`. */
  copy(
    dst: DeviceBuffer,
    dstOffset: number,
    src: DeviceBuffer,
    srcOffset: number,
    bytes: number,
    stream: Stream,
  ): void;
  /**
   * Copy `dst.byteLength` bytes from `src` at byte `offset` into `dst`,
   * resolving once the work ordered on `stream` before it has finished and the
   * bytes have arrived. This is a synchronisation point.
   */
  read(src: DeviceBuffer, offset: number, dst: Uint8Array, stream: Stream): Promise<void>;

  /** The stream work goes on unless a caller chooses another. */
  readonly defaultStream: Stream;
  /** A new stream, unordered with respect to the others until events order it. */
  createStream(): Stream;
  /** A new event, not yet recorded. */
  createEvent(): DeviceEvent;
  /** Mark the current end of `stream` with `event`. */
  record(event: DeviceEvent, stream: Stream): void;
  /** Make later work on `stream` wait for the work `event` marks. */
  wait(stream: Stream, event: DeviceEvent): void;
  /**
   * Resolve once every operation already ordered on `stream` has finished, or
   * reject with the device error one of them raised.
   */
  sync(stream: Stream): Promise<void>;
  /**
   * Optional: accumulate subsequent work on `stream` into one device
   * submission until the matching {@link endBatch}. Calls nest.
   */
  beginBatch?(stream: Stream): void;
  /**
   * Optional: close the innermost batch opened by {@link beginBatch} on
   * `stream`, submitting accumulated work when the nesting count reaches zero.
   */
  endBatch?(stream: Stream): void;

  /**
   * Whether the device can run `op` on these operands.
   *
   * Required rather than optional: a fully general backend returns `true`, and
   * the partitioner never has to handle the method's absence.
   */
  supportsOp(op: string, operands: readonly TensorDesc[]): boolean;

  /**
   * Store `value`, rounded to `out`'s dtype, in every element `out`
   * describes. `value` has already been checked to fit that dtype.
   */
  fill(out: TensorDesc, value: number, stream: Stream): void;
  /**
   * Copy each element `x` describes to the same position in `out`, which has
   * the same shape and dtype. The bits are copied unchanged, so a NaN payload
   * or an `i64` beyond the safe integers survives. `x` and `out` must not
   * overlap.
   */
  copyStrided(x: TensorDesc, out: TensorDesc, stream: Stream): void;
  /**
   * Copy each element `x` describes into `out` at its own position shifted
   * by `starts`, an `i32` tensor of shape `[rank]` holding one start per
   * axis, which the device reads when the copy runs: a dynamic update slice.
   * `x` has `out`'s rank and dtype and no longer an axis. Elements of `out`
   * outside that window keep their values, the bits are copied unchanged,
   * and `x` must not overlap `out`.
   *
   * Every start must satisfy `0 <= start <= out extent - x extent`, or
   * nothing is written and the copy is an error: the reference backend
   * throws when the work runs; a device reports it at the next
   * synchronisation point. Its message says the starts are out of range. An
   * empty `x` writes nothing and its starts are not checked.
   *
   * Optional: without it, the engine composes the same write from ordinary
   * operations and `indexAxis`, so a backend gains only speed by adding it.
   * A backend that takes only so many axes says so in `maxCopyAtRank`.
   */
  copyAt?(x: TensorDesc, starts: TensorDesc, out: TensorDesc, stream: Stream): void;
  /**
   * The most axes `copyAt` takes. The engine composes the write of an
   * update of more axes as it does without `copyAt`, so it is only slower.
   * Absent, `copyAt` takes any rank.
   */
  readonly maxCopyAtRank?: number;
  /**
   * Run an elementwise operation into `out`.
   *
   * Each tensor input has `out`'s shape, with stride 0 on the axes it is
   * broadcast along; each number input is a scalar already checked to fit
   * `compute`. Inputs are converted to `compute` (the condition of `where`
   * is read for truth in its own dtype instead), the operation runs, and the
   * result is converted to `out`'s dtype, all as `internal:tensor/scalar`
   * defines. `out` does not overlap any input.
   */
  elementwise(
    op: ElementwiseOp,
    inputs: readonly Operand[],
    out: TensorDesc,
    compute: DType,
    stream: Stream,
  ): void;
  /**
   * Reduce `x` over sorted `axes` into `out`, which has `x`'s rank with each
   * reduced axis of size 1. Every reduced axis has at least one element for
   * `max`, `min`, `argmax`, and `argmin`. `argmax` and `argmin` index the
   * flattened reduced axes, choose the first of equal values, and treat NaN
   * as greater (or smaller) than everything, as `max` and `min` propagate it.
   */
  reduce(
    op: ReduceOp,
    x: TensorDesc,
    out: TensorDesc,
    axes: readonly number[],
    stream: Stream,
  ): void;
  /**
   * Softmax, or log-softmax when `log` is set, of float `x` along `axis`
   * into `out` of the same shape and dtype. Each line subtracts its maximum
   * before exponentiating; a line holding NaN, or only negative infinities,
   * is NaN throughout.
   */
  softmax(x: TensorDesc, out: TensorDesc, axis: number, log: boolean, stream: Stream): void;
  /**
   * Layer or RMS normalisation of float `x` along `axis` into `out` of the
   * same shape and dtype. `layer` subtracts the line's mean; both then
   * multiply by `1 / sqrt(variance + epsilon)`, the population variance (for
   * `rms`, the mean square). `weight` and `bias`, when given, are rank-1 of
   * the axis's size and `x`'s dtype, applied per position along the line.
   */
  normalize(
    kind: NormKind,
    x: TensorDesc,
    weight: TensorDesc | null,
    bias: TensorDesc | null,
    out: TensorDesc,
    axis: number,
    epsilon: number,
    stream: Stream,
  ): void;

  /**
   * Move elements along `axis` by an `i32` index tensor; a negative index
   * counts from the end.
   *
   * - `take`: each element of `out` reads `src` at the indexed position.
   *   `out` has `src`'s shape except along `axis`.
   * - `accumulate`: each element of `src` is added into `out`, which already
   *   holds the values to add to, at the indexed position; repeated indices
   *   sum. `src` has `out`'s shape except along `axis`.
   * - `put`: each element of `src` is stored into `out` at the indexed
   *   position, and every other element of `out` keeps its value. Shapes
   *   are as for `accumulate`. Which element lands where an index repeats
   *   is unspecified.
   *
   * With `per: 'slice'` the index is rank 1, one entry per position along
   * the axis of the side walked (`out` when taking, `src` when
   * accumulating or putting). With `per: 'element'` it has the walked side's shape.
   * `src` and `out` share a dtype. An index still out of range is an error:
   * the reference backend throws when the work is realized; a device
   * reports it at the next synchronisation point.
   */
  indexAxis(
    per: IndexPer,
    mode: IndexMode,
    src: TensorDesc,
    index: TensorDesc,
    out: TensorDesc,
    axis: number,
    stream: Stream,
  ): void;
  /**
   * The batched product `out = a @ b`. `a` is `[...batch, m, k]`, `b`
   * `[...batch, k, n]`, and `out` `[...batch, m, n]`, all of one dtype; a
   * broadcast batch axis has stride 0 and a transposed operand swapped
   * strides, so neither is copied.
   */
  matmul(a: TensorDesc, b: TensorDesc, out: TensorDesc, stream: Stream): void;

  /** Release everything the backend holds. */
  dispose(): void;
}

/** Throw unless `backend` can hold `dtype`, naming the dtypes it can. */
export function requireDType(backend: DeviceBackend, dtype: DType): void {
  const supported = backend.caps.dtypes;
  if (supported.includes(dtype)) return;
  const listed = DTYPES.filter((candidate) => supported.includes(candidate));
  throw new TypeError(
    `device ${formatDevice(backend.device)} does not support ${dtype}; it supports ${listed.join(', ')}`,
  );
}

/** Discovers the devices one backend implementation provides. */
export interface BackendProvider {
  /** The device type this provider serves. */
  readonly type: string;
  /**
   * Preference for `device('auto')`; higher wins. The reference CPU provider
   * is 0 and always yields a device, so automatic selection cannot fail.
   */
  readonly priority: number;
  /** Discover devices, resolving to an empty list when none is available. */
  probe(): Promise<DeviceBackend[]>;
  /**
   * Discover devices without waiting, where the platform allows it.
   *
   * Synchronous constructors, such as layer initialisers, resolve the default
   * device this way. A provider without it must be probed asynchronously
   * before a synchronous resolution can see past it.
   */
  probeSync?(): DeviceBackend[];
}
