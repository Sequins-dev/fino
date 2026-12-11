/**
 * Benchmarks for fino:jobs (enqueue, claim, process, and wait throughput).
 *
 * Gates cleanly when SQLite is unavailable.
 *
 * Run with: ./target/release/fino bench benchmarks/jobs.bench.ts
 */
import { Jobs } from 'fino:jobs';
import { task, type Task } from 'fino:task';
import { sqliteAvailable } from 'fino:database/sqlite';
import { bench } from 'fino:bench';

const echoTask = task({
  name: 'bench-echo',
  run: async (input: { n: number }) => input.n * 2,
});

if (!sqliteAvailable) {
  console.log('SKIP: libsqlite3 not found; Jobs benchmarks were not registered');
} else {
  bench('jobs queue throughput (:memory:)', (b) => {
    b.measure('push() single job (no worker)', {
      setup: () => Jobs.open({ path: ':memory:' }),
      async fn(jobs) {
        await jobs.push('bench-echo', { n: 21 });
      },
      teardown: (jobs) => jobs.stop(),
    });

    b.measure('push() + inline process + wait() round trip', {
      async setup() {
        const jobs = await Jobs.open({ path: ':memory:', pollIntervalMs: 5 });
        await jobs.process({ tasks: [echoTask as unknown as Task], concurrency: 4 });
        return jobs;
      },
      async fn(jobs) {
        const job = await jobs.push('bench-echo', { n: 21 });
        const done = await jobs.wait(job.id);
        if (done.result !== 42) throw new Error(`unexpected job result: ${String(done.result)}`);
      },
      teardown: (jobs) => jobs.stop(),
    });

    b.measure('push 16 jobs + concurrent completion', {
      async setup() {
        const jobs = await Jobs.open({ path: ':memory:', pollIntervalMs: 5 });
        await jobs.process({ tasks: [echoTask as unknown as Task], concurrency: 8 });
        return jobs;
      },
      async fn(jobs) {
        const pushed = await Promise.all(
          Array.from({ length: 16 }, (_, i) => jobs.push('bench-echo', { n: i })),
        );
        await Promise.all(pushed.map((job) => jobs.wait(job.id)));
      },
      teardown: (jobs) => jobs.stop(),
    });
  });
}
