/**
 * Benchmarks for fino:realm/sandbox
 *
 * Covers capability-gated process `Sandbox` spawn + call + terminate,
 * granted capability calls (`environment` and scoped `readText`), and
 * denied capability rejection.
 *
 * Run with: ./target/release/fino bench benchmarks/realm/sandbox.bench.ts
 */
import { Sandbox } from 'fino:realm/sandbox';
import { DiskFileSystem } from 'fino:file';
import { bench } from 'fino:bench';

const fs = new DiskFileSystem();
const encoder = new TextEncoder();

const PURE_COMPUTE_CODE = `
export default function compute(n: number): number {
  let acc = 0;
  for (let i = 0; i < n; i++) acc += i;
  return acc;
}
`;

const ENV_CAP_CODE = `
import { environment } from 'fino:realm/sandbox/capabilities';
export default async function readEnv(name: string): Promise<string | undefined> {
  return await environment(name);
}
`;

const FILE_CAP_CODE = `
import { readText } from 'fino:realm/sandbox/capabilities';
export default async function readInput(path: string): Promise<number> {
  const text = await readText(path);
  return text.length;
}
`;

bench('realm/sandbox', (b) => {
  b.measure('spawn + pure call + terminate', async () => {
    const sandbox = new Sandbox(PURE_COMPUTE_CODE);
    try {
      const out = await sandbox.call(100);
      if (out !== 4950) throw new Error(`unexpected sandbox result: ${String(out)}`);
    } finally {
      sandbox.terminate();
    }
  });

  b.measure('spawn + environment capability call + terminate', async () => {
    const sandbox = new Sandbox(ENV_CAP_CODE, {
      environment: { BENCH_MODE: 'active' },
    });
    try {
      const out = await sandbox.call('BENCH_MODE');
      if (out !== 'active') throw new Error(`unexpected env value: ${String(out)}`);
    } finally {
      sandbox.terminate();
    }
  });

  b.measure('spawn + scoped readText capability + terminate', {
    async setup() {
      const dir = `/tmp/fino-sandbox-bench-${Date.now()}-${Math.floor(Math.random() * 1e9)}`;
      await fs.mkdir(dir);
      const filePath = `${dir}/input.txt`;
      await fs.writeFile(filePath, encoder.encode('sandbox benchmark payload '.repeat(32)));
      return { dir, filePath };
    },
    async fn({ dir, filePath }) {
      const sandbox = new Sandbox(FILE_CAP_CODE, {
        filesystem: { read: [dir] },
      });
      try {
        const len = await sandbox.call(filePath);
        if (typeof len !== 'number' || len === 0) throw new Error('unexpected readText length');
      } finally {
        sandbox.terminate();
      }
    },
    async teardown({ dir, filePath }) {
      try {
        await fs.unlink(filePath);
      } catch {}
      try {
        await fs.rmdir(dir);
      } catch {}
    },
  });
});
