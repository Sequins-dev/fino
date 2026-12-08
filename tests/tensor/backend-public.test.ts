/**
 * The experimental `fino:tensor/backend` and `fino:tensor/conformance`
 * surfaces: what they export, that an out-of-tree backend written against
 * them alone (`fixtures/out-of-tree-backend.ts`) registers through the
 * public registry, computes, and passes the conformance suite in a Realm
 * where `internal:*` is blocked, as it is for user code; and that the
 * registry's public entry points refuse malformed providers and report
 * failing probes.
 */
import { describe, it } from 'fino:test/test';
import { ImportMap, Realm } from 'fino:realm';
import * as backendApi from 'fino:tensor/backend';
import * as conformanceApi from 'fino:tensor/conformance';
import { device, tensor } from 'fino:tensor';
import {
  probeFailures,
  registerProvider,
  registeredTypes,
  ReferenceBackend,
  requireDType,
  type DeviceBackend,
} from 'fino:tensor/backend';
import { conformanceCases, gradCheck, runConformance } from 'fino:tensor/conformance';
import { registerDelegating } from './fixtures/out-of-tree-backend.ts';

const blockInternal = () => new ImportMap([{ pattern: 'internal:*', directive: 'block' }]);

interface Summary {
  device: string;
  oracle: boolean;
  passed: number;
  failed: number;
  skipped: number;
  failures: string[];
  uncovered: string[];
}

interface OutOfTree {
  types: string[];
  auto: string;
  value: number;
  calls: Record<string, number>;
  full: Summary;
  narrow: Summary;
  oracle: Summary;
}

describe('fino:tensor/backend: surface', () => {
  it('exports exactly the documented values', (t) => {
    t.deepEqual(Object.keys(backendApi).sort(), [
      'BINARY_OPS',
      'COMPARE_OPS',
      'DTYPES',
      'LINE_OPS',
      'LOGICAL_OPS',
      'REDUCE_OPS',
      'ReferenceBackend',
      'UNARY_OPS',
      'dtypeInfo',
      'formatDevice',
      'fromBf16Bits',
      'fromF16Bits',
      'isFloat',
      'makeDevice',
      'parseDevice',
      'probeFailures',
      'registerProvider',
      'registeredTypes',
      'requireDType',
      'roundToDType',
      'sameDevice',
      'toBf16Bits',
      'toF16Bits',
    ]);
  });

  it('keeps the internal modules it is built on private to user code', async (t) => {
    for (const specifier of ['internal:tensor/backend', 'internal:tensor/registry']) {
      using realm = Realm.fromSource(`import '${specifier}';`, {
        specifier: new URL('./fixtures/out-of-tree-entry.ts', import.meta.url).pathname,
        overrides: blockInternal(),
      });
      let error = '';
      try {
        await realm.run();
      } catch (caught) {
        error = String(caught);
      }
      t.ok(error.includes('blocked'), `${specifier} is blocked: ${error}`);
    }
  });
});

describe('fino:tensor/conformance: surface', () => {
  it('exports exactly the documented values', (t) => {
    t.deepEqual(Object.keys(conformanceApi).sort(), [
      'conformanceCases',
      'formatReport',
      'gradCheck',
      'runConformance',
      'toleranceFor',
      'withinTolerance',
    ]);
  });

  it('exposes gradCheck as the gradient oracle', async (t) => {
    const good = await gradCheck((x) => x.mul(x).sum(), [tensor([0.5, -1.5, 2], { dtype: 'f64' })]);
    t.ok(good.ok, good.mismatches.join('\n'));
    t.deepEqual(good.ops, ['mul', 'sum']);
  });
});

