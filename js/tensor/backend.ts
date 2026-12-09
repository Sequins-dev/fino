/**
 * fino:tensor/backend — the device backend contract, for implementing and
 * registering tensor devices outside Fino. **Experimental.**
 *
 * `fino:tensor` is the stable surface for using tensors. This module is
 * what a new device needs to plug in beneath it: the {@link DeviceBackend}
 * interface a device implements, the {@link BackendProvider} that
 * discovers devices, and {@link registerProvider}, which makes them
 * resolvable as `device('type')` and, by priority, as `device('auto')`.
 *
 * ## Experimental
 *
 * The shape of this interface is not settled. It stops being experimental
 * only when two in-tree backends and one out-of-tree backend pass
 * `fino:tensor/conformance`. Until then:
 *
 * - adding an operation name to an enumeration, or widening the dtypes an
 *   operation accepts, is additive and may land in any release;
 * - a new capability arrives as a capability flag plus an optional method,
 *   because a new required method would fail an out-of-tree backend at call
 *   time rather than at type-check time;
 * - anything else, such as narrowing what an operation accepts, is breaking.
 *
 * ## Design
 *
 * A backend is deliberately thin. Promotion, broadcasting, autodiff, the
 * lazy graph, pooling, and fusion planning all live above it in
 * backend-neutral TypeScript. A backend supplies memory, ordering, and the
 * execution of a few primitive operations over {@link TensorDesc}s, which
 * are the only place strides appear. Every method that enqueues work takes
 * the {@link Stream} it is ordered on and returns without waiting; only
 * `read` and `sync` return promises. A backend that executes inline keeps
 * inert streams and events, so there is one dispatch path for every device.
 *
 * `caps.dtypes` lists what the device can hold; creating a tensor of any
 * other dtype throws {@link requireDType}'s error, naming the device and the
 * dtypes it supports. `supportsOp` is required: a general backend returns
 * `true`. Elementwise inputs are converted to the compute dtype, computed,
 * and rounded to the output's dtype on store, with `f16` and `bf16` as
 * storage formats ({@link roundToDType} and the bit conversions here define
 * the rounding). A backend may offer elementwise `fusion`; a fused program
 * must store exactly what its steps would one at a time.
 *
 * {@link ReferenceBackend} is the CPU oracle every backend is compared with.
 * It can be constructed under another device type, so a backend can start by
 * delegating to it and replace operations one at a time.
 *
 * Providers are per Realm: each Realm has its own registry, holding only the
 * built-in providers until something registers another. Public registration
 * never replaces a built-in type (`cpu`, `blas`) or a type whose devices
 * were resolved.
 *
 * ## Example
 *
 * ```ts no_run
 * import { ReferenceBackend, makeDevice, registerProvider } from 'fino:tensor/backend';
 * import type { DeviceBackend } from 'fino:tensor/backend';
 * import { tensor } from 'fino:tensor';
 * import { runConformance, formatReport } from 'fino:tensor/conformance';
 *
 * // A device that delegates everything to the reference implementation,
 * // ready to have its operations replaced one by one.
 * function delegating(): DeviceBackend {
 *   const inner = new ReferenceBackend();
 *   const device = makeDevice('mine', 0);
 *   return new Proxy(inner, {
 *     get: (target, key) => {
 *       if (key === 'device') return device;
 *       const value = Reflect.get(target, key);
 *       return typeof value === 'function' ? value.bind(target) : value;
 *     },
 *   });
 * }
 *
 * const backend = delegating();
 * registerProvider({
 *   type: 'mine',
 *   priority: -1, // below the CPU, so 'auto' is unaffected
 *   probe: async () => [backend],
 *   probeSync: () => [backend],
 * });
 * console.log(await tensor([1, 2, 3], { device: 'mine' }).sum().item()); // 6
 * console.log(formatReport(await runConformance('mine')));
 * ```
 */
export {
  formatDevice,
  makeDevice,
  parseDevice,
  requireDType,
  sameDevice,
} from 'internal:tensor/backend';
export type {
  BackendCaps,
  BackendProvider,
  Device,
  DeviceBackend,
  DeviceBuffer,
  DeviceEvent,
  ElementwiseFusion,
  ElementwiseOp,
  FusedArg,
  FusedProgram,
  FusedStep,
  IndexMode,
  IndexPer,
  NormKind,
  Operand,
  QuantKernels,
  ReduceOp,
  Stream,
  TensorDesc,
} from 'internal:tensor/backend';
export { probeFailures, registerProvider, registeredTypes } from 'internal:tensor/registry';
export type { ProbeFailure } from 'internal:tensor/registry';
export { ReferenceBackend } from 'internal:tensor/reference';
export {
  DTYPES,
  dtypeInfo,
  fromBf16Bits,
  fromF16Bits,
  isFloat,
  roundToDType,
  toBf16Bits,
  toF16Bits,
} from 'internal:tensor/dtype';
export type { DType, DTypeInfo, DTypeKind } from 'internal:tensor/dtype';
export {
  BINARY_OPS,
  COMPARE_OPS,
  LINE_OPS,
  LOGICAL_OPS,
  REDUCE_OPS,
  UNARY_OPS,
} from 'internal:tensor/ops';
export type { BinaryOp, CompareOp, LineOp, LogicalOp, UnaryOp } from 'internal:tensor/ops';
