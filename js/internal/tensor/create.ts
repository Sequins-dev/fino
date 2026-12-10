/**
 * internal:tensor/create — devices and tensor creation.
 *
 * Creation is synchronous: a created tensor is a leaf of the graph, composed
 * like any other operation, and nothing reaches the device until it is
 * realized. Device names therefore resolve synchronously too, through the
 * Realm's {@link defaultRegistry}, which this module gives the reference CPU
 * provider so that `'auto'` always finds a device.
 *
 * Dtypes default as in PyTorch, with this engine's default dtypes: values
 * that are all booleans make `bool`, all integers make `i32`, and anything
 * else makes `f32`; `zeros` and `ones` default to `f32`.
 *
 * @internal
 */
import { encode, type HostValue } from 'internal:tensor/codec';
import {
  checkDType,
  checkScalar,
  isFloat,
  type DType,
  type HostArray,
} from 'internal:tensor/dtype';
import { checkShape, formatShape } from 'internal:tensor/shape';
import type { Device, DeviceBackend } from 'internal:tensor/backend';
import { fromBytes as uploadBytes } from 'internal:tensor/array';
import { defineOp } from 'internal:tensor/graph';
import { blasProvider } from 'internal:tensor/blas';
import { cpuSimdProvider } from 'internal:tensor/cpu-simd';
import { referenceProvider } from 'internal:tensor/reference';
import { defaultRegistry, type DeviceSpec } from 'internal:tensor/registry';
import {
  Tensor,
  fromBytes as composeBytes,
  fromValues,
  full as composeFull,
  leaf,
} from 'internal:tensor/tensor';

if (!defaultRegistry.types().includes('cpu')) defaultRegistry.register(referenceProvider());
// Opt-in: it ranks below the CPU, so registering it changes nothing for 'auto'.
if (!defaultRegistry.types().includes('blas')) defaultRegistry.register(blasProvider());
if (!defaultRegistry.types().includes('cpu-simd')) defaultRegistry.register(cpuSimdProvider());

/** Where and as what a created tensor is made. */
export interface CreateOptions {
  /** The element dtype. Each creation function documents its default. */
  dtype?: DType | undefined;
  /**
   * The device: `'auto'` (the default), a device type such as `'cpu'`, a
   * `'type:index'` name, or a {@link Device}.
   */
  device?: DeviceSpec | undefined;
  /**
   * Whether the tensor requires gradients, as {@link Tensor.setRequiresGrad}
   * sets it; only a float tensor can. Off by default.
   */
  requiresGrad?: boolean | undefined;
}

/** Nested arrays of numbers, booleans, or bigints, one level per axis. */
export type NestedValues = HostValue | readonly NestedValues[];

/** The backend serving `spec`, resolved without waiting. */
export function backendFor(spec: DeviceSpec = 'auto'): DeviceBackend {
  return defaultRegistry.backend(defaultRegistry.resolveSync(spec));
}

/**
 * The device `spec` names, probing providers as needed. `'auto'` takes the
 * highest-priority provider's first device unless `FINO_TENSOR_DEVICE` pins
 * one, and cannot fail, since the CPU provider always has a device.
 */
export function device(spec: DeviceSpec = 'auto'): Promise<Device> {
  return defaultRegistry.resolve(spec);
}

/** Every available device, in the order `'auto'` prefers them. */
export function devices(): Promise<Device[]> {
  return defaultRegistry.list();
}

/**
 * A tensor holding `values`: a number, boolean, or bigint for a rank-0
 * tensor, nested arrays for higher ranks, or a typed array for rank 1.
 * Nested arrays must be rectangular. The dtype defaults to the typed array's
 * own, or for other values to `bool`, `i64` (for bigints), `i32` or `f32` by
 * what they hold. Each value must fit the dtype exactly, so an integer dtype
 * refuses a fraction rather than truncating it.
 */
export function tensor(values: NestedValues | HostArray, options: CreateOptions = {}): Tensor {
  const backend = backendFor(options.device);
  if (ArrayBuffer.isView(values)) {
    const dtype = checkedDType(options.dtype) ?? typedArrayDType(values);
    return made(fromValues(backend, values, [values.length], dtype), options);
  }
  const shape = nestedShape(values);
  const flat: HostValue[] = [];
  flatten(values, shape, 0, flat);
  const dtype = checkedDType(options.dtype) ?? inferDType(flat);
  return made(fromValues(backend, flat, shape, dtype), options);
}

/**
 * A tensor holding `bytes` in `dtype`'s little-endian storage form,
 * row-major, as {@link Tensor.bytes} returns them. The bytes are copied.
 */
export function fromBytes(
  bytes: Uint8Array,
  shape: readonly number[],
  dtype: DType,
  options: Omit<CreateOptions, 'dtype'> = {},
): Tensor {
  return made(composeBytes(backendFor(options.device), bytes, shape, checkDType(dtype)), options);
}

