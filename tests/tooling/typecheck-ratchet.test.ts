/** Per-file TypeScript error ratchet used by the CI typecheck job. */
import { describe, it } from 'fino:test/test';
import {
  compareToBaseline,
  formatBaseline,
  parseTscErrors,
  totalErrors,
} from '../../scripts/typecheck-ratchet.ts';

describe('typecheck ratchet', () => {
  it('counts file and global diagnostics, ignoring continuation lines', (t) => {
    const counts = parseTscErrors(
      [
        "js/b.ts(3,1): error TS2322: Type 'string' is not assignable to type 'number'.",
        "  Type 'x' is not assignable to type 'y'.",
        'js/a.ts(1,2): error TS7006: Parameter implicitly has an any type.',
        'js/b.ts(9,4): error TS2345: Argument mismatch.',
        'tests/dir (copy)/c.ts(2,2): error TS2304: Cannot find name.',
        'error TS5101: Option is deprecated.',
        '',
      ].join('\n'),
    );
    t.deepEqual(counts, {
      '<config>': 1,
      'js/a.ts': 1,
      'js/b.ts': 2,
      'tests/dir (copy)/c.ts': 1,
    });
    t.deepEqual(Object.keys(counts), Object.keys(counts).sort(), 'keys are sorted');
    t.equal(totalErrors(counts), 5);
  });
  it('reports regressions, including files absent from the baseline', (t) => {
    const result = compareToBaseline(
      { 'js/a.ts': 3, 'js/new.ts': 1, 'js/same.ts': 2 },
      { 'js/a.ts': 2, 'js/same.ts': 2 },
    );
    t.deepEqual(result.regressions, [
      { file: 'js/a.ts', baseline: 2, current: 3 },
      { file: 'js/new.ts', baseline: 0, current: 1 },
    ]);
    t.deepEqual(result.improvements, []);
  });
  it('reports improvements, including files that became clean', (t) => {
    const result = compareToBaseline({ 'js/a.ts': 1 }, { 'js/a.ts': 4, 'js/fixed.ts': 2 });
    t.deepEqual(result.regressions, []);
    t.deepEqual(result.improvements, [
      { file: 'js/a.ts', baseline: 4, current: 1 },
      { file: 'js/fixed.ts', baseline: 2, current: 0 },
    ]);
  });
  it('treats an exact match as neither regression nor improvement', (t) => {
    const counts = { 'js/a.ts': 2 };
    t.deepEqual(compareToBaseline(counts, { ...counts }), { regressions: [], improvements: [] });
    t.deepEqual(compareToBaseline({}, {}), { regressions: [], improvements: [] });
  });
  it('formats the baseline sorted, without zero entries, with a trailing newline', (t) => {
    t.equal(
      formatBaseline({ 'js/z.ts': 1, 'js/clean.ts': 0, 'js/a.ts': 2 }),
      '{\n  "js/a.ts": 2,\n  "js/z.ts": 1\n}\n',
    );
  });
});
