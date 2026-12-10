/**
 * internal:io/loader — the filesystem view of module resolution.
 *
 * `internal:loader` walks import targets one component at a time with
 * `lstat(2)` and `readlink(2)`, canonicalizes the letter case of an existing
 * target with `realpath(3)`, and asks `pathconf(2)` whether a volume compares
 * names case-insensitively, all through this family. It stays synchronous so
 * the loader can install before the event loop exists.
 *
 * `simulate()` does not replace this family. A simulation still loads the
 * modules its import map inherits from the host, and the loader evaluates the
 * Realm's import rules before every probe, so a target the Realm may not import
 * is refused without touching the disk. Guest-visible file I/O lives in
 * `internal:io/file`, which simulations do replace. Because `internal:loader`
 * runs during `internal:bootstrap`, replacing `internal:io/loader` is
 * restricted to privileged host or test-recipe rules rather than unprivileged
 * import-map overrides.
 *
 * @internal
 */
import { dlopen } from 'fino:ffi';
import { LIBC } from 'internal:io/platform';

/** Path walking and canonicalization; failures return -1 or null. @internal */
export const lib = dlopen(LIBC, {
  lstat: {
    parameters: ['buffer', 'buffer'],
    result: 'i32',
  },
  readlink: {
    parameters: ['buffer', 'buffer', 'usize'],
    result: 'isize',
  },
  realpath: {
    parameters: ['buffer', 'buffer'],
    result: 'pointer',
  },
  pathconf: {
    parameters: ['buffer', 'i32'],
    result: 'isize',
  },
});
