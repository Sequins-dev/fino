/**
 * `fino test --parallel` runs files concurrently but writes their output in
 * serial order.
 *
 * Each test Realm has virtual standard output: every byte it writes to stdout
 * or stderr is buffered with the group that wrote it and written, on the same
 * descriptor, when that group is reported. Ordering decides only when buffered
 * output is written; it must never serialize execution. Each case runs
 * `fino test` in a child process over a temporary project.
 */
import { describe, it } from 'fino:test/test';
import { runCli, withTempProject } from '../commands/cli-test-helpers.ts';

const WRITER = [
  "import { describe, it, test } from 'fino:test/test';",
  "import { stdout, stderr } from 'fino:process';",
  "import { createConsoleSink, createLogger } from 'fino:log';",
  "import { writeLine } from 'internal:runtime/libc';",
  "import { registerShutdownHook } from 'internal:shutdown';",
  'const encode = (text: string) => new TextEncoder().encode(text);',
  'const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));',
];

/** A file whose only group finishes after `b.test.ts`, writing every way it can. */
const SLOW_WRITER = [
  ...WRITER,
  "console.log('a load-time console');",
  "registerShutdownHook(() => writeLine(1, 'a shutdown stdout'));",
  "describe('a writes', () => {",
  "  it('a first', async (t) => {",
  '    await delay(400);',
  "    writeLine(1, 'a raw stdout');",
  "    writeLine(1, 'ok 1 - a fake point');",
  "    writeLine(2, 'a raw stderr');",
  "    await stdout().write(encode('a writer stdout\\na partial'));",
  '    await stdout().flush();',
  "    await stderr().write(encode('a writer stderr\\n'));",
  '    await stderr().flush();',
  "    const sink = createConsoleSink({ level: 'info' });",
  "    createLogger({ name: 'a' }).warn('a log warning');",
  '    sink.dispose();',
  "    console.log('a console stdout');",
  "    console.error('a console stderr');",
  '    t.ok(true);',
  '  });',
  '});',
  '',
].join('\n');

const FAST_WRITER = [
  ...WRITER,
  "test('b first', (t) => {",
  "  writeLine(1, 'b raw stdout');",
  "  writeLine(2, 'b raw stderr');",
  "  console.log('b console stdout');",
  '  t.ok(true);',
  '});',
  '',
].join('\n');

function lines(text: string): string[] {
  return text.split('\n');
}

/** Assert that `expected` appear in this order, each after the one before. */
function inOrder(
  t: { ok(value: unknown, message?: string): void },
  actual: string[],
  expected: string[],
  label: string,
): void {
  let at = -1;
  for (const line of expected) {
    const next = actual.indexOf(line, at + 1);
    t.ok(next > at, `${label}: ${JSON.stringify(line)} follows the line before it`);
    if (next > at) at = next;
  }
}

