/**
 * fino:tensor/conformance — check a tensor device against the reference
 * oracle, and gradients against finite differences. **Experimental.**
 *
 * A backend implemented with `fino:tensor/backend`, in this repository or
 * outside it, conforms by computing what the reference CPU device computes.
 * {@link runConformance} runs every case of the suite on the device under
 * test and on the reference device, from the same reproducible inputs, and
 * compares every element: floats within the dtype's tolerance (see
 * {@link toleranceFor}, scaled for the terms a reduction sums), integers and
 * `bool` exactly, and NaN and infinities only with themselves. A case may
 * instead require that realizing fails, as an index out of range must on
 * every backend.
 *
 * ## Design
 *
 * Each case is an ordinary program written against `fino:tensor`, so the
 * suite constrains what a backend computes, not how it is built. A case
 * whose dtypes the device does not hold is **skipped**, not failed: a
 * backend declares the dtypes it supports. The report lists the registered
 * operations no case that ran exercised, so a partial run says what it did
 * not check rather than implying a pass. Run against the reference device
 * itself, the suite proves only that every case executes, and the report
 * marks the run as the oracle's.
 *
 * {@link gradCheck} is the gradient oracle, independent of any device: it
 * compares `backward()` with `f64` central differences on the reference
 * CPU. Use it to check a differentiable function composed from tensor
 * operations; it says nothing about a device.
 *
 * ## Experimental
 *
 * This module shares `fino:tensor/backend`'s stability gate: those
 * surfaces stop being experimental when two in-tree backends and one
 * out-of-tree backend pass this suite. Cases are added as operations are,
 * so a backend that passes today may have new cases to pass tomorrow.
 *
 * It does not measure performance.
 *
 * ## Example
 *
 * ```ts no_run
 * import { registerProvider } from 'fino:tensor/backend';
 * import { formatReport, runConformance } from 'fino:tensor/conformance';
 *
 * registerProvider(myProvider); // type 'mine'
 * const report = await runConformance('mine');
 * console.log(formatReport(report));
 * if (report.failed > 0) throw new Error('the device does not conform');
 * ```
 */
export { conformanceCases, formatReport, runConformance } from 'internal:tensor/conformance';
export type {
  CaseResult,
  ConformanceCase,
  ConformanceOptions,
  ConformanceReport,
  InputSpec,
  InputValues,
  Program,
} from 'internal:tensor/conformance';
export { gradCheck } from 'internal:tensor/gradcheck';
export type { GradCheckOptions, GradCheckResult } from 'internal:tensor/gradcheck';
export { toleranceFor, withinTolerance } from 'internal:tensor/dtype';
export type { Tolerance } from 'internal:tensor/dtype';
