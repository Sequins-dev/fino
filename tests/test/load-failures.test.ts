/**
 * `fino test` must fail, and say why, when a test file cannot run.
 *
 * A file with an unresolved import rejected with `undefined`, and the serial
 * runner treated that value as "no failure": the whole run printed nothing and
 * exited zero, silencing every sibling file. Each case runs `fino test` in a
 * child process over fixtures named `.fixture.ts`, which the suite's own glob
 * does not collect, and checks the serial and parallel runners agree.
 *
 * Serial runs and `--parallel --ordered` report root entries in argument order.
 * Plain `--parallel` streams them in completion order by design, so against it
 * only the entries, plan, and counts must agree, not their numbering.
 */
import { describe, it } from 'fino:test/test';
import { Process, execPath } from 'fino:process';

const decoder = new TextDecoder();
const FIXTURES = new URL('./fixtures/load-failures/', import.meta.url).pathname;
const BAD_IMPORT = `${FIXTURES}bad-import.fixture.ts`;
const THROWS_UNDEFINED = `${FIXTURES}throws-undefined.fixture.ts`;
const PASSING = `${FIXTURES}passing.fixture.ts`;
const SLOW_PASSING = `${FIXTURES}slow-sibling.fixture.ts`;
const MODES = [[], ['--parallel']] as const;

interface RunResult {
  code: number;
  output: string;
}

async function collect(stream: AsyncIterable<Uint8Array>): Promise<string> {
  let text = '';
  for await (const chunk of stream) text += decoder.decode(chunk, { stream: true });
  return text;
}

async function runTests(mode: readonly string[], ...paths: string[]): Promise<RunResult> {
  const proc = new Process(execPath, ['test', ...mode, ...paths]);
  proc.stdin.close();
  const [stdout, stderr, result] = await Promise.all([
    collect(proc.stdout),
    collect(proc.stderr),
    proc.wait(),
  ]);
  return { code: result.code ?? -1, output: stdout + stderr };
}

/** Root TAP result lines and summary counts, which both runners must agree on. */
function plan(output: string): string[] {
  return output
    .split('\n')
    .filter((line) => /^(?:not )?ok \d+ - |^# (?:tests|pass|fail) /.test(line))
    .map((line) => line.trimEnd());
}

/** Root entries without their completion-dependent TAP numbers, plus the plan and counts. */
function entries(output: string): string[] {
  const lines = output.split('\n').map((line) => line.trimEnd());
  const results = lines
    .filter((line) => /^(?:not )?ok \d+ - /.test(line))
    .map((line) => line.replace(/^((?:not )?ok) \d+ - /, '$1 - '))
    .sort();
  return [...results, ...lines.filter((line) => /^1\.\.\d+$|^# (?:tests|pass|fail) /.test(line))];
}

describe('fino test load failures', () => {
  for (const mode of MODES) {
    const label = mode.length === 0 ? 'serial' : 'parallel';

    it(`${label}: fails and names an unresolved import and its importer`, async (t) => {
      const { code, output } = await runTests(mode, BAD_IMPORT);
      t.notEqual(code, 0, 'exits nonzero');
      t.ok(
        output.includes("Cannot find module 'fino:no-such-module-exists'"),
        'names the specifier',
      );
      t.ok(output.includes('bad-import.fixture.ts'), 'names the importing file');
    });

    it(`${label}: fails when a file throws undefined`, async (t) => {
      const { code, output } = await runTests(mode, THROWS_UNDEFINED);
      t.notEqual(code, 0, 'exits nonzero');
      t.ok(
        output.includes('throws-undefined.fixture.ts failed to load or run'),
        'reports the file as a failed entry',
      );
    });

    it(`${label}: runs and reports siblings of a broken file`, async (t) => {
      const { code, output } = await runTests(mode, BAD_IMPORT, PASSING, THROWS_UNDEFINED);
      t.notEqual(code, 0, 'exits nonzero');
      t.ok(/^ok \d+ - sibling/m.test(output), 'the passing sibling still runs');
      t.ok(output.includes('# pass  1'), 'and is counted');
      t.ok(output.includes('# fail  2'), 'both broken files are counted as failures');
    });

    it(`${label}: still passes a file that is fine`, async (t) => {
      const { code, output } = await runTests(mode, PASSING);
      t.equal(code, 0, 'exits zero');
      t.ok(output.includes('# pass  1'), 'and reports the assertion it ran');
    });
  }

  it('reports the same plan and counts from both runners', async (t) => {
    // The slow sibling settles after the broken file claimed behind it, so
    // completion order and argument order differ on every run.
    const files = [BAD_IMPORT, SLOW_PASSING, THROWS_UNDEFINED];
    const [serial, ordered, streamed] = await Promise.all([
      runTests([], ...files),
      runTests(['--parallel', '--ordered'], ...files),
      runTests(['--parallel'], ...files),
    ]);
    const serialPlan = plan(serial!.output);
    t.deepEqual(
      serialPlan,
      [
        `not ok 1 - ${BAD_IMPORT} failed to load or run`,
        'ok 2 - slow sibling',
        `not ok 3 - ${THROWS_UNDEFINED} failed to load or run`,
        '# tests 3',
        '# pass  1',
        '# fail  2',
      ],
      'serial reports root entries in argument order',
    );
    t.deepEqual(plan(ordered!.output), serialPlan, '--ordered matches serial exactly');
    t.deepEqual(
      entries(streamed!.output),
      entries(serial!.output),
      'completion order reports the same entries, plan, and counts',
    );
  });

  it('fails when nothing matches rather than passing vacuously', async (t) => {
    const { code } = await runTests([], `${FIXTURES}no-such-file-*.fixture.ts`);
    t.notEqual(code, 0, 'exits nonzero');
  });
});
