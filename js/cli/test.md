---
weight: 33
---
# test

`fino test` runs tests written for Fino's built-in test framework. Use it for
runtime integration tests, module-level regression tests, and API behavior that
needs to execute inside Fino instead of Node or another JavaScript host:

```sh
fino test tests/app.test.ts
fino test tests/net
fino test 'tests/**/*.test.ts'
fino test --parallel tests
fino test --coverage tests/app.test.ts
```

Quote glob arguments so Fino performs recursive expansion itself. In shells
where `globstar` is disabled, an unquoted `tests/**.test.ts` is expanded before
Fino starts and may select only files exactly one directory below `tests/`.

Direct file inputs are imported as given. Directory inputs expand to descendant
`.test.ts` files. Glob inputs are resolved from the current working directory.
If expansion includes `.test.ts` files, non-test helper modules are ignored, so
`fino test tests/net` imports test files without also importing helpers that sit
beside them. Results are emitted as TAP-13, which is readable in a terminal and
can be consumed by TAP tooling.

## Command Reference

| Name | Value | Description |
| --- | --- | --- |
| `files...` | strings | Required. Test files, directories, or glob patterns to import and run. |
| `--filter` | string | Run only registered tests whose full path contains the filter text. |
| `--timeout` | number | Per-test deadline in milliseconds. Defaults to `60000`; `0` waits forever. |
| `--show-output` | `failures`, `always`, or `never` | Control captured console output. Defaults to `failures`. |
| `--durations` | boolean | Add TAP duration metadata to result lines. |
| `--parallel` | boolean | Run test files concurrently, with bounded top-level group concurrency. Output is unchanged. |
| `--report-order` | `serial` or `completion` | When a finished file's output is written. Defaults to `serial`. See [Report order](#report-order). |
| `--ordered` | boolean | Deprecated alias for `--report-order=serial`. |
| `--coverage[=<path>]` | path | Collect native V8 coverage. A bare flag writes `coverage/coverage.json`; a custom path must use `=`. |

