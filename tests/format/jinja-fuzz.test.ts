/**
 * Property test for fino:format/jinja's resource limits: seeded random
 * compositions of filters, operators, and methods over large inputs (see
 * fixtures/jinja-fuzz.ts) must each render within a wall-clock bound or
 * throw a JinjaError — never exhaust the heap, hang, or fail in a way the
 * engine did not anticipate.
 *
 * The cases render in a child process (fixtures/jinja-fuzz-worker.ts), so a
 * heap exhaustion kills the child and a hang stalls it, and the harness here
 * reports the case either happened on, instead of the test runner dying.
 *
 * CI runs a fixed seed and 600 cases (a few seconds). For a longer run, set
 * JINJA_FUZZ_CASES (and optionally JINJA_FUZZ_SEED):
 *
 *   JINJA_FUZZ_CASES=5000 JINJA_FUZZ_SEED=7 ./target/debug/fino test tests/format/jinja-fuzz.test.ts
 */
import { describe, it } from 'fino:test/test';
import { env, execPath, Process, SIGKILL } from 'fino:process';
import * as loop from 'internal:runtime/loop';
import { FILTERS, generateCases } from './fixtures/jinja-fuzz.ts';

const WORKER = new URL('./fixtures/jinja-fuzz-worker.ts', import.meta.url).pathname;
const NEWLINE = new Uint8Array([10]);
const STARTUP_MS = 30_000;

interface CaseResult {
  i: number;
  outcome: 'ok' | 'error' | 'escaped';
  ms: number;
  rssBytes: number;
  message: string;
}

interface Run {
  results: CaseResult[];
  /** Peak resident set size the worker reported on finishing, if it did. */
  peakRssBytes: number | null;
  /** The case that never finished within `caseTimeoutMs`, if one did not. */
  stalledCase: number | null;
  code: number | null;
  signal: number | null;
}

async function within<T>(promise: Promise<T>, ms: number): Promise<T | 'timeout'> {
  const timer = loop.timeout(ms);
  timer.unref();
  try {
    return await Promise.race([promise, timer.then(() => 'timeout' as const)]);
  } finally {
    timer.cancel();
  }
}

/**
 * Renders `count` cases from `seed` in a worker process. A case that takes
 * longer than `caseTimeoutMs` (the first, plus startup) gets the worker killed; the run reports it.
 */
async function runWorker(
  seed: number,
  count: number,
  caseTimeoutMs: number,
  selftest = '',
): Promise<Run> {
  const proc = new Process(execPath, ['run', WORKER, String(seed), String(count), selftest]);
  proc.stdin.close();
  const draining = (async () => {
    for await (const _ of proc.stderr);
  })();
  const decoder = new TextDecoder();
  const results: CaseResult[] = [];
  let peakRssBytes: number | null = null;
  let stalledCase: number | null = null;
  for (;;) {
    // The first case also covers the worker's startup, which a loaded
    // machine can slow far beyond one render.
    const limit = results.length === 0 ? caseTimeoutMs + STARTUP_MS : caseTimeoutMs;
    const line = await within(proc.stdout.readUntil(NEWLINE, 1 << 20), limit);
    if (line === 'timeout') {
      stalledCase = results.length;
      proc.kill(SIGKILL);
      break;
    }
    if (line === null) break;
    const record = JSON.parse(decoder.decode(line)) as
      | CaseResult
      | { done: true; rssBytes: number };
    if ('done' in record) peakRssBytes = record.rssBytes;
    else results.push(record);
  }
  const exit = await within(proc.wait(), 10_000);
  if (exit === 'timeout') {
    proc.kill(SIGKILL);
    throw new Error('fuzz worker did not exit after its output ended');
  }
  await within(draining, 5_000);
  return { results, peakRssBytes, stalledCase, code: exit.code, signal: exit.signal };
}

// Bounds generous enough for a loaded debug build: a render the limits stop
// takes well under a second.
const CASE_LIMIT_MS = 10_000;
const PEAK_RSS_LIMIT = 768 * 1024 * 1024;

describe('fino:format/jinja — resource-limit fuzzing', () => {
  it('renders or throws JinjaError for every random composition, within time and memory', async (t) => {
    const seed = Number(env.JINJA_FUZZ_SEED ?? 20261210);
    const count = Number(env.JINJA_FUZZ_CASES ?? 600);
    const cases = generateCases(seed, count);
    const run = await runWorker(seed, count, CASE_LIMIT_MS);
    const at = (i: number): string => `case ${i} of seed ${seed}: ${cases[i]}`;
    if (run.stalledCase !== null) t.fail(`hung past ${CASE_LIMIT_MS} ms: ${at(run.stalledCase)}`);
    else if (run.peakRssBytes === null)
      t.fail(
        `worker died (code ${run.code}, signal ${run.signal}) during ${at(run.results.length)}`,
      );
    t.equal(run.results.length, count, 'every case finished');
    for (const r of run.results) {
      if (r.outcome === 'escaped') t.fail(`not a clean JinjaError (${r.message}): ${at(r.i)}`);
      if (r.ms > CASE_LIMIT_MS) t.fail(`took ${r.ms} ms: ${at(r.i)}`);
    }
    t.ok(
      run.peakRssBytes !== null && run.peakRssBytes < PEAK_RSS_LIMIT,
      `peak RSS ${run.peakRssBytes} stays under ${PEAK_RSS_LIMIT}`,
    );
    // The run is only meaningful if the generator reaches the limits and
    // renders some cases to completion.
    const limited = run.results.filter((r) => /exceeded/.test(r.message)).length;
    const rendered = run.results.filter((r) => r.outcome === 'ok').length;
    t.ok(limited > count / 20, `${limited} cases hit a limit`);
    t.ok(rendered > count / 5, `${rendered} cases rendered`);
  });

  it('composes every filter the engine documents', (t) => {
    const all = generateCases(20261210, 600).join('\n');
    for (const name of FILTERS) t.ok(new RegExp(`\\|${name}\\b`).test(all), name);
  });

  it('reports a worker that exhausts its heap', async (t) => {
    const run = await runWorker(1, 3, CASE_LIMIT_MS, 'oom');
    t.equal(run.results.length, 1, 'the case before the failure was reported');
    t.equal(run.peakRssBytes, null, 'the worker never finished');
    t.ok(run.code !== 0 || run.signal !== null, 'the worker failed');
  });

  it('reports a case that hangs', async (t) => {
    const run = await runWorker(1, 3, 500, 'hang');
    t.equal(run.stalledCase, 1);
    t.equal(run.signal, SIGKILL);
  });
});
