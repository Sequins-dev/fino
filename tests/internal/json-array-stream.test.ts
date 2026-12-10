/** `internal:json-array-stream` writes one valid JSON array on every path. */
import { describe, it } from 'fino:test/test';
import { JsonArrayStream } from 'internal:json-array-stream';

function collect(): { lines: string[]; stream: JsonArrayStream } {
  const lines: string[] = [];
  return { lines, stream: new JsonArrayStream((line) => lines.push(line)) };
}

describe('JsonArrayStream', () => {
  it('writes the separator before every element after the first', (t) => {
    const { lines, stream } = collect();
    stream.write({ n: 1 });
    stream.write({ n: 2 });
    t.deepEqual(lines, ['[', '{"n":1}', ',{"n":2}'], 'nothing is held back or trailing');
    stream.close({ last: true });
    t.deepEqual(lines.slice(3), [',{"last":true}', ']']);
    t.deepEqual(JSON.parse(lines.join('\n')), [{ n: 1 }, { n: 2 }, { last: true }]);
    t.equal(stream.length, 3);
  });

  it('closes an empty array, with or without a final element', (t) => {
    const empty = collect();
    empty.stream.close();
    t.deepEqual(JSON.parse(empty.lines.join('\n')), []);
    const single = collect();
    single.stream.close({ only: 1 });
    t.deepEqual(JSON.parse(single.lines.join('\n')), [{ only: 1 }]);
  });

  it('ignores writes and closes after the first close', (t) => {
    const { lines, stream } = collect();
    stream.write(1);
    stream.close(2);
    stream.write(3);
    stream.close(4);
    t.ok(stream.closed);
    t.deepEqual(JSON.parse(lines.join('\n')), [1, 2]);
  });

  it('encodes bigint as a decimal string and undefined as null', (t) => {
    const { lines, stream } = collect();
    stream.write({ big: 2n ** 70n });
    stream.write(undefined);
    stream.close();
    t.deepEqual(JSON.parse(lines.join('\n')), [{ big: '1180591620717411303424' }, null]);
  });

  it('redirects later lines', (t) => {
    const { lines, stream } = collect();
    stream.write(1);
    const later: string[] = [];
    stream.redirect((line) => later.push(line));
    stream.close();
    t.deepEqual(lines, ['[', '1']);
    t.deepEqual(later, [']']);
  });
});
