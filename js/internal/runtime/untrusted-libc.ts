/**
 * internal:runtime/untrusted-libc — `internal:runtime/libc` for a Realm whose
 * code is not trusted to drive the host terminal.
 *
 * A boundary such as a RealmAgent child replaces `internal:runtime/libc` with
 * this module, so `console` and `fino:log` output still reaches the host's
 * stdout and stderr but carries no terminal control sequences (see
 * `internal:tty/sanitize`), and raw writes reach no other descriptor. The
 * process id reads as 1, matching the denied process family.
 *
 * Sanitization operates directly on bytes with captured primordials, so
 * prototype or global tampering inside the untrusted Realm cannot bypass it.
 *
 * ```ts no_run
 * import { writeLine } from 'internal:runtime/untrusted-libc';
 *
 * writeLine(1, '\x1b]0;title\x07hello'); // writes "hello\n"
 * ```
 *
 * @internal
 */
import { writeBytes as writeHostBytes } from 'internal:runtime/host-libc';
import {
  byteLengthOf,
  encodeUtf8Primordial,
  stripTerminalControlBytes,
} from 'internal:tty/sanitize';
import { StringCtor } from 'internal:primordials';

const ErrorCtor = Error;

/**
 * Write `bytes` to stdout (1) or stderr (2) without terminal control
 * sequences, reporting the input as fully written. Other descriptors throw.
 *
 * @internal
 */
export function writeBytes(fd: number, bytes: Uint8Array): number {
  if (fd !== 1 && fd !== 2) {
    throw new ErrorCtor(
      `internal:runtime/untrusted-libc — write to descriptor ${fd} is unavailable`,
    );
  }
  const inputLen = byteLengthOf(bytes);
  const sanitized = stripTerminalControlBytes(bytes);
  if (byteLengthOf(sanitized) > 0) {
    writeHostBytes(fd, sanitized);
  }
  return inputLen;
}

/**
 * Write `str` and a newline to stdout (1) or stderr (2) without terminal
 * control sequences.
 *
 * @internal
 */
export function writeLine(fd: number, str: string): void {
  writeBytes(fd, encodeUtf8Primordial(StringCtor(str) + '\n'));
}

/**
 * Write `str` to stdout verbatim apart from control sequences; it is never
 * treated as a format string.
 *
 * @internal
 */
export function printfRaw(str: string): void {
  writeBytes(1, encodeUtf8Primordial(StringCtor(str)));
}

/**
 * The fixed process id an untrusted Realm observes.
 *
 * @internal
 */
export function getpid(): number {
  return 1;
}

/**
 * Unavailable: freeing native memory is not something untrusted code may
 * request, and nothing it can reach allocates any.
 *
 * @internal
 */
export function freeNative(_pointer: ArrayBuffer): never {
  throw new ErrorCtor('internal:runtime/untrusted-libc — freeNative is unavailable');
}

export { close, onlineProcessors } from 'internal:runtime/host-libc';
