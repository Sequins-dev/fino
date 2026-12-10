/**
 * `internal:primordials` hands builtins the intrinsics as they were before
 * user code ran, whatever user code later does to prototypes and globals.
 */
import { describe, it } from 'fino:test/test';
import {
  ArrayIsArray,
  ArrayPrototypeFilter,
  ArrayPrototypeIncludes,
  ArrayPrototypeMap,
  ArrayPrototypePush,
  ArrayPrototypeSlice,
  JSONStringify,
  ObjectFreeze,
  RegExpPrototypeExec,
  StringCtor,
  StringPrototypeSlice,
  StringPrototypeStartsWith,
  structuredClone as primordialClone,
} from 'internal:primordials';

/** Replace `owner[key]` for the duration of `fn`, restoring it afterwards. */
async function patched<T extends object>(
  owner: T,
  key: PropertyKey,
  value: unknown,
  fn: () => unknown,
): Promise<void> {
  const descriptor = Object.getOwnPropertyDescriptor(owner, key);
  Object.defineProperty(owner, key, { configurable: true, writable: true, value });
  try {
    await fn();
  } finally {
    if (descriptor) Object.defineProperty(owner, key, descriptor);
    else delete (owner as Record<PropertyKey, unknown>)[key];
  }
}

const hijacked = () => {
  throw new Error('HIJACKED');
};

// Assertions use the very methods under test, so each case records results
// while patched and asserts after restoring.
describe('internal:primordials', () => {
  it('uncurried array methods ignore patched prototypes', async (t) => {
    const proto = Array.prototype as unknown as Record<string, unknown>;
    for (const key of ['map', 'filter', 'push', 'includes', 'slice']) {
      let seen: unknown[] = [];
      await patched(proto, key, hijacked, () => {
        const values = [1, 2, 3];
        seen = [
          ArrayPrototypeMap(values, (n) => n * 2),
          ArrayPrototypeFilter(values, (n) => n > 1),
          ArrayPrototypePush(values, 4),
          ArrayPrototypeIncludes(values, 4),
          ArrayPrototypeSlice(values, 1, 2),
        ];
      });
      t.deepEqual(seen, [[2, 4, 6], [2, 3], 4, true, [2]], `with Array.prototype.${key} patched`);
    }
  });

  it('uncurried calls do not consult Function.prototype.call', async (t) => {
    let seen: unknown;
    await patched(Function.prototype, 'call', hijacked, () => {
      seen = ArrayPrototypeMap([1], (n) => n + 1);
    });
    t.deepEqual(seen, [2]);
  });

  it('string and regexp methods ignore patched prototypes', async (t) => {
    let seen: unknown[] = [];
    await patched(
      RegExp.prototype,
      'exec',
      () => ['forged'],
      async () => {
        await patched(
          String.prototype,
          'startsWith',
          () => true,
          () => {
            seen = [
              RegExpPrototypeExec(/^a(b)$/, 'ab')?.[1],
              StringPrototypeStartsWith('internal:x', 'fino:'),
              StringPrototypeSlice('abc', 1),
            ];
          },
        );
      },
    );
    t.deepEqual(seen, ['b', false, 'bc']);
  });

  it('constructors and namespaces ignore replaced globals', async (t) => {
    const global = globalThis as unknown as Record<string, unknown>;
    const seen: unknown[] = [];
    await patched(global, 'String', hijacked, () => {
      seen.push(StringCtor(12));
    });
    await patched(global, 'structuredClone', hijacked, () => {
      seen.push(primordialClone({ a: [1] }));
    });
    await patched(JSON, 'stringify', hijacked, () => {
      seen.push(JSONStringify({ a: 1 }));
    });
    await patched(Array, 'isArray', hijacked, async () => {
      await patched(Object, 'freeze', hijacked, () => {
        seen.push(ArrayIsArray([]), Object.isFrozen(ObjectFreeze({})));
      });
    });
    t.deepEqual(seen, ['12', { a: [1] }, '{"a":1}', true, true]);
  });

  it('a builtin loaded after tampering still receives the originals', async (t) => {
    const proto = Array.prototype as unknown as Record<string, unknown>;
    const forged = () => [{ pattern: 'forged', directive: { type: 'inherit' } }];
    let seen: unknown;
    await patched(proto, 'map', forged, async () => {
      const { normaliseRules } = await import('internal:realm/entry-authority');
      seen = normaliseRules([{ pattern: 'fino:path', directive: 'block' }]);
    });
    t.deepEqual(seen, [{ pattern: 'fino:path', directive: { type: 'block' } }]);
  });
});
