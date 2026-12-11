/**
 * internal:gpu/backend — the tensor device contract on a GPU driver.
 *
 * {@link GpuBackend} runs every `DeviceBackend` operation as kernels from
 * `internal:kernel/templates`, compiled once per driver by a
 * {@link KernelCache}. It holds `f32`, `f16`, `bf16`, `i32`, `u8`, and
 * `bool`; the 16-bit floats only where the driver has 16-bit storage. No GPU
 * this engine targets computes in `f64` or `i64`, so those are refused when
 * a tensor is created, as for any dtype a device lacks.
 *
 * ## Ordering
 *
 * Each stream is a driver queue plus a chain of steps. An operation checks
 * its arguments and plans its launches synchronously, so a programmer error
 * throws at the call; the step it enqueues then waits for its pipelines and
 * submits. Compilation is asynchronous, but steps run one at a time per
 * stream, so work reaches the device in the order it was enqueued, whatever
 * order compilations finish in. Recording an event fences its stream; a
 * stream waiting on it submits nothing more until that fence completes.
 *
 * ## Errors
 *
 * A device fault, a failed compilation, and an index out of range (which the
 * index kernel counts in a status word, read back after the dispatch) are
 * kept on their stream and raised by its next `read` or `sync`, which then
 * forgets them.
 *
 * ## Semantics
 *
 * Values match `internal:tensor/scalar`, where the oracle decides what the
 * kernel dialects leave undefined: rounding is half away from zero, float to
 * integer conversion truncates and saturates with NaN as zero, integer
 * arithmetic wraps in its dtype, and `maximum` and `minimum` order the two
 * zeros. 16-bit floats compute in `f32` and round once, on store.
 *
 * ## Layout
 *
 * Operands and results may be any view. A view a kernel cannot read in place
 * (strided, or starting off the driver's binding alignment) is first copied
 * to a packed temporary by the strided-copy kernel; a result the kernel cannot
 * write in place is computed into a packed temporary, then copied into place,
 * by a byte copy when it is packed and by a strided store when it is a view.
 *
 * @internal
 */
import { vt, type ScalarDType } from 'internal:kernel/ir';
import { classifyOperands, collapseAxes, contiguousStrides } from 'internal:kernel/layout';
import {
  MAX_STRIDED_RANK,
  argReduce,
  copyAt,
  copyAtParams,
  elementwise,
  elementwiseLaunch,
  fill,
  gemm,
  gemmLaunch,
  indexAxis,
  indexAxisParams,
  input,
  lineParams,
  normalize,
  reduce,
  selectTiling,
  softmax,
  stridedCopy,
  stridedCopyParams,
  type ElementwiseLayout,
  type Kernel,
} from 'internal:kernel/templates';
import { SerialExecutor } from 'internal:serial-executor';
import {
  formatDevice,
  makeDevice,
  type BackendCaps,
  type BackendProvider,
  type Device,
  type DeviceBackend,
  type DeviceBuffer,
  type DeviceEvent,
  type ElementwiseFusion,
  type ElementwiseOp,
  type FusedProgram,
  type IndexMode,
  type IndexPer,
  type NormKind,
  type Operand,
  type ReduceOp,
  type Stream,
  type TensorDesc,
} from 'internal:tensor/backend';
import { isFloat, type DType } from 'internal:tensor/dtype';
import { KernelCache, kernelDispatch } from './cache.ts';
import type {
  GpuBinding,
  GpuBuffer,
  GpuCommand,
  GpuDriver,
  GpuPipeline,
  GpuQueue,
} from './driver.ts';
import {
  BYTES,
  OPERATIONS,
  STORAGE,
  collapseBatch,
  computeOf,
  convertExpr,
  encodeScalarBytes,
  firstTensor,
  isFusible,
  isPacked,
  kernelName,
  linear,
  lines,
  lowerElementwiseOp,
  lowerFusedProgram,
  needsTruth,
  rawStorage,
  size,
  strategyFor,
  truthOf,
  truthOrValue,
  type Compute,
  type ElementwiseLowering,
} from './lowering.ts';

/** A tensor operand a kernel binds, and the view of it the kernel reads. */
interface Bound {
  binding: GpuBinding;
  /** The dtype it is stored as. */
  dtype: DType;
  /** Elements from the binding's offset that the kernel reads. */
  offset: number;
}

/** One kernel launch of a plan. */
interface Launch {
  kernel: Kernel;
  buffers: Record<string, GpuBuffer | GpuBinding>;
  params: Record<string, number>;
  groups: readonly [number, number, number];
}

const MIN_TEMP_BYTES = 16;
const MAX_POOLED_TEMP_BYTES = 16 * 1024 * 1024;
const MAX_POOLED_PER_CLASS = 8;

interface TempLease {
  readonly buffer: GpuBuffer;
  readonly sizeClass: number;
  readonly poolable: boolean;
}

interface StatusCheck {
  readonly readIndex: number;
  readonly check: (words: Uint32Array) => void;
}

interface PendingBatch {
  readonly steps: (Launch | GpuCommand)[];
  readonly kernels: Launch[];
  readonly temps: TempLease[];
  readonly statusChecks: StatusCheck[];
  readonly deferredCloses: GpuBuffer[];
  readCount: number;
}

/** What one operation submits: commands and launches in order, then temporaries to release. */
class Plan {
  readonly steps: (Launch | GpuCommand)[] = [];
  readonly temps: TempLease[] = [];
  /** Called with each status word read back, to raise an index error. */
  status: ((words: Uint32Array) => void) | null = null;
}

/** A device buffer the GPU backend made. */
class GpuArray implements DeviceBuffer {
  readonly byteLength: number;
  readonly gpu: GpuBuffer;
  constructor(byteLength: number, gpu: GpuBuffer) {
    this.byteLength = byteLength;
    this.gpu = gpu;
  }
}

interface StreamState {
  readonly stream: Stream;
  readonly queue: GpuQueue;
  readonly executor: SerialExecutor;
  /** The first error since the stream last raised one. */
  error: { reason: unknown } | null;
  /** Active nested `beginBatch` count. */
  batchDepth: number;
  /** Commands accumulated while `batchDepth > 0`. */
  pending: PendingBatch | null;
}

