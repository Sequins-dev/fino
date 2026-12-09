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
 * ```ts no_run
 * import { writeLine } from 'internal:runtime/untrusted-libc';
 *
 * writeLine(1, '\x1b]0;title\x07hello'); // writes "hello\n"
 * ```
 *
 * @internal
 */
import * as host from 'internal:runtime/host-libc';
import { stripTerminalControls } from 'internal:tty/sanitize';
import { decodeUtf8, encodeUtf8 } from 'internal:encoding';

/**
 * Write `bytes` to stdout (1) or stderr (2) without terminal control
 * sequences, reporting the input as fully written. Other descriptors throw.
 *
 * @internal
 */
export function writeBytes(fd: number, bytes: Uint8Array): number {
  if (fd !== 1 && fd !== 2) {
    throw new Error(`internal:runtime/untrusted-libc — write to descriptor ${fd} is unavailable`);
  }
  host.writeBytes(fd, encodeUtf8(stripTerminalControls(decodeUtf8(bytes))));
  return bytes.length;
}

/**
 * Write `str` and a newline to stdout (1) or stderr (2) without terminal
 * control sequences.
 *
 * @internal
 */
export function writeLine(fd: number, str: string): void {
  writeBytes(fd, encodeUtf8(str + '\n'));
}

/**
 * Write `str` to stdout verbatim apart from control sequences; it is never
 * treated as a format string.
 *
 * @internal
 */
export function printfRaw(str: string): void {
  writeBytes(1, encodeUtf8(str));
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
  throw new Error('internal:runtime/untrusted-libc — freeNative is unavailable');
}

export { close, onlineProcessors } from 'internal:runtime/host-libc';
