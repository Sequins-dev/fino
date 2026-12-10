/**
 * fino:commands/test — reusable `fino test` command task.
 *
 * Builds the `fino test` command as a thin `Task` adapter over
 * `internal:test/runner`, `internal:test/reporter`, and `internal:test/core`,
 * so the same command definition backs the root Fino CLI and can be mounted by
 * any other interface that speaks the Task protocol.
 *
 * Positional arguments may be direct files, directories, or glob patterns.
 * Directories expand to every `.test.ts` file beneath them, globs are
 * resolved from the current working directory, and direct files are taken
 * as given. Each matched file runs in its own test Realm, which imports it —
 * `describe()` and `it()` calls at module top level register tests as a
 * side effect — and returns structured results that are merged into one root
 * TAP document (or streamed JSON array under `--json`).
 *
 * ```ts no_run
 * import testCommand from 'fino:commands/test';
 *
 * // Run every test under tests/net whose describe path mentions "socket".
 * await testCommand.parse(['--filter', 'socket', 'tests/net']);
 * ```
 */
import { exit as processExit } from '../process.ts';
import { Task } from '../task.ts';
import { JsonArrayStream } from 'internal:json-array-stream';
import { allowInternalForTests } from 'internal:loader-hooks';
import { startCoverage } from 'internal:coverage';
import { writeLine } from 'internal:runtime/libc';
import { removeSignal as loopRemoveSignal, signal as loopSignal } from 'internal:runtime/loop';
import { configuredReactorThreadCount } from 'internal:scheduler/readiness';
import { _runActive as testRunActive } from '../internal/test/core.ts';
import { JsonTestReporter, errorText } from '../internal/test/reporter.ts';
import {
  JSON_INTERRUPT_SIGNALS,
  expandTestArg,
  isTestModuleFile,
  normalizeModuleSpecifier,
  parallelTestConcurrency,
  reportLeakedHandles,
  runFileRealms,
  type JsonInterrupt,
  type ParallelTestFile,
  type ReportOrder,
} from '../internal/test/runner.ts';

export type { ReportOrder };

/**
 * The `test` subcommand mounted by the root Fino CLI.
 *
 * The command requires at least one positional path. Each argument is
 * expanded (directories to their `.test.ts` files, globs from the current
 * working directory, direct files as given); when the expanded set contains
 * any `.test.ts` module, non-test helper files that also matched are dropped
 * so directory and glob inputs only import real test modules.
 *
 * Options map straight onto the runner: `--filter` keeps only `describe()`
 * groups whose full path contains the given substring, `--show-output`
 * controls when captured console output is printed (`failures`, `always`, or
 * `never`), and `--durations` appends `duration=<time>` metadata to every TAP
 * result line. Every file runs in its own test Realm; `--parallel` runs those
 * Realms concurrently with up to ten executing top-level groups per reactor
 * thread by default and one active group per Realm. `--report-order=serial`
 * (the default) emits output byte-for-byte identically across serial and
 * parallel runs; `--report-order=completion` writes each file as one
 * contiguous block as soon as its Realm completes.
 *
 * ```ts no_run
 * import test from 'fino:commands/test';
 *
 * // Everything under tests/, with per-test durations.
 * await test.parse(['--durations', 'tests/']);
 *
 * // Multiplex isolated test files across the process reactor pool.
 * await test.parse(['--parallel', 'tests/']);
 * ```
 */
