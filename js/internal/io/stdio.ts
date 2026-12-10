/**
 * internal:io/stdio — a Realm's standard output and standard error.
 *
 * Every builtin that writes the process's descriptors 1 and 2 — the console
 * global, `fino:log` sinks, and the `stdout()`/`stderr()` writers from
 * `fino:process` — writes through `lib` here rather than binding `write(2)`
 * itself. Replacing this family through an import-map override therefore gives
 * a Realm, and the Realms it creates, virtual standard output: the parallel
 * test runner does this to buffer each test Realm's output until it is due in
 * serial order (see `internal:runtime/virtual-stdio`).
 *
 * A replacement provides `lib.symbols.write(fd, buffer, length)` with
 * `write(2)` semantics and `fcntl(fd, command, value)` for descriptors 1 and
 * 2 (the writers make them non-blocking). `writev` is optional; writers
 * fall back to coalesced single writes without it. Simulations inherit the host
 * family, so a guest's console output still reaches the host terminal.
 *
 * @internal
 */
import { dlopen } from 'fino:ffi';
import { LIBC } from 'internal:io/platform';

/** Standard-output libc symbols; failures report through errno. @internal */
export const lib = dlopen(LIBC, {
  write: {
    parameters: ['i32', 'buffer', 'usize'],
    result: 'isize',
  },
  writev: {
    parameters: ['i32', 'buffer', 'i32'],
    result: 'isize',
  },
  fcntl: {
    parameters: ['i32', 'i32', 'i32'],
    result: 'i32',
  },
});
