/**
 * internal:duration — shared duration formatting and parsing helpers.
 *
 * Renders elapsed-time measurements as compact human-readable strings with an
 * adaptive unit: nanoseconds, microseconds, milliseconds, seconds, minutes, or
 * hours, chosen so the printed magnitude stays small. Sub-microsecond values
 * are rounded to whole nanoseconds; everything larger is shown with two
 * decimal places. Hours are the largest unit — long durations are never
 * rolled over into days.
 *
 * This module exists so every part of the runtime that reports timing (the
 * test reporter's per-run duration, the benchmark harness's per-iteration
 * statistics) formats it identically. Prefer these helpers over ad-hoc
 * `toFixed` formatting whenever a duration is printed for humans.
 *
 * Both entry points share the same unit ladder; they differ only in the unit
 * of the input number. Use `formatDurationNs` for high-resolution timers and
 * `formatDurationMs` for wall-clock deltas taken in milliseconds.
 *
 * In the other direction, `parseDurationMs` reads the compact `<n><unit>`
 * duration strings (`250ms`, `5m`, `1d`) accepted by jobs, workflows, and CLI
 * flags, so every user-facing duration option shares one grammar.
 *
 * ```ts no_run
 * import { formatDurationNs, formatDurationMs } from 'internal:duration';
 *
 * formatDurationNs(42);      // '42ns'
 * formatDurationNs(1500);    // '1.50us'
 * formatDurationMs(2500);    // '2.50s'
 * formatDurationMs(72e5);    // '2.00h'
 * ```
 *
 * @internal
 */
const NS_PER_MS = 1e6;
const NS_PER_US = 1e3;
const NS_PER_S = NS_PER_MS * 1e3;
const NS_PER_M = NS_PER_S * 60;
const NS_PER_H = NS_PER_M * 60;
function fixed(value: number): string {
  return value.toFixed(2);
}
/**
 * Format a nanosecond duration using the largest readable unit.
 *
 * Durations below one microsecond are rounded to whole nanoseconds
 * (`'42ns'`). Larger values scale up through microseconds, milliseconds,
 * seconds, and minutes to hours, each rendered with two decimal places and a
 * short unit suffix (`us`, `ms`, `s`, `m`, `h`). Hours are the ceiling of the
 * ladder, so a two-day duration renders as `'48.00h'`.
 *
 * Unit selection uses the absolute value, so a negative duration picks the
 * same unit as its magnitude and keeps its sign (`'-1.50ms'`). Non-finite
 * inputs are not treated specially.
 *
 * ```ts no_run
 * import { formatDurationNs } from 'internal:duration';
 *
 * const start = performance.now();
 * doWork();
 * const elapsedNs = (performance.now() - start) * 1e6;
 * console.log(`work took ${formatDurationNs(elapsedNs)}`);
 *
 * formatDurationNs(900);   // '900ns'
 * formatDurationNs(15e5);  // '1.50ms'
 * formatDurationNs(9e10);  // '1.50m'
 * ```
 */
export function formatDurationNs(ns: number): string {
  const abs = Math.abs(ns);
  if (abs < NS_PER_US) return Math.round(ns) + 'ns';
  if (abs < NS_PER_MS) return fixed(ns / NS_PER_US) + 'us';
  if (abs < NS_PER_S) return fixed(ns / NS_PER_MS) + 'ms';
  if (abs < NS_PER_M) return fixed(ns / NS_PER_S) + 's';
  if (abs < NS_PER_H) return fixed(ns / NS_PER_M) + 'm';
  return fixed(ns / NS_PER_H) + 'h';
}
/**
 * Format a millisecond duration using the shared adaptive duration units.
 *
 * A thin wrapper over `formatDurationNs`: the input is scaled from
 * milliseconds to nanoseconds and rendered by the same unit ladder, so
 * sub-microsecond, negative, and multi-hour cases behave exactly as they do
 * there. Use this for wall-clock deltas measured in milliseconds — the kind
 * returned by `Date.now()` or a millisecond-resolution timer — where the raw
 * number would otherwise be printed with `toFixed`.
 *
 * Because a millisecond is a whole number of nanoseconds, small inputs still
 * resolve below the microsecond boundary and render as microseconds or
 * nanoseconds rather than a fractional `ms` value.
 *
 * ```ts no_run
 * import { formatDurationMs } from 'internal:duration';
 *
 * const startMs = Date.now();
 * await runSuite();
 * console.log(`suite finished in ${formatDurationMs(Date.now() - startMs)}`);
 *
 * formatDurationMs(0.5);   // '500.00us'
 * formatDurationMs(2500);  // '2.50s'
 * formatDurationMs(72e5);  // '2.00h'
 * ```
 */
export function formatDurationMs(ms: number): string {
  return formatDurationNs(ms * NS_PER_MS);
}
const DURATION_UNIT_MS: Record<string, number> = {
  ms: 1,
  s: 1e3,
  m: 6e4,
  h: 36e5,
  d: 864e5,
};
const DURATION_RE = /^(\d+(?:\.\d+)?)(ms|s|m|h|d)$/;
/**
 * Parse a compact duration string such as `250ms`, `10s`, `5m`, `2h`, or `1d`
 * into milliseconds.
 *
 * The grammar is `<n><unit>`: a non-negative decimal number immediately
 * followed by one of `ms`, `s`, `m`, `h`, or `d`. Surrounding whitespace is
 * ignored; units are case-sensitive and exactly one unit is allowed, so
 * compound forms like `1h30m` are rejected. Returns `undefined` for anything
 * that does not match so each caller can raise an error naming its own
 * option. This is the single grammar behind `fino:jobs` delays and `every:`
 * schedules, `fino:workflow` sleeps, and `fino load` duration flags.
 *
 * ```ts no_run
 * import { parseDurationMs } from 'internal:duration';
 *
 * parseDurationMs('250ms'); // 250
 * parseDurationMs('1.5s');  // 1500
 * parseDurationMs('2d');    // 172800000
 * parseDurationMs('5 min'); // undefined
 * ```
 */
export function parseDurationMs(text: string): number | undefined {
  const match = DURATION_RE.exec(text.trim());
  if (match === null) return undefined;
  return Number(match[1]) * DURATION_UNIT_MS[match[2]!]!;
}
