/**
 * `fino test` and `fino test --parallel` write the same bytes.
 *
 * Both modes run each file in its own test Realm, buffer that Realm's output,
 * and write it in serial order, so the only difference between them is how
 * many files run at once. The `# time` summary line is the one line whose
 * value depends on timing; each case normalises it before comparing.
 */
import { describe, it } from 'fino:test/test';
import { runCli, withTempProject } from '../commands/cli-test-helpers.ts';

const HEADER = [
  "import { describe, it, test } from 'fino:test/test';",
  "import { execPath, Process, stdout, stderr } from 'fino:process';",
  "import { writeLine } from 'internal:runtime/libc';",
  'const encode = (text: string) => new TextEncoder().encode(text);',
  'const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));',
];

const TREE: Record<string, string> = {
  'child.ts': "console.log('child stdout');\nconsole.error('child stderr');\n",
  // Runs first and finishes last, so the parallel run must hold every later file.
  'a-slow.test.ts': [
    ...HEADER,
    "console.log('a load-time console');",
    "describe('a outer', () => {",
    "  describe('a inner', () => {",
    "    it('a waits', async (t) => {",
    '      await delay(300);',
    "      writeLine(1, 'a raw stdout');",
    "      writeLine(2, 'a raw stderr');",
    "      console.log('a console stdout');",
    "      console.error('a console stderr');",
    "      await stdout().write(encode('a writer stdout\\n'));",
    '      await stdout().flush();',
    "      await stderr().write(encode('a writer stderr\\n'));",
    '      await stderr().flush();',
    '      t.ok(true);',
    '    });',
    "    it('a skipped', { skip: 'not yet' }, () => {});",
    '  });',
    "  it('a fails', (t) => {",
    "    console.log('a failing console');",
    "    t.equal(1, 2, 'a mismatch');",
    '  });',
    '});',
    '',
  ].join('\n'),
  'b-child.test.ts': [
    ...HEADER,
    "test('b forwards a child process', async (t) => {",
    "  const child = new Process(execPath, ['run', new URL('./child.ts', import.meta.url).pathname]);",
    '  child.stdin.close();',
    '  for await (const chunk of child.stdout) await stdout().write(chunk);',
    '  for await (const chunk of child.stderr) await stderr().write(chunk);',
    '  await stdout().flush();',
    '  await stderr().flush();',
    '  t.equal((await child.wait()).code, 0);',
    '});',
    "test('b later', { skip: true }, () => {});",
    '',
  ].join('\n'),
  'c-broken.test.ts': "import './missing-module.ts';\n",
  'd-fast.test.ts': [
    ...HEADER,
    "writeLine(1, 'd load-time stdout');",
    "test('d passes', (t) => {",
    "  writeLine(1, 'd raw stdout');",
    "  writeLine(2, 'd raw stderr');",
    '  t.ok(true);',
    '});',
    '',
  ].join('\n'),
};

const normalise = (text: string) => text.replace(/^((?:# )*)# time .*$/gm, '$1# time <elapsed>');

describe('fino test mode parity', () => {
  for (const show of ['failures', 'always', 'never']) {
    it(`writes identical stdout and stderr with and without --parallel (--show-output ${show})`, async (t) => {
      await withTempProject(TREE, async (dir) => {
        const args = ['test', '--show-output', show, '.'];
        const serial = await runCli(args, { cwd: dir });
        const parallel = await runCli([...args.slice(0, 1), '--parallel', ...args.slice(1)], {
          cwd: dir,
        });
        t.equal(serial.result.code, 1, 'the serial run fails');
        t.equal(parallel.result.code, serial.result.code, 'both modes exit alike');
        t.equal(normalise(parallel.stdout), normalise(serial.stdout), 'stdout matches');
        t.equal(parallel.stderr, serial.stderr, 'stderr matches');
        // Guard against vacuous equality: the tree's contents reached the run.
        for (const expected of [
          'not ok 1 - a outer',
          'ok 2 - b forwards a child process',
          'ok 3 - b later # SKIP',
          'not ok 4 - ',
          'ok 5 - d passes',
          '# d raw stdout',
          '# child stdout',
        ]) {
          t.ok(serial.stdout.includes(expected), `stdout includes ${JSON.stringify(expected)}`);
        }
        t.ok(serial.stderr.includes('child stderr'), 'child stderr is captured');
        t.ok(serial.stderr.includes('d raw stderr'), 'direct stderr is captured');
        t.match(serial.stdout, /\n1\.\.5\n\n# tests 5\n/, 'one plan, after every point');
      });
    });
  }
});