describe('an out-of-tree backend', () => {
  it(
    'is written, registered, and conformance-checked through the public surface alone',
    { timeout: 120_000 },
    async (t) => {
      using realm = new Realm<() => Promise<OutOfTree>>({
        entry: new URL('./fixtures/out-of-tree-entry.ts', import.meta.url).pathname,
        overrides: blockInternal(),
      });
      const result = await realm.call();
      t.ok(result.types.includes('outoftree'), 'the public registry lists it');
      t.equal(result.auto, 'cpu', "a negative priority leaves 'auto' on the CPU");
      t.equal(result.value, 12, 'a computation on it gives the right value');
      for (const method of ['alloc', 'write', 'elementwise', 'reduce', 'read']) {
        t.ok((result.calls[method] ?? 0) > 0, `the computation reached its ${method}()`);
      }

      const cases = conformanceCases().length;
      t.equal(result.oracle.oracle, true, 'the CPU run is marked as the oracle checking itself');
      t.equal(result.oracle.passed, cases);
      t.deepEqual(result.full.failures, []);
      t.deepEqual(
        { ...result.full, failures: undefined },
        {
          device: 'outoftree:0',
          oracle: false,
          passed: cases,
          failed: 0,
          skipped: 0,
          failures: undefined,
          uncovered: [],
        },
        'it passes every case, and every registered operation is exercised',
      );

      t.deepEqual(result.narrow.failures, []);
      t.equal(result.narrow.failed, 0, 'holding fewer dtypes fails nothing');
      t.ok(
        result.narrow.skipped > 0,
        `cases needing other dtypes are skipped (${result.narrow.skipped})`,
      );
      t.equal(result.narrow.passed + result.narrow.skipped, cases);
    },
  );

  it('is refused a dtype it does not declare, naming itself and what it holds', async (t) => {
    const backend = registerDelegating('oottestnarrow', ['f32', 'i32']);
    t.throws(
      () => tensor([1, 2], { dtype: 'f16', device: 'oottestnarrow' }),
      /device oottestnarrow:0 does not support f16; it supports i32, f32/,
    );
    t.throws(() => requireDType(backend, 'bool'), /it supports i32, f32/);
    const report = await runConformance('oottestnarrow', { filter: 'creation' });
    t.equal(report.failed, 0);
  });
});

describe('the public registry', () => {
  it('refuses a malformed provider', (t) => {
    t.throws(() => registerProvider(null as never), /a provider is an object/);
    t.throws(
      () => registerProvider({ type: 'x', priority: 0 } as never),
      /a provider is an object/,
    );
    t.throws(
      () =>
        registerProvider({
          type: 'x',
          priority: 0,
          probe: () => Promise.resolve([]),
          probeSync: 1 as never,
        }),
      /probeSync that is not a function/,
    );
    t.throws(
      () => registerProvider({ type: 'Bad Type', priority: 0, probe: () => Promise.resolve([]) }),
      /invalid device type/,
    );
    t.throws(
      () => registerProvider({ type: 'x', priority: Number.NaN, probe: () => Promise.resolve([]) }),
      /invalid priority/,
    );
    t.ok(!registeredTypes().includes('x'), 'nothing was registered');
  });

  it('never replaces a built-in provider, or one whose devices were resolved', async (t) => {
    const provider = (type: string) => {
      const backend = new ReferenceBackend(0, type);
      return {
        type,
        priority: 5,
        probe: () => Promise.resolve([backend]),
        probeSync: () => [backend],
      };
    };
    for (const type of ['cpu', 'blas']) {
      t.throws(() => registerProvider(provider(type)), /is built in and cannot be replaced/);
    }
    t.equal((await device('auto')).type, 'cpu', "'auto' still resolves to the reference oracle");
    const report = await runConformance('cpu', { filter: 'matmul' });
    t.ok(report.oracle && report.failed === 0, 'the oracle is still the reference backend');

    registerDelegating('oottestresolved');
    await device('oottestresolved');
    t.throws(
      () => registerProvider({ ...provider('oottestresolved'), priority: -1 }),
      /its devices were resolved; it cannot be replaced/,
    );

    // A provider nothing has probed yet may still be replaced.
    registerProvider({ ...provider('oottestunprobed'), priority: -1 });
    registerDelegating('oottestunprobed');
    t.equal((await device('oottestunprobed')).type, 'oottestunprobed');
  });

  it('reports a probe that throws, and resolves past it', async (t) => {
    const before = probeFailures().length;
    registerProvider({
      type: 'oottestbroken',
      priority: -2,
      probe: () => Promise.reject(new Error('no such hardware')),
    });
    await t.rejects(
      () => device('oottestbroken'),
      /device oottestbroken:0 is not available; found none/,
    );
    const failures = probeFailures().slice(before);
    t.equal(failures.length, 1);
    t.equal(failures[0]!.type, 'oottestbroken');
    t.match(String(failures[0]!.error), /no such hardware/);
    t.equal((await device('auto')).type, 'cpu');
  });

  it('accepts a provider whose devices are any DeviceBackend', async (t) => {
    const backend: DeviceBackend = registerDelegating('oottestplain');
    t.equal((await device('oottestplain')).type, 'oottestplain');
    using x = tensor([3], { dtype: 'f32', device: backend.device });
    t.equal(await x.add(1).item(), 4);
  });
});
