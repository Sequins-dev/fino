/**
 * Benchmarks for fino:module and module loader paths.
 *
 * Covers `SyntheticModule` construct/install/import/uninstall, dynamic
 * `import()` cache hits (builtin & filesystem), and cold `.ts` module graph
 * loading & transpilation inside a fresh Realm.
 *
 * Run with: ./target/release/fino bench benchmarks/module.bench.ts
 */
import { SyntheticModule } from 'fino:module';
import { DiskFileSystem } from 'fino:file';
import { Realm } from 'fino:realm';
import { bench } from 'fino:bench';

const fs = new DiskFileSystem();
const encoder = new TextEncoder();
let nextId = 0;

interface TempGraph {
  dir: string;
  entryPath: string;
  files: string[];
}

async function createTsGraph(moduleCount: number): Promise<TempGraph> {
  const dir = `/tmp/fino-mod-bench-${Date.now()}-${Math.floor(Math.random() * 1e9)}`;
  await fs.mkdir(dir);
  const files: string[] = [];

  for (let i = 0; i < moduleCount; i++) {
    const filePath = `${dir}/leaf_${i}.ts`;
    const prevImport = i > 0 ? `import { val as prev } from './leaf_${i - 1}.ts';\n` : '';
    const expr = i > 0 ? `prev + ${i}` : `${i}`;
    const src = `${prevImport}export interface Item${i} { id: number; label: string; }\nexport const val: number = ${expr};\nexport function compute${i}(x: number): number { return x + val; }\n`;
    await fs.writeFile(filePath, encoder.encode(src));
    files.push(filePath);
  }

  const entryPath = `${dir}/entry.ts`;
  const imports = Array.from(
    { length: moduleCount },
    (_, i) => `import { compute${i} } from './leaf_${i}.ts';`,
  ).join('\n');
  const sumExpr = Array.from({ length: moduleCount }, (_, i) => `compute${i}(1)`).join(' + ');
  const entrySrc = `${imports}\nexport default function run(): number { return ${sumExpr}; }\n`;
  await fs.writeFile(entryPath, encoder.encode(entrySrc));
  files.push(entryPath);

  return { dir, entryPath, files };
}

async function cleanupTsGraph(graph: TempGraph): Promise<void> {
  for (const file of graph.files) {
    try {
      await fs.unlink(file);
    } catch {}
  }
  try {
    await fs.rmdir(graph.dir);
  } catch {}
}

bench('SyntheticModule', (b) => {
  b.measure('construct', () => new SyntheticModule('bench-module', { value: 42 }));
  b.measure('install/import/uninstall', async () => {
    const specifier = `bench-module-${nextId++}`;
    const module = new SyntheticModule(specifier, { value: 42 });
    module.install();
    try {
      const ns = await import(specifier);
      if (ns.value !== 42) throw new Error('synthetic module import returned unexpected value');
    } finally {
      module.uninstall();
    }
  });
});

bench('module import() cache hit', (b) => {
  b.measure('dynamic import() builtin cache hit (fino:bytes)', async () => {
    const mod = await import('fino:bytes');
    return mod.concatBytes;
  });

  b.measure('dynamic import() filesystem cache hit', {
    async setup() {
      const graph = await createTsGraph(4);
      // Warm module cache once before timed loop.
      await import(`file://${graph.entryPath}`);
      return graph;
    },
    async fn(graph) {
      const mod = await import(`file://${graph.entryPath}`);
      return mod.default;
    },
    teardown: cleanupTsGraph,
  });
});

bench('cold .ts module graph load (fresh Realm)', (b) => {
  b.measure('cold load 10-module .ts graph', {
    setup: () => createTsGraph(10),
    async fn(graph) {
      const realm = new Realm<() => number>({ entry: graph.entryPath });
      try {
        return await realm.call();
      } finally {
        realm.terminate();
      }
    },
    teardown: cleanupTsGraph,
  });
});