interface GpuEvent extends DeviceEvent {
  /** Settles once the work recorded before it has completed. */
  done: Promise<void> | null;
}

/** The tensor device contract on a GPU driver. */
export class GpuBackend implements DeviceBackend {
  readonly device: Device;
  readonly caps: BackendCaps;
  readonly driver: GpuDriver;
  readonly cache: KernelCache;
  readonly defaultStream: Stream;
  /** `copyAt` indexes the window by its output axes, which never collapse. */
  readonly maxCopyAtRank = MAX_STRIDED_RANK;
  #streams = new Map<number, StreamState>();
  #tempPool = new Map<number, GpuBuffer[]>();
  #events = 0;
  #disposed = false;

  readonly fusion: ElementwiseFusion = {
    accepts: (program, inputs) => isFusible(program, inputs, this.caps.dtypes),
    run: (program, inputs, out, stream) => this.#fused(program, inputs, out, stream),
  };

  constructor(driver: GpuDriver, device: Device = makeDevice('gpu')) {
    this.driver = driver;
    this.device = device;
    this.cache = new KernelCache(driver);
    const halves = driver.info.features.f16 ? (['f16', 'bf16'] as const) : [];
    this.caps = Object.freeze({
      class: 'kernel',
      dtypes: Object.freeze(['f32', ...halves, 'i32', 'u8', 'bool'] as DType[]),
      unifiedMemory: driver.info.unifiedMemory,
    });
    this.defaultStream = this.createStream();
  }

  // Memory.

  alloc(bytes: number, _stream: Stream): DeviceBuffer {
    this.#live();
    if (!Number.isSafeInteger(bytes) || bytes < 0) {
      throw new RangeError(`cannot allocate ${bytes} bytes`);
    }
    // Whole 16-byte units, so every element type's trailing kernel read stays inside.
    return new GpuArray(bytes, this.driver.createBuffer(Math.max(16, Math.ceil(bytes / 16) * 16)));
  }

  free(buffer: DeviceBuffer, stream: Stream): void {
    const gpu = this.#own(buffer);
    const state = this.#state(stream);
    if (state.pending !== null) {
      state.pending.deferredCloses.push(gpu);
      return;
    }
    // The driver keeps it for submissions already made; this orders the close after the stream's.
    this.#enqueue(stream, () => gpu.close());
  }

  write(dst: DeviceBuffer, offset: number, src: Uint8Array, stream: Stream): void {
    const buffer = this.#own(dst);
    this.#range(dst, offset, src.byteLength);
    const data = src.slice();
    this.#submitOn(stream, [{ kind: 'write', buffer, offset, data }]);
  }

