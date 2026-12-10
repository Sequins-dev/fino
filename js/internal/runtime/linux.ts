/**
 * internal:runtime/linux — Linux event-loop backend factory.
 *
 * Selects `IoUringBackend` by default and falls back to `PollBackend` when
 * `io_uring_setup(2)` is rejected by the kernel or a sandbox seccomp profile
 * (recognized by an error message containing `io_uring_setup failed`). Any
 * other setup failure propagates so genuine faults are not masked.
 *
 * @internal
 */
import { create as createIoUring, suppressSignalDefault } from './io_uring.ts';
import { create as createPoll } from './poll.ts';
import {
  EVFILT_COMPLETION,
  EVFILT_READ,
  EVFILT_SIGNAL,
  EVFILT_TIMER,
  EVFILT_WRITE,
  type LoopBackend,
} from './loop-contract.ts';

/** Optional backend constructors for testing Linux fallback selection. @internal */
export interface LinuxBackendFactoryOptions {
  createIoUring?: () => LoopBackend;
  createPoll?: () => LoopBackend;
}

/**
 * Create the best available Linux `LoopBackend`: `IoUringBackend` when the
 * kernel permits `io_uring_setup(2)`, or `PollBackend` when setup is denied.
 *
 * @internal
 */
export function create(options?: LinuxBackendFactoryOptions): LoopBackend {
  const tryIoUring = options?.createIoUring ?? createIoUring;
  const fallbackPoll = options?.createPoll ?? createPoll;
  try {
    return tryIoUring();
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (!message.includes('io_uring_setup failed')) throw error;
    return fallbackPoll();
  }
}

export {
  EVFILT_COMPLETION,
  EVFILT_READ,
  EVFILT_SIGNAL,
  EVFILT_TIMER,
  EVFILT_WRITE,
  suppressSignalDefault,
};
