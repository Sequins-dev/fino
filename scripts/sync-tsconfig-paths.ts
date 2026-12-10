// Regenerate tsconfig.paths.json from build.rs rules and the js/ source tree.
// Usage: fino run scripts/sync-tsconfig-paths.ts [--check]
import { DiskFileSystem } from 'fino:file';
import { argv, exit } from 'fino:process';
import {
  buildTsconfigPaths,
  collectJsSourcePaths,
  deriveBuiltinRegistrations,
  formatTsconfigPaths,
  parseBuiltinRules,
  resolveBuiltinSources,
} from './tsconfig-paths.ts';

const fs = new DiskFileSystem();
const decoder = new TextDecoder();
const check = argv.includes('--check');
const target = 'tsconfig.paths.json';

async function exists(path: string): Promise<boolean> {
  try {
    await fs.stat(path);
    return true;
  } catch {
    return false;
  }
}

const rules = parseBuiltinRules(decoder.decode(await fs.readFile('build.rs')));
const sourcePaths = await collectJsSourcePaths((dir) => fs.readdir(dir));
const registrations = deriveBuiltinRegistrations(sourcePaths, rules);
const resolve = await resolveBuiltinSources(registrations, exists);
const next = formatTsconfigPaths(buildTsconfigPaths(registrations, resolve));
const current = (await exists(target)) ? decoder.decode(await fs.readFile(target)) : '';
if (current === next) exit(0);
if (check) {
  console.error(`${target} is out of date; run: fino run scripts/sync-tsconfig-paths.ts`);
  exit(1);
}
await fs.writeFile(target, new TextEncoder().encode(next));
console.log(`updated ${target}`);
