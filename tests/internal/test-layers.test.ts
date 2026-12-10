import { describe, it } from 'fino:test/test';
import * as finoTest from 'fino:test/test';
import * as finoBench from 'fino:bench';
import * as testCore from 'internal:test/core';
import { TestRegistry, TestRunSession, TestTimeoutError } from 'internal:test/core';
import {
  JsonTestReporter,
  TEST_JSON_SCHEMA_VERSION,
  TapReporter,
  errorText,
  formatErrorLines,
  tapComment,
  tapName,
  unattributedLines,
  type PreparedTestDiagnostic,
} from 'internal:test/reporter';
import { resetBenchmarksForTest } from 'internal:test/bench-registry';
import { JsonArrayStream } from 'internal:json-array-stream';

describe('public test & bench module surfaces', () => {
  it('omits all underscore-prefixed internal hooks from fino:test', (t) => {
    const keys = Object.keys(finoTest);
    const underscored = keys.filter((key) => key.startsWith('_'));
    t.deepEqual(underscored, [], 'fino:test exports no underscore-prefixed hooks');
    for (const removed of [
      '_prepareRun',
      '_appendEntryOutput',
      '_runPreparedEntry',
      '_runPrepared',
      '_runActive',
    ]) {
      t.equal(
        (finoTest as Record<string, unknown>)[removed],
        undefined,
        `${removed} is not on fino:test`,
      );
      t.equal(
        typeof (testCore as Record<string, unknown>)[removed],
        'function',
        `${removed} lives on internal:test/core`,
      );
    }
  });

  it('omits _resetBenchmarksForTest from fino:bench', (t) => {
    const keys = Object.keys(finoBench);
    const underscored = keys.filter((key) => key.startsWith('_'));
    t.deepEqual(underscored, [], 'fino:bench exports no underscore-prefixed hooks');
    t.equal(
      (finoBench as Record<string, unknown>)['_resetBenchmarksForTest'],
      undefined,
      '_resetBenchmarksForTest is removed from fino:bench',
    );
    t.equal(typeof resetBenchmarksForTest, 'function');
  });
});

describe('internal:test/core TestRegistry & TestRunSession', () => {
  it('enforces suite/describe non-mixing rules in an isolated registry', (t) => {
    const registry = new TestRegistry();
    t.throws(() => registry.it('orphan', () => {}), /must be called inside describe/);
    t.throws(() => registry.before(() => {}), /must be called inside describe/);
    t.throws(
      () =>
        registry.suite('s', () => {
          registry.it('wrong', () => {});
        }),
      /must be called inside describe/,
    );
    t.throws(
      () =>
        registry.describe('d', () => {
          registry.test('wrong', () => {});
        }),
      /cannot be used inside describe/,
    );
  });

  it('executes lifecycle hooks, metadata, durations, skips, and sanitized failures', async (t) => {
    const registry = new TestRegistry();
    const order: string[] = [];
    registry.describe('alpha # group', () => {
      registry.before(() => {
        order.push('before');
      });
      registry.beforeEach(() => {
        order.push('beforeEach');
      });
      registry.afterEach(() => {
        order.push('afterEach');
      });
      registry.after(() => {
        order.push('after');
      });
      registry.it('passes with meta', (ctx) => {
        order.push('pass');
        ctx.meta({ tag: 'fast', count: 2 });
        ctx.equal(1 + 1, 2);
      });
      registry.it('skipped case', { skip: 'not#needed' }, () => {
        order.push('never');
      });
      registry.it('fails\nwith newline', (ctx) => {
        order.push('fail');
        ctx.equal(1, 2, 'mismatch\nline2');
      });
    });

    const lines: string[] = [];
    let tick = 100;
    const session = new TestRunSession({
      showOutput: 'failures',
      durations: true,
      timeout: 5_000,
      emit: (line) => lines.push(line),
      collectCases: true,
      now: () => (tick += 5),
    });

    await t.rejects(
      () => session.runStandalone(registry.take()),
      /1 test\(s\) failed/,
      'rejects when any test fails',
    );
    t.deepEqual(order, [
      'before',
      'beforeEach',
      'pass',
      'afterEach',
      'beforeEach',
      'fail',
      'afterEach',
      'after',
    ]);
    t.equal(lines[0], 'TAP version 13');
    t.ok(lines.some((line) => line.includes('# Subtest: alpha \\# group')));
    t.ok(lines.some((line) => line.includes('tag=fast, count=2, duration=')));
    t.ok(lines.some((line) => line.includes('# SKIP not\\#needed')));
    t.ok(lines.some((line) => line.includes('not ok 3 - fails\\nwith newline')));
    t.ok(
      lines.some((line) => line === '# 1) alpha \\# group > fails\\nwith newline'),
      'sanitizes failure detail title with tapName',
    );
    t.ok(
      lines.every((line) => !line.startsWith('line2')),
      'multiline error text stays prefixed as TAP comments',
    );
    t.equal(session.cases?.length, 3);
  });

  it('fails a hung leaf with TestTimeoutError', async (t) => {
    const registry = new TestRegistry();
    registry.test('slow', { timeoutMs: 25 }, async () => {
      await new Promise(() => {});
    });
    const lines: string[] = [];
    const session = new TestRunSession({
      showOutput: 'never',
      timeout: 1_000,
      emit: (line) => lines.push(line),
    });
    await t.rejects(() => session.runStandalone(registry.take()), /1 test\(s\) failed/);
    t.ok(lines.some((line) => line.includes('TestTimeoutError')));
    t.ok(new TestTimeoutError('x', 10).timeoutMs === 10);
  });
});

