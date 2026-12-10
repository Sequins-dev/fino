/** internal:globals/webidl — shared WebIDL descriptor patching primitives. */
import { describe, it } from 'fino:test/test';
import {
  defineInterfaceConstants,
  defineReadonlyConstant,
  makeMembersEnumerable,
  patchWebIdlInterface,
  setFunctionLength,
  setMemberLength,
  setPrototypeToStringTag,
} from 'internal:globals/webidl';

describe('internal:globals/webidl', () => {
  it('patches function length, toStringTag, enumerable members, member lengths, and constants', (t) => {
    class Sample {
      constructor(_a?: unknown, _b?: unknown) {}
      get size(): number {
        return 42;
      }
      slice(_start = 0, _end = 1): number {
        return 0;
      }
      static create(_x?: unknown): Sample {
        return new Sample();
      }
    }

    patchWebIdlInterface(Sample, {
      tag: 'Sample',
      constructorLength: 1,
      enumerablePrototypeMembers: ['size', 'slice', 'missingMember'],
      enumerableStaticMembers: ['create', 'missingStatic'],
      memberLengths: { slice: 0, size: 9, missing: 3 },
      constants: [
        ['EMPTY', 0],
        ['READY', 1],
      ],
    });

    const ctorLen = Object.getOwnPropertyDescriptor(Sample, 'length')!;
    t.equal(ctorLen.value, 1);
    t.equal(ctorLen.writable, false);
    t.equal(ctorLen.enumerable, false);
    t.equal(ctorLen.configurable, true);

    const tagDesc = Object.getOwnPropertyDescriptor(Sample.prototype, Symbol.toStringTag)!;
    t.equal(tagDesc.value, 'Sample');
    t.equal(tagDesc.writable, false);
    t.equal(tagDesc.enumerable, false);
    t.equal(tagDesc.configurable, true);
    t.equal(Object.prototype.toString.call(new Sample()), '[object Sample]');

    t.equal(Object.getOwnPropertyDescriptor(Sample.prototype, 'size')!.enumerable, true);
    t.equal(Object.getOwnPropertyDescriptor(Sample.prototype, 'slice')!.enumerable, true);
    t.equal(Object.getOwnPropertyDescriptor(Sample, 'create')!.enumerable, true);
    t.equal(Sample.prototype.slice.length, 0);

    for (const target of [Sample, Sample.prototype]) {
      const emptyDesc = Object.getOwnPropertyDescriptor(target, 'EMPTY')!;
      t.equal(emptyDesc.value, 0);
      t.equal(emptyDesc.writable, false);
      t.equal(emptyDesc.enumerable, true);
      t.equal(emptyDesc.configurable, false);
    }
  });

  it('exposes individual composable descriptor helpers', (t) => {
    function fn(_a = 1, _b = 2) {}
    setFunctionLength(fn, 1);
    t.equal(fn.length, 1);

    const ns = {
      ping(_a = 1) {},
    };
    setPrototypeToStringTag(ns, 'ns');
    setMemberLength(ns, 'ping', 0);
    defineReadonlyConstant(ns, 'VERSION', 2);
    makeMembersEnumerable(ns, ['ping']);
    t.equal(Object.prototype.toString.call(ns), '[object ns]');
    t.equal(ns.ping.length, 0);
    t.equal(Object.getOwnPropertyDescriptor(ns, 'VERSION')!.configurable, false);

    class C {}
    defineInterfaceConstants(C, [['FLAG', 7]]);
    t.equal((C as unknown as { FLAG: number }).FLAG, 7);
    t.equal((C.prototype as unknown as { FLAG: number }).FLAG, 7);
  });

  it('preserves expected WebIDL descriptors on runtime globals', (t) => {
    t.equal(Blob.length, 0);
    t.equal(Blob.prototype.slice.length, 0);
    t.equal(Object.getOwnPropertyDescriptor(Blob.prototype, 'size')!.enumerable, true);
    t.equal(Object.getOwnPropertyDescriptor(Blob.prototype, Symbol.toStringTag)!.value, 'Blob');

    t.equal(File.length, 2);
    t.equal(Object.getOwnPropertyDescriptor(File.prototype, 'name')!.enumerable, true);

    t.equal(FileReader.EMPTY, 0);
    t.equal(FileReader.prototype.DONE, 2);
    t.equal(Object.getOwnPropertyDescriptor(FileReader, 'EMPTY')!.configurable, false);

    t.equal(WebSocket.length, 1);
    t.equal(WebSocket.OPEN, 1);
    t.equal(WebSocket.prototype.CLOSED, 3);
    t.equal(Object.getOwnPropertyDescriptor(WebSocket.prototype, 'url')!.enumerable, true);

    t.equal(Performance.length, 0);
    t.equal(Performance.prototype.now.length, 0);
    t.equal(Object.getOwnPropertyDescriptor(Performance.prototype, 'timeOrigin')!.enumerable, true);

    t.equal(Object.getOwnPropertyDescriptor(URL, 'createObjectURL')!.enumerable, true);
    t.equal(Object.getOwnPropertyDescriptor(console, Symbol.toStringTag)!.value, 'console');
    t.equal(console.assert.length, 0);
  });
});
