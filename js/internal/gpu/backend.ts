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
import {
  E,
  vt,
  type Expr,
  type ScalarDType,
  type ScalarParam,
  type ValType,
} from 'internal:kernel/ir';
import { classifyOperands, collapseAxes, contiguousStrides } from 'internal:kernel/layout';
import {
  BINARY,
  COMPARE,
  MAX_STRIDED_RANK,
  UNARY,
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
  type ElementwiseLet,
  type Kernel,
  type LineStrategy,
} from 'internal:kernel/templates';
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
import { isFloat, roundToDType, type DType } from 'internal:tensor/dtype';
import { BINARY_OPS, COMPARE_OPS, LOGICAL_OPS, UNARY_OPS } from 'internal:tensor/ops';
import { convert, truth } from 'internal:tensor/scalar';
import { KernelCache, kernelDispatch } from './cache.ts';
import type { GpuBinding, GpuBuffer, GpuCommand, GpuDriver, GpuQueue } from './driver.ts';
import { serial } from './unified.ts';

/** The dtypes a GPU can hold, and how a kernel stores each. */
const STORAGE: Readonly<Partial<Record<DType, ScalarDType>>> = {
  f32: 'f32',
  f16: 'f16',
  bf16: 'bf16',
  i32: 'i32',
  u8: 'u8',
  bool: 'bool',
};

const BYTES: Readonly<Partial<Record<DType, number>>> = {
  f32: 4,
  f16: 2,
  bf16: 2,
  i32: 4,
  u8: 1,
  bool: 1,
};

/** The operations a GPU backend runs, by graph operation name. */
const OPERATIONS = new Set<string>([
  ...UNARY_OPS,
  ...BINARY_OPS,
  ...COMPARE_OPS,
  ...LOGICAL_OPS,
  'where',
  'cast',
  'sum',
  'mean',
  'prod',
  'max',
  'min',
  'any',
  'all',
  'argmax',
  'argmin',
  'softmax',
  'logSoftmax',
  'layerNorm',
  'rmsNorm',
  'indexSelect',
  'gather',
  'scatterAdd',
  'scatterAddAt',
  'matmul',
]);

/**
 * Lines at least this long, when there are fewer of them than this, are
 * each folded by a workgroup; otherwise each thread folds a whole line.
 */
const WORKGROUP_LINE = 1024;

/** The kernel type an operation computing in `dtype` works in. */
type Compute = 'f32' | 'i32' | 'u32';

function computeOf(dtype: DType): Compute {
  if (isFloat(dtype)) return 'f32';
  return dtype === 'i32' ? 'i32' : 'u32';
}

const zero = (t: ValType) => E.const(t, 0);
const one = (t: ValType) => E.const(t, 1);
const isNaN = (x: Expr) => E.ne(x, x);
const or = (a: Expr, b: Expr) => E.bin('logicalOr', a, b);
const and = (a: Expr, b: Expr) => E.bin('logicalAnd', a, b);
/** Whether `x` of type `t` counts as true: anything but zero, NaN included. */
const truthOf = (x: Expr, t: ValType) => E.ne(x, zero(t));
/** A `bool` as 1 or 0 of type `t`. */
const fromBool = (x: Expr, t: ValType) => E.select(x, one(t), zero(t));

/** `x`, of kernel type `from`, converted to `to` as `internal:tensor/scalar` does. */
function convertExpr(x: Expr, from: Compute | 'bool', to: DType): { value: Expr; type: ValType } {
  if (to === 'bool') {
    return { value: from === 'bool' ? x : truthOf(x, vt(from)), type: vt('bool') };
  }
  const value = from === 'bool' ? fromBool(x, vt('u32')) : x;
  const source: Compute = from === 'bool' ? 'u32' : from;
  if (isFloat(to)) {
    return { value: source === 'f32' ? value : E.cast(vt('f32'), value), type: vt('f32') };
  }
  if (to === 'i32') {
    if (source === 'i32') return { value, type: vt('i32') };
    if (source === 'u32') return { value: E.cast(vt('i32'), value), type: vt('i32') };
    // Truncate toward zero, saturating, with NaN as zero.
    const f = vt('f32');
    const saturated = E.select(
      isNaN(value),
      E.i32(0),
      E.select(
        E.ge(value, E.const(f, 2 ** 31)),
        E.i32(2 ** 31 - 1),
        E.select(
          E.le(value, E.const(f, -(2 ** 31))),
          E.i32(-(2 ** 31)),
          E.cast(
            vt('i32'),
            E.select(
              or(isNaN(value), E.ge(E.un('abs', value), E.const(f, 2 ** 31))),
              zero(f),
              value,
            ),
          ),
        ),
      ),
    );
    return { value: saturated, type: vt('i32') };
  }
  // u8: integers wrap, floats truncate and saturate.
  if (source === 'f32') {
    const f = vt('f32');
    const inRange = E.select(
      or(isNaN(value), E.le(value, zero(f))),
      zero(f),
      E.select(E.ge(value, E.const(f, 255)), E.const(f, 255), value),
    );
    return { value: E.cast(vt('u32'), inRange), type: vt('u32') };
  }
  const bits =
    source === 'i32'
      ? E.cast(vt('u32'), E.bin('and', value, E.i32(255)))
      : E.bin('and', value, E.u32(255));
  return { value: bits, type: vt('u32') };
}

