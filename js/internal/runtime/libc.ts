/**
 * internal:runtime/libc — raw stdio, the process ID, and processor count for
 * builtins.
 *
 * Re-exports `internal:runtime/host-libc`, where the bindings and their
 * documentation live. Builtins import this name so a boundary can replace it
 * in an untrusted Realm (with `internal:runtime/untrusted-libc`) without
 * touching the host implementation.
 *
 * ```ts no_run
 * import { writeLine } from 'internal:runtime/libc';
 *
 * writeLine(2, 'diagnostic message');
 * ```
 *
 * @internal
 */
export {
  close,
  freeNative,
  getpid,
  onlineProcessors,
  printfRaw,
  writeBytes,
  writeLine,
} from 'internal:runtime/host-libc';
