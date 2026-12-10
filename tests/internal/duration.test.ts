import { describe, it } from 'fino:test/test';
import {
  formatDurationMs,
  formatDurationNs,
  parseDurationMs,
  resolveDeadlineMs,
} from 'internal:duration';
describe('internal duration formatting', () => {
  it('uses nanoseconds below one microsecond', (t) => {
    t.equal(formatDurationNs(42), '42ns');
  });
  it('uses microseconds between nanoseconds and milliseconds', (t) => {
    t.equal(formatDurationNs(1500), '1.50us');
    t.equal(formatDurationMs(.5), '500.00us');
  });
  it('uses milliseconds, seconds, minutes, and hours at scale', (t) => {
    t.equal(formatDurationNs(15e5), '1.50ms');
    t.equal(formatDurationMs(2500), '2.50s');
    t.equal(formatDurationMs(9e4), '1.50m');
    t.equal(formatDurationMs(72e5), '2.00h');
  });
});
describe('internal duration parsing', () => {
  it('parses every unit, decimals, and surrounding whitespace', (t) => {
    t.equal(parseDurationMs('250ms'), 250);
    t.equal(parseDurationMs('1.5s'), 1500);
    t.equal(parseDurationMs('5m'), 3e5);
    t.equal(parseDurationMs('2h'), 72e5);
    t.equal(parseDurationMs('1d'), 864e5);
    t.equal(parseDurationMs('  10s '), 1e4);
    t.equal(parseDurationMs('0ms'), 0);
  });
  it('returns undefined for anything outside <n><ms|s|m|h|d>', (t) => {
    for (const bad of ['', '10', 's', '-1s', '1h30m', '5 min', '1S', '1w', '.5s', '1e3ms']) {
      t.equal(parseDurationMs(bad), undefined, JSON.stringify(bad));
    }
  });
});
describe('internal deadline resolution', () => {
  it('resolves numeric offsets, duration strings, and Dates with custom or default now', (t) => {
    t.equal(resolveDeadlineMs(250, 1_000), 1_250);
    t.equal(resolveDeadlineMs(0, 1_000), 1_000);
    t.equal(resolveDeadlineMs(-50, 1_000), 950);
    t.equal(resolveDeadlineMs('250ms', 1_000), 1_250);
    t.equal(resolveDeadlineMs('1.5s', 1_000), 2_500);
    t.equal(resolveDeadlineMs(' 2m ', 1_000), 121_000);
    t.equal(resolveDeadlineMs('1h', 1_000), 3_601_000);
    t.equal(resolveDeadlineMs('1d', 1_000), 86_401_000);
    t.equal(resolveDeadlineMs(new Date(9_876), 1_000), 9_876);

    const before = Date.now();
    const resolved = resolveDeadlineMs(500);
    const after = Date.now();
    t.ok(resolved >= before + 500 && resolved <= after + 500, 'uses Date.now() by default');
  });
  it('rejects malformed strings, invalid Dates, non-finite numbers, and wrong types', (t) => {
    t.throws(() => resolveDeadlineMs('', 1_000), RangeError);
    t.throws(() => resolveDeadlineMs('5 min', 1_000), RangeError);
    t.throws(() => resolveDeadlineMs('-1s', 1_000), RangeError);
    t.throws(() => resolveDeadlineMs(new Date('invalid'), 1_000), RangeError);
    t.throws(() => resolveDeadlineMs(Number.NaN, 1_000), RangeError);
    t.throws(() => resolveDeadlineMs(Number.POSITIVE_INFINITY, 1_000), RangeError);
    t.throws(() => resolveDeadlineMs(100, Number.NaN), RangeError);
    t.throws(() => resolveDeadlineMs(null as unknown as number, 1_000), TypeError);
    t.throws(() => resolveDeadlineMs({} as unknown as number, 1_000), TypeError);
  });
});
