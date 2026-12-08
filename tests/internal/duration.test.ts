import { describe, it } from 'fino:test/test';
import { formatDurationMs, formatDurationNs, parseDurationMs } from 'internal:duration';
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
