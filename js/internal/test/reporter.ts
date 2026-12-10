/**
 * internal:test/reporter — shared TAP-13 and streaming JSON test reporters.
 *
 * Unifies TAP failure detail formatting (with `tapName()` and `tapComment()`
 * sanitization) across standalone `fino:test` runs and Realm-coordinated
 * `fino test` runs, collocates streaming `--json` reporting into
 * `JsonTestReporter`, and provides shared error formatting helpers.
 *
 * @internal
 */
import type { ConsoleCaptureRecord } from '../../globals/console.ts';
import type { JsonArrayStream } from 'internal:json-array-stream';
import type { CapturedOutputStream } from 'internal:runtime/output-capture';
import { formatDurationMs } from 'internal:duration';
import { tapComment, tapName } from '../test-ordering.ts';

export { tapComment, tapName };

export type ShowOutputMode = 'failures' | 'always' | 'never';

/**
 * One line of a prepared entry's output. `raw` marks bytes written to the
 * Realm's standard output or error outside console capture — direct writer
 * output, or console output while no capture was installed — which a
 * coordinator shows as written rather than as TAP.
 *
 * @internal
 */
export interface TestOutputRecord extends ConsoleCaptureRecord {
  raw?: true;
  /** A TAP line the runner itself wrote, as opposed to a test's own output. */
  tap?: true;
  /**
   * Name of the earlier entry whose leftover work — a timer, say — wrote this
   * line after that entry had finished and been reported.
   */
  origin?: string;
}

/** Structured-clone-safe failure detail from one prepared top-level entry. @internal */
export interface PreparedTestDiagnostic {
  /** Test or hook path identifying the failure. */
  readonly title: string;
  /** Preformatted error lines, grouped by thrown value. */
  readonly errors: string[][];
  /** Console records captured by the failing test or hook. */
  readonly output: ConsoleCaptureRecord[];
}

/** Raw failure detail collected during an in-Realm run. @internal */
export interface FailureDiagnostic {
  title: string;
  errors: unknown[];
  output: ConsoleCaptureRecord[];
}

export type LineWriter = (line?: string) => void;

/** Where a TAP reporter writes: the TAP stream, and stderr for fd-2 output. */
export interface TapWriters {
  stdout: LineWriter;
  stderr: LineWriter;
}

/** Minimal structured group result shape consumed by reporters. */
export interface ReporterGroupResult {
  output: TestOutputRecord[];
  diagnostics: PreparedTestDiagnostic[];
  tests: number;
  passed: number;
  failed: number;
  skipped: number;
  name?: string;
  cases?: readonly unknown[];
  error?: string;
}

/** One settled top-level group paired with its display file metadata. */
export interface ReporterFileEntry {
  file: { display: string; specifier?: string };
  result: ReporterGroupResult;
}

/**
 * Version of the `fino test --json` stream's shape, carried by its summary
 * element. Version 1 was a single result object holding the TAP report as text.
 */
export const TEST_JSON_SCHEMA_VERSION = 2;

/** Run-level state the `--json` summary element reports. */
export interface JsonRunState {
  ok: boolean;
  bailOut: boolean;
  /** The signal that interrupted the run, if one did. */
  signal?: string;
  error?: string;
  tests: number;
  passed: number;
  failed: number;
  skipped: number;
  loadFailures: { file: string; error: string }[];
  lifecycleErrors: string[];
  /** Files that left handles open, and which. */
  leaks: { file: string; handles: string[] }[];
  diagnostics: string[];
  durationMs: number;
}

/** Format an arbitrary thrown value as a single printable error string. */
export function errorText(error: unknown): string {
  return error instanceof Error ? (error.stack ?? error.message) : String(error);
}

/** Format a thrown value (including `AggregateError`) as lines for failure details. */
export function formatErrorLines(err: unknown): string[] {
  const lines: string[] = [];
  if (err instanceof AggregateError) {
    for (const e of err.errors) {
      if (e instanceof Error && typeof e.stack === 'string') {
        lines.push(...e.stack.split('\n'));
      } else if (e instanceof Error) {
        lines.push(e.message);
      } else {
        lines.push('threw ' + e);
      }
    }
  } else {
    const stack = err instanceof Error ? err.stack : undefined;
    if (typeof stack === 'string') {
      lines.push(...stack.split('\n'));
    } else if (err instanceof Error) {
      lines.push(err.message);
    } else {
      lines.push('threw ' + err);
    }
  }
  return lines;
}

