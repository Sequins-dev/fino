/**
 * `fino test --json` streams one JSON array.
 *
 * stdout is `[`, one element per line with a `,` separator before every
 * element after the first, then `]`: a `group` element per top-level group as
 * it is reported, `output` elements for output outside any group, and a final
 * `summary`. Every exit path -- passing, failing, a Realm lifecycle bail-out,
 * a fatal command error, a run with no tests -- must leave stdout parseable as
 * a whole with `JSON.parse`. Each case runs `fino test` in a child process.
 */
import { describe, it } from 'fino:test/test';
import { execPath, Process } from 'fino:process';
import { runCli, withTempProject } from '../commands/cli-test-helpers.ts';

interface Element {
  type: 'group' | 'output' | 'summary';
  [key: string]: unknown;
}

function parse(t: { ok(value: unknown, message?: string): void }, stdout: string): Element[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch (error) {
    t.ok(false, `stdout is valid JSON: ${String(error)}\n${stdout}`);
    return [];
  }
  t.ok(Array.isArray(parsed), 'stdout is one JSON array');
  const elements = parsed as Element[];
  t.ok(elements.at(-1)?.type === 'summary', 'the summary is the last element');
  t.ok(
    elements.slice(0, -1).every((element) => element.type !== 'summary'),
    'there is exactly one summary',
  );
  return elements;
}

const groups = (elements: Element[]) => elements.filter((element) => element.type === 'group');

const TREE: Record<string, string> = {
  'a.test.ts': [
    "import { describe, it, test } from 'fino:test/test';",
    "import { writeLine } from 'internal:runtime/libc';",
    "import { registerShutdownHook } from 'internal:shutdown';",
    "registerShutdownHook(() => writeLine(1, 'a shutdown stdout'));",
    "describe('a outer', () => {",
    "  it('a passes', (t) => {",
    "    writeLine(1, 'a raw stdout');",
    "    writeLine(2, 'a raw stderr');",
    "    console.log('a console');",
    '    t.meta({ answer: 42n });',
    '    t.ok(true);',
    '  });',
    "  it('a skips', { skip: 'later' }, () => {});",
    "  it('a fails', (t) => {",
    "    console.log('a failing console');",
    "    t.equal(1, 2, 'a mismatch');",
    '  });',
    '});',
    "test('a second', (t) => t.ok(true));",
    '',
  ].join('\n'),
  'b.test.ts': "import './missing-module.ts';\n",
};