/** `x` rounded half away from zero, as `roundHalfAway` does. */
function roundHalfAway(x: Expr, t: ValType): Expr {
  const magnitude = E.un('abs', x);
  const whole = E.call('floor', magnitude);
  const rounded = E.select(
    E.ge(E.sub(magnitude, whole), E.const(t, 0.5)),
    E.add(whole, one(t)),
    whole,
  );
  // Keep NaN and infinities, and the sign of a zero result.
  const signed = E.select(E.lt(x, zero(t)), E.un('neg', rounded), rounded);
  return E.select(
    or(isNaN(x), E.eq(magnitude, E.div(one(t), zero(t)))),
    x,
    E.select(E.eq(rounded, zero(t)), E.mul(x, zero(t)), signed),
  );
}

/** Whether `x` is a zero whose reciprocal is negative. */
const negativeZero = (x: Expr, t: ValType) =>
  and(E.eq(x, zero(t)), E.lt(E.div(one(t), E.select(E.eq(x, zero(t)), x, one(t))), zero(t)));

function unaryExpr(op: string, x: Expr, t: ValType): Expr {
  if (t.scalar !== 'f32') {
    switch (op) {
      case 'neg':
        return E.sub(zero(t), x);
      case 'abs':
        return t.scalar === 'u32' ? x : E.select(E.lt(x, zero(t)), E.sub(zero(t), x), x);
      case 'relu':
        return t.scalar === 'u32' ? x : E.select(E.lt(x, zero(t)), zero(t), x);
    }
    throw new TypeError(`${op} does not compute in ${t.scalar}`);
  }
  if (op === 'round') return roundHalfAway(x, t);
  const entry = UNARY[op];
  if (!entry) throw new TypeError(`no GPU kernel for '${op}'`);
  return entry.build(x, t);
}

function binaryExpr(op: string, a: Expr, b: Expr, t: ValType): Expr {
  if (op === 'maximum' || op === 'minimum') {
    const max = op === 'maximum';
    if (t.scalar !== 'f32') return E.select(max ? E.gt(a, b) : E.lt(a, b), a, b);
    // NaN wins; of two equal zeros, maximum takes plus zero and minimum minus zero.
    const better = max
      ? or(E.gt(a, b), and(E.eq(a, b), negativeZero(b, t)))
      : or(E.lt(a, b), and(E.eq(a, b), negativeZero(a, t)));
    return E.select(isNaN(a), a, E.select(isNaN(b), b, E.select(better, a, b)));
  }
  const entry = BINARY[op];
  if (!entry) throw new TypeError(`no GPU kernel for '${op}'`);
  return entry.build(a, b, t);
}

/** A tensor operand a kernel binds, and the view of it the kernel reads. */
interface Bound {
  binding: GpuBinding;
  /** The dtype it is stored as. */
  dtype: DType;
  /** Elements from the binding's offset that the kernel reads. */
  offset: number;
}

/** A scalar parameter of an elementwise kernel, and its value. */
interface Scalar {
  name: string;
  type: ScalarParam['type'];
  value: number;
}

/** A weak scalar as an operation computing in `compute` reads it. */
function scalarValue(value: number, compute: DType): number {
  const converted = Number(convert(value, isFloat(compute) ? 'f64' : compute, compute));
  return compute === 'bool' ? (converted ? 1 : 0) : converted;
}

/** The operations a fused program may hold. */
const FUSIBLE = new Set<string>([...UNARY_OPS, ...BINARY_OPS, ...COMPARE_OPS]);

/**
 * The dtypes an interior step of a fused program may have: those a kernel
 * value holds exactly once converted, so reading it back is what loading
 * the stored tensor would give. The 16-bit floats would need rounding.
 */
