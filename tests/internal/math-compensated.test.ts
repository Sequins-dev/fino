/**
 * Tests for internal:math/compensated — Neumaier compensated summation.
 */
import { describe, it } from 'fino:test/test';
import { CompensatedSum, compensatedDot, compensatedSum } from 'internal:math/compensated';

describe('internal:math/compensated', () => {
  it('avoids catastrophic cancellation where naive addition returns 0', (t) => {
    const terms = [1, 1e100, 1, -1e100];
    // Naive sum loses both 1s when added to 1e100.
    t.equal(
      terms.reduce((a, b) => a + b, 0),
      0,
    );

    const acc = new CompensatedSum();
    for (const term of terms) acc.add(term);
    t.equal(acc.value, 2);
    t.equal(compensatedSum(terms), 2);

    acc.reset();
    t.equal(acc.value, 0);
    acc.add(0.1);
    acc.add(0.2);
    t.ok(Math.abs(acc.value - 0.3) < 1e-16);
  });

  it('preserves non-finite results instead of corrupting them with inf - inf compensation', (t) => {
    const posInf = new CompensatedSum();
    posInf.add(1);
    posInf.add(Infinity);
    posInf.add(2);
    t.equal(posInf.value, Infinity);

    const negInf = new CompensatedSum();
    negInf.add(-Infinity);
    negInf.add(10);
    t.equal(negInf.value, -Infinity);

    const infCancel = new CompensatedSum();
    infCancel.add(Infinity);
    infCancel.add(-Infinity);
    t.ok(Number.isNaN(infCancel.value));

    const nan = new CompensatedSum();
    nan.add(1);
    nan.add(NaN);
    nan.add(2);
    t.ok(Number.isNaN(nan.value));

    t.equal(compensatedSum([1, Infinity, -5]), Infinity);
    t.equal(compensatedSum([-Infinity, 10]), -Infinity);
    t.ok(Number.isNaN(compensatedSum([1, NaN])));
    t.equal(compensatedSum([]), 0);
  });

  it('computes compensated dot products with slice offsets and non-finite guards', (t) => {
    const a = [99, 1, 1e50, 1, -1e50, 99];
    const b = [88, 1, 1e50, 1, 1e50, 88];
    t.equal(compensatedDot(a, 1, b, 1, 4), 2);
    t.equal(compensatedDot(a, 0, b, 0, 0), 0);
    t.equal(compensatedDot([Infinity, 1], 0, [1, 1], 0, 2), Infinity);
    t.ok(Number.isNaN(compensatedDot([NaN, 1], 0, [1, 1], 0, 2)));
  });
});
