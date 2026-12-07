/**
 * The conformance runner: the reference device passes every case as the
 * oracle, the suite exercises every registered operation, and deliberately
 * wrong backends are caught — a wrong value, a lost NaN, a missed index
 * error — while a backend that holds fewer dtypes is skipped, not failed.
 */
import { describe, it } from 'fino:test/test';
import {
  conformanceCases,
  formatReport,
  runConformance,
  type ConformanceCase,
} from 'internal:tensor/conformance';
import { makeDevice, type DeviceBackend } from 'internal:tensor/backend';
import { DTYPES } from 'internal:tensor/dtype';
import { ReferenceBackend } from 'internal:tensor/reference';
import { defaultRegistry } from 'internal:tensor/registry';

type Overrides = Partial<Record<keyof DeviceBackend, unknown>>;

/**
 * Register, below the CPU's priority so `'auto'` is unaffected, a device of
 * type `type` that is a reference backend except for `overrides`, each of
 * which receives the real backend as `this`.
 */
function faulty(type: string, overrides: Overrides): string {
  const inner = new ReferenceBackend();
  const device = makeDevice(type, 0);
  const backend = new Proxy(inner, {
    get(target, key) {
      if (key === 'device') return device;
      const override = overrides[key as keyof DeviceBackend];
      if (override !== undefined) {
        return typeof override === 'function' ? override.bind(target) : override;
      }
      const value = Reflect.get(target, key) as unknown;
      return typeof value === 'function' ? value.bind(target) : value;
    },
  }) as DeviceBackend;
  defaultRegistry.register({
    type,
    priority: -1,
    probe: () => Promise.resolve([backend]),
    probeSync: () => [backend],
  });
  return type;
}

const names = (report: { results: readonly { name: string; status: string }[] }, status: string) =>
  report.results.filter((r) => r.status === status).map((r) => r.name);

describe('tensor conformance', () => {
  it('passes every case on the reference device, as the oracle', async (t) => {
    const report = await runConformance('cpu');
    t.ok(report.oracle, 'the run is marked as the oracle checking itself');
    t.equal(report.failed, 0, formatReport(report));
    t.equal(report.skipped, 0);
    t.equal(report.passed, conformanceCases().length);
  });

  it('exercises every registered operation', async (t) => {
    const report = await runConformance('cpu');
    // Other test files may register test-only operations in this Realm.
    t.deepEqual(
      report.uncovered.filter((op) => !op.startsWith('test.')),
      [],
    );
  });

  it('names every case uniquely', (t) => {
    const all = conformanceCases().map((c) => c.name);
    t.equal(new Set(all).size, all.length);
  });

  it('reports what a filtered run did not exercise', async (t) => {
    const report = await runConformance('cpu', { filter: 'matmul' });
    t.ok(report.results.length >= 2);
    t.ok(
      report.results.every((r) => r.name.includes('matmul')),
      'only matching cases ran',
    );
    t.ok(report.uncovered.includes('softmax'), 'and the rest is reported as not exercised');
    t.notOk(report.uncovered.includes('matmul'));
  });

  it('fails a backend that computes a wrong value, naming the element', async (t) => {
    const type = faulty('wrongadd', {
      // Subtracts where it should add.
      elementwise(this: ReferenceBackend, op: string, ...rest: unknown[]) {
        const real = ReferenceBackend.prototype.elementwise as (...args: unknown[]) => void;
        real.call(this, op === 'add' ? 'sub' : op, ...rest);
      },
    });
    const report = await runConformance(type);
    t.notOk(report.oracle);
    const failed = names(report, 'failed');
    t.ok(failed.includes('binary add'), formatReport(report));
    t.notOk(failed.includes('binary mul'), 'cases that never add still pass');
    t.notOk(failed.includes('matmul'));
    const detail = report.results.find((r) => r.name === 'binary add')!.detail!;
    t.match(detail, /elements differ; element \d+ is .*, want .* \(rtol 0.00001/);
  });

  it('fails a backend that loses NaN', async (t) => {
    const type = faulty('nonan', {
      async read(
        this: ReferenceBackend,
        buffer: never,
        offset: number,
        dst: Uint8Array,
        stream: never,
      ) {
        await ReferenceBackend.prototype.read.call(this, buffer, offset, dst, stream);
        if (dst.byteLength % 4 === 0) {
          const floats = new Float32Array(dst.buffer, dst.byteOffset, dst.byteLength / 4);
          for (let i = 0; i < floats.length; i++) if (Number.isNaN(floats[i])) floats[i] = 0;
        }
      },
    });
    const report = await runConformance(type, { filter: 'NaN' });
    t.deepEqual(
      names(report, 'failed'),
      ['NaN and infinities are preserved'],
      formatReport(report),
    );
  });

  it('fails a backend that misses an index out of range', async (t) => {
    const type = faulty('noindexcheck', {
      indexAxis(this: ReferenceBackend, ...args: Parameters<ReferenceBackend['indexAxis']>) {
        try {
          ReferenceBackend.prototype.indexAxis.apply(this, args);
        } catch {
          // A backend that clamps or ignores a bad index instead of reporting it.
        }
      },
    });
    const report = await runConformance(type, { filter: 'out of range' });
    t.equal(report.failed, 1);
    t.equal(report.results[0]!.detail, 'realizing succeeded, but it must fail');
  });

  it('fails a backend that reports an index error as something else', async (t) => {
    const type = faulty('wrongerror', {
      indexAxis() {
        throw new Error('device lost');
      },
    });
    const report = await runConformance(type, { filter: 'out of range' });
    t.equal(report.failed, 1);
    t.match(
      report.results[0]!.detail!,
      /realize threw Error: device lost, not a realization failing with/,
    );
  });

  it('skips cases a backend cannot hold, rather than failing them', async (t) => {
    const type = faulty('nohalf', {
      caps: Object.freeze({
        class: 'kernel',
        dtypes: DTYPES.filter((d) => d !== 'f16' && d !== 'bf16'),
        unifiedMemory: true,
      }),
    });
    const report = await runConformance(type);
    t.equal(report.failed, 0, formatReport(report));
    const skipped = names(report, 'skipped');
    t.ok(skipped.includes('unary on integers and halves'), 'an f16 input is skipped');
    t.ok(skipped.includes('creation: arange and linspace'), 'so is an f16 made inside the program');
    t.ok(skipped.includes('binary on integers with weak scalars') === false);
    t.match(
      report.results.find((r) => r.name === 'creation: arange and linspace')!.detail!,
      /does not support f16/,
    );
  });

  it('runs given cases, and fails one whose oracle cannot run it', async (t) => {
    const broken: ConformanceCase = {
      name: 'broken',
      covers: [],
      inputs: [{ shape: [2] }, { shape: [3] }],
      run: ([a, b]) => a!.add(b!),
    };
    const report = await runConformance('cpu', { cases: [broken] });
    t.equal(report.failed, 1);
    t.match(report.results[0]!.detail!, /the oracle failed: compose threw .*cannot broadcast/);
    t.match(formatReport(report), /failed broken: the oracle failed/);
    t.match(formatReport(report), /0 passed, 1 failed, 0 skipped/);
    const unrejected = await runConformance('cpu', {
      cases: [
        {
          ...broken,
          name: 'unrejected',
          inputs: [{ shape: [2] }],
          run: ([a]) => a!.neg(),
          rejects: /never/,
        },
      ],
    });
    t.match(
      unrejected.results[0]!.detail!,
      /the oracle did not reject as the case requires: it succeeded/,
    );
  });
});