/** A tensor of `shape` with every element `value`; the dtype defaults by `value`. */
export function full(
  shape: readonly number[],
  value: number | boolean,
  options: CreateOptions = {},
): Tensor {
  const number = fillValue(value);
  const dtype = checkedDType(options.dtype) ?? inferDType([value]);
  return made(composeFull(backendFor(options.device), shape, number, dtype), options);
}

/** A tensor of `shape` filled with 0, `f32` unless `options.dtype` says otherwise. */
export function zeros(shape: readonly number[], options: CreateOptions = {}): Tensor {
  return full(shape, 0, { dtype: 'f32', ...defined(options) });
}

/** A tensor of `shape` filled with 1, `f32` unless `options.dtype` says otherwise. */
export function ones(shape: readonly number[], options: CreateOptions = {}): Tensor {
  return full(shape, 1, { dtype: 'f32', ...defined(options) });
}

/** A tensor shaped like `like`, with its dtype and device unless overridden, filled with `value`. */
export function fullLike(
  like: Tensor,
  value: number | boolean,
  options: CreateOptions = {},
): Tensor {
  Tensor.check(like);
  return full(like.shape, value, { dtype: like.dtype, device: like.device, ...defined(options) });
}

/** {@link fullLike} with 0. */
export function zerosLike(like: Tensor, options: CreateOptions = {}): Tensor {
  return fullLike(like, 0, options);
}

/** {@link fullLike} with 1. */
export function onesLike(like: Tensor, options: CreateOptions = {}): Tensor {
  return fullLike(like, 1, options);
}

/**
 * The values `start, start + step, …` that are below `end` (above it, for a
 * negative step), as in PyTorch: `arange(end)` counts from 0 by 1, and
 * `arange(start, end, step)` is fully explicit. There are
 * `ceil((end - start) / step)` elements, the i-th computed as
 * `start + i * step` in `f64` and then rounded once to the dtype. The dtype
 * defaults to `i32` when all three numbers are integers and `f32` otherwise.
 * A zero step, a step pointing away from `end`, or a value the dtype cannot
 * hold throws.
 */
export function arange(end: number, options?: CreateOptions): Tensor;
export function arange(start: number, end: number, step?: number, options?: CreateOptions): Tensor;
export function arange(...args: (number | CreateOptions | undefined)[]): Tensor {
  const last = args.at(-1);
  const options: CreateOptions = typeof last === 'object' ? last : {};
  const numbers = typeof last === 'object' ? args.slice(0, -1) : args;
  if (numbers.length < 1 || numbers.length > 3) {
    throw new TypeError('arange takes (end) or (start, end, step), then options');
  }
  const [start, end, step] = (
    numbers.length === 1 ? [0, numbers[0], 1] : [numbers[0], numbers[1], numbers[2] ?? 1]
  ) as [number, number, number];
  for (const [name, value] of [
    ['start', start],
    ['end', end],
    ['step', step],
  ] as const) {
    if (typeof value !== 'number' || !Number.isFinite(value)) {
      throw new RangeError(`arange ${name} must be a finite number, not ${String(value)}`);
    }
  }
  if (step === 0) throw new RangeError('arange step must not be 0');
  if ((end - start) * step < 0) {
    throw new RangeError(`arange from ${start} cannot reach ${end} by a step of ${step}`);
  }
  const count = Math.ceil((end - start) / step);
  const integral = Number.isInteger(start) && Number.isInteger(end) && Number.isInteger(step);
  const dtype = checkedDType(options.dtype) ?? (integral ? 'i32' : 'f32');
  const backend = backendFor(options.device);
  const shape = checkShape([count]);
  if (count > 0) {
    checkElement('arange', dtype, start);
    checkElement('arange', dtype, start + (count - 1) * step);
  }
  return made(leaf('arange', backend, shape, dtype, { start, step }), options);
}

/**
 * `steps` values evenly spaced from `start` to `end`, both included, as in
 * PyTorch. Each value is computed in `f64`, from whichever end is nearer so
 * the two ends are exact, then converted to the dtype as a cast would be:
 * an integral dtype truncates toward zero. An end the dtype cannot hold
 * throws. The dtype defaults to `f32`.
 */
export function linspace(
  start: number,
  end: number,
  steps: number,
  options: CreateOptions = {},
): Tensor {
  for (const [name, value] of [
    ['start', start],
    ['end', end],
  ] as const) {
    if (typeof value !== 'number' || !Number.isFinite(value)) {
      throw new RangeError(`linspace ${name} must be a finite number, not ${String(value)}`);
    }
  }
  if (!Number.isSafeInteger(steps) || steps < 0) {
    throw new RangeError(`linspace steps must be a non-negative integer, not ${String(steps)}`);
  }
  const dtype = checkedDType(options.dtype) ?? 'f32';
  const backend = backendFor(options.device);
  const shape = checkShape([steps]);
  if (steps > 0) {
    checkElement('linspace', dtype, truncated(start, dtype));
    checkElement('linspace', dtype, truncated(end, dtype));
  }
  return made(leaf('linspace', backend, shape, dtype, { start, end }), options);
}