describe('fino test --json', () => {
  it('reports groups, tests, output, and failures as structured elements', async (t) => {
    await withTempProject(TREE, async (dir) => {
      for (const mode of [[], ['--parallel']]) {
        const label = mode.join(' ') || 'serial';
        const { stdout, stderr, result } = await runCli(
          ['test', '--json', ...mode, 'a.test.ts', 'b.test.ts'],
          { cwd: dir },
        );
        t.equal(result.code, 1, `${label}: a failing run exits nonzero`);
        const elements = parse(t, stdout);
        t.deepEqual(
          elements.map((element) => element.type),
          ['group', 'group', 'output', 'group', 'summary'],
          `${label}: groups, the file's trailing output, the load failure, then the summary`,
        );
        const [outer, second, trailing, broken, summary] = elements as Element[];
        t.equal(outer!.name, 'a outer');
        t.equal(outer!.number, 1);
        t.equal(outer!.file, 'a.test.ts');
        t.equal(outer!.status, 'fail');
        t.deepEqual(
          outer!.cases,
          [
            { path: ['a outer', 'a passes'], status: 'pass', metadata: { answer: '42' } },
            { path: ['a outer', 'a skips'], status: 'skip', skipReason: 'later' },
            { path: ['a outer', 'a fails'], status: 'fail' },
          ],
          `${label}: every test with its outcome; bigint metadata is a string`,
        );
        t.deepEqual(
          outer!.output,
          [
            { fd: 1, text: 'a raw stdout' },
            { fd: 2, text: 'a raw stderr' },
          ],
          `${label}: the group's own output, without TAP or captured console`,
        );
        const diagnostics = outer!.diagnostics as { title: string; output: unknown[] }[];
        t.equal(diagnostics.length, 1);
        t.equal(diagnostics[0]!.title, 'a outer > a fails');
        t.deepEqual(
          diagnostics[0]!.output,
          [{ fd: 1, text: 'a failing console' }],
          `${label}: a failing test's console output is in its diagnostic`,
        );
        t.equal(second!.number, 2);
        t.equal(second!.status, 'pass');
        t.deepEqual(trailing, {
          type: 'output',
          file: 'a.test.ts',
          output: [{ fd: 1, text: 'a shutdown stdout' }],
        });
        t.equal(broken!.number, 3);
        t.equal(broken!.status, 'fail');
        t.match(String(broken!.error), /Cannot resolve module '\.\/missing-module\.ts'/);
        t.equal(summary!.ok, false);
        t.equal(summary!.schemaVersion, 2);
        t.equal(summary!.reportOrder, 'serial');
        t.equal(summary!.tests, 3);
        t.equal(summary!.passed, 1);
        t.equal(summary!.failed, 2);
        t.equal(summary!.bailOut, false);
        t.equal(summary!.error, null);
        t.deepEqual(
          (summary!.loadFailures as { file: string }[]).map((failure) => failure.file),
          ['b.test.ts'],
        );
        t.notOk(stderr.includes('a raw stderr'), `${label}: test output stays in the elements`);
      }
    });
  });

  it('applies --show-output to captured console output', async (t) => {
    await withTempProject(TREE, async (dir) => {
      const always = parse(
        t,
        (await runCli(['test', '--json', '--show-output', 'always', 'a.test.ts'], { cwd: dir }))
          .stdout,
      );
      t.ok(
        (groups(always)[0]!.output as { text: string }[]).some((r) => r.text === 'a console'),
        'always: console output is with its group',
      );
      const never = parse(
        t,
        (await runCli(['test', '--json', '--show-output', 'never', 'a.test.ts'], { cwd: dir }))
          .stdout,
      );
      t.deepEqual(
        (groups(never)[0]!.diagnostics as { output: unknown[] }[])[0]!.output,
        [],
        'never: failure diagnostics carry no captured output',
      );
    });
  });

  it('writes a group before a later group finishes', async (t) => {
    // The later group waits until this test has read the earlier group's
    // element from stdout. Collecting the report until the end would leave it
    // waiting until its own deadline, failing it.
    await withTempProject(
      {
        'a.test.ts': "import { test } from 'fino:test/test';\ntest('first', (t) => t.ok(true));\n",
        'b.test.ts': [
          "import { test } from 'fino:test/test';",
          "import { DiskFileSystem } from 'fino:file';",
          "import { env } from 'fino:process';",
          "test('waits for the reader', async (t) => {",
          '  const fs = new DiskFileSystem();',
          '  const deadline = performance.now() + 20_000;',
          '  for (;;) {',
          '    try { await fs.stat(env.RELEASE_FILE!); break; } catch {}',
          "    if (performance.now() > deadline) throw new Error('never released');",
          '    await new Promise((resolve) => setTimeout(resolve, 10));',
          '  }',
          '  t.ok(true);',
          '});',
          '',
        ].join('\n'),
      },
      async (dir, fs) => {
        const release = `${dir}/release`;
        const proc = new Process(
          execPath,
          ['test', '--json', '--timeout', '30000', 'a.test.ts', 'b.test.ts'],
          { cwd: dir, env: { PATH: '/usr/bin:/bin', RELEASE_FILE: release } },
        );
        proc.stdin.close();
        const stderr = (async () => {
          for await (const _ of proc.stderr) {
          }
        })();
        let stdout = '';
        let released = false;
        for await (const chunk of proc.stdout) {
          stdout += new TextDecoder().decode(chunk);
          if (!released && stdout.includes('"name":"first"')) {
            t.notOk(stdout.includes('"type":"summary"'), 'the summary has not been written yet');
            await fs.writeFile(release, new Uint8Array([1]));
            released = true;
          }
        }
        await stderr;
        t.equal((await proc.wait()).code, 0, stdout);
        t.ok(released, 'the first group was read while the second was running');
        const elements = parse(t, stdout);
        t.deepEqual(
          groups(elements).map((group) => group.name),
          ['first', 'waits for the reader'],
        );
      },
    );
  });

  it('closes the array with a bail-out summary when a test Realm fails to shut down', async (t) => {
    await withTempProject(
      {
        'a.test.ts': [
          "import { test } from 'fino:test/test';",
          "import { registerShutdownHook } from 'internal:shutdown';",
          "registerShutdownHook(() => { throw new Error('shutdown boom'); });",
          "test('passes', (t) => t.ok(true));",
          '',
        ].join('\n'),
      },
      async (dir) => {
        const { stdout, result } = await runCli(['test', '--json', 'a.test.ts'], { cwd: dir });
        t.notEqual(result.code, 0, 'the run fails');
        const elements = parse(t, stdout);
        const summary = elements.at(-1)!;
        t.equal(summary.ok, false);
        t.equal(summary.bailOut, true);
        t.match(JSON.stringify(summary.lifecycleErrors), /shutdown boom/);
        t.equal(groups(elements)[0]?.status, 'pass', 'the group itself still passed');
      },
    );
  });

  it('closes the array with an error summary when the command fails before running', async (t) => {
    await withTempProject(
      { 'a.test.ts': TREE['a.test.ts']!, 'empty/README': 'none\n' },
      async (dir) => {
        for (const [label, args] of [
          ['unknown report order', ['--report-order=random', 'a.test.ts']],
          ['no test files', ['empty']],
        ] as const) {
          const { stdout, result } = await runCli(['test', '--json', ...args], { cwd: dir });
          t.notEqual(result.code, 0, `${label}: exits nonzero`);
          const elements = parse(t, stdout);
          t.equal(elements.length, 1, `${label}: only the summary`);
          t.equal(elements[0]!.ok, false, `${label}: not ok`);
          t.equal(typeof elements[0]!.error, 'string', `${label}: names the error`);
        }
      },
    );
  });

  it('follows --report-order', async (t) => {
    await withTempProject(
      {
        // The slow file finishes only once released: after the fast file's
        // group is on stdout, so completion order is fixed, not a race.
        'a-slow.test.ts': [
          "import { test } from 'fino:test/test';",
          "import { DiskFileSystem } from 'fino:file';",
          "import { env } from 'fino:process';",
          'const fs = new DiskFileSystem();',
          "test('slow', async (t) => {",
          '  const deadline = performance.now() + 20_000;',
          "  while (!(await fs.lstat(env.BARRIER_DIR + '/go').then(() => true, () => false))) {",
          "    if (performance.now() > deadline) throw new Error('never released');",
          '    await new Promise((resolve) => setTimeout(resolve, 10));',
          '  }',
          '  t.ok(true);',
          '});',
          '',
        ].join('\n'),
        'b-fast.test.ts':
          "import { test } from 'fino:test/test';\ntest('fast', (t) => t.ok(true));\n",
      },
      async (dir, fs) => {
        const files = ['a-slow.test.ts', 'b-fast.test.ts'];
        const go = `${dir}/go`;
        for (const [order, expected] of [
          ['serial', ['1 slow', '2 fast']],
          ['completion', ['1 fast', '2 slow']],
        ] as const) {
          await fs.unlink(go).catch(() => {});
          // Serial order withholds the fast group until the slow file reports,
          // so only completion order can wait for it.
          if (order === 'serial') await fs.writeFile(go, new Uint8Array([1]));
          let released = order === 'serial';
          const { stdout } = await runCli(
            ['test', '--json', '--parallel', `--report-order=${order}`, ...files],
            {
              cwd: dir,
              env: { BARRIER_DIR: dir },
              onStdout: async (text) => {
                if (released || !text.includes('"name":"fast"')) return;
                released = true;
                await fs.writeFile(go, new Uint8Array([1]));
              },
            },
          );
          const elements = parse(t, stdout);
          t.deepEqual(
            groups(elements).map((group) => `${group.number} ${group.name}`),
            expected,
            `${order}: groups are written and numbered in report order`,
          );
          t.equal(elements.at(-1)!.reportOrder, order);
        }
      },
    );
  });
});
