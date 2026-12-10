/**
 * `fino test --parallel` must report in the same order as a serial run.
 *
 * Execution overlaps across file Realms, so the first file's groups can finish
 * after later files'. Reporting in completion order produced a stream whose
 * root entries moved between runs and could not be diffed against serial
 * output. Each case runs `fino test` in a child process over `.fixture.ts`
 * files, which the suite's own glob does not collect.
 */
import { describe, it } from 'fino:test/test';
import { Process, execPath } from 'fino:process';

const decoder = new TextDecoder();
const FIXTURES = new URL('./fixtures/ordering/', import.meta.url).pathname;
const SLOW = `${FIXTURES}a-slow.fixture.ts`;
const FAST = `${FIXTURES}b-fast.fixture.ts`;
const HOLD = `${FIXTURES}hold.fixture.ts`;

interface RunResult {
  code: number;
  stdout: string;
  stderr: string;
}

async function collect(stream: AsyncIterable<Uint8Array>): Promise<string> {
  let text = '';
  for await (const chunk of stream) text += decoder.decode(chunk, { stream: true });
  return text;
}

async function runTests(args: readonly string[]): Promise<RunResult> {
  const proc = new Process(execPath, ['test', ...args]);
  proc.stdin.close();
  const [stdout, stderr, result] = await Promise.all([
    collect(proc.stdout),
    collect(proc.stderr),
    proc.wait(),
  ]);
  return { code: result.code ?? -1, stdout, stderr };
}

/** The TAP document from a run. */
async function tap(args: readonly string[]): Promise<string> {
  return (await runTests(args)).stdout;
}

/** Root point names, in the order a TAP run wrote them. */
function rootNames(output: string): string[] {
  return output
    .split('\n')
    .map((line) => /^(?:not )?ok \d+ - (.*)$/.exec(line)?.[1])
    .filter((name): name is string => name !== undefined);
}

/**
 * Everything before the summary, minus the root plan line.
 *
 * A serial run knows its plan up front; a parallel run admits files in a
 * rolling window and emits the plan at the end, as TAP 13 allows. Timing and
 * failure-detail stack frames legitimately differ, so the summary is compared
 * by count only.
 */
function body(output: string): string[] {
  const lines = output.split('\n');
  const end = lines.findIndex((line) => line.startsWith('# tests '));
  return lines.slice(0, end < 0 ? lines.length : end).filter((line) => !/^1\.\.\d+$/.test(line));
}

