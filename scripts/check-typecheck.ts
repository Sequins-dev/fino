// Compare `tsc --noEmit --pretty false` output with typecheck-baseline.json.
// Usage:
//   tsc --noEmit --pretty false -p . > tsc.log; fino run scripts/check-typecheck.ts tsc.log
//   fino run scripts/check-typecheck.ts tsc.log --update   # rewrite the baseline
import { DiskFileSystem } from 'fino:file';
import { argv, exit } from 'fino:process';
import {
  compareToBaseline,
  formatBaseline,
  parseTscErrors,
  totalErrors,
  type ErrorCounts,
} from './typecheck-ratchet.ts';

const fs = new DiskFileSystem();
const decoder = new TextDecoder();
const BASELINE = 'typecheck-baseline.json';
const args = argv.slice(argv[1] === 'run' ? 3 : 2);
const update = args.includes('--update');
const log = args.find((arg) => !arg.startsWith('--'));
if (log === undefined) {
  console.error('Usage: fino run scripts/check-typecheck.ts TSC_LOG [--update]');
  exit(2);
}

const current = parseTscErrors(decoder.decode(await fs.readFile(log)));
if (update) {
  await fs.writeFile(BASELINE, new TextEncoder().encode(formatBaseline(current)));
  console.log(
    `${BASELINE}: ${totalErrors(current)} errors in ${Object.keys(current).length} files`,
  );
  exit(0);
}
const baseline = JSON.parse(decoder.decode(await fs.readFile(BASELINE))) as ErrorCounts;
const { regressions, improvements } = compareToBaseline(current, baseline);
for (const { file, baseline: was, current: now } of regressions) {
  console.error(`new type errors: ${file} (${was} -> ${now})`);
}
if (regressions.length > 0) {
  console.error(`${regressions.length} file(s) gained type errors; fix them (see the tsc log).`);
  exit(1);
}
if (improvements.length > 0) {
  for (const { file, baseline: was, current: now } of improvements) {
    console.error(`fewer type errors: ${file} (${was} -> ${now})`);
  }
  console.error(`Lower the baseline: fino run scripts/check-typecheck.ts ${log} --update`);
  exit(1);
}
console.log(`typecheck matches baseline (${totalErrors(current)} known errors)`);
