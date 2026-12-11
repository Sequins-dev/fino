/**
 * internal:runtime/linux — Linux event-loop backend factory.
 *
 * Selects `EpollBackend` by default and falls back to `PollBackend` when
 * `epoll_create1(2)` fails (recognized by an error message containing
 * `epoll_create1 failed`). Set `FINO_LOOP_BACKEND` to `'epoll'`, `'io_uring'`,
 * or `'poll'` to override backend selection; `'io_uring'` still falls back to
 * `PollBackend` when `io_uring_setup(2)` is rejected by the kernel or a
 * sandbox seccomp profile. Unexpected setup failures propagate so genuine
 * faults are not masked.
 *
 * @internal
 */
import { env } from 'internal:process';
import { create as createEpoll, suppressSignalDefault } from './epoll.ts';
import { create as createIoUring } from './io_uring.ts';
import { create as createPoll } from './poll.ts';
import {
  EVFILT_COMPLETION,
  EVFILT_READ,
  EVFILT_SIGNAL,
  EVFILT_TIMER,
  EVFILT_WRITE,
  type LoopBackend,
} from './loop-contract.ts';

/** Optional backend constructors and env override for testing Linux selection. @internal */
export interface LinuxBackendFactoryOptions {
  createEpoll?: () => LoopBackend;
  createIoUring?: () => LoopBackend;
  createPoll?: () => LoopBackend;
  backendEnv?: string;
}

/**
 * Create the selected Linux `LoopBackend`:
 *
 * - Default (or `FINO_LOOP_BACKEND=epoll`): `EpollBackend`, falling back to
 *   `PollBackend` if `epoll_create1(2)` fails.
 * - `FINO_LOOP_BACKEND=io_uring`: `IoUringBackend`, falling back to
 *   `PollBackend` if `io_uring_setup(2)` is rejected.
 * - `FINO_LOOP_BACKEND=poll`: `PollBackend` directly.
 *
 * @internal
 */
export function create(options?: LinuxBackendFactoryOptions): LoopBackend {
  const tryEpoll = options?.createEpoll ?? createEpoll;
  const tryIoUring = options?.createIoUring ?? createIoUring;
  const fallbackPoll = options?.createPoll ?? createPoll;
  const rawEnv = options?.backendEnv !== undefined ? options.backendEnv : env.FINO_LOOP_BACKEND;
  const choice = rawEnv?.trim().toLowerCase() || 'epoll';

  if (choice === 'poll') {
    return fallbackPoll();
  }

  if (choice === 'io_uring') {
    try {
      return tryIoUring();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (!message.includes('io_uring_setup failed')) throw error;
      return fallbackPoll();
    }
  }

  if (choice === 'epoll') {
    try {
      return tryEpoll();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (!message.includes('epoll_create1 failed')) throw error;
      return fallbackPoll();
    }
  }

  throw new Error(
    `Unknown FINO_LOOP_BACKEND: "${rawEnv}" (expected "epoll", "io_uring", or "poll")`,
  );
}

export {
  EVFILT_COMPLETION,
  EVFILT_READ,
  EVFILT_SIGNAL,
  EVFILT_TIMER,
  EVFILT_WRITE,
  suppressSignalDefault,
};
