/**
 * Renders the fuzz cases of tests/format/jinja-fuzz.test.ts in a separate
 * process, so a render that exhausts the heap or never returns kills or
 * stalls this process rather than the test runner.
 *
 * Usage: fino run jinja-fuzz-worker.ts <seed> <count> [selftest]
 *
 * Prints one JSON line per case, synchronously, after it finishes:
 * `{"i":0,"outcome":"ok"|"error"|"escaped","ms":12,"message":"…"}`, then
 * `{"done":true,"rssBytes":…}`. An `escaped` outcome is a failure the engine
 * did not turn into a JinjaError, or a JavaScript allocation failure it
 * wrapped in one: either means a limit was bypassed. `selftest` is `oom` or
 * `hang`, which after the first case exhausts the heap or spins forever, so
 * the test can prove the harness catches both.
 */
import { DiskFileSystem } from 'fino:file';
import { compileJinja, JinjaError } from 'fino:format/jinja';
import { argv, os, processStats } from 'fino:process';
import { generateCases } from './jinja-fuzz.ts';

const fs = new DiskFileSystem();
const decoder = new TextDecoder();

/**
 * Peak resident set size for this worker process.
 *
 * On Linux, `getrusage(RUSAGE_SELF).ru_maxrss` (behind `processStats().rssBytes`)
 * inherits the parent's peak RSS across `fork`/`vfork` + `execve`, so a worker
 * spawned by `fino test --parallel` would report the test runner's peak RSS.
 * `/proc/self/status`'s `VmHWM` resets on `execve` and tracks only this worker.
 */
async function workerPeakRssBytes(): Promise<number> {
  if (os === 'linux') {
    try {
      const text = decoder.decode(await fs.readFile('/proc/self/status'));
      const match = /^VmHWM:\s*(\d+)\s*kB$/m.exec(text);
      if (match) return Number(match[1]) * 1024;
    } catch {
      // Fall back to getrusage below if procfs is unavailable.
    }
  }
  return processStats().rssBytes;
}

const [seed, count, selftest = ''] = argv.slice(
  argv.findIndex((arg) => arg.endsWith('jinja-fuzz-worker.ts')) + 1,
);
const cases = generateCases(Number(seed), Number(count));

// Engine failures that mean memory ran out or a guard was missing, even
// when wrapped in a JinjaError.
const ESCAPED = /Invalid (string|array|typed array) length|out of memory|allocation failed/i;

for (let i = 0; i < cases.length; i++) {
  const source = cases[i]!;
  if (i === 1 && selftest === 'oom') {
    const hoard: unknown[] = [];
    while (hoard.length >= 0) hoard.push(new Array(1 << 20).fill(i));
  }
  if (i === 1 && selftest === 'hang') while (Date.now() > 0);
  const started = Date.now();
  let outcome = 'ok';
  let message = '';
  try {
    compileJinja(source).render();
  } catch (error) {
    message = error instanceof Error ? error.message : String(error);
    outcome = error instanceof JinjaError && !ESCAPED.test(message) ? 'error' : 'escaped';
  }
  console.log(
    JSON.stringify({
      i,
      outcome,
      ms: Date.now() - started,
      rssBytes: await workerPeakRssBytes(),
      message,
    }),
  );
}
console.log(JSON.stringify({ done: true, rssBytes: await workerPeakRssBytes() }));
