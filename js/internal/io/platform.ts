/**
 * internal:io/platform — C library location and errno access shared by the
 * direct I/O families.
 *
 * @internal
 */
import { Pointer } from 'fino:ffi';
import { os } from 'internal:process';

/** Platform C library path accepted by `dlopen`. @internal */
export const LIBC = os === 'darwin' ? '/usr/lib/libSystem.B.dylib' : 'libc.so.6';
/** Symbol returning the calling thread's errno address. @internal */
export const errnoFn = os === 'darwin' ? '__error' : '__errno_location';

/**
 * Read the calling thread's errno through `lib`, which must bind `errnoFn`.
 *
 * Reading through the caller's own family keeps a replaced family in control
 * of the errno its callers observe. errno is only meaningful immediately after
 * a call that reported failure, so read it before any other native call.
 *
 * @internal
 */
export function readErrno(lib: { readonly symbols: object }): number {
  const location = (lib.symbols as Record<string, () => unknown>)[errnoFn]!;
  return Pointer.readI32(location() as ArrayBuffer, 0);
}
