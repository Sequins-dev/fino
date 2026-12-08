/**
 * internal:tensor/optim/schedule — learning-rate schedules as plain functions of the step.
 *
 * A {@link Schedule} maps a zero-based step index to a learning rate. It
 * holds no optimizer and no state, so one schedule can drive several
 * optimizers, a rate can be logged before it is applied, and schedules
 * compose: {@link warmup} wraps any other schedule.
 *
 * @internal
 */

/** A learning rate as a function of the zero-based step index, such as `optimizer.steps`. */
export type Schedule = (step: number) => number;

/**
 * Ramp linearly up to `after` over the first `steps` steps, then follow it:
 * step `i < steps` gives `after(0) * (i + 1) / steps`, and step `i >= steps`
 * gives `after(i - steps)`, so the schedule it wraps starts where warmup
 * ends. `after` may be a number for a constant rate.
 */
export function warmup(steps: number, after: Schedule | number): Schedule {
  checkCount('warmup steps', steps, 0);
  const next = typeof after === 'number' ? constant(after) : checkSchedule(after);
  return (step) => {
    checkStep(step);
    if (step < steps) return (next(0) * (step + 1)) / steps;
    return next(step - steps);
  };
}

/** Options for {@link cosineDecay}. */
export interface CosineDecayOptions {
  /** The rate at step 0. */
  from: number;
  /** The rate from step `steps` on. Default 0. */
  to?: number | undefined;
  /** How many steps the decay takes, at least 1. */
  steps: number;
}

/**
 * Decay from `from` to `to` along half a cosine over `steps` steps, then
 * hold `to`: step `i` gives `to + (from - to) * (1 + cos(pi * min(i / steps, 1))) / 2`.
 */
export function cosineDecay(options: CosineDecayOptions): Schedule {
  const from = checkRate('from', options.from);
  const to = checkRate('to', options.to ?? 0);
  const steps = checkCount('steps', options.steps, 1);
  return (step) => {
    checkStep(step);
    const progress = Math.min(step / steps, 1);
    return to + 0.5 * (from - to) * (1 + Math.cos(Math.PI * progress));
  };
}

/** Options for {@link stepDecay}. */
export interface StepDecayOptions {
  /** The rate at step 0. */
  from: number;
  /** How many steps pass between decays, at least 1. */
  every: number;
  /** The factor each decay multiplies the rate by. Default `0.1`. */
  gamma?: number | undefined;
}

/** Multiply the rate by `gamma` every `every` steps: step `i` gives `from * gamma ** floor(i / every)`. */
export function stepDecay(options: StepDecayOptions): Schedule {
  const from = checkRate('from', options.from);
  const every = checkCount('every', options.every, 1);
  const gamma = checkRate('gamma', options.gamma ?? 0.1);
  return (step) => {
    checkStep(step);
    return from * gamma ** Math.floor(step / every);
  };
}

function constant(rate: number): Schedule {
  checkRate('rate', rate);
  return (step) => {
    checkStep(step);
    return rate;
  };
}

function checkSchedule(schedule: Schedule): Schedule {
  if (typeof schedule !== 'function') {
    throw new TypeError(`a schedule is a function of the step, not ${typeof schedule}`);
  }
  return schedule;
}

function checkRate(name: string, value: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    throw new RangeError(`${name} must be a finite number of at least 0, not ${String(value)}`);
  }
  return value;
}

function checkCount(name: string, value: number, min: number): number {
  if (!Number.isSafeInteger(value) || value < min) {
    throw new RangeError(`${name} must be a whole number of at least ${min}, not ${String(value)}`);
  }
  return value;
}

function checkStep(step: number): void {
  if (!Number.isSafeInteger(step) || step < 0) {
    throw new RangeError(`a step index is a whole number of at least 0, not ${String(step)}`);
  }
}
