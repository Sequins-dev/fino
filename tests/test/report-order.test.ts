/**
 * `fino test --report-order=<serial|completion>` decides only when a finished
 * file's buffered output is written.
 *
 * `serial`, the default, writes files in discovery order and is byte-identical
 * to a run without `--parallel`. `completion` writes each file as one
 * contiguous block as soon as its Realm completes, numbering root points in
 * the order written. Admission and execution are the same in both. Each case
 * runs `fino test` in a child process over a temporary project.
 */
import { describe, it } from 'fino:test/test';
import { runCli, withTempProject } from '../commands/cli-test-helpers.ts';

const HEADER = [
  "import { describe, it, test } from 'fino:test/test';",
  "import { writeLine } from 'internal:runtime/libc';",
  "import { registerShutdownHook } from 'internal:shutdown';",
  "import { DiskFileSystem } from 'fino:file';",
  "import { env } from 'fino:process';",
  'const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));',
  'const fs = new DiskFileSystem();',
  // With B_DONE set, the slow file holds its first test until the test running
  // `fino test` has seen the fast file's block on stdout and created B_DONE: a
  // barrier the runner's own output closes, so the fast file is written first
  // without relying on timing. Unset (serial runs), nothing waits.
  'async function untilFastFileWritten() {',
  '  if (env.B_DONE === undefined) return;',
  '  const deadline = performance.now() + 20_000;',
  '  while (!(await fs.lstat(env.B_DONE).then(() => true, () => false))) {',
  "    if (performance.now() > deadline) throw new Error('the fast file was never written');",
  '    await delay(10);',
  '  }',
  '}',
];

/** A slow first file and a fast second one, each writing output in every slot. */
const TREE: Record<string, string> = {
  'a-slow.test.ts': [
    ...HEADER,
    "writeLine(1, 'a load-time stdout');",
    "registerShutdownHook(() => writeLine(1, 'a shutdown stdout'));",
    "describe('a group', () => {",
    "  it('a waits', async (t) => {",
    '    await untilFastFileWritten();',
    "    writeLine(1, 'a raw stdout');",
    "    writeLine(2, 'a raw stderr');",
    '    t.ok(true);',
    '  });',
    "  it('a nested fails', (t) => t.equal(1, 2, 'a mismatch'));",
    '});',
    "test('a second group', (t) => {",
    "  writeLine(1, 'a second stdout');",
    '  t.ok(true);',
    '});',
    '',
  ].join('\n'),
  'b-fast.test.ts': [
    ...HEADER,
    "writeLine(1, 'b load-time stdout');",
    "registerShutdownHook(() => writeLine(1, 'b shutdown stdout'));",
    "describe('b group', () => {",
    "  it('b passes', (t) => {",
    "    writeLine(1, 'b raw stdout');",
    "    writeLine(2, 'b raw stderr');",
    '    t.ok(true);',
    '  });',
    '});',
    '',
  ].join('\n'),
};

const FILES = ['a-slow.test.ts', 'b-fast.test.ts'];

