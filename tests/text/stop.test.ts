import { describe, it } from 'fino:test/test';
import { StopMatcher } from 'fino:text/stop';
import { StopMatcher as InternalStopMatcher } from 'internal:text/stop';

describe('fino:text/stop', () => {
  it('shares StopMatcher identity with internal:text/stop', (t) => {
    t.equal(StopMatcher, InternalStopMatcher);
  });
  it('passes text straight through without stop sequences', (t) => {
    const m = new StopMatcher();
    t.deepEqual(m.push('hello'), { text: 'hello', stopped: false });
    t.equal(m.flush(), '');
    t.deepEqual(
      new StopMatcher(['']).push('x'),
      { text: 'x', stopped: false },
      'empty sequences are ignored',
    );
  });

  it('holds back a possible prefix and stops when a sequence completes across pieces', (t) => {
    const m = new StopMatcher(['\nUser:']);
    t.deepEqual(m.push('Hello\nUs'), { text: 'Hello', stopped: false });
    t.deepEqual(m.push('er: next'), { text: '', stopped: true, sequence: '\nUser:' });
    t.equal(m.stopped, true);
    t.throws(() => m.push('more'), /already matched/);
    t.equal(m.flush(), '');
  });

  it('releases held text when the prefix turns out not to be a stop', (t) => {
    const m = new StopMatcher(['\nUser:']);
    t.deepEqual(m.push('a\n'), { text: 'a', stopped: false });
    t.deepEqual(m.push('Usually'), { text: '\nUsually', stopped: false });
    t.deepEqual(m.push('\nU'), { text: '', stopped: false });
    t.equal(m.flush(), '\nU', 'flush releases a held tail at the end');
  });

  it('holds the longest possible prefix and stops at the earliest match', (t) => {
    const hold = new StopMatcher(['abcd', 'cx']);
    t.deepEqual(hold.push('xxabc'), { text: 'xx', stopped: false });
    t.deepEqual(new StopMatcher(['b', 'abc']).push('xabc'), {
      text: 'x',
      stopped: true,
      sequence: 'abc',
    });
    t.deepEqual(new StopMatcher(['END']).push('doneEND trailing'), {
      text: 'done',
      stopped: true,
      sequence: 'END',
    });
    t.deepEqual(
      new StopMatcher(['END', 'END']).push('xEN'),
      { text: 'x', stopped: false },
      'duplicates collapse',
    );
  });

  it('rejects non-string sequences', (t) => {
    t.throws(
      () => new StopMatcher([1 as unknown as string]),
      /stop sequences must be strings; got number/,
    );
  });
});