/** A settled group's TAP name: its root point, or the load failure it reports. */
export function groupDisplayName(entry: ReporterFileEntry): string {
  return entry.result.name ?? 'failed to load or run';
}

export function groupResultFailed(entry: ReporterFileEntry): boolean {
  return entry.result.failed > 0 || entry.result.error !== undefined;
}

export function groupResultPointCount(entry: ReporterFileEntry): number {
  return entry.result.tests + (entry.result.error === undefined ? 0 : 1);
}

/** A runner comment inside a file's output, written verbatim. */
export function runnerComment(text: string): TestOutputRecord {
  return { fd: 1, text: `# ${text}`, tap: true };
}

/**
 * The lines reporting what reached the process's own stdout or stderr during a
 * run: bytes that bypassed every test Realm's virtual output, such as native
 * FFI writes to descriptors 1 and 2.
 */
export function unattributedLines(
  name: 'stdout' | 'stderr',
  stream: CapturedOutputStream,
): string[] {
  if (stream.text === '' && !stream.truncated) return [];
  const out = [
    `# ${name} not attributed to a test file (native writes that bypassed virtual output):`,
  ];
  const lines = stream.text.split('\n');
  if (lines.at(-1) === '') lines.pop();
  for (const line of lines) {
    out.push(name === 'stderr' || /^\s*$/.test(line) ? line : `# ${line}`);
  }
  if (stream.truncated) out.push(`# ${name} not attributed to a test file was truncated`);
  return out;
}

function isPreformattedError(error: unknown): error is string[] {
  return Array.isArray(error) && error.every((item) => typeof item === 'string');
}

/**
 * TAP-13 reporter shared by standalone `fino:test` runs and the Realm-pooled
 * `fino test` coordinator.
 *
 * Ensures every user-supplied name and multi-line error/output block is
 * sanitized with `tapName()` / `tapComment()` so test output cannot corrupt
 * the TAP stream.
 */
export class TapReporter {
  readonly #writers: TapWriters;

  constructor(writers: TapWriters) {
    this.#writers = writers;
  }

  writeHeader(): void {
    this.#writers.stdout('TAP version 13');
  }

  writePlan(count: number): void {
    this.#writers.stdout(`1..${count}`);
  }

  writeSyntheticFailure(index: number, name: string, label: string): void {
    this.#writers.stdout(`not ok ${index} - ${tapName(name)} ${label}`);
  }

  writeBailOut(reason: string): void {
    this.#writers.stdout(`Bail out! ${reason}`);
  }

  /**
   * Write one buffered output record on its own descriptor. stderr is written
   * as it was produced. On stdout only the runner's own TAP records (`tap: true`)
   * are written as TAP, renumbering root points by `offset`; everything a test
   * wrote becomes a TAP comment.
   */
  writeOutputRecord(record: TestOutputRecord, offset: number): void {
    if (record.fd === 2) {
      this.#writers.stderr(record.text);
      return;
    }
    if (record.tap !== true) {
      if (/^\s*$/.test(record.text)) this.#writers.stdout(record.text);
      else for (const line of tapComment('# ', record.text)) this.#writers.stdout(line);
      return;
    }
    const match = /^(not )?ok (\d+)(\s+-\s.*)$/.exec(record.text);
    if (match === null) {
      this.#writers.stdout(record.text);
      return;
    }
    this.#writers.stdout(`${match[1] ?? ''}ok ${offset + Number(match[2])}${match[3]}`);
  }

  /**
   * Write a run of buffered output records, introducing late output carrying an
   * `origin` with a comment naming the group that produced it.
   */
  writeOutputRecords(records: readonly TestOutputRecord[], offset: number): void {
    const origins: Record<number, string | undefined> = {};
    for (const record of records) {
      if (record.origin !== origins[record.fd]) {
        origins[record.fd] = record.origin;
        if (record.origin !== undefined) {
          const write = record.fd === 2 ? this.#writers.stderr : this.#writers.stdout;
          write(`# output from ${tapName(record.origin)} after it finished:`);
        }
      }
      this.writeOutputRecord(record, offset);
    }
  }

