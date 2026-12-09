/**
 * `fino test` lifecycle guarantees: every wait is bounded, every exit path
 * ends the `--json` array, late and leaked work is reported where it belongs,
 * and serial and parallel runs agree. Each case runs `fino test` in a child
 * process over a temporary project.
 */
import { describe, it } from 'fino:test/test';
import { DiskFileSystem } from 'fino:file';
import { Process, execPath } from 'fino:process';
import { timeout } from 'internal:runtime/loop';
import { runCli, withTempProject } from '../commands/cli-test-helpers.ts';

const MODES = [[], ['--parallel']];
const label = (mode: string[]) => mode.join(' ') || 'serial';
const normalise = (text: string) => text.replace(/^((?:# )*)# time .*$/gm, '$1# time <elapsed>');

async function readAll(stream: AsyncIterable<Uint8Array>): Promise<string> {
  const decoder = new TextDecoder();
  let text = '';
  for await (const chunk of stream) text += decoder.decode(chunk, { stream: true });
  return text + decoder.decode();
}

async function until(fs: DiskFileSystem, path: string, ms = 20_000): Promise<void> {
  const deadline = performance.now() + ms;
  while (
    !(await fs.lstat(path).then(
      () => true,
      () => false,
    ))
  ) {
    if (performance.now() > deadline) throw new Error(`${path} never appeared`);
    await timeout(10);
  }
}

describe('fino test lifecycle', () => {
  for (const [name, signo, code] of [
    ['SIGINT', 2, 130],
    ['SIGTERM', 15, 143],
  ] as const) {
    it(`ends the --json array with an interrupted summary on ${name}`, async (t) => {
      await withTempProject(
        {
          'hang.test.ts': [
            "import { test } from 'fino:test/test';",
            "import { DiskFileSystem } from 'fino:file';",
            "test('hangs', async () => {",
            "  await new DiskFileSystem().writeFile(new URL('./started', import.meta.url).pathname, new Uint8Array([1]));",
            '  await new Promise(() => {});',
            '});',
            '',
          ].join('\n'),
        },
        async (dir, fs) => {
          const proc = new Process(execPath, ['test', '--json', '--parallel', 'hang.test.ts'], {
            cwd: dir,
          });
          proc.stdin.close();
          const output = Promise.all([readAll(proc.stdout), readAll(proc.stderr), proc.wait()]);
          await until(fs, `${dir}/started`);
          proc.kill(signo);
          const [stdout, , result] = await output;
          t.equal(result.code, code, `exits 128 + ${signo}`);
          const elements = JSON.parse(stdout);
          t.ok(Array.isArray(elements), 'stdout is one JSON array');
          const summary = elements.at(-1);
          t.equal(summary.type, 'summary');
          t.equal(summary.ok, false);
          t.equal(summary.interrupted, true);
          t.equal(summary.signal, name);
        },
      );
    });
  }

  it('prints a valid --json array with an error summary for an invalid option', async (t) => {
    await withTempProject({}, async (dir) => {
      for (const args of [
        ['--json', '--bogus'],
        ['--bogus', '--json'],
      ]) {
        const { stdout, result } = await runCli(['test', ...args], { cwd: dir });
        t.notEqual(result.code, 0, `${args.join(' ')}: fails`);
        const elements = JSON.parse(stdout);
        t.equal(elements.length, 1, `${args.join(' ')}: only the summary`);
        t.equal(elements[0].type, 'summary');
        t.equal(elements[0].ok, false);
        t.equal(elements[0].interrupted, false);
        t.match(elements[0].error, /bogus/);
      }
    });
  });

  it('keeps output written after the last test, attributed to the group that scheduled it', async (t) => {
    await withTempProject(
      {
        'late.test.ts': [
          "import { test } from 'fino:test/test';",
          "import { writeLine } from 'internal:runtime/libc';",
          "test('schedules late output', (t) => {",
          "  setTimeout(() => writeLine(1, 'late stdout'), 50);",
          "  setTimeout(() => writeLine(2, 'late stderr'), 60);",
          '  t.ok(true);',
          '});',
          '',
        ].join('\n'),
      },
      async (dir) => {
        const runs = [];
        for (const mode of MODES) {
          const run = await runCli(['test', ...mode, 'late.test.ts'], { cwd: dir });
          runs.push(run);
          t.equal(run.result.code, 0, `${label(mode)}: passes`);
          const out = run.stdout.split('\n');
          const header = out.indexOf('# output from schedules late output after it finished:');
          t.ok(header > out.indexOf('ok 1 - schedules late output'), `${label(mode)}: header`);
          t.equal(out[header + 1], '# late stdout', `${label(mode)}: late stdout is kept`);
          t.equal(
            run.stderr,
            '# output from schedules late output after it finished:\nlate stderr\n',
            `${label(mode)}: late stderr is kept, introduced on stderr`,
          );
        }
        t.equal(normalise(runs[0]!.stdout), normalise(runs[1]!.stdout), 'stdout is identical');
        t.equal(runs[0]!.stderr, runs[1]!.stderr, 'stderr is identical');
        const json = await runCli(['test', '--json', 'late.test.ts'], { cwd: dir });
        const output = JSON.parse(json.stdout).find(
          (element: { type: string }) => element.type === 'output',
        );
        t.deepEqual(
          output.output,
          [
            { fd: 1, text: 'late stdout', origin: 'schedules late output' },
            { fd: 2, text: 'late stderr', origin: 'schedules late output' },
          ],
          'JSON names the origin of late output',
        );
      },
    );
  });

  it('reports leaked handles and fails the run in both modes', async (t) => {
    await withTempProject(
      {
        'leak.test.ts': [
          "import { test } from 'fino:test/test';",
          'setInterval(() => {}, 1_000);',
          "test('leaves a timer', (t) => t.ok(true));",
          '',
        ].join('\n'),
      },
      async (dir) => {
        const runs = [];
        for (const mode of MODES) {
          const run = await runCli(['test', ...mode, 'leak.test.ts'], { cwd: dir });
          runs.push(run);
          t.equal(run.result.code, 1, `${label(mode)}: a leak fails the run`);
          t.ok(
            run.stdout.includes(
              '# leaked handles: still alive 5000ms after the last test reported',
            ),
            `${label(mode)}: the leak is reported`,
          );
          t.match(run.stdout, /^# timers=1$/m, `${label(mode)}: the live handle is named`);
          t.match(run.stdout, /^# leaked handles in 1 file\(s\)$/m, `${label(mode)}: summarised`);
        }
        t.equal(normalise(runs[0]!.stdout), normalise(runs[1]!.stdout), 'stdout is identical');
        t.equal(runs[0]!.stderr, runs[1]!.stderr, 'stderr is identical');
        const json = await runCli(['test', '--json', 'leak.test.ts'], { cwd: dir });
        const summary = JSON.parse(json.stdout).at(-1);
        t.equal(summary.ok, false);
        t.deepEqual(summary.leaks, [{ file: 'leak.test.ts', handles: ['timers=1'] }]);
      },
    );
  });

  it('admits the next serial file while a finished one waits out its leak grace', async (t) => {
    // a's leaked interval looks for b's marker; it can only see it if b ran
    // while a was still inside its leak grace, before its Realm was stopped.
    await withTempProject(
      {
        'a.test.ts': [
          "import { test } from 'fino:test/test';",
          "import { DiskFileSystem } from 'fino:file';",
          'const fs = new DiskFileSystem();',
          "const path = (name: string) => new URL('./' + name, import.meta.url).pathname;",
          'setInterval(async () => {',
          "  if (await fs.lstat(path('b-ran')).then(() => true, () => false)) {",
          "    await fs.writeFile(path('overlapped'), new Uint8Array([1]));",
          '  }',
          '}, 10);',
          "test('a leaks', (t) => t.ok(true));",
          '',
        ].join('\n'),
        'b.test.ts': [
          "import { test } from 'fino:test/test';",
          "import { DiskFileSystem } from 'fino:file';",
          "test('b runs', async (t) => {",
          "  await new DiskFileSystem().writeFile(new URL('./b-ran', import.meta.url).pathname, new Uint8Array([1]));",
          '  t.ok(true);',
          '});',
          '',
        ].join('\n'),
      },
      async (dir, fs) => {
        const { result } = await runCli(['test', 'a.test.ts', 'b.test.ts'], { cwd: dir });
        t.equal(result.code, 1, 'the leak still fails the run');
        t.ok(
          await fs.lstat(`${dir}/overlapped`).then(
            () => true,
            () => false,
          ),
          'b ran while a was in its leak grace',
        );
      },
    );
  });

  it('fails lifecycle hooks that never settle instead of hanging', async (t) => {
    for (const hook of ['before', 'after', 'beforeEach', 'afterEach']) {
      await withTempProject(
        {
          'hook.test.ts': [
            "import { describe, it, before, after, beforeEach, afterEach } from 'fino:test/test';",
            "describe('hooked', () => {",
            `  ${hook}(() => new Promise(() => {}));`,
            "  it('runs', (t) => t.ok(true));",
            '});',
            '',
          ].join('\n'),
        },
        async (dir) => {
          const { stdout, result } = await runCli(['test', '--timeout', '300', 'hook.test.ts'], {
            cwd: dir,
          });
          t.equal(result.code, 1, `${hook}: fails`);
          t.match(
            stdout,
            new RegExp(`${hook}: hooked.*exceeded its 300ms timeout`),
            `${hook}: names the hook and its deadline`,
          );
        },
      );
    }
  });

  it('stops a child Realm that outlives the shutdown deadline and reports it', async (t) => {
    await withTempProject(
      {
        'child.ts': 'export default () => new Promise(() => {});\n',
        'stuck.test.ts': [
          "import { test } from 'fino:test/test';",
          "import { Realm } from 'fino:realm';",
          "test('leaves a call running', (t) => {",
          "  const realm = new Realm<() => Promise<void>>({ entry: new URL('./child.ts', import.meta.url).href });",
          '  realm.call().catch(() => {});',
          '  t.ok(true);',
          '});',
          '',
        ].join('\n'),
      },
      async (dir) => {
        for (const mode of MODES) {
          const { stdout, result } = await runCli(
            ['test', ...mode, '--timeout', '300', 'stuck.test.ts'],
            { cwd: dir },
          );
          t.equal(result.code, 1, `${label(mode)}: the stuck shutdown fails the run`);
          t.match(
            stdout,
            /stuck\.test\.ts shutdown failed: Error: a shutdown hook did not finish within 300ms and was forced to stop/,
            `${label(mode)}: the forced stop is reported`,
          );
        }
      },
    );
  });

  it('writes console output shaped like TAP as a comment', async (t) => {
    await withTempProject(
      {
        'inject.test.ts': [
          "import { test } from 'fino:test/test';",
          "test('logs TAP', (t) => {",
          "  console.log('not ok 99 - forged');",
          "  console.log('Bail out! forged');",
          '  t.ok(true);',
          '});',
          '',
        ].join('\n'),
      },
      async (dir) => {
        for (const mode of MODES) {
          const { stdout, result } = await runCli(
            ['test', ...mode, '--show-output=always', 'inject.test.ts'],
            { cwd: dir },
          );
          t.equal(result.code, 0, `${label(mode)}: passes`);
          const out = stdout.split('\n');
          t.notOk(out.includes('not ok 99 - forged'), `${label(mode)}: no forged point`);
          t.notOk(out.includes('Bail out! forged'), `${label(mode)}: no forged bail out`);
          t.ok(out.includes('# not ok 99 - forged'), `${label(mode)}: kept as a comment`);
        }
      },
    );
  });
});
