/**
 * internal:math/compensated — Neumaier compensated floating-point summation.
 *
 * Naive floating-point addition loses low-order bits whenever a running total
 * dwarfs incoming terms or when large opposing values cancel. Neumaier's
 * improved Kahan-Babuška algorithm tracks the rounding error separately in a
 * compensation term, keeping accumulated error near a single rounding even when
 * magnitudes vary wildly.
 *
 * Once the running sum becomes infinite or `NaN`, the compensation term can
 * hold a meaningless `Infinity - Infinity` (`NaN`), so `value` guards on
 * `Number.isFinite` and returns the sum directly.
 *
 * @internal
 */

/**
 * Running `f64` sum with Neumaier compensation.
 */
export class CompensatedSum {
  #sum = 0;
  #compensation = 0;

  /** Add `value` to the running total. */
  add(value: number): void {
    const total = this.#sum + value;
    if (Math.abs(this.#sum) >= Math.abs(value)) {
      this.#compensation += this.#sum - total + value;
    } else {
      this.#compensation += value - total + this.#sum;
    }
    this.#sum = total;
  }

  /** The compensated sum, or the non-finite running sum directly if it overflowed or became `NaN`. */
  get value(): number {
    return Number.isFinite(this.#sum) ? this.#sum + this.#compensation : this.#sum;
  }

  /** Reset the accumulator to zero. */
  reset(): void {
    this.#sum = 0;
    this.#compensation = 0;
  }
}

/**
 * Return the Neumaier-compensated `f64` sum of `values`.
 */
export function compensatedSum(values: ArrayLike<number>): number {
  let sum = 0;
  let compensation = 0;
  for (let i = 0; i < values.length; i++) {
    const value = values[i]!;
    const total = sum + value;
    if (Math.abs(sum) >= Math.abs(value)) compensation += sum - total + value;
    else compensation += value - total + sum;
    sum = total;
  }
  return Number.isFinite(sum) ? sum + compensation : sum;
}

/**
 * Return the Neumaier-compensated `f64` dot product of
 * `a[aOffset .. aOffset + length)` and `b[bOffset .. bOffset + length)`.
 */
export function compensatedDot(
  a: ArrayLike<number>,
  aOffset: number,
  b: ArrayLike<number>,
  bOffset: number,
  length: number,
): number {
  let sum = 0;
  let compensation = 0;
  for (let i = 0; i < length; i++) {
    const value = a[aOffset + i]! * b[bOffset + i]!;
    const total = sum + value;
    if (Math.abs(sum) >= Math.abs(value)) compensation += sum - total + value;
    else compensation += value - total + sum;
    sum = total;
  }
  return Number.isFinite(sum) ? sum + compensation : sum;
}
