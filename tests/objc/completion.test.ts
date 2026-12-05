/** Completion blocks invoked from foreign threads; native calls are gated to Apple arm64. */
import { describe, it } from 'fino:test/test';
import { dlopen, ffiFunction, Pointer } from 'fino:ffi';
import { os, arch } from 'fino:process';
import * as loop from 'internal:runtime/loop';
const supported = os === 'darwin' && arch === 'aarch64';
const options = { skip: !supported };

async function setup() {
  const objc = await import('internal:objc');
  const { awaitCompletion } = await import('internal:objc/completion');
  const dispatch = dlopen('/usr/lib/libSystem.B.dylib', {
    dispatch_get_global_queue: { parameters: ['i64', 'u64'], result: 'pointer' },
    dispatch_async: { parameters: ['pointer', 'pointer'], result: 'void' },
  });
  const queue = dispatch.symbols.dispatch_get_global_queue(0, 0);
  // Runs each block copy on a libdispatch worker thread, never the Realm thread.
  const later = (block: ArrayBuffer) => dispatch.symbols.dispatch_async(queue, block);
  return { objc, awaitCompletion, later, dispatch };
}

async function waitFor(t: any, check: () => boolean, message: string) {
  for (let i = 0; i < 200 && !check(); i++) await new Promise((resolve) => setTimeout(resolve, 5));
  t.ok(check(), message);
}

describe('Objective-C completion blocks', () => {
  it(
    'settles from a foreign thread and holds the loop open only while pending',
    options,
    async (t) => {
      const { awaitCompletion, later } = await setup();
      const before = loop._activeHandleCounts().referencedTimers;
      let pending = -1;
      const result = await awaitCompletion({
        parameters: [],
        start: (block) => {
          pending = loop._activeHandleCounts().referencedTimers;
          later(block);
        },
        settle: () => 'done',
      });
      t.equal(result, 'done');
      t.equal(pending, before + 1, 'pending completion is a loop liveness reference');
      t.equal(loop._activeHandleCounts().referencedTimers, before, 'liveness released');
    },
  );

  it('settles once when a block is invoked repeatedly', options, async (t) => {
    const { awaitCompletion } = await setup();
    // Call the block literal's invoke function (offset 16) directly, twice,
    // while the callback is still open.
    const invoke = (block: ArrayBuffer) => {
      const literal = Pointer.copyFrom(block, 24);
      const address = new DataView(literal.buffer, literal.byteOffset).getBigUint64(16, true);
      const fn = ffiFunction(new BigUint64Array([address]).buffer, {
        parameters: ['pointer'],
        result: 'void',
        fast: false,
      });
      fn(block);
      fn(block);
    };
    let calls = 0;
    const result = await awaitCompletion({ parameters: [], start: invoke, settle: () => ++calls });
    t.equal(result, 1);
    t.equal(calls, 1);
  });

  it('rejects with settle errors and start errors', options, async (t) => {
    const { awaitCompletion, later } = await setup();
    const before = loop._activeHandleCounts().referencedTimers;
    await t.rejects(
      () =>
        awaitCompletion({
          parameters: [],
          start: later,
          settle: () => {
            throw new Error('native failure');
          },
        }),
      /native failure/,
    );
    await t.rejects(
      () =>
        awaitCompletion({
          parameters: [],
          start: () => {
            throw new Error('could not start');
          },
          settle: () => t.fail('never invoked'),
        }),
      /could not start/,
    );
    t.equal(loop._activeHandleCounts().referencedTimers, before, 'no liveness leak');
  });

  it('keeps retained inputs alive until the last block copy is released', options, async (t) => {
    const { objc, awaitCompletion, later } = await setup();
    dlopen('/System/Library/Frameworks/Foundation.framework/Foundation', {});
    const send = objc.bindMessage({ parameters: [], result: 'pointer' });
    const count = objc.bindMessage({ parameters: [], result: 'usize' });
    const object = send(objc.getClass('NSObject'), objc.selector('new'));
    const references = () => count(object, objc.selector('retainCount'));
    try {
      t.equal(references(), 1);
      let during = 0;
      await awaitCompletion({
        parameters: [],
        retain: [object],
        start: later,
        settle: () => {
          during = references();
        },
      });
      t.ok(during >= 2, 'the block owns a reference while it can run');
      await waitFor(t, () => references() === 1, 'released with the last block copy');
    } finally {
      objc.release(object);
    }
  });
});