Console output is captured by default and printed for failures. Use
`--show-output=always` to print it with each group, or `--show-output=never`
to suppress captured output in failure details. Output a test writes outside
console capture, such as `stdout()` and `stderr()` writes from
`fino:process`, is written with its group whatever the mode; see
[Test output](#test-output).

## Deadlines

Every test body runs under a deadline. A test that exceeds it fails with a
`TestTimeoutError` naming the limit, so a hang is reported as one failing test
rather than a run that never finishes. The default is 60 seconds; `--timeout`
changes it for the whole run and `--timeout 0` disables it.

A timed-out body cannot be cancelled, so it keeps running in the same Realm,
with the same working directory, globals, and fixtures. Before the next hook or
test in that Realm starts, the runner waits for the timed-out body to settle,
for at most that test's deadline again. If it is still running after that, the
run continues, and any later test that fails while it runs has a note naming
the timed-out test in its failure details.

A test that is legitimately slower than the run-wide limit can raise its own
without loosening the default for everything else:

```ts no_run
it('replays the full cassette', { timeout: 300_000 }, async (t) => {
  // ...
});
```

The coordinator derives its own deadlines from this value.
Each test or lifecycle-hook transition renews the worker deadline. It uses the
current test’s timeout (including an override or `0`) plus 30 seconds of slack;
a group of healthy tests can therefore run longer than one test’s limit. Hooks
use the run default. Console output and unrelated timers do not renew it. A
worker that stops reporting progress, or fails to exit within the stall threshold,
is reported as a named lifecycle failure.

No wait in a run is unbounded. Every one has a deadline tied to the per-test
timeout; past it the runner forces cleanup and reports a failure for the file
instead of hanging. `--timeout 0` disables the deadlines derived from the
timeout, and only those:

| Wait | Deadline | When it expires |
| --- | --- | --- |
| A test body | its timeout (default 60 s) | the test fails with `TestTimeoutError` |
| `before`, `after`, `beforeEach`, `afterEach` | the run's timeout | the hook fails with `TestTimeoutError`, naming it |
| Each shutdown hook in a test Realm, including waiting for a child Realm a test started | the run's timeout | the file reports `shutdown failed`; a child Realm being waited for is stopped |
| The parent acknowledging a file's completion | 1 s | the worker finishes without it |
| Live handles closing after the last test (the leak grace) | 5 s | the handles are reported as leaked and the Realm is stopped |
| A file's teardown as a whole | timeout + 30 s + 1 s + 5 s | the Realm is stopped and its trailing output reported missing |
| Every test Realm exiting at the end of the run | the stall threshold | the Realm is stopped and reported as a lifecycle error |
| Process-boundary output capture reaching end of file | 2 s | the capture is closed and marked truncated |

Outside `fino test`, a program's shutdown still waits for the child Realms it
is using: a parent that exits while a child is working waits for that work.

## Test files and `--parallel`

Every matched test file runs in its own test Realm, one at a time by default.
`--parallel` changes only how many run at once; the output is the same bytes
either way (see [Test output](#test-output)). Under `--parallel` the command defaults
to ten executing top-level test groups per configured reactor thread. Set
`FINO_TEST_CONCURRENCY` to a positive integer to change that per-reactor amount,
or `FINO_REACTOR_THREADS` to control the underlying reactor pool. The reactor
pool defaults to one fewer than the host's online processor count, reserving a
processor for main-thread coordination while retaining at least two reactors on
multi-processor hosts. At most one group executes in a given file Realm so its
shared module state retains serial semantics.

Files enter a rolling live-Realm window in discovery order. Each module's top
level registers its groups, then their closures wait for group admission. When
all groups in a file settle and its shutdown hooks have run, the next file
enters the window; the file's leak grace and its Realm's exit do not hold the
slot, though the end of the run still waits, boundedly, for every Realm. This bounds retained Realm state by the concurrency setting rather than
the total file count. Groups from different file Realms overlap; groups from
the same file remain sequential. Results are returned to the parent as
structured data, then merged into the ordinary top-level TAP stream in the
same order as a serial run: files in discovery order, and each file's groups in
registration order. Each group emits as one atomic block, so nested subtests,
their plans, and the renumbered top-level points match serial output line for
line. A group that finishes before an earlier one is held until its
predecessors have been reported. Holding a result only delays when it is
written: a group releases its admission slot as soon as it settles, so the next
group starts whether or not earlier output has been written, and nothing is
written while results are held. If the run stalls entirely, the `Bail out!`
report on stdout names the blocking group and lists every finished but unreported group,
counting passes and naming failures. Under `--json` the report goes into the
summary element, which still closes the array before the process exits. The
aggregate `1..N` plan
is emitted at the end after every rolling registration is known, as permitted
by TAP 13. File
names are not added as wrapper subtests. Failure details are held until the
final aggregate summary.

A top-level group that measures process-global state or strict latency can pass
`{ exclusive: true }` to `test`, `suite`, `describe`, or a nested `it`. The
containing root group waits for all admitted work, reserves the channel's full
capacity while it runs, and releases ordinary parallel admission immediately
when it settles.

Use `--filter` when a suite is large but the registered test path has a stable
name:

```sh
fino test --filter websocket tests/net
```

The command throws when no files are supplied or expansion finds no test files.
It is not a Node `node:test` compatibility command.

## Test output

`fino test` and `fino test --parallel` write identical stdout and stderr for
the same inputs. The only value that depends on timing is the `# time` line in
the summary (and the `duration=` metadata `--durations` adds). Holding output in serial
order means a slow file delays the output of faster files after it, so output
can arrive in bursts; it never delays their execution. A file that fails to load
or run is one `not ok` point at its place in that order, and the `1..N` plan
follows the last point in both modes.

Each test Realm runs with virtual standard output. Everything it writes to
stdout or stderr -- console output, `stdout()` and `stderr()` from
`fino:process`, `fino:log` sinks -- is buffered with the group that was
running when it was written, in order with that group's TAP lines, and written
when the group is reported. Nothing a test Realm writes reaches the terminal
live, so concurrent files never interleave.

- stdout output is written as TAP comments (`# text`) inside the group's block,
  so a test that prints something shaped like TAP cannot corrupt the stream.
  stderr output is written to stderr, as written.
- Console output keeps the `--show-output` rules: captured per test, written
  with the group under `always`, and otherwise only in failure details. Other
  output is written in every mode.
- Output written before a file's first group, or between groups, is written
  ahead of the next group. Output written after the last group, including by
  shutdown hooks, is written once the file's Realm completes, before any later
  file's groups. A line left without a newline ends with its group.
- Output a test leaves running writes after its own group has finished -- from
  a timer or a promise it did not await -- stays where it lands in order, and
  each run of it is introduced, on the descriptor it was written to, by
  `# output from <group> after it finished:`. The group is found through async
  context, which follows timers and promises from the test body. When such
  output arrives depends on the work that wrote it, so a leftover timer can
  land in a different later group from one run to the next.
- Each group keeps at most 1 MiB of output, stdout, stderr, and captured
  console output together; so does the output between and after groups. Past
  that, one `# <file>: output past 1048576 bytes in this test group is
  discarded` comment marks the cut, and `# <file> discarded N bytes of output
  in this test group` follows the group, both inside it. A chatty group never
  costs a later group its output.
- Output a finished group's leftover work writes is charged to that group, not
  to the group running when it lands: each origin gets its own 1 MiB for the
  rest of the file. Past it, `# <file>: output from <group> after it finished
  past 1048576 bytes is discarded` marks the cut, and `# <file> discarded N
  bytes of output from <group> after it finished` is written once the file
  completes. The running group keeps its own output and its own allowance.

Realms a test creates -- scheduled, process, and sandbox Realms, and simulation
guests -- inherit its virtual output. Their writes are forwarded over the Realm
link to the Realm that created them, so they land in the group that was running
when they were written, on their own descriptor, in both modes.

Only native writes that bypass Fino's standard-output family, such as an FFI
call to `write(1, ...)`, reach the process descriptors directly. The runner
captures those at the process boundary (up to 1 MiB each) and always writes them
in the same place, on the descriptor they were written to: stdout's after the
last group under `# stdout not attributed to a test file ...`, and stderr's as
one block after the whole report, summary included, under
`# stderr not attributed ...`, so a log that merges both streams shows it whole. Child processes started with
`fino:process` never inherit stdout or stderr; their output is piped to the
test, which can forward it with `stdout()`.

### Leaked handles

Once a file's last test and shutdown hooks finish, its Realm gets 5 seconds for
timers, reads, writes, and other loop handles it opened to close. A timer that
fires and is gone within that grace is not a leak. Handles still open after it
are reported inside the file's output, the Realm is stopped rather than waited
on, the summary lists every leaking file, and the run fails, in both modes:

```text
# leaked handles: still alive 5000ms after the last test reported
# timers=1
# stopped its Realm rather than waiting; find the test that did not clean up
```

### Escaping

Test names, describe names, and skip reasons are escaped: a backslash becomes
`\\` and `#` becomes `\#`, as TAP 14 specifies, and a newline or carriage
return, which TAP 14 forbids in a description, becomes `\n` or `\r`. So a
name cannot end its own line, start a directive, or forge a test point. Failure titles in `# Failure details` use the same
escaping. Multi-line console output, error messages, and captured output are
written one comment line per line.

### Interruption and invalid options

`--ordered` prints a one-line deprecation warning to stderr. Under `--json`,
SIGINT and SIGTERM end the array with a summary whose `interrupted` is `true`
and whose `signal` names the signal, and the command exits with 130 or 143.
This holds from the moment the command starts, including file discovery,
coverage startup, and the leak check; while files run, the summary carries the
run's counts so far. An
invalid option under `--json` still prints a valid array: a lone summary whose
`error` explains the problem.

### Report order

`--report-order=completion` writes each file's buffered output as soon as that
file's Realm completes, instead of holding it until every earlier file has been
written. Only the moment output is written changes: admission, concurrency, and
execution are the same as under the default `--report-order=serial`.

- Each file is still written as one contiguous block -- its groups, then the
  output it wrote after its last group -- never interleaved with another file.
- Root test points are numbered in the order they are written, each group's
  nested subtests and plans are unchanged, and the `1..N` plan still follows
  the last point, so the stream remains valid TAP 13.
- The output is deliberately not byte-identical to a serial run: file order,
  and therefore point numbers, follow completion. Without `--parallel` files
  run one at a time, so completion order is serial order.
- `--json` group elements follow the same order and numbering.

`--ordered` is a deprecated alias for `--report-order=serial` and is rejected
alongside `--report-order=completion`.

## JSON output

`fino test --json` writes one JSON array to stdout, streamed as the run
progresses: `[` first, then one element per line, each element after the
first preceded by a `,`, then `]`. Group elements are written when the TAP
reporter would write the group, so they follow `--report-order`. Every exit
path -- passing, failing, a bail-out, a fatal command error, a run that finds
no tests -- closes the array with a `summary` element, so stdout always parses
as a whole with `JSON.parse`. Messages for people (the failing command's error,
leaked-handle reports) go to stderr. This is `schemaVersion` 2; version 1 was
one object holding the TAP report as text.

Every element has a `type`:

- `group` -- one top-level group, as soon as it is reported:
  - `number`: its root TAP point number; `file`; `name`
  - `status`: `pass`, `fail`, or `skip`; `tests`, `passed`, `failed`,
    `skipped`: the group's own root-point counts
  - `cases`: every test it ran, in order, as
    `{ path, status, skipReason?, metadata? }`; `path` is the `describe`
    path and test name. `metadata` holds `t.meta()` values and the
    `duration` `--durations` adds; a `bigint` is written as a string.
  - `diagnostics`: failures as `{ title, errors, output }`; `errors` holds
    each thrown value's lines and `output` the failing test's captured
    console records (empty under `--show-output=never`)
  - `output`: what the group wrote outside console capture, plus its console
    output under `--show-output=always`, as `{ fd, text, origin? }` lines;
    `origin` names an earlier group whose leftover work wrote the line
  - `error`: why the file failed to load or run, or `null`
- `output` -- output outside any group: `file` names the test file whose Realm
  wrote it after its last group, or is `null` for unattributed output (with
  `truncated`); `output` holds `{ fd, text, origin? }` lines.
- `summary` -- always last: `schemaVersion`, `command`, `ok`, the inputs and
  effective options (`files`, `imported`, `filter`, `showOutput`,
  `durations`, `timeout`, `parallel`, `reportOrder`, `coverage`),
  `tests`, `passed`, `failed`, `skipped`, `durationMs`, `loadFailures`
  (`{ file, error }`), `lifecycleErrors`, `leaks` (`{ file, handles }` for
  each file that leaked handles), `bailOut` (whether the run bailed out),
  `interrupted` and `signal` (the signal that stopped the run, or `null`),
  `diagnostics` (the runner's own report lines, such as a stall report), and
  `error` (a fatal error's text, or `null`). A command that fails before
  running, such as on an invalid option, carries only the run-level fields.

Test output never reaches stdout or stderr directly under `--json`; it is in
the elements.

## Coverage

Coverage is collected from V8 in every participating Realm and remapped to
original TypeScript locations with the source maps already produced by Fino's
loader. The TAP stream ends with one grouped `# coverage` comment block. The
canonical JSON artifact preserves aggregate totals and the Realm ids which
covered each line, function, and branch.

Use [`fino coverage`](./coverage.md) to inspect that artifact, apply thresholds,
or export LCOV.