const normalise = (text: string) => text.replace(/^((?:# )*)# time .*$/gm, '$1# time <elapsed>');

const lines = (text: string) => text.split('\n');

/** The root-level TAP points, in the order written. */
function rootPoints(stdout: string): { ok: boolean; number: number; name: string }[] {
  const points = [];
  for (const line of lines(stdout)) {
    const match = /^(not )?ok (\d+) - (.*)$/.exec(line);
    if (match !== null) {
      points.push({ ok: match[1] === undefined, number: Number(match[2]), name: match[3]! });
    }
  }
  return points;
}

/**
 * Assert the stream is valid TAP 13 at the root: one version line first, root
 * points numbered 1..N in the order written, and exactly one `1..N` plan,
 * after the last point.
 */
function assertValidRootTap(
  t: {
    ok(value: unknown, message?: string): void;
    equal(a: unknown, b: unknown, m?: string): void;
  },
  stdout: string,
  label: string,
): void {
  const all = lines(stdout);
  t.equal(all[0], 'TAP version 13', `${label}: version line first`);
  const points = rootPoints(stdout);
  t.ok(
    points.every((point, index) => point.number === index + 1),
    `${label}: root points are numbered in the order written`,
  );
  const plans = all.filter((line) => /^1\.\.\d+$/.test(line));
  t.equal(plans.length, 1, `${label}: one root plan`);
  t.equal(plans[0], `1..${points.length}`, `${label}: the plan counts every root point`);
  const lastPoint = all.findLastIndex((line) => /^(?:not )?ok \d+ - /.test(line));
  t.ok(all.indexOf(plans[0]!) > lastPoint, `${label}: the plan follows the last point`);
}

describe('fino test --report-order', () => {
  it('writes a fast later file before a slow earlier one, each as one block', async (t) => {
    await withTempProject(TREE, async (dir, fs) => {
      let released = false;
      const { stdout, stderr, result } = await runCli(
        ['test', '--parallel', '--report-order=completion', ...FILES],
        {
          cwd: dir,
          env: { B_DONE: `${dir}/b-done` },
          onStdout: async (text) => {
            if (released || !text.includes('\n# b shutdown stdout\n')) return;
            released = true;
            await fs.writeFile(`${dir}/b-done`, new Uint8Array([1]));
          },
        },
      );
      t.equal(result.code, 1, 'the run fails on the nested failure');
      assertValidRootTap(t, stdout, 'completion');
      t.deepEqual(
        rootPoints(stdout).map((point) => `${point.ok ? 'ok' : 'not ok'} ${point.name}`),
        ['ok b group', 'not ok a group', 'ok a second group'],
        'the fast file is written first, renumbered from 1',
      );
      const out = lines(stdout);
      const block = (first: string, last: string) => {
        const start = out.indexOf(first);
        const end = out.indexOf(last);
        t.ok(start >= 0 && end > start, `${first} .. ${last} is present in order`);
        return out.slice(start, end + 1);
      };
      // Each file's lines, from its load-time output to its shutdown output,
      // with nothing from the other file in between.
      const b = block('# b load-time stdout', '# b shutdown stdout');
      t.notOk(
        b.some((line) => line.includes('a ')),
        'the fast file’s block holds none of the slow file’s lines',
      );
      t.ok(b.includes('ok 1 - b group'), 'the fast file’s point is inside its block');
      const a = block('# a load-time stdout', '# a shutdown stdout');
      t.notOk(
        a.some((line) => line.includes('b ')),
        'the slow file’s block holds none of the fast file’s lines',
      );
      for (const expected of [
        '    1..2',
        '    ok 1 - a waits',
        '    not ok 2 - a nested fails',
        'not ok 2 - a group',
        '# a second stdout',
        'ok 3 - a second group',
      ]) {
        t.ok(a.includes(expected), `the slow file’s block keeps ${JSON.stringify(expected)}`);
      }
      t.ok(
        stderr.indexOf('b raw stderr') < stderr.indexOf('a raw stderr'),
        'stderr follows the same file order',
      );
      t.match(stdout, /\n# tests 3\n# pass {2}2\n/, 'the summary counts every point');
    });
  });

  it('keeps serial order byte-identical to a run without --parallel', async (t) => {
    await withTempProject(TREE, async (dir) => {
      const serial = await runCli(['test', ...FILES], { cwd: dir });
      assertValidRootTap(t, serial.stdout, 'serial');
      t.deepEqual(
        rootPoints(serial.stdout).map((point) => point.name),
        ['a group', 'a second group', 'b group'],
        'files are written in discovery order',
      );
      for (const args of [
        ['--parallel'],
        ['--parallel', '--report-order=serial'],
        ['--parallel', '--ordered'],
        ['--ordered'],
        // Without --parallel one file runs at a time, so completion is serial.
        ['--report-order=completion'],
      ]) {
        const run = await runCli(['test', ...args, ...FILES], { cwd: dir });
        const label = args.join(' ');
        t.equal(run.result.code, serial.result.code, `${label}: exits alike`);
        t.equal(normalise(run.stdout), normalise(serial.stdout), `${label}: stdout matches`);
        const warning = args.includes('--ordered')
          ? '[error] fino test: --ordered is deprecated; use --report-order=serial\n'
          : '';
        t.equal(run.stderr, warning + serial.stderr, `${label}: stderr matches`);
      }
    });
  });

  it('keeps execution concurrent in completion order', async (t) => {
    // The barrier proof from the serial-order suite: every file waits until all
    // have started, so running them one at a time would fail at the deadline.
    // After it, file N waits for its own release, which this test grants only
    // once file N + 1's block is on stdout. Files finish in reverse order by a
    // chain the runner's own output closes, not by timing.
    const count = 4;
    const tree: Record<string, string> = {};
    for (let index = 0; index < count; index++) {
      tree[`${index}.test.ts`] = [
        "import { test } from 'fino:test/test';",
        "import { DiskFileSystem } from 'fino:file';",
        "import { env } from 'fino:process';",
        'const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));',
        'const fs = new DiskFileSystem();',
        'const exists = (path: string) => fs.lstat(path).then(() => true, () => false);',
        `test('file ${index}', async (t) => {`,
        "  const dir = env.BARRIER_DIR + '/arrived';",
        `  await fs.writeFile(dir + '/${index}', new Uint8Array([1]));`,
        '  const deadline = performance.now() + 20_000;',
        '  let arrived = 0;',
        '  for (;;) {',
        '    arrived = (await (await fs.dir(dir)).entries()).length;',
        `    if (arrived >= ${count}) break;`,
        "    if (performance.now() > deadline) throw new Error('only ' + arrived + ' files started');",
        '    await delay(10);',
        '  }',
        `  while (!(await exists(env.BARRIER_DIR + '/go/${index}'))) {`,
        "    if (performance.now() > deadline) throw new Error('never released');",
        '    await delay(10);',
        '  }',
        '  t.ok(true);',
        '});',
        '',
      ].join('\n');
    }
    await withTempProject(tree, async (dir, fs) => {
      await fs.mkdir(`${dir}/arrived`);
      await fs.mkdir(`${dir}/go`);
      await fs.writeFile(`${dir}/go/${count - 1}`, new Uint8Array([1]));
      const released = new Set<number>();
      const files = Object.keys(tree).sort();
      const { stdout, result } = await runCli(
        ['test', '--parallel', '--report-order=completion', '--timeout', '30000', ...files],
        {
          cwd: dir,
          env: { BARRIER_DIR: dir },
          // Release the previous file once this one's root point is written.
          onStdout: async (text) => {
            for (const match of text.matchAll(/^ok \d+ - file (\d+)$/gm)) {
              const next = Number(match[1]) - 1;
              if (next < 0 || released.has(next)) continue;
              released.add(next);
              await fs.writeFile(`${dir}/go/${next}`, new Uint8Array([1]));
            }
          },
        },
      );
      t.equal(result.code, 0, `every file met at the barrier: ${stdout}`);
      assertValidRootTap(t, stdout, 'barrier');
      t.deepEqual(
        rootPoints(stdout).map((point) => `${point.number} ${point.name}`),
        ['1 file 3', '2 file 2', '3 file 1', '4 file 0'],
        'files are written as they complete',
      );
    });
  });

  it('rejects an unknown order and --ordered with completion order', async (t) => {
    await withTempProject(TREE, async (dir) => {
      const unknown = await runCli(['test', '--report-order=random', ...FILES], { cwd: dir });
      t.notEqual(unknown.result.code, 0);
      t.match(unknown.stderr, /Invalid --report-order value "random"/);
      const both = await runCli(['test', '--ordered', '--report-order=completion', ...FILES], {
        cwd: dir,
      });
      t.notEqual(both.result.code, 0);
      t.match(both.stderr, /--ordered is a deprecated alias for --report-order=serial/);
    });
  });
});