function counts(output: string): string[] {
  return output.split('\n').filter((line) => /^# (?:tests|pass|fail|skip) /.test(line));
}

/**
 * Structural TAP problems: at every nesting depth, points must be numbered
 * 1..n in order, and each document or subtest needs exactly one plan that
 * matches n. Returns an empty list for a well-formed stream.
 */
function tapProblems(output: string): string[] {
  const problems: string[] = [];
  interface Level {
    points: number;
    plan: number | null;
  }
  const stack: Level[] = [{ points: 0, plan: null }];
  const close = (depth: number): void => {
    while (stack.length - 1 > depth) {
      const level = stack.pop()!;
      if (level.plan !== level.points) {
        problems.push(`depth ${stack.length}: plan ${level.plan} for ${level.points} points`);
      }
    }
  };
  for (const line of output.split('\n')) {
    const indent = /^( *)/.exec(line)![1]!.length;
    const text = line.slice(indent);
    if (text === '' || text.startsWith('#')) continue;
    if (indent % 4 !== 0) {
      problems.push(`misaligned line: ${JSON.stringify(line)}`);
      continue;
    }
    const depth = indent / 4;
    const point = /^(?:not )?ok (\d+) - /.exec(text);
    const plan = /^1\.\.(\d+)$/.exec(text);
    if (point === null && plan === null) {
      if (depth === 0 && /^(?:TAP version 13|Bail out!)/.test(text)) continue;
      problems.push(`unexpected line: ${JSON.stringify(line)}`);
      continue;
    }
    // A point closes the subtests nested beneath it; a plan only opens one.
    if (point !== null) close(depth);
    while (stack.length - 1 < depth) stack.push({ points: 0, plan: null });
    const level = stack[depth]!;
    if (point !== null) {
      level.points++;
      if (Number(point[1]) !== level.points) {
        problems.push(`depth ${depth}: point ${point[1]} where ${level.points} was expected`);
      }
    } else if (level.plan !== null) {
      problems.push(`depth ${depth}: second plan 1..${plan![1]}`);
    } else {
      level.plan = Number(plan![1]);
    }
  }
  close(0);
  const root = stack[0]!;
  if (root.plan !== root.points) problems.push(`root: plan ${root.plan} for ${root.points} points`);
  return problems;
}

describe('fino test --parallel report order', () => {
  it('reports a slow first file before later files that finished first', async (t) => {
    const files = [SLOW, FAST];
    const [serial, parallel] = await Promise.all([
      runTests(files),
      runTests(['--parallel', ...files]),
    ]);
    t.equal(parallel.code, serial.code, 'both runners exit with the same status');
    t.deepEqual(
      body(parallel.stdout),
      body(serial.stdout),
      'TAP body matches serial line for line',
    );
    t.deepEqual(counts(parallel.stdout), counts(serial.stdout), 'summary counts match');
    t.deepEqual(
      parallel.stdout.split('\n').filter((line) => /^(?:not )?ok \d+ - /.test(line)),
      [
        'ok 1 - a slow outer',
        'ok 2 - a second group',
        'not ok 3 - b fast outer',
        'ok 4 - b second group',
      ],
      'root entries keep file then registration order',
    );
  });

  it('keeps nested subtests, separators, and plans under their parent', async (t) => {
    const output = await tap(['--parallel', FAST, SLOW]);
    const lines = output.split('\n');
    const start = lines.indexOf('# Subtest: b fast outer');
    t.deepEqual(
      lines.slice(start, start + 10),
      [
        '# Subtest: b fast outer',
        '    1..2',
        '    ok 1 - b first',
        '    # Subtest: b nested',
        '        1..1',
        '        not ok 1 - b nested fails',
        '    ',
        '    not ok 2 - b nested',
        '',
        'not ok 1 - b fast outer',
      ],
      'the nested separator is passed through rather than turned into a comment',
    );
  });

  for (const mode of [[], ['--parallel'], ['--parallel', '--ordered']] as const) {
    it(`TAP reporter emits well-formed TAP (${mode.join(' ') || 'serial'})`, async (t) => {
      const output = await tap([...mode, SLOW, FAST]);
      t.deepEqual(tapProblems(output), [], 'numbering and plans are consistent');
      t.ok(output.includes('\n1..4\n'), 'root plan covers every top-level group');
    });
    it(`JSON reporter streams groups in TAP order (${mode.join(' ') || 'serial'})`, async (t) => {
      const expected = rootNames(await tap([...mode, SLOW, FAST]));
      const elements = JSON.parse((await runTests(['--json', ...mode, SLOW, FAST])).stdout) as {
        type: string;
        number?: number;
        name?: string;
        tests?: number;
      }[];
      const groups = elements.filter((element) => element.type === 'group');
      t.deepEqual(
        groups.map((group) => group.name),
        expected,
        'one group element per root point, in order',
      );
      t.deepEqual(
        groups.map((group) => group.number),
        [1, 2, 3, 4],
        'groups are numbered like root points',
      );
      t.equal(elements.at(-1)?.type, 'summary', 'the summary is the last element');
      t.equal(elements.at(-1)?.tests, 4, 'the summary counts every group');
    });
  }

  it('holds finished results without progress comments', async (t) => {
    // b-fast finishes, including a failure, while the hold fixture is still
    // running; nothing about that wait may be written to either stream.
    const files = ['--timeout', '4000', HOLD, FAST];
    const [serial, parallel] = await Promise.all([
      runTests(files),
      runTests(['--parallel', ...files]),
    ]);
    t.equal(parallel.code, serial.code, 'both runners exit with the same status');
    t.notOk(/^# waiting/m.test(parallel.stderr), 'no waiting comment on stderr');
    t.notOk(/^# waiting/m.test(parallel.stdout), 'no waiting comment on stdout');
    t.deepEqual(body(parallel.stdout), body(serial.stdout), 'stdout still matches serial');
  });

  it('reports serial report order in the JSON summary by default', async (t) => {
    for (const mode of [[], ['--parallel']] as const) {
      const { stdout } = await runTests(['--json', ...mode, FAST]);
      const summary = (JSON.parse(stdout) as { reportOrder?: unknown }[]).at(-1);
      t.equal(summary?.reportOrder, 'serial', mode.join(' ') || 'serial');
    }
  });
});