defineOp('arange', {
  infer: () => {
    throw new TypeError('arange is a creation operation; use arange()');
  },
  run(node) {
    const start = node.attrs.start as number;
    const step = node.attrs.step as number;
    const values = Array.from({ length: node.shape[0]! }, (_, i) => start + i * step);
    return uploadBytes(node.backend, encode(node.dtype, values), node.shape, node.dtype);
  },
});

defineOp('linspace', {
  infer: () => {
    throw new TypeError('linspace is a creation operation; use linspace()');
  },
  run(node) {
    const start = node.attrs.start as number;
    const end = node.attrs.end as number;
    const count = node.shape[0]!;
    const step = count > 1 ? (end - start) / (count - 1) : 0;
    const half = Math.floor(count / 2);
    const values = Array.from({ length: count }, (_, i) =>
      truncated(
        count === 1 ? start : i < half ? start + i * step : end - (count - 1 - i) * step,
        node.dtype,
      ),
    );
    return uploadBytes(node.backend, encode(node.dtype, values), node.shape, node.dtype);
  },
});

/** `value` truncated toward zero for an integral dtype, as a cast truncates; floats round on store. */
function truncated(value: number, dtype: DType): number {
  return isFloat(dtype) ? value : Math.trunc(value);
}

function checkElement(op: string, dtype: DType, value: number): void {
  try {
    checkScalar(dtype, value);
  } catch (cause) {
    throw new RangeError(`${op}: ${(cause as Error).message}`, { cause });
  }
}

function checkedDType(dtype: DType | undefined): DType | undefined {
  return dtype === undefined ? undefined : checkDType(dtype);
}

/** `options` without its `undefined` entries, so spreading it keeps defaults. */
function defined(options: CreateOptions): CreateOptions {
  const out: CreateOptions = {};
  if (options.dtype !== undefined) out.dtype = options.dtype;
  if (options.device !== undefined) out.device = options.device;
  if (options.requiresGrad !== undefined) out.requiresGrad = options.requiresGrad;
  return out;
}

/** `tensor`, made to require gradients if `options` asks. */
function made(tensor: Tensor, options: CreateOptions): Tensor {
  return options.requiresGrad ? tensor.setRequiresGrad() : tensor;
}

function fillValue(value: number | boolean): number {
  if (typeof value === 'boolean') return value ? 1 : 0;
  if (typeof value !== 'number') {
    throw new TypeError(`a fill value must be a number or boolean, not ${typeof value}`);
  }
  return value;
}

/**
 * The default dtype of host values: `bool`, `i64`, `i32` or `f32` by what
 * they hold, and `f32` when there are none.
 */
function inferDType(values: readonly HostValue[]): DType {
  if (values.length === 0) return 'f32';
  if (values.every((value) => typeof value === 'boolean')) return 'bool';
  if (values.some((value) => typeof value === 'bigint')) return 'i64';
  const integral = values.every((value) => typeof value !== 'number' || Number.isInteger(value));
  return integral ? 'i32' : 'f32';
}

const TYPED_ARRAY_DTYPES = new Map<unknown, DType>([
  [Float64Array, 'f64'],
  [Float32Array, 'f32'],
  [BigInt64Array, 'i64'],
  [Int32Array, 'i32'],
  [Uint8Array, 'u8'],
]);

function typedArrayDType(values: ArrayBufferView): DType {
  const dtype = TYPED_ARRAY_DTYPES.get(values.constructor);
  if (dtype) return dtype;
  throw new TypeError(
    `a ${values.constructor.name} has no default dtype; pass options.dtype, or use fromBytes for raw half-precision bits`,
  );
}

/** The shape of nested arrays, read along their first elements. */
function nestedShape(values: NestedValues): number[] {
  const shape: number[] = [];
  let level: NestedValues = values;
  while (Array.isArray(level)) {
    shape.push(level.length);
    if (level.length === 0) break;
    level = level[0] as NestedValues;
  }
  return checkShape(shape);
}

function flatten(
  values: NestedValues,
  shape: readonly number[],
  depth: number,
  out: HostValue[],
): void {
  if (depth === shape.length) {
    if (Array.isArray(values)) {
      throw new RangeError(`nested values are deeper than shape ${formatShape(shape)}`);
    }
    out.push(values as HostValue);
    return;
  }
  if (!Array.isArray(values) || values.length !== shape[depth]) {
    throw new RangeError(
      `nested values are not rectangular: axis ${depth} should hold ${shape[depth]} entries, as the first row does`,
    );
  }
  for (const value of values) flatten(value as NestedValues, shape, depth + 1, out);
}