describe('internal:test/reporter TapReporter', () => {
  it('sanitizes TAP names and splits multi-line comments on LF, CRLF, and CR', (t) => {
    t.equal(tapName('a\\b#c\nd\re'), 'a\\\\b\\#c\\nd\\re');
    t.deepEqual(tapComment('# ', 'one\ntwo\r\nthree\rfour'), [
      '# one',
      '# two',
      '# three',
      '# four',
    ]);
  });

  it('renumbers TAP lines, comments non-TAP stdout, attributes origins, and forwards stderr', (t) => {
    const out: string[] = [];
    const err: string[] = [];
    const reporter = new TapReporter({
      stdout: (line = '') => out.push(line),
      stderr: (line = '') => err.push(line),
    });
    reporter.writeOutputRecords(
      [
        { fd: 1, text: 'ok 1 - first', tap: true },
        { fd: 1, text: 'not ok 99 - forged\nBail out! fake' },
        { fd: 1, text: 'late line', origin: 'prev#group' },
        { fd: 2, text: 'stderr msg', origin: 'prev#group' },
      ],
      4,
    );
    t.deepEqual(out, [
      'ok 5 - first',
      '# not ok 99 - forged',
      '# Bail out! fake',
      '# output from prev\\#group after it finished:',
      '# late line',
    ]);
    t.deepEqual(err, ['# output from prev\\#group after it finished:', 'stderr msg']);
  });

  it('formats unified failure details for both prepared and raw diagnostics', (t) => {
    const out: string[] = [];
    const reporter = new TapReporter({
      stdout: (line = '') => out.push(line),
      stderr: () => {},
    });
    const prepared: PreparedTestDiagnostic = {
      title: 'suite#1\nnext',
      errors: [['first line\nsecond line']],
      output: [
        { fd: 1, text: 'out1\nout2' },
        { fd: 2, text: 'err1' },
      ],
    };
    const raw = {
      title: 'raw#2',
      errors: [new AggregateError([new Error('boom'), 'plain'], '2 failed')],
      output: [{ fd: 1 as const, text: 'ignored-when-never' }],
    };
    reporter.writeFailureDetails([prepared, raw], 'failures');
    t.equal(out[0], '# Failure details');
    t.equal(out[1], '# 1) suite\\#1\\nnext');
    t.ok(out.includes('#   first line'));
    t.ok(out.includes('#   second line'));
    t.ok(out.includes('# Captured stdout:'));
    t.ok(out.includes('#   out1'));
    t.ok(out.includes('#   out2'));
    t.ok(out.includes('# Captured stderr:'));
    t.ok(out.includes('#   err1'));
    t.ok(out.includes('# 2) raw\\#2'));
    t.ok(out.some((line) => line.includes('threw plain')));

    t.equal(errorText(new Error('abc')).includes('abc'), true);
    t.equal(errorText('raw-str'), 'raw-str');
    t.deepEqual(formatErrorLines('oops'), ['threw oops']);
    t.deepEqual(unattributedLines('stdout', { text: 'hello\n', truncated: true }), [
      '# stdout not attributed to a test file (native writes that bypassed virtual output):',
      '# hello',
      '# stdout not attributed to a test file was truncated',
    ]);
  });
});

