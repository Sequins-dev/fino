/**
 * internal:io/terminal — direct terminal detection, input, and mode control.
 *
 * `modeLib` is `null` when the C library cannot bind the termios symbols;
 * callers then use default sizes and refuse raw mode. Simulations replace
 * this module; see `internal:io/denied`.
 *
 * @internal
 */
import { dlopen } from 'fino:ffi';
import { LIBC } from 'internal:io/platform';

/** Terminal detection and input symbols. @internal */
export const lib = dlopen(LIBC, {
  isatty: {
    parameters: ['i32'],
    result: 'i32',
  },
  read: {
    parameters: ['i32', 'buffer', 'usize'],
    result: 'isize',
  },
});
/** termios and window-size symbols, or `null` when unavailable. @internal */
export const modeLib = (() => {
  try {
    return dlopen(LIBC, {
      tcgetattr: {
        parameters: ['i32', 'buffer'],
        result: 'i32',
      },
      tcsetattr: {
        parameters: ['i32', 'i32', 'buffer'],
        result: 'i32',
      },
      cfmakeraw: {
        parameters: ['buffer'],
        result: 'void',
      },
      // `ioctl` is variadic. On ABIs such as macOS arm64, the trailing
      // argument is otherwise marshalled in the wrong location and
      // TIOCGWINSZ silently falls back to the default size.
      ioctl: {
        parameters: ['i32', 'u64', 'buffer'],
        result: 'i32',
        variadic: 2,
      },
    });
  } catch (_) {
    return null;
  }
})();
