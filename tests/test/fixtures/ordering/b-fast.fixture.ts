// Second file: settles immediately, ahead of every a-slow group.
import { describe, it } from 'fino:test/test';

describe('b fast outer', () => {
  it('b first', (t) => t.ok(true));
  describe('b nested', () => {
    it('b nested fails', (t) => t.equal(1, 2, 'deliberate failure'));
  });
});

describe('b second group', () => {
  it('b second only', (t) => t.ok(true));
});
