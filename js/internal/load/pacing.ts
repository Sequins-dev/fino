/**
 * internal:load/pacing — generic open-loop arrival pacing and closed-loop
 * worker scheduling.
 *
 * Provides two bounded load-scheduling primitives parameterized by a clock
 * (`now`) and sleep function (`sleep`) so both live runs and deterministic
 * fake-clock tests execute the same scheduler logic:
 *
 * - `runClosedLoopPhase`: runs `concurrency` fixed workers until a shared
 *   request count or monotonic deadline is met.
 * - `runArrivalPhase`: schedules bounded open-loop arrivals at intended
 *   monotonic timestamps through a fixed-capacity FIFO so queued operations
 *   retain their original arrival timestamp and excess arrivals are dropped.
 * - `createArrivalSleeper`: coalesces open-loop pacing waits onto a single
 *   periodic timer that cancels cleanly on abort or close.
 *
 * @internal
 */

/** Shared scheduling parameters for closed-loop and open-loop phases. */
export interface PhaseOptions {
  concurrency: number;
  requestLimit: number | null;
  deadline: number | null;
  signal: AbortSignal;
  operationSignal?: AbortSignal;
  now(): number;
}

/** Scheduling parameters for bounded open-loop arrival pacing. */
export interface ArrivalPhaseOptions extends PhaseOptions {
  maxQueued: number;
  rateAt(scheduledAt: number, sequence: number): number;
  sleep(delayMs: number, signal: AbortSignal): Promise<void>;
  offer(): void;
  drop(): void;
  finish?(): void;
}

/** Coalesced monotonic sleeper for open-loop arrival pacing. */
export interface ArrivalSleeper {
  sleep(delayMs: number, signal: AbortSignal): Promise<void>;
  close(): void;
}

/**
 * Run fixed workers until a shared request count or monotonic deadline is met.
 *
 * The synchronous claim before each await makes request-count distribution
 * deterministic in one JS realm.
 *
 * @internal
 */
export async function runClosedLoopPhase(
  options: PhaseOptions,
  operation: (
    signal: AbortSignal,
    scheduledAt: number,
    sequence: number,
    workerId: number,
  ) => Promise<void>,
): Promise<number> {
  let claimed = 0;
  const worker = async (workerId: number) => {
    while (!options.signal.aborted) {
      if (options.deadline !== null && options.now() >= options.deadline) return;
      if (options.requestLimit !== null && claimed >= options.requestLimit) return;
      const sequence = claimed++;
      await operation(options.operationSignal ?? options.signal, options.now(), sequence, workerId);
    }
  };
  const workers: Promise<void>[] = [];
  for (let workerId = 0; workerId < options.concurrency; workerId++) {
    workers.push(worker(workerId));
  }
  await Promise.all(workers);
  return claimed;
}

/**
 * Create a single-interval sleeper that multiplexes pacing waits and settles
 * promptly when aborted or closed.
 *
 * @internal
 */
export function createArrivalSleeper(): ArrivalSleeper {
  interface Waiter {
    deadline: number;
    signal: AbortSignal;
    resolve(): void;
    abort(): void;
  }
  const waiters = new Set<Waiter>();
  const settle = (waiter: Waiter) => {
    if (!waiters.delete(waiter)) return;
    waiter.signal.removeEventListener('abort', waiter.abort);
    waiter.resolve();
  };
  const interval = setInterval(() => {
    const now = performance.now();
    for (const waiter of waiters) {
      if (waiter.signal.aborted || now >= waiter.deadline) settle(waiter);
    }
  }, 1);
  return {
    sleep(delayMs, signal) {
      if (delayMs <= 0 || signal.aborted) return Promise.resolve();
      return new Promise((resolve) => {
        const waiter: Waiter = {
          deadline: performance.now() + delayMs,
          signal,
          resolve,
          abort() {
            settle(waiter);
          },
        };
        waiters.add(waiter);
        signal.addEventListener('abort', waiter.abort, { once: true });
      });
    },
    close() {
      clearInterval(interval);
      for (const waiter of [...waiters]) settle(waiter);
    },
  };
}

/**
 * Schedule bounded open-loop arrivals at intended monotonic timestamps.
 *
 * Workers consume a bounded FIFO. `operation` receives the original arrival
 * time even after queueing so callers include scheduler delay in latency.
 *
 * @internal
 */
export async function runArrivalPhase(
  options: ArrivalPhaseOptions,
  operation: (
    signal: AbortSignal,
    scheduledAt: number,
    sequence: number,
    workerId: number,
  ) => Promise<void>,
): Promise<number> {
  interface Arrival {
    scheduledAt: number;
    sequence: number;
  }
  const queue: Array<Arrival | undefined> = new Array(options.maxQueued);
  let queueHead = 0;
  let queueLength = 0;
  const waiting: Array<(arrival: Arrival | null) => void> = [];
  let done = false;
  const take = (): Promise<Arrival | null> => {
    if (queueLength > 0) {
      const arrival = queue[queueHead]!;
      queue[queueHead] = undefined;
      queueHead = (queueHead + 1) % options.maxQueued;
      queueLength--;
      return Promise.resolve(arrival);
    }
    if (done) return Promise.resolve(null);
    return new Promise((resolve) => waiting.push(resolve));
  };
  const offer = (arrival: Arrival): boolean => {
    const resolve = waiting.shift();
    if (resolve !== undefined) {
      resolve(arrival);
      return true;
    }
    if (queueLength >= options.maxQueued) return false;
    queue[(queueHead + queueLength) % options.maxQueued] = arrival;
    queueLength++;
    return true;
  };
  const workers: Promise<void>[] = [];
  for (let workerId = 0; workerId < options.concurrency; workerId++) {
    workers.push(
      (async () => {
        for (;;) {
          const arrival = await take();
          if (arrival === null) return;
          await operation(
            options.operationSignal ?? options.signal,
            arrival.scheduledAt,
            arrival.sequence,
            workerId,
          );
        }
      })(),
    );
  }
  let offered = 0;
  let scheduledAt = options.now();
  try {
    while (!options.signal.aborted) {
      if (options.requestLimit !== null && offered >= options.requestLimit) break;
      if (options.deadline !== null && scheduledAt >= options.deadline) break;
      await options.sleep(Math.max(0, scheduledAt - options.now()), options.signal);
      if (options.signal.aborted) break;
      if (options.deadline !== null && options.now() >= options.deadline) break;
      const sequence = offered++;
      options.offer();
      if (!offer({ scheduledAt, sequence })) options.drop();
      scheduledAt += 1000 / options.rateAt(scheduledAt, sequence);
    }
    if (
      options.requestLimit === null &&
      options.deadline !== null &&
      !options.signal.aborted &&
      options.now() < options.deadline
    ) {
      await options.sleep(options.deadline - options.now(), options.signal);
    }
    options.finish?.();
  } finally {
    if (options.signal.aborted) {
      while (queueLength > 0) {
        queue[queueHead] = undefined;
        queueHead = (queueHead + 1) % options.maxQueued;
        queueLength--;
        options.drop();
      }
    }
    done = true;
    for (const resolve of waiting.splice(0)) resolve(null);
    await Promise.all(workers);
  }
  return offered;
}
