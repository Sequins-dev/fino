/**
 * The kernel cache: each kernel lowered and compiled once per driver, shared
 * while in flight, retried after a failure, refused up front when the device
 * cannot run it, and closed on dispose; plus the lowering for each dialect and
 * the named dispatch helper.
 */
import { describe, it } from 'fino:test/test';
import type { Kernel } from 'internal:kernel/templates';
import { elementwise, unarySpec } from 'internal:kernel/templates';
import { createFakeDriver } from 'internal:gpu/fake';
import type { GpuDriverInfo } from 'internal:gpu/driver';
import {
  KernelCache,
  decodeKir,
  encodeKir,
  kernelDispatch,
  layoutOf,
  programFor,
  unsupportedReason,
} from 'internal:gpu/cache';
import { NEG_IN, NEG_OUT, neg } from './conformance.ts';

const abs = elementwise(unarySpec('abs', { dtype: 'f32', layout: 'contiguous' }, 'f32'));
const half = elementwise(unarySpec('neg', { dtype: 'f16', layout: 'contiguous' }, 'f16'));

/** `kernel` with some of its IR replaced, under its own key. */
function variant(kernel: Kernel, ir: Partial<Kernel['ir']>): Kernel {
  return { key: `${kernel.key}+${JSON.stringify(ir)}`, ir: { ...kernel.ir, ...ir } };
}

describe('kernel cache', () => {
  it('compiles each kernel once, sharing a compilation in flight', async (t) => {
    await using driver = createFakeDriver();
    const cache = new KernelCache(driver);
    const [a, b] = await Promise.all([cache.pipeline(neg), cache.pipeline(neg)]);
    t.equal(a, b);
    t.equal(await cache.pipeline(neg), a);
    t.notEqual(await cache.pipeline(abs), a);
    t.deepEqual(cache.stats, { hits: 2, compiles: 2, failures: 0, size: 2 });
    t.equal(driver.log.filter((line) => line.startsWith('compile')).length, 2);
  });

  it('does not keep a failed compilation, so it is retried', async (t) => {
    let fail = true;
    await using driver = createFakeDriver({
      onCompile: () => {
        if (fail) throw new Error('out of registers');
      },
    });
    const cache = new KernelCache(driver);
    const first = cache.pipeline(neg);
    const shared = cache.pipeline(neg);
    await t.rejects(() => first, /out of registers/);
    await t.rejects(() => shared, /out of registers/, 'a caller sharing it fails too');
    t.deepEqual(cache.stats, { hits: 1, compiles: 1, failures: 1, size: 0 });
    fail = false;
    await cache.pipeline(neg);
    t.deepEqual(cache.stats, { hits: 1, compiles: 2, failures: 1, size: 1 });
  });

  it('refuses up front what the device cannot run', async (t) => {
    await using driver = createFakeDriver({
      features: { f16: false, subgroups: false },
      limits: { maxWorkgroupThreads: 256, maxParamBytes: 8 },
    });
    const cache = new KernelCache(driver);
    const cases: [Kernel, RegExp][] = [
      [half, /no 16-bit float storage/],
      [variant(neg, { caps: { subgroups: true } }), /no subgroup operations/],
      [variant(neg, { wg: [512, 1, 1] }), /needs 512 threads per workgroup; fake allows 256/],
      [
        variant(neg, {
          params: ['a', 'b', 'c'].map((name) => ({ name, type: 'u32' as const })),
        }),
        /needs 12 parameter bytes; fake allows 8/,
      ],
    ];
    for (const [kernel, reason] of cases) {
      t.match(cache.unsupported(kernel) ?? '', reason);
      t.throws(() => cache.pipeline(kernel), reason);
    }
    t.equal(cache.unsupported(neg), null);
    t.equal(
      cache.unsupported(variant(neg, { caps: { atomicFloat: true } })),
      null,
      'float atomics have a portable fallback',
    );
    t.deepEqual(cache.stats, { hits: 0, compiles: 0, failures: 0, size: 0 });
  });

  it('closes its pipelines on dispose, including those still compiling', async (t) => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    await using driver = createFakeDriver({
      onCompile: (p) => (p.entry === abs.ir.name ? gate : undefined),
    });
    const cache = new KernelCache(driver);
    const ready = await cache.pipeline(neg);
    const compiling = cache.pipeline(abs);
    cache.dispose();
    cache.dispose();
    t.ok(ready.closed);
    t.throws(() => cache.pipeline(neg), /disposed/);
    release();
    t.ok((await compiling).closed, 'closed once it finished');
    t.equal(driver.usage().pipelines, 0);
    t.equal(cache.stats.size, 0);
  });

  it('serves compiled pipelines synchronously through getCompiled()', async (t) => {
    await using driver = createFakeDriver();
    const cache = new KernelCache(driver);
    t.equal(cache.getCompiled(neg), undefined, 'miss before compile');
    const compiled = await cache.pipeline(neg);
    t.equal(cache.getCompiled(neg), compiled, 'synchronous hit after compile');
    t.equal(cache.stats.hits, 1, 'getCompiled records cache hit');
    cache.dispose();
    t.throws(() => cache.getCompiled(neg), /disposed/);
  });
});