  copy(
    dst: DeviceBuffer,
    dstOffset: number,
    src: DeviceBuffer,
    srcOffset: number,
    bytes: number,
    stream: Stream,
  ): void {
    const to = this.#own(dst);
    const from = this.#own(src);
    this.#range(dst, dstOffset, bytes);
    this.#range(src, srcOffset, bytes);
    if (bytes === 0) return;
    this.#submitOn(stream, [
      { kind: 'copy', from, fromOffset: srcOffset, to, toOffset: dstOffset, byteLength: bytes },
    ]);
  }

  read(src: DeviceBuffer, offset: number, dst: Uint8Array, stream: Stream): Promise<void> {
    const buffer = this.#own(src);
    this.#range(src, offset, dst.byteLength);
    const state = this.#state(stream);
    this.#flushBatch(state);
    return state.executor
      .run(async () => {
        const [bytes] = await state.queue.submit([
          { kind: 'read', buffer, offset, byteLength: dst.byteLength },
        ]);
        dst.set(bytes!);
      })
      .then(
        () => this.#raise(state),
        (error: unknown) => {
          this.#raise(state);
          throw error;
        },
      );
  }

  // Streams.

  createStream(): Stream {
    this.#live();
    const stream = Object.freeze({ id: this.#streams.size });
    this.#streams.set(stream.id, {
      stream,
      queue: this.driver.createQueue(),
      executor: new SerialExecutor(),
      error: null,
      batchDepth: 0,
      pending: null,
    });
    return stream;
  }

  beginBatch(stream: Stream): void {
    this.#live();
    const state = this.#state(stream);
    state.batchDepth++;
  }

  endBatch(stream: Stream): void {
    const state = this.#state(stream);
    if (state.batchDepth > 0) state.batchDepth--;
    if (state.batchDepth === 0) this.#flushBatch(state);
  }

  createEvent(): DeviceEvent {
    const event: GpuEvent = { id: this.#events++, done: null };
    return event;
  }

  record(event: DeviceEvent, stream: Stream): void {
    const state = this.#state(stream);
    this.#flushBatch(state);
    // An empty submission settles after everything before it on the queue.
    (event as GpuEvent).done = state.executor
      .run(() => state.queue.submit([]))
      .then(
        () => undefined,
        () => undefined,
      );
  }

  wait(stream: Stream, event: DeviceEvent): void {
    const done = (event as GpuEvent).done;
    if (done === null || done === undefined) return;
    const state = this.#state(stream);
    this.#flushBatch(state);
    this.#enqueue(stream, () => done);
  }

  sync(stream: Stream): Promise<void> {
    const state = this.#state(stream);
    this.#flushBatch(state);
    return state.executor
      .run(() => state.queue.submit([]))
      .then(
        () => this.#raise(state),
        (error: unknown) => {
          this.#raise(state);
          throw error;
        },
      );
  }

  supportsOp(op: string, operands: readonly TensorDesc[]): boolean {
    if (!OPERATIONS.has(op)) return false;
    if (!operands.every((operand) => this.caps.dtypes.includes(operand.dtype))) return false;
    // Views of more axes run only where they collapse, which a promise up front cannot know.
    if (operands.some((operand) => operand.shape.length > MAX_STRIDED_RANK)) return false;
    if (op === 'scatterAdd' || op === 'scatterAddAt') {
      const dtype = operands[0]?.dtype;
      return dtype === 'f32' || dtype === 'i32';
    }
    if (op === 'matmul') return operands.every((operand) => operand.dtype !== 'bool');
    return true;
  }

  // Operations.

  fill(out: TensorDesc, value: number, stream: Stream): void {
    this.#operation(stream, out, (plan, target) => {
      const dtype = this.#storage(out.dtype);
      const count = size(out.shape);
      const carrier = isFloat(out.dtype) ? value : truthOrValue(out.dtype, value);
      plan.steps.push({
        kernel: fill({ dtype }),
        buffers: { out: target },
        params: { n: count, value: carrier },
        groups: linear(count),
      });
    });
  }

  copyStrided(x: TensorDesc, out: TensorDesc, stream: Stream): void {
    if (x.dtype !== out.dtype || String(x.shape) !== String(out.shape)) {
      throw new TypeError('copyStrided copies between views of one shape and dtype');
    }
    this.#operation(stream, out, (plan, target) => {
      this.#stridedInto(plan, x, x.strides, target, rawStorage(x.dtype));
    });
  }

  copyAt(x: TensorDesc, starts: TensorDesc, out: TensorDesc, stream: Stream): void {
    const rank = out.shape.length;
    if (x.dtype !== out.dtype) throw new TypeError(`cannot copy ${x.dtype} into ${out.dtype}`);
    if (starts.dtype !== 'i32' || starts.shape.length !== 1 || starts.shape[0] !== rank) {
      throw new TypeError(`copyAt starts for rank ${rank} are an i32 tensor of shape [${rank}]`);
    }
    if (x.shape.length !== rank || x.shape.some((n, axis) => n > out.shape[axis]!)) {
      throw new RangeError(`cannot copy [${x.shape.join(', ')}] into [${out.shape.join(', ')}]`);
    }
    if (size(x.shape) === 0) return;
    if (rank === 0) {
      // A scalar has no start to check.
      this.copyStrided(x, out, stream);
      return;
    }
    this.#live();
    this.#storage(out.dtype);
    this.#checkRank(rank);
    this.#view(out);
    const state = this.#state(stream);
    const dtype = rawStorage(out.dtype);
    const plan = new Plan();
    try {
      // The kernel takes the output strides, so it stores straight into any view of out.
      const launch = copyAtParams(x.shape, out.shape, out.strides, out.offset);
      const status = this.#temp(plan, 4);
      plan.steps.push({ kind: 'write', buffer: status, data: new Uint8Array(4) });
      plan.steps.push({
        kernel: copyAt({ rank, dtype }),
        buffers: {
          in: this.#packed(plan, x).binding,
          at: this.#packed(plan, starts).binding,
          out: this.#whole(out),
          status,
        },
        params: launch.params,
        groups: launch.groups,
      });
      plan.steps.push({ kind: 'read', buffer: status, byteLength: 4 });
      plan.status = (words) => {
        if (words[0]! > 0) {
          throw new RangeError(
            `copyAt starts are out of range for [${x.shape.join(', ')}] in [${out.shape.join(', ')}]`,
          );
        }
      };
    } catch (error) {
      this.#releaseTemps(plan.temps, null);
      throw error;
    }
    this.#submitPlan(state, plan);
  }

  elementwise(
    op: ElementwiseOp,
    inputs: readonly Operand[],
    out: TensorDesc,
    compute: DType,
    stream: Stream,
  ): void {
    this.#storage(compute);
    for (const operand of inputs) {
      if (typeof operand !== 'number') this.#storage(operand.dtype);
    }
    this.#operation(stream, out, (plan, target) => {
      const count = size(out.shape);
      const kernelCompute: Compute =
        op === 'cast' ? computeOf(firstTensor(inputs).dtype) : computeOf(compute);
      const tensors = inputs.filter(
        (operand): operand is TensorDesc => typeof operand !== 'number',
      );
      const where = op === 'where';
      // The condition of `where` is read for truth in its own dtype; one the
      // compute type cannot hold exactly is turned into bool first.
      const prepared = tensors.map((desc) => {
        const isCondition = where && desc === inputs[0];
        const exact = !isCondition || !needsTruth(desc.dtype, kernelCompute);
        return exact ? desc : this.#truthTemp(plan, desc, count);
      });
      if (tensors.length === 0) {
        // No tensor operand: the first scalar becomes a one-element buffer to read.
        prepared.push(this.#scalarTemp(plan, inputs[0] as number, where ? 'bool' : compute));
      }
      const lowered = lowerElementwiseOp(
        op,
        inputs,
        tensors.length > 0,
        compute,
        out.dtype,
        kernelCompute,
      );
      this.#launchElementwise(plan, target, out, prepared, lowered);
    });
  }

  reduce(
    op: ReduceOp,
    x: TensorDesc,
    out: TensorDesc,
    axes: readonly number[],
    stream: Stream,
  ): void {
    const dtype = this.#storage(x.dtype);
    const outDtype = this.#storage(out.dtype);
    if (
      axes.some((axis, i) => axis < 0 || axis >= x.shape.length || (i > 0 && axis <= axes[i - 1]!))
    ) {
      throw new RangeError(
        `reduce axes ${String(axes)} are not sorted axes of rank ${x.shape.length}`,
      );
    }
    this.#operation(stream, out, (plan, target) => {
      const kept = x.shape.map((_, axis) => axis).filter((axis) => !axes.includes(axis));
      const extent = axes.reduce((product, axis) => product * x.shape[axis]!, 1);
      const outer = kept.reduce((product, axis) => product * x.shape[axis]!, 1);
      // Kept axes, then reduced ones, so each line is contiguous and argmax
      // indexes the reduced axes flattened in order.
      const order = [...kept, ...axes];
      const source = this.#packed(plan, {
        ...x,
        shape: order.map((axis) => x.shape[axis]!),
        strides: order.map((axis) => x.strides[axis]!),
      });
      const strategy = strategyFor(outer, extent);
      const wg = 256;
      const kernel =
        op === 'argmax' || op === 'argmin'
          ? argReduce({ op, dtype, strategy, wg })
          : reduce({ op, dtype, out: outDtype, strategy, wg });
      const launch = lineParams({ outer, extent, inner: 1 }, strategy, wg);
      plan.steps.push({
        kernel,
        buffers: { in: source.binding, out: target },
        params: launch.params,
        groups: outer === 0 ? [0, 1, 1] : launch.groups,
      });
    });
  }

  softmax(x: TensorDesc, out: TensorDesc, axis: number, log: boolean, stream: Stream): void {
    const dtype = this.#float(x, 'softmax');
    this.#same(x, out, 'softmax');
    this.#operation(stream, out, (plan, target) => {
      const { outer, extent, inner } = lines(x.shape, axis);
      const source = this.#packed(plan, x);
      const strategy = strategyFor(outer * inner, extent);
      const launch = lineParams({ outer, extent, inner }, strategy, 256);
      plan.steps.push({
        kernel: softmax({ dtype, log, strategy, wg: 256 }),
        buffers: { in: source.binding, out: target },
        params: launch.params,
        groups: outer * inner * extent === 0 ? [0, 1, 1] : launch.groups,
      });
    });
  }

  normalize(
    kind: NormKind,
    x: TensorDesc,
    weight: TensorDesc | null,
    bias: TensorDesc | null,
    out: TensorDesc,
    axis: number,
    epsilon: number,
    stream: Stream,
  ): void {
    const dtype = this.#float(x, 'normalize');
    this.#same(x, out, 'normalize');
    for (const extra of [weight, bias]) {
      if (
        extra &&
        (extra.dtype !== x.dtype || extra.shape.length !== 1 || extra.shape[0] !== x.shape[axis])
      ) {
        throw new TypeError(
          `a ${kind} norm weight or bias is rank 1 of the axis's size and x's dtype`,
        );
      }
    }
    this.#operation(stream, out, (plan, target) => {
      const { outer, extent, inner } = lines(x.shape, axis);
      const source = this.#packed(plan, x);
      const strategy = strategyFor(outer * inner, extent);
      const launch = lineParams({ outer, extent, inner }, strategy, 256);
      const buffers: Record<string, GpuBinding> = { in: source.binding, out: target };
      if (weight) buffers.weight = this.#packed(plan, weight).binding;
      if (bias) buffers.bias = this.#packed(plan, bias).binding;
      plan.steps.push({
        kernel: normalize({ kind, dtype, weight: !!weight, bias: !!bias, strategy, wg: 256 }),
        buffers,
        params: { ...launch.params, epsilon: Math.fround(epsilon) },
        groups: outer * inner * extent === 0 ? [0, 1, 1] : launch.groups,
      });
    });
  }

  indexAxis(
    per: IndexPer,
    mode: IndexMode,
    src: TensorDesc,
    index: TensorDesc,
    out: TensorDesc,
    axis: number,
    stream: Stream,
  ): void {
    if (index.dtype !== 'i32') throw new TypeError(`an index is i32, not ${index.dtype}`);
    if (src.dtype !== out.dtype)
      throw new TypeError('indexAxis moves between tensors of one dtype');
    let dtype = this.#storage(src.dtype);
    if (mode === 'accumulate') {
      // Two's complement addition is the same in i32 and u32.
      if (dtype === 'i32') dtype = 'u32';
      if (dtype !== 'f32' && dtype !== 'u32') {
        throw new TypeError(`the GPU cannot add into ${src.dtype} atomically; use f32 or i32`);
      }
    }
    this.#operation(
      stream,
      out,
      (plan, target) => {
        const walked = mode === 'take' ? out : src;
        const indexed = mode === 'take' ? src : out;
        const { outer, extent, inner } = lines(walked.shape, axis);
        const launch = indexAxisParams({ outer, extent, inner, axisSize: indexed.shape[axis]! });
        const status = this.#temp(plan, 4);
        plan.steps.push({ kind: 'write', buffer: status, data: new Uint8Array(4) });
        // Accumulating or putting, the kernel writes into the target, which
        // #operation started from out, so elements it does not index keep their values.
        plan.steps.push({
          kernel: indexAxis({ per, mode, dtype }),
          buffers: {
            src: this.#packed(plan, src).binding,
            idx: this.#packed(plan, index).binding,
            out: target,
            status,
          },
          params: launch.params,
          groups: launch.params.n === 0 ? [0, 1, 1] : launch.groups,
        });
        plan.steps.push({ kind: 'read', buffer: status, byteLength: 4 });
        plan.status = (words) => {
          if (words[0]! > 0) {
            throw new RangeError(
              `${words[0]} index ${words[0] === 1 ? 'value is' : 'values are'} out of range for an axis of ${indexed.shape[axis]}`,
            );
          }
        };
      },
      mode !== 'take',
    );
  }

  matmul(a: TensorDesc, b: TensorDesc, out: TensorDesc, stream: Stream): void {
    const rank = out.shape.length;
    if (a.dtype !== out.dtype || b.dtype !== out.dtype || out.dtype === 'bool') {
      throw new TypeError(
        `matmul multiplies one non-bool dtype, not ${a.dtype} and ${b.dtype} into ${out.dtype}`,
      );
    }
    this.#storage(out.dtype);
    const [m, k, n] = [a.shape[rank - 2], a.shape[rank - 1], b.shape[rank - 1]];
    if (
      rank < 2 ||
      a.shape.length !== rank ||
      b.shape.length !== rank ||
      m === undefined ||
      k === undefined ||
      n === undefined ||
      b.shape[rank - 2] !== k ||
      out.shape[rank - 2] !== m ||
      out.shape[rank - 1] !== n ||
      out.shape.slice(0, -2).some((s, axis) => a.shape[axis] !== s || b.shape[axis] !== s)
    ) {
      throw new TypeError(
        `matmul cannot take [${a.shape.join(', ')}] by [${b.shape.join(', ')}] into [${out.shape.join(', ')}]`,
      );
    }
    this.#operation(
      stream,
      out,
      (plan, target) => {
        const batchShape = out.shape.slice(0, -2);
        const batch = size(batchShape);
        // u8 products wrap like i32 ones in their low byte, so they run in i32.
        const narrow = out.dtype === 'u8';
        const dtype = narrow ? 'i32' : out.dtype;
        const operand = (desc: TensorDesc) => {
          let view = desc;
          if (narrow) view = this.#castTemp(plan, desc, 'i32');
          const batchStride = collapseBatch(batchShape, view.strides.slice(0, -2));
          if (batchStride === null) view = this.#packed(plan, view).view;
          const strides = view.strides;
          return {
            binding: this.#whole(view),
            strides: {
              row: strides[rank - 2]!,
              col: strides[rank - 1]!,
              batch: collapseBatch(batchShape, strides.slice(0, -2)) ?? 0,
              offset: view.offset,
            },
          };
        };
        const left = operand(a);
        const right = operand(b);
        const result = narrow ? this.#temp(plan, Math.max(1, batch * m * n) * 4) : null;
        const tiling = selectTiling(m, n);
        const exact = m % tiling.bm === 0 && n % tiling.bn === 0 && k % tiling.bk === 0 && k > 0;
        const spec = { dtype: this.#storage(dtype), tiling, exact };
        const launch = gemmLaunch(spec, {
          m,
          n,
          k,
          batch,
          a: left.strides,
          b: right.strides,
          c: { row: n, batch: m * n, offset: result ? 0 : target.offset! / BYTES[out.dtype]! },
        });
        plan.steps.push({
          kernel: gemm(spec),
          buffers: { a: left.binding, b: right.binding, c: result ?? { buffer: target.buffer } },
          params: launch.params,
          groups: launch.groups,
        });
        if (result) {
          this.#convertInto(plan, { buffer: result }, 'i32', target, 'u8', batch * m * n);
        }
      },
      false,
      out.dtype !== 'u8',
    );
  }

  dispose(): void {
    if (this.#disposed) return;
    this.#disposed = true;
    for (const state of this.#streams.values()) {
      const pending = state.pending;
      if (pending !== null) {
        state.pending = null;
        for (const temp of pending.temps) temp.buffer.close();
        for (const buf of pending.deferredCloses) buf.close();
      }
    }
    for (const bucket of this.#tempPool.values()) {
      for (const buf of bucket) buf.close();
    }
    this.#tempPool.clear();
    this.cache.dispose();
    this.driver.dispose().catch(() => undefined);
  }

  [Symbol.dispose](): void {
    this.dispose();
  }

  // Planning helpers.

  /**
   * Plan an operation writing packed `out`, then enqueue it. `build` gets
   * the binding to write: `out` itself when it is aligned, or a temporary
   * copied into it afterwards. `accumulate` starts the temporary from out's
   * values; `whole` binds out's whole buffer, for a kernel taking an offset.
   */
  #operation(
    stream: Stream,
    out: TensorDesc,
    build: (plan: Plan, target: GpuBinding) => void,
    accumulate = false,
    whole = false,
  ): void {
    this.#live();
    const state = this.#state(stream);
    const buffer = this.#own(out.buffer);
    this.#storage(out.dtype);
    this.#view(out);
    const packed = isPacked(out);
    const bytes = BYTES[out.dtype]! * size(out.shape);
    const start = out.offset * BYTES[out.dtype]!;
    const plan = new Plan();
    if (bytes === 0) return;
    try {
      if (packed && (whole || start % this.driver.info.limits.bindingAlignment === 0)) {
        build(plan, { buffer, offset: start });
      } else {
        // Compute into a packed temporary, then move it into place: a byte copy
        // for a packed result off the alignment, a strided store for a view.
        const temp = this.#temp(plan, bytes);
        const staged: GpuBinding = { buffer: temp, offset: 0 };
        const raw = rawStorage(out.dtype);
        if (accumulate && packed) {
          plan.steps.push({
            kind: 'copy',
            from: buffer,
            fromOffset: start,
            to: temp,
            toOffset: 0,
            byteLength: bytes,
          });
        } else if (accumulate) {
          this.#stridedInto(plan, out, out.strides, staged, raw);
        }
        build(plan, staged);
        if (packed) {
          plan.steps.push({
            kind: 'copy',
            from: temp,
            fromOffset: 0,
            to: buffer,
            toOffset: start,
            byteLength: bytes,
          });
        } else {
          const collapsed = collapseAxes(out.shape, [out.strides]);
          this.#checkRank(collapsed.shape.length);
          const launch = stridedCopyParams(collapsed.shape, collapsed.strides[0]!, out.offset);
          plan.steps.push({
            kernel: stridedCopy({ rank: collapsed.shape.length, from: raw, scatter: true }),
            buffers: { in: staged, out: { buffer, offset: 0 } },
            params: launch.params,
            groups: launch.groups,
          });
        }
      }
    } catch (error) {
      this.#releaseTemps(plan.temps, null);
      throw error;
    }
    this.#submitPlan(state, plan);
  }

  /** Enqueue `plan`: compile its kernels, submit it (or append to the active batch), then recycle temporaries. */
  #submitPlan(state: StreamState, plan: Plan): void {
    const kernels: Launch[] = [];
    for (let i = 0; i < plan.steps.length; i++) {
      const step = plan.steps[i]!;
      if ('kernel' in step) kernels.push(step);
    }
    // Refuse what the device cannot run now, at the call.
    for (let i = 0; i < kernels.length; i++) {
      const reason = this.cache.unsupported(kernels[i]!.kernel);
      if (reason !== null) {
        this.#releaseTemps(plan.temps, null);
        throw new TypeError(reason);
      }
    }
    if (state.batchDepth > 0) {
      const batch = this.#ensureBatch(state);
      this.#appendPlanToBatch(batch, plan, kernels);
      return;
    }
    const batch = this.#newBatch();
    this.#appendPlanToBatch(batch, plan, kernels);
    this.#submitBatch(state, batch);
  }

  #newBatch(): PendingBatch {
    return {
      steps: [],
      kernels: [],
      temps: [],
      statusChecks: [],
      deferredCloses: [],
      readCount: 0,
    };
  }

  #ensureBatch(state: StreamState): PendingBatch {
    let batch = state.pending;
    if (batch === null) {
      batch = this.#newBatch();
      state.pending = batch;
    }
    return batch;
  }

  #appendPlanToBatch(batch: PendingBatch, plan: Plan, kernels: readonly Launch[]): void {
    for (let i = 0; i < plan.steps.length; i++) {
      const step = plan.steps[i]!;
      batch.steps.push(step);
      if (!('kernel' in step) && step.kind === 'read') batch.readCount++;
    }
    for (let i = 0; i < kernels.length; i++) batch.kernels.push(kernels[i]!);
    for (let i = 0; i < plan.temps.length; i++) batch.temps.push(plan.temps[i]!);
    if (plan.status !== null) {
      batch.statusChecks.push({ readIndex: batch.readCount - 1, check: plan.status });
    }
  }

  #flushBatch(state: StreamState): void {
    const batch = state.pending;
    if (batch === null) return;
    state.pending = null;
    if (batch.steps.length === 0 && batch.deferredCloses.length === 0) {
      this.#releaseTemps(batch.temps, null);
      return;
    }
    this.#submitBatch(state, batch);
  }

  #submitBatch(state: StreamState, batch: PendingBatch): void {
    const kernels = batch.kernels;
    const submitCompiled = (pipelines: readonly GpuPipeline[]) => {
      let at = 0;
      const commands = batch.steps.map((step) =>
        'kernel' in step
          ? kernelDispatch(step.kernel, pipelines[at++]!, {
              buffers: step.buffers,
              params: step.params,
              groups: step.groups,
            })
          : step,
      );
      if (commands.length === 0) {
        this.#releaseTemps(batch.temps, null);
        for (const buf of batch.deferredCloses) buf.close();
        return;
      }
      let submitted: Promise<Uint8Array[]>;
      try {
        submitted = state.queue.submit(commands);
      } catch (error) {
        this.#releaseTemps(batch.temps, null);
        for (const buf of batch.deferredCloses) buf.close();
        throw error;
      }
      for (const buf of batch.deferredCloses) buf.close();
      this.#releaseTemps(batch.temps, submitted);
      const statusChecks = batch.statusChecks;
      this.#watch(
        state,
        statusChecks.length > 0
          ? submitted.then((reads) => {
              for (let i = 0; i < statusChecks.length; i++) {
                const entry = statusChecks[i]!;
                const buf = reads[entry.readIndex]!;
                entry.check(new Uint32Array(buf.buffer, buf.byteOffset, 1));
              }
            })
          : submitted,
      );
    };

    this.#enqueue(state.stream, () => {
      if (kernels.length === 0) {
        submitCompiled([]);
        return;
      }
      const pipelines = new Array<GpuPipeline | undefined>(kernels.length);
      let missing: number[] | null = null;
      for (let i = 0; i < kernels.length; i++) {
        const ready = this.cache.getCompiled(kernels[i]!.kernel);
        if (ready !== undefined) {
          pipelines[i] = ready;
        } else {
          if (missing === null) missing = [];
          missing.push(i);
        }
      }
      if (missing === null) {
        submitCompiled(pipelines as GpuPipeline[]);
        return;
      }
      return Promise.all(missing.map((idx) => this.cache.pipeline(kernels[idx]!.kernel))).then(
        (compiled) => {
          for (let i = 0; i < missing!.length; i++) {
            pipelines[missing![i]!] = compiled[i]!;
          }
          submitCompiled(pipelines as GpuPipeline[]);
        },
        (error: unknown) => {
          this.#releaseTemps(batch.temps, null);
          for (const buf of batch.deferredCloses) buf.close();
          throw error;
        },
      );
    });
  }

  /** Keep `work`'s failure on the stream, for its next read or sync. */
  #watch(state: StreamState, work: Promise<unknown>): void {
    work.catch((reason: unknown) => {
      state.error ??= { reason };
    });
  }

  #enqueue(stream: Stream, step: () => unknown): void {
    const state = this.#state(stream);
    this.#watch(
      state,
      state.executor.run(() => step()),
    );
  }

  #submitOn(stream: Stream, commands: GpuCommand[]): void {
    const state = this.#state(stream);
    if (state.batchDepth > 0) {
      const batch = this.#ensureBatch(state);
      for (let i = 0; i < commands.length; i++) {
        const cmd = commands[i]!;
        batch.steps.push(cmd);
        if (cmd.kind === 'read') batch.readCount++;
      }
      return;
    }
    this.#enqueue(stream, () => this.#watch(state, state.queue.submit(commands)));
  }

  #raise(state: StreamState): void {
    const error = state.error;
    if (error === null) return;
    state.error = null;
    throw error.reason;
  }

  #temp(plan: Plan, bytes: number): GpuBuffer {
    const aligned = Math.max(MIN_TEMP_BYTES, Math.ceil(bytes / 16) * 16);
    const maxBuf = this.driver.info.limits.maxBufferBytes;
    let sizeClass = aligned;
    let poolable = false;
    if (aligned <= MAX_POOLED_TEMP_BYTES && aligned <= maxBuf) {
      let pow2 = MIN_TEMP_BYTES;
      while (pow2 < aligned) pow2 <<= 1;
      if (pow2 <= maxBuf) {
        sizeClass = pow2;
        poolable = true;
      }
    }
    let buffer: GpuBuffer | undefined;
    if (poolable) {
      const bucket = this.#tempPool.get(sizeClass);
      while (bucket && bucket.length > 0) {
        const candidate = bucket.pop()!;
        if (!candidate.closed) {
          buffer = candidate;
          break;
        }
      }
    }
    buffer ??= this.driver.createBuffer(sizeClass);
    plan.temps.push({ buffer, sizeClass, poolable });
    return buffer;
  }

  #releaseTemps(temps: readonly TempLease[], settled: Promise<unknown> | null): void {
    if (temps.length === 0) return;
    const release = () => {
      for (let i = 0; i < temps.length; i++) {
        const lease = temps[i]!;
        if (!this.#disposed && lease.poolable && !lease.buffer.closed) {
          let bucket = this.#tempPool.get(lease.sizeClass);
          if (bucket === undefined) {
            bucket = [lease.buffer];
            this.#tempPool.set(lease.sizeClass, bucket);
          } else if (bucket.length < MAX_POOLED_PER_CLASS) {
            bucket.push(lease.buffer);
          } else {
            lease.buffer.close();
          }
        } else {
          lease.buffer.close();
        }
      }
    };
    if (settled === null) release();
    else settled.then(release, release);
  }

  /** `desc` as a binding at its first element; it must be aligned. */
  #bind(desc: TensorDesc): Bound {
    const buffer = this.#own(desc.buffer);
    return {
      binding: { buffer, offset: desc.offset * BYTES[desc.dtype]! },
      dtype: desc.dtype,
      offset: 0,
    };
  }

  /** `desc`'s whole buffer as a binding, for a kernel that takes offsets. */
  #whole(desc: TensorDesc): GpuBinding {
    return { buffer: this.#own(desc.buffer), offset: 0 };
  }

  #checkRank(rank: number): void {
    if (rank > MAX_STRIDED_RANK) {
      throw new RangeError(
        `the GPU copies views of up to ${MAX_STRIDED_RANK} uncollapsible axes, not ${rank}`,
      );
    }
  }

  /** Throw unless every element `desc` names lies inside its buffer. */
  #view(desc: TensorDesc): void {
    if (desc.strides.length !== desc.shape.length) {
      throw new RangeError(
        `${desc.strides.length} strides do not describe rank ${desc.shape.length}`,
      );
    }
    if (size(desc.shape) === 0) return;
    let low = desc.offset;
    let high = desc.offset;
    desc.shape.forEach((n, axis) => {
      const reach = (n - 1) * desc.strides[axis]!;
      if (reach < 0) low += reach;
      else high += reach;
    });
    const elements = Math.floor(desc.buffer.byteLength / BYTES[desc.dtype]!);
    if (low < 0 || high >= elements) {
      throw new RangeError(
        `a ${desc.dtype} view reaching elements ${low} to ${high} does not fit a buffer of ${elements}`,
      );
    }
  }

  #aligned(desc: TensorDesc): boolean {
    return (desc.offset * BYTES[desc.dtype]!) % this.driver.info.limits.bindingAlignment === 0;
  }

  /**
   * `desc` as a packed, aligned binding, copying it when it is not one
   * already; `view` describes the packed result.
   */
  #packed(plan: Plan, desc: TensorDesc): Bound & { view: TensorDesc } {
    if (isPacked(desc) && this.#aligned(desc)) return { ...this.#bind(desc), view: desc };
    const bytes = BYTES[desc.dtype]! * size(desc.shape);
    const temp = this.#temp(plan, bytes);
    const binding = { buffer: temp, offset: 0 };
    this.#stridedInto(plan, desc, desc.strides, binding, rawStorage(desc.dtype));
    const view: TensorDesc = {
      buffer: new GpuArray(bytes, temp),
      dtype: desc.dtype,
      shape: desc.shape,
      strides: contiguousStrides(desc.shape),
      offset: 0,
    };
    return { binding, dtype: desc.dtype, offset: 0, view };
  }

  /** Copy `desc`'s elements, walked with `strides`, into packed `target`. */
  #stridedInto(
    plan: Plan,
    desc: TensorDesc,
    strides: readonly number[],
    target: GpuBinding,
    storage: ScalarDType,
  ): void {
    const count = size(desc.shape);
    if (count === 0) return;
    const collapsed = collapseAxes(desc.shape, [strides]);
    this.#checkRank(collapsed.shape.length);
    const launch = stridedCopyParams(collapsed.shape, collapsed.strides[0]!, desc.offset);
    plan.steps.push({
      kernel: stridedCopy({ rank: collapsed.shape.length, from: storage }),
      buffers: { in: this.#whole(desc), out: target },
      params: launch.params,
      groups: launch.groups,
    });
  }

  /** `desc` as it is read at each position of `shape`, with zero strides where it broadcasts. */
  #broadcastTo(desc: TensorDesc, shape: readonly number[]): TensorDesc {
    if (desc.shape.length === shape.length) return desc;
    return { ...desc, shape, strides: shape.map(() => 0) };
  }

  /** A bool temporary holding the truth of each of `count` positions of `desc`. */
  #truthTemp(plan: Plan, desc: TensorDesc, count: number): TensorDesc {
    const bytes = Math.max(1, count);
    const temp = this.#temp(plan, bytes);
    const source = this.#packed(plan, desc);
    const from = computeOf(desc.dtype);
    const spec = {
      name: 'truth',
      inputs: [{ dtype: this.#storage(desc.dtype), layout: 'contiguous' as const }],
      out: 'bool' as const,
      compute: from,
      body: truthOf(input(0), vt(from)),
    };
    const launch = elementwiseLaunch(
      spec,
      [{ class: 'contiguous', inner: 1 }] as never,
      size(desc.shape),
    );
    plan.steps.push({
      kernel: elementwise(spec),
      buffers: { in0: source.binding, out: { buffer: temp, offset: 0 } },
      params: launch.params,
      groups: launch.groups,
    });
    return {
      buffer: new GpuArray(bytes, temp),
      dtype: 'bool',
      shape: desc.shape,
      strides: contiguousStrides(desc.shape),
      offset: 0,
    };
  }

  /** A one-element temporary holding `value` in `dtype`. */
  #scalarTemp(plan: Plan, value: number, dtype: DType): TensorDesc {
    const bytes = BYTES[dtype]!;
    const temp = this.#temp(plan, bytes);
    plan.steps.push({ kind: 'write', buffer: temp, data: encodeScalarBytes(value, dtype) });
    return { buffer: new GpuArray(bytes, temp), dtype, shape: [], strides: [], offset: 0 };
  }

  /** `desc` converted to `dtype` in a packed temporary. */
  #castTemp(plan: Plan, desc: TensorDesc, dtype: DType): TensorDesc {
    const count = size(desc.shape);
    const bytes = Math.max(1, count) * BYTES[dtype]!;
    const temp = this.#temp(plan, bytes);
    const source = this.#packed(plan, desc);
    this.#convertInto(plan, source.binding, desc.dtype, { buffer: temp, offset: 0 }, dtype, count);
    return {
      buffer: new GpuArray(bytes, temp),
      dtype,
      shape: desc.shape,
      strides: contiguousStrides(desc.shape),
      offset: 0,
    };
  }

  /** Convert `count` packed elements of `from` at `source` into `to` at `target`. */
  #convertInto(
    plan: Plan,
    source: GpuBinding,
    from: DType,
    target: GpuBinding,
    to: DType,
    count: number,
  ): void {
    const kernelFrom = computeOf(from);
    const converted = convertExpr(input(0), from === 'bool' ? 'u32' : kernelFrom, to);
    const spec = {
      name: kernelName('cast'),
      inputs: [{ dtype: this.#storage(from), layout: 'contiguous' as const }],
      out: this.#storage(to),
      compute: kernelFrom,
      body: converted.value,
    };
    const launch = elementwiseLaunch(spec, [{ class: 'contiguous', inner: 1 }] as never, count);
    plan.steps.push({
      kernel: elementwise(spec),
      buffers: { in0: source, out: target },
      params: launch.params,
      groups: count === 0 ? [0, 1, 1] : launch.groups,
    });
  }

  /** Run `program` over `inputs` into `out` as one kernel, each step a named value. */
  #fused(
    program: FusedProgram,
    inputs: readonly TensorDesc[],
    out: TensorDesc,
    stream: Stream,
  ): void {
    const { steps } = program;
    if (
      !isFusible(
        program,
        inputs.map((desc) => desc.dtype),
        this.caps.dtypes,
      )
    ) {
      throw new TypeError('this device cannot run this fused program');
    }
    const result = steps[steps.length - 1]!;
    if (out.dtype !== result.dtype) {
      throw new TypeError(`a fused program storing ${result.dtype} cannot write ${out.dtype}`);
    }
    for (const desc of inputs) {
      if (String(desc.shape) !== String(out.shape)) {
        throw new TypeError('a fused program reads inputs of the shape it writes');
      }
    }
    this.#operation(stream, out, (plan, target) => {
      this.#launchElementwise(plan, target, out, inputs, lowerFusedProgram(program));
    });
  }

  /**
   * Launch an elementwise kernel computing `kernelSpec.body` over `inputs`
   * into `target`, for `out`. Each input is read where it lies when its layout
   * allows, and packed to the output's shape first otherwise.
   */
  #launchElementwise(
    plan: Plan,
    target: GpuBinding,
    out: TensorDesc,
    inputs: readonly TensorDesc[],
    kernelSpec: ElementwiseLowering,
  ): void {
    const count = size(out.shape);
    const layouts = classifyOperands(
      out.shape,
      inputs.map((desc) =>
        desc.shape.length === out.shape.length ? desc.strides : out.shape.map(() => 0),
      ),
    ).layouts;
    const operands: Bound[] = [];
    const classes: { class: ElementwiseLayout; inner: number }[] = [];
    inputs.forEach((desc, k) => {
      const layout = layouts[k]!;
      const direct = layout.class !== 'strided' && this.#aligned(desc);
      operands.push(
        direct ? this.#bind(desc) : this.#packed(plan, this.#broadcastTo(desc, out.shape)),
      );
      classes.push(
        direct
          ? { class: layout.class as ElementwiseLayout, inner: layout.inner }
          : { class: 'contiguous', inner: 1 },
      );
    });
    const { scalars } = kernelSpec;
    const spec = {
      name: kernelSpec.name,
      inputs: operands.map((bound, k) => ({
        dtype: this.#storage(bound.dtype),
        layout: classes[k]!.class,
      })),
      out: this.#storage(out.dtype),
      compute: kernelSpec.compute,
      scalars: scalars.map(({ name, type }) => ({ name, type })),
      ...(kernelSpec.lets.length > 0 ? { lets: kernelSpec.lets } : {}),
      body: kernelSpec.body,
    };
    const launch = elementwiseLaunch(spec, classes as never, count);
    const buffers: Record<string, GpuBinding> = { out: target };
    operands.forEach((bound, k) => (buffers[`in${k}`] = bound.binding));
    plan.steps.push({
      kernel: elementwise(spec),
      buffers,
      params: { ...launch.params, ...Object.fromEntries(scalars.map((s) => [s.name, s.value])) },
      groups: count === 0 ? [0, 1, 1] : launch.groups,
    });
  }

  // Checks.

  #live(): void {
    if (this.#disposed) throw new Error(`device ${formatDevice(this.device)} is disposed`);
  }

  #state(stream: Stream): StreamState {
    const state = this.#streams.get(stream?.id);
    if (!state || state.stream !== stream)
      throw new TypeError('this stream is not from this backend');
    return state;
  }

  #own(buffer: DeviceBuffer): GpuBuffer {
    if (!(buffer instanceof GpuArray) || buffer.gpu.closed) {
      throw new Error('this buffer does not belong to this GPU backend, or was freed');
    }
    return buffer.gpu;
  }

  #range(buffer: DeviceBuffer, offset: number, bytes: number): void {
    if (!Number.isSafeInteger(offset) || offset < 0 || offset + bytes > buffer.byteLength) {
      throw new RangeError(
        `bytes ${offset}..${offset + bytes} lie outside a ${buffer.byteLength}-byte buffer`,
      );
    }
  }

  #storage(dtype: DType): ScalarDType {
    const storage = STORAGE[dtype];
    if (!storage || !this.caps.dtypes.includes(dtype)) {
      throw new TypeError(`device ${formatDevice(this.device)} does not support ${dtype}`);
    }
    return storage;
  }

  #float(x: TensorDesc, what: string): ScalarDType {
    if (!isFloat(x.dtype)) throw new TypeError(`${what} takes a float tensor, not ${x.dtype}`);
    return this.#storage(x.dtype);
  }

  #same(x: TensorDesc, out: TensorDesc, what: string): void {
    if (x.dtype !== out.dtype || String(x.shape) !== String(out.shape)) {
      throw new TypeError(`${what} writes a tensor of its input's shape and dtype`);
    }
  }
}

/**
 * A provider of GPU backends of `type` on the driver `open` returns, opened
 * once on first use; no device where it returns `null`.
 */
export function gpuProvider(
  type: string,
  open: () => GpuDriver | null,
  priority: number,
): BackendProvider {
  let devices: GpuBackend[] | null = null;
  const probe = () => {
    if (devices === null) {
      const driver = open();
      devices = driver ? [new GpuBackend(driver, makeDevice(type, 0))] : [];
    }
    return devices;
  };
  return { type, priority, probe: () => Promise.resolve(probe()), probeSync: probe };
}