  /**
   * Emit one settled group's TAP records and collect its failure diagnostics.
   * Returns `1` when a synthetic load/run failure point was added, else `0`.
   */
  writeGroupResult(
    entry: ReporterFileEntry,
    offset: number,
    diagnostics: PreparedTestDiagnostic[],
  ): number {
    this.writeOutputRecords(entry.result.output, offset);
    let synthetic = 0;
    if (entry.result.error !== undefined) {
      synthetic++;
      const label = 'failed to load or run';
      this.writeSyntheticFailure(
        offset + entry.result.tests + synthetic,
        entry.file.display,
        label,
      );
      // Also emit the reason inline so a bail-out still surfaces why the file failed.
      for (const line of tapComment('# ', entry.result.error)) this.#writers.stdout(line);
      diagnostics.push({
        title: `${entry.file.display} ${label}`,
        errors: [entry.result.error.split('\n')],
        output: [],
      });
    }
    diagnostics.push(...entry.result.diagnostics);
    return synthetic;
  }

  writeSummary(totals: {
    total: number;
    passed: number;
    failed: number;
    skipped: number;
    durationMs: number;
  }): void {
    this.#writers.stdout('');
    this.#writers.stdout(`# tests ${totals.total}`);
    this.#writers.stdout(`# pass  ${totals.passed}`);
    if (totals.skipped > 0) this.#writers.stdout(`# skip  ${totals.skipped}`);
    this.#writers.stdout(`# time  ${formatDurationMs(totals.durationMs)}`);
    if (totals.failed > 0) this.#writers.stdout(`# fail  ${totals.failed}`);
  }

  /**
   * Print the `# Failure details` section for either preformatted
   * `PreparedTestDiagnostic` entries or raw in-Realm `FailureDiagnostic` entries.
   */
  writeFailureDetails(
    diagnostics: readonly (PreparedTestDiagnostic | FailureDiagnostic)[],
    showOutput: ShowOutputMode,
  ): void {
    if (diagnostics.length === 0) return;
    const write = this.#writers.stdout;
    write('# Failure details');
    for (let index = 0; index < diagnostics.length; index++) {
      const diagnostic = diagnostics[index];
      if (diagnostic === undefined) continue;
      write(`# ${index + 1}) ${tapName(diagnostic.title)}`);
      if (diagnostic.errors.length > 0) {
        write('# Error:');
        for (const error of diagnostic.errors) {
          const lines = isPreformattedError(error) ? error : formatErrorLines(error);
          for (const text of lines) for (const line of tapComment('#   ', text)) write(line);
        }
      }
      if (showOutput === 'failures') {
        const stdout = diagnostic.output.filter((entry) => entry.fd === 1);
        const stderr = diagnostic.output.filter((entry) => entry.fd === 2);
        if (stdout.length > 0) {
          write('# Captured stdout:');
          for (const entry of stdout)
            for (const line of tapComment('#   ', entry.text)) write(line);
        }
        if (stderr.length > 0) {
          write('# Captured stderr:');
          for (const entry of stderr)
            for (const line of tapComment('#   ', entry.text)) write(line);
        }
      }
      if (index < diagnostics.length - 1) write('#');
    }
  }

  writeLifecycleErrors(errors: readonly string[]): void {
    if (errors.length === 0) return;
    this.#writers.stdout('# Realm lifecycle errors');
    for (const error of errors) {
      for (const line of tapComment('# ', error)) this.#writers.stdout(line);
    }
  }

  writeLeaks(leaks: readonly { file: string; handles: string[] }[]): void {
    if (leaks.length === 0) return;
    this.#writers.stdout(`# leaked handles in ${leaks.length} file(s)`);
    for (const leak of leaks) {
      this.#writers.stdout(`# ${tapName(leak.file)}: ${leak.handles.join(' ')}`);
    }
  }
}

/**
 * Streaming JSON reporter for `fino test --json`.
 *
 * Collocates group emission, file/unattributed output records, and summary
 * construction over a `JsonArrayStream`.
 */