describe('kernel cache: lowering', () => {
  const info = (dialect: GpuDriverInfo['dialect']): GpuDriverInfo => ({
    name: dialect,
    dialect,
    unifiedMemory: true,
    features: { f16: true, subgroups: true, atomicFloat: true },
    limits: {
      maxBufferBytes: 1 << 20,
      maxWorkgroupThreads: 1024,
      maxParamBytes: 128,
      maxGroups: 65535,
      bindingAlignment: 4,
    },
  });

  it('lowers to each dialect, named by its entry point', (t) => {
    const msl = programFor(neg.ir, info('msl'));
    t.equal(msl.dialect, 'msl');
    t.equal(msl.entry, neg.ir.name);
    t.match((msl as { source: string }).source, new RegExp(`kernel void ${neg.ir.name}\\(`));
    const spirv = programFor(neg.ir, info('spirv'));
    t.equal(spirv.dialect, 'spirv');
    t.equal((spirv as { words: Uint32Array }).words[0], 0x07230203, 'SPIR-V magic');
    const kir = programFor(neg.ir, info('kir'));
    t.deepEqual(decodeKir((kir as { source: string }).source), neg.ir);
  });

  it('keeps the numbers JSON cannot hold through kir source', (t) => {
    const specials = [NaN, Infinity, -Infinity, -0, 0, 1.5];
    const source = encodeKir({ ...neg.ir, name: 'specials', specials } as unknown as Kernel['ir']);
    const back = (decodeKir(source) as unknown as { specials: number[] }).specials;
    t.equal(back.length, specials.length);
    specials.forEach((v, i) => t.ok(Object.is(back[i], v), `${String(v)} survives`));
    t.equal(
      JSON.stringify(decodeKir(encodeKir(neg.ir))),
      JSON.stringify(neg.ir),
      'ordinary IR is unchanged',
    );
  });

  it('describes the layout a kernel dispatches with', (t) => {
    t.deepEqual(layoutOf(neg.ir), {
      workgroup: neg.ir.wg,
      bindings: 2,
      paramBytes: 4 * neg.ir.params.length,
    });
  });

  it('reports why a device cannot run a kernel, or null', (t) => {
    t.equal(unsupportedReason(neg.ir, info('msl')), null);
    t.match(
      unsupportedReason(half.ir, {
        ...info('spirv'),
        features: { ...info('spirv').features, f16: false },
      })!,
      /spirv has no 16-bit/,
    );
  });
});

describe('kernel cache: dispatch', () => {
  it('binds buffers and packs parameters by name', async (t) => {
    await using driver = createFakeDriver();
    const cache = new KernelCache(driver);
    const pipeline = await cache.pipeline(neg);
    const x = driver.createBuffer(16);
    const y = driver.createBuffer(16);
    const command = kernelDispatch(neg, pipeline, {
      buffers: { [NEG_OUT]: { buffer: y, offset: 4 }, [NEG_IN]: x },
      params: { n: 3 },
      groups: [1, 1, 1],
    });
    if (command.kind !== 'dispatch') throw new Error('not a dispatch');
    t.deepEqual(command.buffers, [x, { buffer: y, offset: 4 }], 'in declaration order');
    t.deepEqual(Array.from(new Uint32Array(command.params as ArrayBuffer)), [3]);
    t.throws(
      () =>
        kernelDispatch(neg, pipeline, {
          buffers: { [NEG_IN]: x },
          params: { n: 1 },
          groups: [1, 1, 1],
        }),
      new RegExp(`no buffer for '${NEG_OUT}'`),
    );
    t.throws(
      () =>
        kernelDispatch(neg, pipeline, {
          buffers: { [NEG_IN]: x, [NEG_OUT]: y, extra: x },
          params: { n: 1 },
          groups: [1, 1, 1],
        }),
      /has no buffer 'extra'/,
    );
    t.throws(
      () =>
        kernelDispatch(neg, pipeline, {
          buffers: { [NEG_IN]: x, [NEG_OUT]: y },
          groups: [1, 1, 1],
        }),
      /missing value for kernel parameter 'n'/,
    );
  });
});
