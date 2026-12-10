/**
 * Guard: fino:task stays independent of the AI stack at runtime.
 *
 * Tasks are a generic command/tool abstraction; schema normalization comes
 * from fino:validate. Type-only imports of AI shapes are erased, but any value
 * import that reaches `fino:ai*` or `internal:ai*` would load the AI modules
 * (and their network dependencies) into every Realm that uses tasks.
 */
import { describe, it } from 'fino:test/test';
import { DiskFileSystem } from 'fino:file';
import { builtinSources } from 'internal:loader-hooks';

const fs = new DiskFileSystem();
const repo = new URL('../../', import.meta.url).pathname;

async function text(path: string): Promise<string> {
  return new TextDecoder().decode(await fs.readFile(repo + path));
}

// Value imports only: `import type` and `export type` are erased by the loader.
const VALUE_IMPORT =
  /(?:^|\n)\s*(?:import|export)\s+(?!type\b)(?:[^'"`;]*?\bfrom\s*)?(['"])([^'"]+)\1/g;

function stripComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
}

describe('fino:task dependencies', () => {
  it('reaches no AI module through value imports', async (t) => {
    const paths = new Map<string, string>();
    for (const [specifier, relPath] of builtinSources()) {
      if (specifier === 'internal:runtime/loop-backend') continue;
      paths.set(specifier, `js/${relPath}.ts`);
    }
    const seen = new Set<string>();
    const pending = ['fino:task'];
    const reachedAi: string[] = [];
    while (pending.length > 0) {
      const specifier = pending.pop()!;
      if (seen.has(specifier)) continue;
      seen.add(specifier);
      if (/^(fino|internal):ai(\/|$)/.test(specifier)) {
        reachedAi.push(specifier);
        continue;
      }
      const path = paths.get(specifier);
      if (path === undefined) continue;
      const source = stripComments(await text(path));
      for (const match of source.matchAll(VALUE_IMPORT)) {
        let target = match[2]!;
        if (target.startsWith('.')) {
          const resolved = new URL(target, `file:///${path}`).pathname.slice(1);
          target = [...paths].find(([, p]) => p === resolved)?.[0] ?? resolved;
        }
        pending.push(target);
      }
    }
    t.ok(seen.size > 3, `walked ${seen.size} modules`);
    t.deepEqual(reachedAi, [], 'no AI module is loaded by fino:task');
  });
});
