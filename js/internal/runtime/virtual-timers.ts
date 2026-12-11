/**
 * internal:runtime/virtual-timers — deterministic timer scheduling.
 *
 * The queue owns virtual wall time and pending timer promises. Its caller
 * decides when execution is quiescent and calls `advance()`; this mechanism
 * does not encode simulation, Realm, or event-loop policy.
 *
 * @internal
 */
import { MinHeap, type MinHeapIndexHooks } from 'internal:collections/min-heap';

/** A timer promise that can be removed before it fires. @internal */
export interface CancelableVirtualTimer extends Promise<void> {
  /** Remove the timer without settling its promise. */
  cancel(): void;
  /** Exclude the timer from Realm liveness. */
  unref(): this;
  /** Include the timer in Realm liveness. */
  ref(): this;
  /** Report whether this pending timer contributes to Realm liveness. */
  hasRef(): boolean;
}

interface PendingTimer {
  deadline: number;
  sequence: number;
  resolve: () => void;
  heapIndex: number;
}

const VIRTUAL_TIMER_HOOKS: MinHeapIndexHooks<PendingTimer> = {
  getIndex: (timer) => timer.heapIndex,
  setIndex: (timer, index) => {
    timer.heapIndex = index;
  },
};

function compareVirtualTimers(a: PendingTimer, b: PendingTimer): number {
  return a.deadline - b.deadline || a.sequence - b.sequence;
}

/** A deterministic clock and pending-timer queue. @internal */
export class VirtualTimerQueue {
  #now: number;
  #heap = new MinHeap<PendingTimer>(compareVirtualTimers, VIRTUAL_TIMER_HOOKS);
  #nextSequence = 0;

  /** Start at the supplied wall-clock millisecond value. */
  constructor(startMillis: number) {
    this.#now = startMillis;
  }

  /** Return current virtual wall time in milliseconds. */
  now(): number {
    return this.#now;
  }

  /** Return the number of timers waiting to fire. */
  size(): number {
    return this.#heap.size;
  }

  /** Return the number of timers that contribute to Realm liveness. */
  referencedSize(): number {
    return this.#heap.referencedCount;
  }

  /** Return the earliest deadline, or `null` when the queue is empty. */
  earliest(): number | null {
    return this.#heap.peek()?.deadline ?? null;
  }

  /**
   * Schedule a promise `delayMillis` after the current virtual time.
   *
   * Negative and non-finite delays clamp to zero. Cancelling removes the timer
   * and deliberately leaves its promise unsettled, matching runtime timers.
   */
  schedule(delayMillis: number): CancelableVirtualTimer {
    const delay = Number.isFinite(delayMillis) && delayMillis > 0 ? delayMillis : 0;
    let timer!: PendingTimer;
    const promise = new Promise<void>((resolve) => {
      timer = {
        deadline: this.#now + delay,
        sequence: this.#nextSequence++,
        resolve,
        heapIndex: -1,
      };
      this.#heap.push(timer, true);
    }) as CancelableVirtualTimer;
    promise.cancel = () => {
      this.#heap.delete(timer);
    };
    promise.unref = () => {
      this.#heap.setReferenced(timer, false);
      return promise;
    };
    promise.ref = () => {
      this.#heap.setReferenced(timer, true);
      return promise;
    };
    promise.hasRef = () => this.#heap.isReferenced(timer);
    return promise;
  }

  /**
   * Advance to the earliest deadline and settle every timer due there.
   *
   * Equal-deadline timers settle in insertion order. The return value is the
   * number fired, allowing an event loop to count the advance as progress.
   */
  advance(): number {
    const head = this.#heap.peek();
    if (head === undefined) return 0;
    this.#now = Math.max(this.#now, head.deadline);

    const due: PendingTimer[] = [];
    while (this.#heap.size > 0 && this.#heap.peek()!.deadline <= this.#now) {
      due.push(this.#heap.pop()!);
    }
    for (let i = 0; i < due.length; i++) {
      due[i]!.resolve();
    }
    return due.length;
  }
}