describe('fino test --parallel virtual output', () => {
  it('writes each Realm’s output with its group, in serial order and on its own descriptor', async (t) => {
    await withTempProject({ 'a.test.ts': SLOW_WRITER, 'b.test.ts': FAST_WRITER }, async (dir) => {
      const { stdout, stderr, result } = await runCli(
        ['test', '--parallel', '--show-output', 'always', 'a.test.ts', 'b.test.ts'],
        { cwd: dir },
      );
      t.equal(result.code, 0, 'the run passes');
      const out = lines(stdout);
      inOrder(
        t,
        out,
        [
          'TAP version 13',
          '# a load-time console',
          '# Subtest: a writes',
          '    1..1',
          '# a raw stdout',
          '# ok 1 - a fake point',
          '# a writer stdout',
          '# a console stdout',
          '    ok 1 - a first',
          'ok 1 - a writes',
          // An unterminated line ends with its group's output.
          '# a partial',
          '# a shutdown stdout',
          '# b raw stdout',
          '# b console stdout',
          'ok 2 - b first',
          '1..2',
        ],
        'stdout',
      );
      t.notOk(out.includes('ok 1 - a fake point'), 'TAP-shaped test output is commented out');
      t.notOk(stdout.includes('a raw stderr'), 'stderr output stays off stdout');
      t.notOk(stdout.includes('a log warning'), 'a warning log record stays off stdout');
      const err = lines(stderr);
      inOrder(
        t,
        err,
        ['a raw stderr', 'a writer stderr', '[error] a console stderr', 'b raw stderr'],
        'stderr',
      );
      t.ok(
        err.some((line) => line.includes('a log warning')),
        'fino:log sinks write through the virtual stderr',
      );
      t.notOk(/^# waiting/m.test(stderr), 'no waiting comments');
    });
  });

  it('keeps console capture semantics while still writing direct output', async (t) => {
    await withTempProject({ 'a.test.ts': SLOW_WRITER, 'b.test.ts': FAST_WRITER }, async (dir) => {
      for (const mode of ['failures', 'never']) {
        const { stdout, stderr, result } = await runCli(
          ['test', '--parallel', '--show-output', mode, 'a.test.ts', 'b.test.ts'],
          { cwd: dir },
        );
        t.equal(result.code, 0, `${mode}: the run passes`);
        t.notOk(stdout.includes('a console stdout'), `${mode}: passing console output is hidden`);
        t.notOk(stderr.includes('a console stderr'), `${mode}: passing console errors are hidden`);
        inOrder(
          t,
          lines(stdout),
          ['# a raw stdout', '# a writer stdout', 'ok 1 - a writes', '# b raw stdout'],
          `${mode} stdout`,
        );
        inOrder(t, lines(stderr), ['a raw stderr', 'a writer stderr'], `${mode} stderr`);
      }
    });
  });

  it('runs files concurrently while reporting them in serial order', async (t) => {
    // Every file waits at a barrier until all of them have started. Executing
    // files one at a time would leave the first waiting for files that never
    // start, failing it at the barrier deadline. After the barrier, files
    // finish in reverse order, so serial reporting must hold the later ones.
    const count = 4;
    const tree: Record<string, string> = {};
    for (let index = 0; index < count; index++) {
      tree[`${index}.test.ts`] = [
        "import { test } from 'fino:test/test';",
        "import { DiskFileSystem } from 'fino:file';",
        "import { env } from 'fino:process';",
        'const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));',
        `test('file ${index}', async (t) => {`,
        '  const fs = new DiskFileSystem();',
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
        `  await delay(${(count - 1 - index) * 150});`,
        `  console.log('file ${index} done');`,
        '  t.ok(true);',
        '});',
        '',
      ].join('\n');
    }
    await withTempProject(tree, async (dir, fs) => {
      await fs.mkdir(`${dir}/arrived`);
      const files = Object.keys(tree).sort();
      const { stdout, stderr, result } = await runCli(
        ['test', '--parallel', '--show-output', 'always', '--timeout', '30000', ...files],
        { cwd: dir, env: { BARRIER_DIR: dir } },
      );
      t.equal(result.code, 0, `every file met at the barrier: ${stdout}`);
      t.deepEqual(
        lines(stdout).filter((line) => /^(?:not )?ok \d+ - |^# file \d+ done$/.test(line)),
        [
          '# file 0 done',
          'ok 1 - file 0',
          '# file 1 done',
          'ok 2 - file 1',
          '# file 2 done',
          'ok 3 - file 2',
          '# file 3 done',
          'ok 4 - file 3',
        ],
        'results and output follow serial order although file 0 finished last',
      );
      t.notOk(/^# waiting/m.test(stderr), 'holding results writes no waiting comments');
    });
  });

  it('caps the output one test Realm retains and says how much it discarded', async (t) => {
    await withTempProject(
      {
        'loud.test.ts': [
          "import { test } from 'fino:test/test';",
          "import { writeLine } from 'internal:runtime/libc';",
          "test('writes past the limit', (t) => {",
          "  const line = 'x'.repeat(1023);",
          '  for (let i = 0; i < 1536; i++) writeLine(1, line);',
          '  t.ok(true);',
          '});',
          '',
        ].join('\n'),
      },
      async (dir) => {
        const { stdout, stderr, result } = await runCli(['test', '--parallel', 'loud.test.ts'], {
          cwd: dir,
        });
        t.equal(result.code, 0, 'the run passes');
        const kept = lines(stdout).filter((line) => line.startsWith('# xxx')).length;
        t.equal(kept, 1024, 'exactly the first MiB of output is kept');
        t.match(
          stderr,
          /loud\.test\.ts wrote more than 1048576 bytes of output; the rest is discarded/,
        );
        t.match(
          stderr,
          /loud\.test\.ts discarded 524288 bytes of output past the 1048576-byte limit/,
        );
        t.ok(stdout.includes('ok 1 - writes past the limit'), 'the result is still reported');
      },
    );
  });

  it('reports process Realm output that bypasses virtual output as unattributed', async (t) => {
    // A process Realm is a child process that inherits the host's stdout and
    // stderr, so no test Realm sees its bytes. The runner's process-boundary
    // capture keeps them out of the TAP stream and writes them after the last
    // group rather than dropping them.
    await withTempProject(
      {
        'child.ts':
          "console.log('process Realm stdout');\nconsole.error('process Realm stderr');\n",
        'noise.test.ts': [
          "import { test } from 'fino:test/test';",
          "import { Realm } from 'fino:realm';",
          "test('runs a process Realm', async (t) => {",
          "  const realm = new Realm({ entry: new URL('./child.ts', import.meta.url).href, process: true });",
          '  await realm.run();',
          '  t.ok(true);',
          '});',
          '',
        ].join('\n'),
      },
      async (dir) => {
        const { stdout, stderr, result } = await runCli(['test', '--parallel', 'noise.test.ts'], {
          cwd: dir,
        });
        t.equal(result.code, 0, 'the run passes');
        inOrder(
          t,
          lines(stdout),
          [
            'ok 1 - runs a process Realm',
            '# stdout not attributed to a test file (process Realms, Realms created by tests, or native writes):',
            '# process Realm stdout',
            '1..1',
          ],
          'stdout',
        );
        inOrder(
          t,
          lines(stderr),
          [
            '# stderr not attributed to a test file (process Realms, Realms created by tests, or native writes):',
            '[error] process Realm stderr',
          ],
          'stderr',
        );
      },
    );
  });
});
