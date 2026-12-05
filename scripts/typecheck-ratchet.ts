/**
 * Per-file TypeScript error ratchet. The repository carries a backlog of type
 * errors; the ratchet lets CI fail on any new error while that backlog is
 * burned down, and forces the committed baseline to shrink as files are fixed.
 */

/** Error counts keyed by repository-relative file (`<config>` for global errors). */
export type ErrorCounts = Record<string, number>;

/** One file whose error count differs from the baseline. */
export interface CountChange {
  file: string;
  baseline: number;
  current: number;
}

/** Result of comparing a typecheck run with the committed baseline. */
export interface RatchetResult {
  /** Files with more errors than the baseline allows. */
  regressions: CountChange[];
  /** Files with fewer errors than the baseline records. */
  improvements: CountChange[];
}

const FILE_ERROR = /^(.+?)\(\d+,\d+\): error TS\d+:/;
const GLOBAL_ERROR = /^error TS\d+:/;
const CONFIG_KEY = '<config>';

/** Count diagnostics per file in `tsc --pretty false` output. */
export function parseTscErrors(output: string): ErrorCounts {
  const counts: ErrorCounts = {};
  for (const line of output.split('\n')) {
    const match = FILE_ERROR.exec(line);
    const file = match ? match[1]! : GLOBAL_ERROR.test(line) ? CONFIG_KEY : null;
    if (file !== null) counts[file] = (counts[file] ?? 0) + 1;
  }
  return sortCounts(counts);
}

/** Compare current counts with the baseline; absent entries count as zero. */
export function compareToBaseline(current: ErrorCounts, baseline: ErrorCounts): RatchetResult {
  const regressions: CountChange[] = [];
  const improvements: CountChange[] = [];
  const files = new Set([...Object.keys(current), ...Object.keys(baseline)]);
  for (const file of [...files].sort()) {
    const change = { file, baseline: baseline[file] ?? 0, current: current[file] ?? 0 };
    if (change.current > change.baseline) regressions.push(change);
    else if (change.current < change.baseline) improvements.push(change);
  }
  return { regressions, improvements };
}

/** Sum all counts. */
export function totalErrors(counts: ErrorCounts): number {
  let total = 0;
  for (const count of Object.values(counts)) total += count;
  return total;
}

/** Serialize counts exactly as the baseline file is committed. */
export function formatBaseline(counts: ErrorCounts): string {
  return `${JSON.stringify(sortCounts(counts), null, 2)}\n`;
}

function sortCounts(counts: ErrorCounts): ErrorCounts {
  const sorted: ErrorCounts = {};
  for (const file of Object.keys(counts).sort()) {
    if (counts[file]! > 0) sorted[file] = counts[file]!;
  }
  return sorted;
}
