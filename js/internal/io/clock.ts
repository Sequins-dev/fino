/**
 * internal:io/clock — the host's monotonic clock.
 *
 * `monotonicNanos` reads a clock that never jumps backwards and keeps counting
 * across system sleep: `mach_continuous_time` scaled by the timebase on macOS,
 * `clock_gettime(CLOCK_MONOTONIC)` elsewhere.
 *
 * `simulate()` does not replace this family. Deterministic Realms virtualize
 * time above it through `internal:runtime/clock`, and a fixed reading here
 * would stall loops bounded by elapsed time. A harness that needs a different
 * clock replaces the module through an ordinary import-map override.
 *
 * @internal
 */
import { dlopen } from 'fino:ffi';
import { os } from 'internal:process';
import { LIBC } from 'internal:io/platform';

function machClock(): () => number {
  const lib = dlopen(LIBC, {
    mach_continuous_time: {
      parameters: [],
      result: 'u64',
    },
    mach_timebase_info: {
      parameters: ['buffer'],
      result: 'i32',
    },
  });
  // mach_timebase_info_data_t: { uint32_t numer; uint32_t denom; }
  const timebase = new ArrayBuffer(8);
  lib.symbols.mach_timebase_info(timebase);
  const view = new DataView(timebase);
  const numer = view.getUint32(0, true);
  const denom = view.getUint32(4, true);
  return () => (Number(lib.symbols.mach_continuous_time()) * numer) / denom;
}

function posixClock(): () => number {
  const CLOCK_MONOTONIC = 1;
  const lib = dlopen(LIBC, {
    clock_gettime: {
      parameters: ['i32', 'buffer'],
      result: 'i32',
    },
  });
  // struct timespec { time_t tv_sec; long tv_nsec; }
  const timespec = new ArrayBuffer(16);
  const view = new DataView(timespec);
  return () => {
    lib.symbols.clock_gettime(CLOCK_MONOTONIC, timespec);
    const sec = Number(view.getBigInt64(0, true));
    const nsec = Number(view.getBigInt64(8, true));
    return sec * 1e9 + nsec;
  };
}

/** Current monotonic time in nanoseconds, as a Number. @internal */
export const monotonicNanos: () => number = os === 'darwin' ? machClock() : posixClock();
