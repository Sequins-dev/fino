/**
 * Virtual standard output: the `internal:io/stdio` family and its replacement.
 *
 * Every builtin that writes descriptors 1 and 2 goes through the stdio family,
 * so replacing it with `internal:runtime/virtual-stdio` hands a Realm's whole
 * stdout and stderr to a sink, in order and tagged with its descriptor.
 */
import { describe, it } from 'fino:test/test';
import { ImportMap, Realm } from 'fino:realm';
import { mintEntryToken } from 'internal:realm-native';
import { normaliseRules } from 'internal:realm/entry-authority';
import {
  OutputBudget,
  StdioLineSplitter,
  virtualStdioRules,
  type StdioLine,
} from 'internal:runtime/virtual-stdio';

const encode = (text: string) => new TextEncoder().encode(text);

function splitter(limit = 1024): {
  lines: StdioLine[];
  split: StdioLineSplitter;
  budget: OutputBudget;
} {
  const lines: StdioLine[] = [];
  const budget = new OutputBudget(limit, () => lines.push({ fd: 1, text: '# cut' }));
  return { lines, budget, split: new StdioLineSplitter((line) => void lines.push(line), budget) };
}

const PROBE = `
  import { setStdioSink, lib as virtual } from 'internal:runtime/virtual-stdio';
  import { lib } from 'internal:io/stdio';
  import { stdout, stderr } from 'fino:process';
  import { createConsoleSink, createLogger } from 'fino:log';
  import { writeLine } from 'internal:runtime/libc';
  import { Realm } from 'fino:realm';
  const decoder = new TextDecoder();
  export default async function (childEntry) {
    const writes = [];
    setStdioSink((fd, bytes) => writes.push([fd, decoder.decode(bytes)]));
    console.log('console out');
    console.error('console err');
    await stdout().write(new TextEncoder().encode('writer out\\n'));
    await stdout().flush();
    await stderr().write(new TextEncoder().encode('writer err\\n'));
    await stderr().flush();
    writeLine(1, 'raw out');
    const sink = createConsoleSink({ level: 'info' });
    createLogger({ name: 'probe' }).error('log err');
    sink.dispose();
    setStdioSink(null);
    using child = new Realm({ entry: childEntry });
    return { writes, replaced: lib === virtual, child: await child.call() };
  }
`;

const CHILD = `
  import { setStdioSink, lib as virtual } from 'internal:runtime/virtual-stdio';
  import { lib } from 'internal:io/stdio';
  export default function () {
    return { replaced: lib === virtual, sink: setStdioSink(null) !== null };
  }
`;

describe('internal:io/stdio', () => {
  it('carries console, log sinks, and process writers to a virtual sink in order', async (t) => {
    // The stdio replacement is a runtime-only rule; the test runner authorizes
    // it with a test-rules token. The probes are file URLs so they share the
    // test Realm's grant of private builtins to file modules.
    const entry = 'file:///virtual-stdio-probe.ts';
    const rules = ImportMap.inherit([
      ...virtualStdioRules(),
      { pattern: entry, directive: { type: 'source', code: PROBE, source_map: '' } },
      {
        pattern: 'file:///virtual-stdio-child.ts',
        directive: { type: 'source', code: CHILD, source_map: '' },
      },
    ]).toRules();
    using realm = new Realm({
      entry,
      entryToken: mintEntryToken('test-rules', entry, normaliseRules(rules)),
    });
    const result = (await realm.call('file:///virtual-stdio-child.ts')) as {
      writes: [number, string][];
      replaced: boolean;
      child: { replaced: boolean; sink: boolean };
    };
    t.ok(result.replaced, 'the Realm sees the virtual family');
    t.deepEqual(result.writes.slice(0, 5), [
      [1, 'console out\n'],
      [2, '[error] console err\n'],
      [1, 'writer out\n'],
      [2, 'writer err\n'],
      [1, 'raw out\n'],
    ]);
    t.equal(result.writes.length, 6, 'the log record is the only other write');
    t.equal(result.writes[5]![0], 2, 'an error log record goes to stderr');
    t.match(result.writes[5]![1], /ERROR probe log err\n$/);
    t.ok(result.child.replaced, 'a Realm created inside inherits the virtual family');
    t.notOk(result.child.sink, 'but not the sink, so its writes reach the host');
  });
});

describe('StdioLineSplitter', () => {
  it('emits complete lines per descriptor and keeps partial lines apart', (t) => {
    const { lines, split } = splitter();
    split.write(1, encode('one\ntw'));
    split.write(2, encode('err'));
    split.write(1, encode('o\n'));
    split.write(2, encode(' line\n\n'));
    t.deepEqual(lines, [
      { fd: 1, text: 'one' },
      { fd: 1, text: 'two' },
      { fd: 2, text: 'err line' },
      { fd: 2, text: '' },
    ]);
  });

  it('decodes characters split across writes and flushes partial lines', (t) => {
    const { lines, split } = splitter();
    const bytes = encode('é!');
    split.write(1, bytes.subarray(0, 1));
    split.write(1, bytes.subarray(1));
    split.write(2, encode('tail'));
    t.deepEqual(lines, [], 'nothing is emitted before a newline');
    split.flush();
    t.deepEqual(lines, [
      { fd: 1, text: 'é!' },
      { fd: 2, text: 'tail' },
    ]);
    split.flush();
    t.equal(lines.length, 2, 'a second flush has nothing left');
  });

  it('keeps bytes up to its budget, then announces the cut once and counts the rest', (t) => {
    const { lines, split, budget } = splitter(8);
    split.write(1, encode('1234\n'));
    split.write(1, encode('5678\n9'));
    split.write(2, encode('more\n'));
    t.deepEqual(lines, [
      { fd: 1, text: '1234' },
      { fd: 1, text: '567' },
      { fd: 1, text: '# cut' },
    ]);
    t.equal(budget.dropped, 3 + 5, 'the cut-off bytes and every later write are counted');
  });

  it('charges every splitter sharing a budget against one limit', (t) => {
    const lines: StdioLine[] = [];
    let cuts = 0;
    const budget = new OutputBudget(6, () => cuts++);
    const a = new StdioLineSplitter((line) => void lines.push(line), budget);
    const b = new StdioLineSplitter((line) => void lines.push(line), budget);
    a.write(1, encode('abcd\n'));
    b.write(2, encode('efgh\n'));
    a.write(1, encode('ijkl\n'));
    t.deepEqual(lines, [
      { fd: 1, text: 'abcd' },
      { fd: 2, text: 'e' },
    ]);
    t.equal(budget.dropped, 4 + 5);
    t.equal(cuts, 1, 'the shared budget announces once');
  });

  it('rejects an invalid limit', (t) => {
    t.throws(() => new OutputBudget(-1), RangeError);
    t.throws(() => new OutputBudget(1.5), RangeError);
  });
});
