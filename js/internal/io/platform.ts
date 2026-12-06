/**
 * internal:io/platform — C library location shared by the direct I/O families.
 *
 * @internal
 */
import { os } from 'internal:process';

/** Platform C library path accepted by `dlopen`. @internal */
export const LIBC = os === 'darwin' ? '/usr/lib/libSystem.B.dylib' : 'libc.so.6';
/** Symbol returning the calling thread's errno address. @internal */
export const errnoFn = os === 'darwin' ? '__error' : '__errno_location';