const EXACT_INTERIOR = new Set<DType>(['f32', 'i32', 'u8', 'bool']);

/** The most inputs and scalars one fused kernel binds. */
const MAX_FUSED_INPUTS = 8;
const MAX_FUSED_SCALARS = 16;

/**
 * `value`, an operation's result already converted to `dtype` by
 * {@link convertExpr}, as the next operation reads it in `to`.
 */
function reread(value: Expr, dtype: DType, to: Compute): Expr {
  if (dtype === 'bool') return fromBool(value, vt(to));
  const held: Compute = isFloat(dtype) ? 'f32' : dtype === 'i32' ? 'i32' : 'u32';
  return held === to ? value : E.cast(vt(to), value);
}

/** One kernel launch of a plan. */
interface Launch {
  kernel: Kernel;
  buffers: Record<string, GpuBuffer | GpuBinding>;
  params: Record<string, number>;
  groups: readonly [number, number, number];
}

/** What one operation submits: commands and launches in order, then temporaries to release. */
class Plan {
  readonly steps: (Launch | GpuCommand)[] = [];
  readonly temps: GpuBuffer[] = [];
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
  readonly run: ReturnType<typeof serial>;
  /** The first error since the stream last raised one. */
  error: { reason: unknown } | null;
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
  #events = 0;
  #disposed = false;