export class JsonTestReporter {
  readonly #stream: JsonArrayStream;
  readonly #fields: Record<string, unknown>;

  constructor(stream: JsonArrayStream, fields: Record<string, unknown> = {}) {
    this.#stream = stream;
    this.#fields = fields;
  }

  /**
   * The summary element for a command that failed before it could run any test,
   * such as on an invalid option.
   */
  static fatalSummary(
    error: unknown,
    extra: Record<string, unknown> = {},
  ): Record<string, unknown> {
    return {
      type: 'summary',
      schemaVersion: TEST_JSON_SCHEMA_VERSION,
      command: 'test',
      ok: false,
      bailOut: false,
      error: errorText(error),
      tests: 0,
      passed: 0,
      failed: 0,
      skipped: 0,
      loadFailures: [],
      lifecycleErrors: [],
      leaks: [],
      diagnostics: [],
      interrupted: false,
      signal: null,
      ...extra,
    };
  }

  static formatOutputRecord(record: { fd: number; text: string; origin?: string }): {
    fd: number;
    text: string;
    origin?: string;
  } {
    return record.origin === undefined
      ? { fd: record.fd, text: record.text }
      : { fd: record.fd, text: record.text, origin: record.origin };
  }

  redirect(writeLine: (line: string) => void): void {
    this.#stream.redirect(writeLine);
  }

  buildSummary(state: JsonRunState): Record<string, unknown> {
    return {
      type: 'summary',
      schemaVersion: TEST_JSON_SCHEMA_VERSION,
      ...this.#fields,
      ...state,
      interrupted: state.signal !== undefined,
      signal: state.signal ?? null,
      error: state.error ?? null,
    };
  }

  closeSummary(state: JsonRunState): void {
    this.#stream.close(this.buildSummary(state));
  }

  /**
   * Write one top-level group as a `group` element numbered after every point
   * already reported, and return how many synthetic failures it added.
   */
  writeGroup(entry: ReporterFileEntry, offset: number, showOutput: ShowOutputMode): number {
    const { result } = entry;
    const failed = groupResultFailed(entry);
    const diagnostics = result.diagnostics.map((diagnostic) => ({
      title: diagnostic.title,
      errors: diagnostic.errors,
      output:
        showOutput === 'never'
          ? []
          : diagnostic.output.map((record) => JsonTestReporter.formatOutputRecord(record)),
    }));
    if (result.error !== undefined) {
      diagnostics.push({
        title: `${entry.file.display} failed to load or run`,
        errors: [result.error.split('\n')],
        output: [],
      });
    }
    this.#stream.write({
      type: 'group',
      number: offset + 1,
      file: entry.file.display,
      name: groupDisplayName(entry),
      status: failed ? 'fail' : result.skipped > 0 && result.passed === 0 ? 'skip' : 'pass',
      tests: result.tests,
      passed: result.passed,
      failed: result.failed,
      skipped: result.skipped,
      cases: result.cases ?? [],
      diagnostics,
      output: result.output
        .filter((record) => record.tap !== true)
        .map((record) => JsonTestReporter.formatOutputRecord(record)),
      error: result.error ?? null,
    });
    return result.error === undefined ? 0 : 1;
  }

  writeFileOutput(file: string, records: readonly TestOutputRecord[]): void {
    if (records.length === 0) return;
    this.#stream.write({
      type: 'output',
      file,
      output: records.map((record) => JsonTestReporter.formatOutputRecord(record)),
    });
  }

  writeUnattributedOutput(captured: {
    stdout: CapturedOutputStream;
    stderr: CapturedOutputStream;
  }): void {
    const output: { fd: number; text: string }[] = [];
    for (const [fd, { text }] of [
      [1, captured.stdout],
      [2, captured.stderr],
    ] as const) {
      const lines = text.split('\n');
      if (lines.at(-1) === '') lines.pop();
      for (const line of lines) output.push({ fd, text: line });
    }
    if (output.length === 0 && !captured.stdout.truncated && !captured.stderr.truncated) return;
    this.#stream.write({
      type: 'output',
      file: null,
      output,
      truncated: captured.stdout.truncated || captured.stderr.truncated,
    });
  }
}
