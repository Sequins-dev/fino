/**
 * fino:test — TAP-13 test framework with nesting and BDD-style describe/it.
 *
 * Two equivalent but non-mixable patterns:
 *
 *   **Pattern 1: suite + test**
 *   ```js
 *   import { test, suite } from './test.ts';
 *
 *   test('standalone', (t) => { t.ok(true); });
 *
 *   suite('math', () => {
 *     test('adds', (t) => { t.equal(1 + 1, 2); });
 *     test('subs', (t) => { t.equal(2 - 1, 1); });
 *   });
 *   ```
 *
 *   **Pattern 2: describe + it + lifecycle hooks**
 *   ```js
 *   import { describe, it } from './test.ts';
 *
 *   describe('math', () => {
 *     before(async () => { ... });       // once, before first it
 *     beforeEach(async () => { ... });   // before each it
 *     afterEach(async () => { ... });    // after each it (always runs)
 *     after(async () => { ... });        // once, after last it (always runs)
 *
 *     it('adds', (t) => { t.equal(1 + 1, 2); });
 *     it('subs', (t) => { t.equal(2 - 1, 1); });
 *   });
 *   ```
 *
 * Mixing is forbidden: `it()` inside `suite()`, `test()` inside `describe()`,
 * `suite()` inside `describe()`, or `describe()` inside `suite()` all throw.
 * `it()` and hook functions throw if used at the top level.
 *
 *
 * ## TAP-13 output and captured diagnostics
 *
 * Nested groups produce standard TAP subtests (indented 4 spaces per level):
 *
 *   TAP version 13
 *   1..2
 *   ok 1 - standalone
 *   # Subtest: math
 *       1..2
 *       ok 1 - adds
 *       ok 2 - subs
 *   ok 2 - math
 *   # tests 2
 *   # pass  2
 *
 * Console output from tests is captured by default so passing tests keep TAP
 * output clean. Failing tests print a final `# Failure details` section with
 * their captured stdout, stderr, and thrown errors. The CLI exposes this as
 * `fino test --show-output=failures|always|never`: `failures` is the default,
 * `always` writes it with each group as the group is reported, and `never`
 * suppresses captured output even when tests fail.
 *
 * The release contract is intentionally smaller than Node's `node:test` API:
 * TAP output, name filters, skip reasons, per-test metadata, duration
 * annotations, lifecycle hooks, captured output, and exclusive parallel groups
 * are supported, as are per-test timeouts: every test runs under a deadline
 * (60s by default, `--timeout` or `RunOptions.timeoutMs` to change it, `0` to
 * disable) so a hang fails the test that hung instead of stalling the run.
 * `only`, `todo`, general intra-file concurrency, subtest creation from an
 * assertion object, and pluggable reporters are not part of this module.
 */
export {
  TestContext,
  TestTimeoutError,
  after,
  afterEach,
  before,
  beforeEach,
  describe,
  it,
  run,
  suite,
  test,
  type GroupFn,
  type HookFn,
  type RegisterOptions,
  type RunOptions,
  type SkipOption,
  type TestFn,
  type TestMetadata,
  type TestMetadataValue,
} from '../internal/test/core.ts';