describe('internal:test/reporter JsonTestReporter', () => {
  it('streams group, output, and summary elements as valid JSON', (t) => {
    const chunks: string[] = [];
    const stream = new JsonArrayStream((line) => chunks.push(line));
    const reporter = new JsonTestReporter(stream, { command: 'test', parallel: true });

    const addedPass = reporter.writeGroup(
      {
        file: { display: 'tests/a.test.ts' },
        result: {
          name: 'suite a',
          output: [
            { fd: 1, text: 'ok 1 - suite a', tap: true },
            { fd: 1, text: 'hello' },
          ],
          diagnostics: [],
          tests: 1,
          passed: 1,
          failed: 0,
          skipped: 0,
          cases: [{ path: ['suite a', 'works'], status: 'pass' }],
        },
      },
      0,
      'failures',
    );
    t.equal(addedPass, 0);

    const addedErr = reporter.writeGroup(
      {
        file: { display: 'tests/b.test.ts' },
        result: {
          output: [],
          diagnostics: [],
          tests: 0,
          passed: 0,
          failed: 0,
          skipped: 0,
          error: 'SyntaxError: boom',
        },
      },
      1,
      'never',
    );
    t.equal(addedErr, 1);

    reporter.writeFileOutput('tests/a.test.ts', [{ fd: 1, text: 'trailing', origin: 'suite a' }]);
    reporter.writeUnattributedOutput({
      stdout: { text: 'raw out\n', truncated: false },
      stderr: { text: '', truncated: true },
    });
    reporter.closeSummary({
      ok: false,
      bailOut: false,
      tests: 2,
      passed: 1,
      failed: 1,
      skipped: 0,
      loadFailures: [{ file: 'tests/b.test.ts', error: 'SyntaxError: boom' }],
      lifecycleErrors: [],
      leaks: [],
      diagnostics: [],
      durationMs: 12.5,
    });

    const parsed = JSON.parse(chunks.join('\n')) as Array<Record<string, unknown>>;
    t.equal(parsed.length, 5);
    t.equal(parsed[0]?.type, 'group');
    t.equal(parsed[0]?.status, 'pass');
    t.deepEqual(parsed[0]?.output, [{ fd: 1, text: 'hello' }]);
    t.equal(parsed[1]?.status, 'fail');
    t.equal(parsed[1]?.error, 'SyntaxError: boom');
    t.equal(parsed[2]?.type, 'output');
    t.equal(parsed[2]?.file, 'tests/a.test.ts');
    t.equal(parsed[3]?.type, 'output');
    t.equal(parsed[3]?.file, null);
    t.equal(parsed[3]?.truncated, true);
    t.equal(parsed[4]?.type, 'summary');
    t.equal(parsed[4]?.schemaVersion, TEST_JSON_SCHEMA_VERSION);
    t.equal(parsed[4]?.ok, false);

    const fatal = JsonTestReporter.fatalSummary(new Error('bad flag'), { signal: 'SIGINT' });
    t.equal(fatal.type, 'summary');
    t.equal(fatal.ok, false);
    t.equal(fatal.signal, 'SIGINT');
  });
});