const command = new Task({
  name: 'test',
  description: 'Run test files',
  outputMode: 'both',
  run: async function runTestCommand(
    input: {
      files?: unknown[];
      filter?: unknown;
      'show-output'?: unknown;
      durations?: unknown;
      parallel?: unknown;
      ordered?: unknown;
      'report-order'?: unknown;
      coverage?: unknown;
      timeout?: unknown;
    },
    ctx,
  ) {
    const stream =
      ctx.writer.mode === 'json' ? new JsonArrayStream((line) => writeLine(1, line)) : undefined;
    const ownsProcess = !testRunActive();
    const interrupt: JsonInterrupt = {};
    const signals = stream !== undefined && ownsProcess ? JSON_INTERRUPT_SIGNALS : [];
    for (const [name, signo] of signals) {
      void loopSignal(signo, () => {
        if (interrupt.close !== undefined) interrupt.close(name);
        else
          stream!.close(
            JsonTestReporter.fatalSummary(`interrupted by ${name}`, {
              interrupted: true,
              signal: name,
            }),
          );
        processExit(128 + signo);
      });
    }
    try {
      const testFiles = Array.isArray(input.files) ? input.files : [];
      const filter = typeof input.filter === 'string' ? input.filter : undefined;
      const showOutput =
        typeof input['show-output'] === 'string' ? input['show-output'] : 'failures';
      const durations = input.durations === true;
      const parallel = input.parallel === true;
      const requestedOrder = input['report-order'] ?? 'serial';
      if (requestedOrder !== 'serial' && requestedOrder !== 'completion') {
        throw new Error(
          `Invalid --report-order value "${String(requestedOrder)}" (expected serial or completion)`,
        );
      }
      if (input.ordered === true && requestedOrder !== 'serial') {
        throw new Error('--ordered is a deprecated alias for --report-order=serial');
      }
      if (input.ordered === true) {
        console.error('fino test: --ordered is deprecated; use --report-order=serial');
      }
      const coveragePath = typeof input.coverage === 'string' ? input.coverage : undefined;
      const timeout = typeof input.timeout === 'number' ? input.timeout : undefined;
      if (timeout !== undefined && (!Number.isFinite(timeout) || timeout < 0)) {
        throw new Error(`Invalid --timeout value "${String(input.timeout)}" (expected ms >= 0)`);
      }
      if (showOutput !== 'failures' && showOutput !== 'always' && showOutput !== 'never') {
        throw new Error(
          `Invalid --show-output value "${showOutput}" (expected failures, always, or never)`,
        );
      }
      if (testFiles.length === 0) {
        throw new Error('fino test: no test files specified');
      }
      if (coveragePath !== undefined) await startCoverage(coveragePath);
      allowInternalForTests();
      const expandedFiles: string[] = [];
      for (const raw of testFiles) {
        const expanded = await expandTestArg(String(raw));
        expandedFiles.push(...expanded);
      }
      const importFiles = expandedFiles.some(isTestModuleFile)
        ? expandedFiles.filter(isTestModuleFile)
        : expandedFiles;
      if (importFiles.length === 0) {
        throw new Error(`fino test: no test files matched ${testFiles.map(String).join(', ')}`);
      }
      const runOptions = {
        ...(filter === undefined ? {} : { filter }),
        showOutput,
        durations,
        ...(timeout === undefined ? {} : { timeout }),
      };
      const testFileList: ParallelTestFile[] = [];
      const seen = new Set<string>();
      for (const file of importFiles) {
        const specifier = normalizeModuleSpecifier(file);
        if (seen.has(specifier)) continue;
        seen.add(specifier);
        testFileList.push({
          display: file,
          specifier,
        });
      }
      const reportOrder: ReportOrder = requestedOrder;
      const json =
        stream === undefined
          ? undefined
          : new JsonTestReporter(stream, {
              command: 'test',
              files: testFiles.map(String),
              imported: importFiles,
              filter: filter ?? null,
              showOutput,
              durations,
              timeout: timeout ?? null,
              parallel,
              reportOrder,
              coverage: coveragePath ?? null,
            });
      let output: unknown;
      let runFailed = false;
      let runFailure: unknown;
      try {
        const concurrency = parallel ? parallelTestConcurrency(configuredReactorThreadCount()) : 1;
        output = await runFileRealms(testFileList, runOptions, ctx.signal, {
          concurrency,
          reportOrder,
          ownsProcess,
          interrupt,
          ...(json === undefined ? {} : { json }),
        });
      } catch (error) {
        runFailed = true;
        runFailure = error;
      }
      const log = json === undefined ? console.log : console.error;
      if (await reportLeakedHandles(ownsProcess, log)) {
        if (runFailed) log(`# ${errorText(runFailure)}`);
        processExit(1);
      }
      if (runFailed) throw runFailure;
      return output;
    } catch (error) {
      stream?.close(JsonTestReporter.fatalSummary(error));
      throw error;
    } finally {
      for (const [, signo] of signals) loopRemoveSignal(signo);
    }
  },
  cli: {
    // An invalid command line still yields one JSON array under --json.
    onParseError(error, { outputMode }) {
      if (outputMode !== 'json') return;
      new JsonArrayStream((line) => writeLine(1, line)).close(JsonTestReporter.fatalSummary(error));
    },
    options: [
      {
        flags: '--filter',
        type: 'string',
        description: 'Run only describe groups whose full path contains the filter text',
      },
      {
        flags: '--show-output',
        type: 'string',
        description: 'Show captured console output: failures, always, or never',
      },
      {
        flags: '--durations',
        type: 'boolean',
        description: 'Annotate TAP result lines with duration metadata',
      },
      {
        flags: '--parallel',
        type: 'boolean',
        description: 'Run test files in isolated concurrent Realms',
      },
      {
        flags: '--report-order',
        type: 'string',
        description:
          'When finished files are written: serial (default, identical in every mode) or completion',
      },
      {
        flags: '--ordered',
        type: 'boolean',
        description: 'Deprecated alias for --report-order=serial',
      },
      {
        flags: '--timeout',
        type: 'number',
        description: 'Per-test deadline in ms (default 60000; 0 waits forever)',
      },
      {
        flags: '--coverage',
        type: 'string',
        implicitValue: 'coverage/coverage.json',
        description: 'Collect native V8 coverage; use --coverage=<path> for a custom JSON artifact',
      },
    ],
    positionals: [
      {
        name: 'files',
        type: 'string',
        multiple: true,
        required: true,
        description: 'Test files to import and run',
      },
    ],
  },
});

export { command as default };