  readonly fusion: ElementwiseFusion = {
    accepts: (program, inputs) => this.#fusible(program, inputs),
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
    return state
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
      run: serial(),
      error: null,
    });
    return stream;
  }

  createEvent(): DeviceEvent {
    const event: GpuEvent = { id: this.#events++, done: null };
    return event;
  }

  record(event: DeviceEvent, stream: Stream): void {
    const state = this.#state(stream);
    // An empty submission settles after everything before it on the queue.
    (event as GpuEvent).done = state
      .run(() => state.queue.submit([]))
      .then(
        () => undefined,
        () => undefined,
      );
  }

  wait(stream: Stream, event: DeviceEvent): void {
    const done = (event as GpuEvent).done;
    if (done === null || done === undefined) return;
    this.#enqueue(stream, () => done);
  }

  sync(stream: Stream): Promise<void> {
    const state = this.#state(stream);
    return state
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
      const t = vt(kernelCompute);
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
      // Each operand's expression in the kernel, in operand order.
      const scalars: Scalar[] = [];
      let next = 0;
      const exprs = inputs.map((operand, k) => {
        if (typeof operand !== 'number' || (tensors.length === 0 && k === 0)) {
          return { expr: input(next++), type: t };
        }
        const name = `s${k}`;
        if (where && k === 0) {
          scalars.push({ name, type: 'u32', value: truth(operand) ? 1 : 0 });
          return { expr: E.param(name), type: vt('u32') };
        }
        scalars.push({ name, type: kernelCompute, value: scalarValue(operand, compute) });
        return { expr: E.param(name), type: t };
      });
      const body = this.#body(op, exprs, t, compute, out.dtype);
      this.#launchElementwise(plan, target, out, prepared, {
        name: kernelName(op),
        compute: kernelCompute,
        scalars,
        lets: [],
        body,
      });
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
    if (packed && (whole || start % this.driver.info.limits.bindingAlignment === 0)) {
      build(plan, { buffer, offset: start });
      this.#submitPlan(state, plan);
      return;
    }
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
    this.#submitPlan(state, plan);
  }

  /** Enqueue `plan`: compile its kernels, submit it in one go, then release its temporaries. */
  #submitPlan(state: StreamState, plan: Plan): void {
    const kernels = plan.steps.filter((step): step is Launch => 'kernel' in step);
    // Refuse what the device cannot run now, at the call.
    for (const { kernel } of kernels) {
      const reason = this.cache.unsupported(kernel);
      if (reason !== null) throw new TypeError(reason);
    }
    this.#enqueue(state.stream, async () => {
      const pipelines = await Promise.all(kernels.map(({ kernel }) => this.cache.pipeline(kernel)));
      let at = 0;
      const commands = plan.steps.map((step) =>
        'kernel' in step
          ? kernelDispatch(step.kernel, pipelines[at++]!, {
              buffers: step.buffers,
              params: step.params,
              groups: step.groups,
            })
          : step,
      );
      const submitted = state.queue.submit(commands);
      for (const temp of plan.temps) temp.close();
      const status = plan.status;
      this.#watch(
        state,
        status
          ? submitted.then((reads) => {
              const last = reads[reads.length - 1]!;
              status(new Uint32Array(last.buffer, last.byteOffset, 1));
            })
          : submitted,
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
      state.run(async () => void (await step())),
    );
  }

  #submitOn(stream: Stream, commands: GpuCommand[]): void {
    const state = this.#state(stream);
    this.#enqueue(stream, () => this.#watch(state, state.queue.submit(commands)));
  }

  #raise(state: StreamState): void {
    const error = state.error;
    if (error === null) return;
    state.error = null;
    throw error.reason;
  }

  #temp(plan: Plan, bytes: number): GpuBuffer {
    const buffer = this.driver.createBuffer(Math.max(16, Math.ceil(bytes / 16) * 16));
    plan.temps.push(buffer);
    return buffer;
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
    const data = new Uint8Array(16);
    const view = new DataView(data.buffer);
    const stored = Number(convert(value, isFloat(dtype) ? 'f64' : dtype, dtype));
    switch (dtype) {
      case 'f32':
        view.setFloat32(0, stored, true);
        break;
      case 'f16':
        view.setFloat16(0, stored, true);
        break;
      case 'bf16':
        view.setUint16(0, new Uint32Array(new Float32Array([stored]).buffer)[0]! >>> 16, true);
        break;
      case 'i32':
        view.setInt32(0, stored, true);
        break;
      default:
        view.setUint8(0, stored);
    }
    plan.steps.push({ kind: 'write', buffer: temp, data });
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

  /**
   * Whether one kernel runs `program` exactly: its operations are ones a
   * kernel expression holds, they share a kernel type, and every interior
   * result is one that type holds exactly.
   */
  #fusible(program: FusedProgram, inputs: readonly DType[]): boolean {
    const { steps } = program;
    const held = (dtype: DType) => this.caps.dtypes.includes(dtype);
    if (steps.length === 0 || inputs.length === 0 || inputs.length > MAX_FUSED_INPUTS) return false;
    if (!inputs.every(held)) return false;
    const kernel = computeOf(steps[0]!.compute);
    let scalars = 0;
    return steps.every((step, j) => {
      if (!FUSIBLE.has(step.op) || !held(step.compute) || !held(step.dtype)) return false;
      if (computeOf(step.compute) !== kernel) return false;
      if (j < steps.length - 1 && !EXACT_INTERIOR.has(step.dtype)) return false;
      const valid = step.args.every((arg) =>
        'input' in arg
          ? arg.input >= 0 && arg.input < inputs.length
          : 'step' in arg
            ? arg.step >= 0 && arg.step < j
            : typeof arg.scalar === 'number',
      );
      scalars += step.args.filter((arg) => 'scalar' in arg).length;
      return valid && scalars <= MAX_FUSED_SCALARS;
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
      !this.#fusible(
        program,
        inputs.map((desc) => desc.dtype),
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
      const kernelCompute = computeOf(steps[0]!.compute);
      const t = vt(kernelCompute);
      const scalars: Scalar[] = [];
      const lets: ElementwiseLet[] = [];
      let body: Expr | null = null;
      steps.forEach((step, j) => {
        const operands = step.args.map((arg, k) => {
          if ('input' in arg) return { expr: input(arg.input), type: t };
          if ('step' in arg) return { expr: E.let(`v${arg.step}`), type: t };
          const name = `s${j}_${k}`;
          scalars.push({ name, type: kernelCompute, value: scalarValue(arg.scalar, step.compute) });
          return { expr: E.param(name), type: t };
        });
        const stored = this.#body(step.op, operands, t, step.compute, step.dtype);
        if (j === steps.length - 1) body = stored;
        else lets.push({ name: `v${j}`, value: reread(stored, step.dtype, kernelCompute) });
      });
      this.#launchElementwise(plan, target, out, inputs, {
        name: 'fused',
        compute: kernelCompute,
        scalars,
        lets,
        body: body!,
      });
    });
  }

  /**
   * Launch an elementwise kernel computing `body` over `inputs` into
   * `target`, for `out`. Each input is read where it lies when its layout
   * allows, and packed to the output's shape first otherwise.
   */
  #launchElementwise(
    plan: Plan,
    target: GpuBinding,
    out: TensorDesc,
    inputs: readonly TensorDesc[],
    kernelSpec: {
      name: string;
      compute: Compute;
      scalars: readonly Scalar[];
      lets: readonly ElementwiseLet[];
      body: Expr;
    },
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

  /** The kernel expression an elementwise operation stores. */
  #body(
    op: ElementwiseOp,
    operands: { expr: Expr; type: ValType }[],
    t: ValType,
    compute: DType,
    out: DType,
  ): Expr {
    const [a, b, c] = operands;
    const store = (value: Expr, from: Compute | 'bool') => convertExpr(value, from, out).value;
    if (op === 'cast') return store(a!.expr, t.scalar as Compute);
    if (op === 'where') {
      return store(E.select(truthOf(a!.expr, a!.type), b!.expr, c!.expr), t.scalar as Compute);
    }
    if ((COMPARE_OPS as readonly string[]).includes(op)) {
      return store(COMPARE[op]!(a!.expr, b!.expr, t), 'bool');
    }
    if ((LOGICAL_OPS as readonly string[]).includes(op)) {
      const truths = operands.map(({ expr, type }) => truthOf(expr, type));
      const value =
        op === 'logicalNot'
          ? E.un('not', truths[0]!)
          : op === 'logicalAnd'
            ? and(truths[0]!, truths[1]!)
            : op === 'logicalOr'
              ? or(truths[0]!, truths[1]!)
              : E.ne(truths[0]!, truths[1]!);
      return store(value, 'bool');
    }
    if ((UNARY_OPS as readonly string[]).includes(op)) {
      return store(unaryExpr(op, a!.expr, t), t.scalar as Compute);
    }
    if ((BINARY_OPS as readonly string[]).includes(op)) {
      // A u8 or bool result wraps or tests truth on store; arithmetic runs in u32.
      return store(binaryExpr(op, a!.expr, b!.expr, t), t.scalar as Compute);
    }
    throw new TypeError(`the GPU backend has no elementwise operation '${op}' in ${compute}`);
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

function size(shape: readonly number[]): number {
  return shape.reduce((product, n) => product * n, 1);
}

function linear(count: number): [number, number, number] {
  return count === 0 ? [0, 1, 1] : [Math.min(Math.ceil(count / 256), 65535), 1, 1];
}

function isPacked(desc: TensorDesc): boolean {
  const expected = contiguousStrides(desc.shape);
  return desc.shape.every((n, axis) => n === 1 || desc.strides[axis] === expected[axis]);
}

/** How a copy moves `dtype`'s bits unchanged: integers of its width. */
function rawStorage(dtype: DType): ScalarDType {
  switch (BYTES[dtype]) {
    case 4:
      return 'u32';
    case 2:
      return 'f16';
    default:
      return 'u8';
  }
}

/** What `fill` writes for an integer dtype: the value, or a truth as 1 or 0. */
function truthOrValue(dtype: DType, value: number): number {
  return dtype === 'bool' ? (value !== 0 ? 1 : 0) : roundToDType(dtype, value);
}

function firstTensor(inputs: readonly Operand[]): TensorDesc {
  const desc = inputs.find((operand): operand is TensorDesc => typeof operand !== 'number');
  if (!desc) throw new TypeError('a cast takes a tensor');
  return desc;
}

/** Whether `dtype` loses its truth when converted to `compute`. */
function needsTruth(dtype: DType, compute: Compute): boolean {
  if (isFloat(dtype)) return compute !== 'f32';
  return dtype === 'i32' && compute === 'u32';
}

function kernelName(op: string): string {
  return op.replace(/[^A-Za-z0-9_]/g, '_');
}

/** The lines along `axis` of `shape`, viewed as `[outer, extent, inner]`. */
function lines(shape: readonly number[], axis: number) {
  if (!Number.isSafeInteger(axis) || axis < 0 || axis >= shape.length) {
    throw new RangeError(`axis ${axis} is not an axis of rank ${shape.length}`);
  }
  return {
    outer: size(shape.slice(0, axis)),
    extent: shape[axis]!,
    inner: size(shape.slice(axis + 1)),
  };
}

function strategyFor(lines: number, extent: number): LineStrategy {
  return extent >= WORKGROUP_LINE && lines < WORKGROUP_LINE ? 'workgroup' : 'thread';
}

/**
 * The one stride that walks a batch of `shape` with `strides` in row-major
 * order, or `null` when no single stride does.
 */
function collapseBatch(shape: readonly number[], strides: readonly number[]): number | null {
  let stride: number | null = null;
  let span = 1;
  for (let axis = shape.length - 1; axis >= 0; axis--) {
    const n = shape[axis]!;
    if (n === 1) continue;
    const s = strides[axis]!;
    if (stride === null) stride = s;
    else if (s !== stride * span) return null;
    span *= n;
  }
  return stride ?? 0;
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
