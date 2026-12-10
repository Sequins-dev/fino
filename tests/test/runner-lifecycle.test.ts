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
    // a keeps an interval alive until it sees b's marker, then clears it.
    // That can only happen if b was admitted while a was still inside its
    // leak grace. The grace is raised to 60 s so the outcome does not depend
    // on how fast b starts: a runner that held b back until a's Realm exited
    // would see a leak after 60 s instead.
    await withTempProject(
      {
        'a.test.ts': [
          "import { test } from 'fino:test/test';",
          "import { DiskFileSystem } from 'fino:file';",
          'const fs = new DiskFileSystem();',
          "const path = (name: string) => new URL('./' + name, import.meta.url).pathname;",
          'const id = setInterval(async () => {',
          "  if (await fs.lstat(path('b-ran')).then(() => true, () => false)) {",
          '    clearInterval(id);',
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
        const { result, stdout } = await runCli(['test', 'a.test.ts', 'b.test.ts'], {
          cwd: dir,
          env: { FINO_TEST_LEAK_GRACE_MS: '60000' },
        });
        t.equal(result.code, 0, stdout);
        t.notOk(stdout.includes('leaked handles'), 'a cleaned up inside its grace');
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

  it('escapes names, skip reasons, and failure titles so they cannot forge TAP', async (t) => {
    await withTempProject(
      {
        'forge.test.ts': [
          "import { describe, it, test } from 'fino:test/test';",
          "describe('grp\\nnot ok 77 - injected group', () => {",
          "  it('case\\nok 99 - injected case\\nBail out! inj', (t) => t.equal(1, 2));",
          "  it('# hash', { skip: 'reason\\nnot ok 66 - injected skip' }, () => {});",
          "  it('back\\\\slash', { skip: 'a # b' }, () => {});",
          '});',
          "describe('skipped\\nnot ok 55 - injected', { skip: 'why\\nBail out! skip' }, () => {",
          "  it('inner', () => {});",
          '});',
          '',
        ].join('\n'),
      },
      async (dir) => {
        const runs = [];
        for (const mode of MODES) {
          const run = await runCli(['test', ...mode, 'forge.test.ts'], { cwd: dir });
          runs.push(run);
          t.equal(run.result.code, 1, `${label(mode)}: the real failure fails the run`);
          const out = run.stdout.split('\n');
          for (const forged of [
            /^\s*not ok 77 /,
            /^\s*ok 99 /,
            /^\s*not ok 66 /,
            /^\s*not ok 55 /,
            /^\s*Bail out!/,
          ]) {
            t.notOk(
              out.some((line) => forged.test(line)),
              `${label(mode)}: no line matches ${forged}${'\n' + run.stdout}`,
            );
          }
          t.deepEqual(
            out.filter((line) => /^(?:not )?ok \d+ - /.test(line)),
            [
              'not ok 1 - grp\\nnot ok 77 - injected group',
              'ok 2 - skipped\\nnot ok 55 - injected # SKIP why\\nBail out! skip',
            ],
            `${label(mode)}: only the real root points`,
          );
          t.ok(out.includes('# Subtest: grp\\nnot ok 77 - injected group'), 'subtest name');
          t.ok(
            out.includes('    not ok 1 - case\\nok 99 - injected case\\nBail out! inj'),
            'test name',
          );
          t.ok(
            out.includes('    ok 2 - \\# hash # SKIP reason\\nnot ok 66 - injected skip'),
            'a # in a name is not a directive, and the reason is escaped',
          );
          t.ok(out.includes('    ok 3 - back\\\\slash # SKIP a \\# b'), 'backslash and # escaped');
          t.ok(
            out.includes(
              '# 1) grp\\nnot ok 77 - injected group > case\\nok 99 - injected case\\nBail out! inj',
            ),
            `${label(mode)}: the failure title is escaped`,
          );
        }
        t.equal(normalise(runs[0]!.stdout), normalise(runs[1]!.stdout), 'stdout is identical');
      },
    );
  });

  it('charges output from work an earlier group left running to that group', async (t) => {
    await withTempProject(
      {
        'leftover.test.ts': [
          "import { test } from 'fino:test/test';",
          "import { writeLine } from 'internal:runtime/libc';",
          'let chatter: ReturnType<typeof setInterval> | undefined;',
          'let written = 0;',
          "test('A leaves work running', (t) => {",
          '  chatter = setInterval(() => {',
          "    writeLine(1, 'x'.repeat(65536));",
          '    written++;',
          '  }, 1);',
          '  t.ok(true);',
          '});',
          "test('B fails after it', async (t) => {",
          // Wait for A's work to pass the 1 MiB leftover allowance (16 writes),
          // however slowly the runner schedules it.
          '  const deadline = performance.now() + 20_000;',
          '  while (written < 24) {',
          "    if (performance.now() > deadline) throw new Error('A wrote only ' + written);",
          '    await new Promise((resolve) => setTimeout(resolve, 5));',
          '  }',
          "  writeLine(1, 'B OWN OUTPUT LINE');",
          '  clearInterval(chatter);',
          "  throw new Error('B fails');",
          '});',
          '',
        ].join('\n'),
      },
      async (dir) => {
        for (const mode of MODES) {
          const { stdout, result } = await runCli(['test', ...mode, 'leftover.test.ts'], {
            cwd: dir,
          });
          t.equal(result.code, 1, `${label(mode)}: B fails`);
          const out = stdout.split('\n');
          t.ok(out.includes('# B OWN OUTPUT LINE'), `${label(mode)}: B keeps its own output`);
          t.ok(
            out.indexOf('# B OWN OUTPUT LINE') < out.indexOf('not ok 2 - B fails after it'),
            `${label(mode)}: inside B's block`,
          );
          t.notOk(
            /discarded \d+ bytes of output in this test group/.test(stdout),
            `${label(mode)}: B is not blamed for A's output`,
          );
          t.ok(
            out.includes(
              '# leftover.test.ts: output from A leaves work running after it finished past 1048576 bytes is discarded',
            ),
            `${label(mode)}: A's allowance is the one that runs out`,
          );
          t.ok(
            /^# leftover\.test\.ts discarded \d+ bytes of output from A leaves work running after it finished$/m.test(
              stdout,
            ),
            `${label(mode)}: and A is named for what was discarded`,
          );
        }
      },
    );
  });

  it('writes native stderr no test owned as one block after the whole report', async (t) => {
    await withTempProject(
      {
        'native.test.ts': [
          "import { test } from 'fino:test/test';",
          "import { dlopen } from 'fino:ffi';",
          "import { LIBC } from 'internal:io/platform';",
          "const libc = dlopen(LIBC, { write: { parameters: ['i32', 'buffer', 'usize'], result: 'isize' } });",
          'const raw = (text: string) => {',
          '  const bytes = new TextEncoder().encode(text);',
          '  libc.symbols.write(2, bytes.buffer, bytes.byteLength);',
          '};',
          "test('writes past virtual output', (t) => {",
          "  raw('native one\\nnative two\\n');",
          '  t.ok(true);',
          '});',
          '',
        ].join('\n'),
      },
      async (dir) => {
        const merged: string[] = [];
        for (const mode of MODES) {
          // Both descriptors into one pipe, as a CI log or a terminal sees them.
          const proc = new Process(
            '/bin/sh',
            ['-c', `"$0" test ${mode.join(' ')} native.test.ts 2>&1`, execPath],
            { cwd: dir },
          );
          proc.stdin.close();
          const [out, , result] = await Promise.all([
            readAll(proc.stdout),
            readAll(proc.stderr),
            proc.wait(),
          ]);
          t.equal(result.code, 0, `${label(mode)}: passes`);
          const lines = out.split('\n');
          const header = lines.indexOf(
            '# stderr not attributed to a test file (native writes that bypassed virtual output):',
          );
          const time = lines.findIndex((line) => line.startsWith('# time  '));
          t.ok(time >= 0 && header > time, `${label(mode)}: after the summary${'\n' + out}`);
          t.deepEqual(
            lines.slice(header, header + 3),
            [lines[header], 'native one', 'native two'],
            `${label(mode)}: one contiguous block`,
          );
          merged.push(normalise(out));
        }
        t.equal(merged[0], merged[1], 'the merged stream is identical in both modes');
      },
    );
  });

  it('bounds late shutdown hooks registered during leak grace in both modes', async (t) => {
    await withTempProject(
      {
        'late-hang.test.ts': [
          "import { test } from 'fino:test/test';",
          "import { registerShutdownHook } from 'internal:shutdown';",
          "test('registers a hanging shutdown hook after completion', (t) => {",
          '  setTimeout(() => {',
          '    registerShutdownHook(() => new Promise(() => {}));',
          '  }, 30);',
          '  t.ok(true);',
          '});',
          '',
        ].join('\n'),
        'late-hook-leak.test.ts': [
          "import { test } from 'fino:test/test';",
          "import { registerShutdownHook } from 'internal:shutdown';",
          "test('late shutdown hook leaks a timer', (t) => {",
          '  setTimeout(() => {',
          '    registerShutdownHook(() => {',
          '      setInterval(() => {}, 1_000);',
          '    });',
          '  }, 30);',
          '  t.ok(true);',
          '});',
          '',
        ].join('\n'),
      },
      async (dir) => {
        const hangRuns = [];
        for (const mode of MODES) {
          const started = performance.now();
          const run = await runCli(['test', ...mode, '--timeout', '300', 'late-hang.test.ts'], {
            cwd: dir,
            env: { FINO_TEST_LEAK_GRACE_MS: '200' },
          });
          const elapsed = performance.now() - started;
          hangRuns.push(run);
          t.equal(run.result.code, 1, `${label(mode)}: hanging late hook fails the run`);
          t.ok(
            elapsed < 10_000,
            `${label(mode)}: fails at hook timeout rather than waiting for stall threshold (${Math.round(elapsed)}ms)`,
          );
          t.match(
            run.stdout,
            /late-hang\.test\.ts shutdown failed: Error: a shutdown hook did not finish within 300ms/,
            `${label(mode)}: reports the late shutdown timeout`,
          );
        }
        t.equal(
          normalise(hangRuns[0]!.stdout),
          normalise(hangRuns[1]!.stdout),
          'late shutdown timeout stdout matches in both modes',
        );

        const leakRuns = [];
        for (const mode of MODES) {
          const run = await runCli(['test', ...mode, 'late-hook-leak.test.ts'], {
            cwd: dir,
            env: { FINO_TEST_LEAK_GRACE_MS: '200' },
          });
          leakRuns.push(run);
          t.equal(run.result.code, 1, `${label(mode)}: handle leaked by late hook fails the run`);
          t.match(run.stdout, /^# timers=1$/m, `${label(mode)}: names the leaked timer`);
          t.match(run.stdout, /^# leaked handles in 1 file\(s\)$/m, `${label(mode)}: summarised`);
        }
        t.equal(
          normalise(leakRuns[0]!.stdout),
          normalise(leakRuns[1]!.stdout),
          'late hook leak stdout matches in both modes',
        );
      },
    );
  });

  it('reports leaked server sockets alongside passing sibling files in both modes', async (t) => {
    await withTempProject(
      {
        'a-server-leak.test.ts': [
          "import { test } from 'fino:test/test';",
          "import { serve } from 'fino:net/http';",
          "test('leaves an http server listening', (t) => {",
          "  serve(() => new Response('ok'), { port: 0 });",
          '  t.ok(true);',
          '});',
          '',
        ].join('\n'),
        'b-clean.test.ts': [
          "import { test } from 'fino:test/test';",
          "test('clean sibling runs and passes', (t) => t.ok(true));",
          '',
        ].join('\n'),
      },
      async (dir) => {
        const runs = [];
        for (const mode of MODES) {
          const run = await runCli(['test', ...mode, 'a-server-leak.test.ts', 'b-clean.test.ts'], {
            cwd: dir,
            env: { FINO_TEST_LEAK_GRACE_MS: '200' },
          });
          runs.push(run);
          t.equal(run.result.code, 1, `${label(mode)}: server leak fails the run`);
          t.ok(
            run.stdout.includes('ok 1 - leaves an http server listening'),
            `${label(mode)}: first file reported`,
          );
          t.ok(
            run.stdout.includes('ok 2 - clean sibling runs and passes'),
            `${label(mode)}: sibling file still ran`,
          );
          t.match(run.stdout, /^# reads=1$/m, `${label(mode)}: names the leaked server read`);
          t.match(
            run.stdout,
            /^# a-server-leak\.test\.ts: reads=1$/m,
            `${label(mode)}: summary names the leaking file`,
          );
        }
        t.equal(normalise(runs[0]!.stdout), normalise(runs[1]!.stdout), 'stdout is identical');
        t.equal(runs[0]!.stderr, runs[1]!.stderr, 'stderr is identical');
      },
    );
  });

  it('reports leaked handles from files with zero registered tests in every report order', async (t) => {
    await withTempProject(
      {
        'empty-leak.test.ts': 'setInterval(() => {}, 1_000);\n',
      },
      async (dir) => {
        for (const mode of MODES) {
          for (const order of ['serial', 'completion'] as const) {
            const run = await runCli(
              ['test', ...mode, `--report-order=${order}`, 'empty-leak.test.ts'],
              {
                cwd: dir,
                env: { FINO_TEST_LEAK_GRACE_MS: '200' },
              },
            );
            t.equal(
              run.result.code,
              1,
              `${label(mode)} (${order}): zero-test file leak fails the run`,
            );
            t.match(run.stdout, /^# timers=1$/m, `${label(mode)} (${order}): names the timer`);
            t.match(
              run.stdout,
              /^# empty-leak\.test\.ts: timers=1$/m,
              `${label(mode)} (${order}): summarised`,
            );
          }
        }
      },
    );
  });
});
