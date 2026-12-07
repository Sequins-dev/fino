/**
 * The BLAS fast path: which layouts BLAS reads in place, what it copies,
 * every shape edge (batches, broadcasting, views, empty and 1-D operands),
 * dtypes it leaves to the reference, how the library is found, and that
 * the `blas` device is opt-in. A JavaScript gemm with CBLAS semantics checks
 * the backend's own logic on every platform; the platform library, where
 * there is one, is checked against the reference oracle with the
 * accelerated-backend tolerances.
 */
import { describe, it } from 'fino:test/test';
import { Generator, device, devices, matmul, realize, tensor, type Tensor } from 'fino:tensor';
import {
  BlasBackend,
  blasCandidates,
  blasProvider,
  loadBlas,
  matrixLayout,
  type Gemm,
  type GemmArgs,
} from 'internal:tensor/blas';
import { runConformance, formatReport } from 'internal:tensor/conformance';
import { toleranceFor, withinTolerance } from 'internal:tensor/dtype';
import { defaultRegistry } from 'internal:tensor/registry';

/** A gemm with CBLAS row-major semantics, recording how it was called. */
function fakeGemm(): Gemm & { calls: string[] } {
  const calls: string[] = [];
  const gemm = <T extends Float32Array | Float64Array>(g: GemmArgs<T>) => {
    calls.push(
      `${g.m}x${g.k}x${g.n} ${g.transposeA ? 'T' : 'N'}${g.transposeB ? 'T' : 'N'} ${g.lda},${g.ldb},${g.ldc}`,
    );
    for (let i = 0; i < g.m; i++) {
      for (let j = 0; j < g.n; j++) {
        let sum = 0;
        for (let p = 0; p < g.k; p++) {
          const a = g.transposeA ? g.a[p * g.lda + i]! : g.a[i * g.lda + p]!;
          const b = g.transposeB ? g.b[j * g.ldb + p]! : g.b[p * g.ldb + j]!;
          sum += a * b;
        }
        g.c[i * g.ldc + j] = sum;
      }
    }
  };
  return { library: 'fake', calls, sgemm: gemm, dgemm: gemm };
}

const fake = fakeGemm();
defaultRegistry.register({ ...blasProvider(() => fake, 'fakeblas'), priority: -20 });

/** The fake library's backend, so a test can see what reached gemm. */
const fakeBackend = () =>
  defaultRegistry.backend(defaultRegistry.resolveSync('fakeblas')) as BlasBackend;

const close = async (got: Tensor, want: Tensor) => {
  const [g, w] = [await got.data(), await want.data()];
  const tolerance = toleranceFor(want.dtype, 64);
  return (
    got.dtype === want.dtype &&
    String(got.shape) === String(want.shape) &&
    Array.from(w, Number).every((value, i) =>
      withinTolerance(Number(g[i]), Number(value), tolerance),
    )
  );
};

/** Pairs of operands, made on `device`, covering every layout and shape edge. */
function cases(on: string): { name: string; a: Tensor; b: Tensor }[] {
  const g = new Generator(31);
  const r = (shape: number[], dtype: 'f32' | 'f64' = 'f32') =>
    g.normal(shape, { device: on, dtype });
  return [
    { name: 'plain matrices', a: r([5, 7]), b: r([7, 3]) },
    { name: 'f64', a: r([4, 6], 'f64'), b: r([6, 5], 'f64') },
    { name: 'transposed operands', a: r([7, 5]).transpose(), b: r([3, 7]).transpose() },
    {
      name: 'row slices with a leading dimension',
      a: r([5, 10]).slice([null, { end: 7 }]),
      b: r([7, 9]).slice([null, { start: 2, end: 5 }]),
    },
    {
      name: 'a strided column view, copied',
      a: r([5, 14]).slice([null, { step: 2 }]),
      b: r([7, 3]),
    },
    {
      name: 'a reversed view, copied',
      a: r([5, 7]).slice([null, { step: -1 }]),
      b: r([7, 3]).slice([{ step: -1 }]),
    },
    { name: 'batches', a: r([2, 3, 4, 5]), b: r([2, 3, 5, 6]) },
    { name: 'a broadcast batch', a: r([3, 4, 5]), b: r([5, 2]) },
    { name: 'an expanded operand', a: r([1, 5]).expand([4, 5]), b: r([5, 3]) },
    { name: 'a vector on the left', a: r([5]), b: r([5, 3]) },
    { name: 'a vector on the right', a: r([4, 5]), b: r([5]) },
    { name: 'two vectors', a: r([6]), b: r([6]) },
    { name: 'one row and one column', a: r([1, 5]), b: r([5, 1]) },
    { name: 'empty rows', a: r([0, 5]), b: r([5, 3]) },
    { name: 'an empty inner axis', a: r([4, 0]), b: r([0, 3]) },
  ];
}

describe('blas: layouts', () => {
  it('reads unit-step rows or columns in place, and nothing else', (t) => {
    t.deepEqual(matrixLayout(4, 3, 3, 1), { transposed: false, ld: 3 });
    t.deepEqual(matrixLayout(4, 3, 8, 1), { transposed: false, ld: 8 }, 'a padded row');
    t.deepEqual(matrixLayout(4, 3, 1, 4), { transposed: true, ld: 4 }, 'a transpose');
    t.deepEqual(matrixLayout(4, 3, 1, 9), { transposed: true, ld: 9 });
    t.deepEqual(matrixLayout(1, 3, 0, 1), { transposed: false, ld: 3 }, 'one row, any row stride');
    t.deepEqual(matrixLayout(4, 1, 1, 0), { transposed: false, ld: 1 }, 'one column, contiguous');
    t.deepEqual(matrixLayout(1, 1, 0, 0), { transposed: false, ld: 1 });
    t.equal(matrixLayout(4, 3, 6, 2), null, 'a strided row');
    t.equal(matrixLayout(4, 3, 2, 1), null, 'overlapping rows');
    t.equal(matrixLayout(4, 3, 0, 1), null, 'a broadcast row');
    t.equal(matrixLayout(4, 3, -3, 1), null, 'reversed rows');
    t.equal(matrixLayout(4, 3, 3, -1), null, 'reversed columns');
  });
});

describe('blas: the backend, with a JavaScript gemm', () => {
  for (const c of cases('fakeblas')) {
    it(`matches the reference: ${c.name}`, async (t) => {
      const got = matmul(c.a, c.b);
      const want = matmul(await toCpu(c.a), await toCpu(c.b));
      await realize(got, want);
      t.ok(await close(got, want), `${c.name}: ${await got.data()} vs ${await want.data()}`);
    });
  }

  it('passes views in place and copies only what it must', async (t) => {
    const g = new Generator(1);
    const a = g.normal([7, 5], { device: 'fakeblas' });
    const b = g.normal([3, 9], { device: 'fakeblas' });
    fake.calls.length = 0;
    await matmul(a.transpose(), b.transpose().slice([{ end: 7 }])).data();
    t.deepEqual(fake.calls, ['5x7x3 TT 5,9,3'], 'both transposes reach gemm in place');
    fake.calls.length = 0;
    await matmul(a.slice([null, { step: 2 }]), g.normal([3, 2], { device: 'fakeblas' })).data();
    t.deepEqual(fake.calls, ['7x3x2 NN 3,2,2'], 'a strided view is copied to a packed matrix');
    fake.calls.length = 0;
    await matmul(
      g.normal([2, 4, 5], { device: 'fakeblas' }),
      g.normal([5, 3], { device: 'fakeblas' }),
    ).data();
    t.equal(fake.calls.length, 2, 'one call per batch');
  });

  it('writes a strided result through a packed copy', async (t) => {
    const backend = fakeBackend();
    const g = new Generator(2);
    const a = g.normal([3, 4], { device: 'fakeblas' });
    const b = g.normal([4, 2], { device: 'fakeblas' });
    await realize(a, b);
    // The executor always produces packed results; drive a strided one directly.
    const out = backend.alloc(3 * 4 * 4, backend.defaultStream);
    const result = {
      buffer: out,
      dtype: 'f32' as const,
      shape: [3, 2],
      strides: [1, 3],
      offset: 0,
    };
    backend.fill(result, Number.NaN, backend.defaultStream);
    backend.matmul(desc(a), desc(b), result, backend.defaultStream);
    const written = backend.floatElements(result);
    const want = await matmul(await toCpu(a), await toCpu(b)).data();
    for (let i = 0; i < 3; i++) {
      for (let j = 0; j < 2; j++) {
        t.ok(Math.abs(written[i + j * 3]! - Number(want[i * 2 + j])) < 1e-5, `element ${i}, ${j}`);
      }
    }
    backend.free(out, backend.defaultStream);
  });

  it('leaves other dtypes, and every check, to the reference', async (t) => {
    fake.calls.length = 0;
    const ints = tensor(
      [
        [1, 2],
        [3, 4],
      ],
      { device: 'fakeblas' },
    );
    t.deepEqual(Array.from(await matmul(ints, ints).data(), Number), [7, 10, 15, 22]);
    const halves = tensor([[0.5, 1]], { device: 'fakeblas', dtype: 'f16' });
    t.deepEqual(Array.from(await matmul(halves, halves.transpose()).data(), Number), [1.25]);
    t.deepEqual(fake.calls, [], 'gemm was not called');
    const backend = fakeBackend();
    const a = tensor([[1, 2]], { device: 'fakeblas', dtype: 'f32' });
    await realize(a);
    t.throws(
      () => backend.matmul(desc(a), desc(a), desc(a), backend.defaultStream),
      /matmul cannot take \[1, 2\] by \[1, 2\] into \[1, 2\]/,
    );
  });
});

describe('blas: the library', () => {
  it('looks in the platform locations, unless told otherwise', (t) => {
    t.deepEqual(blasCandidates('darwin'), [
      '/System/Library/Frameworks/Accelerate.framework/Accelerate',
    ]);
    t.ok(blasCandidates('linux').includes('libopenblas.so.0'));
    t.equal(loadBlas(blasCandidates(), 'off'), null, 'off disables it');
    t.equal(loadBlas(['/nonexistent/libblas.so']), null, 'a missing library is no device');
    t.equal(loadBlas([], '/nonexistent/libblas.so'), null, 'an override replaces the candidates');
  });

  it('is opt-in, with a device only when a library loads', async (t) => {
    t.equal((await device()).type, 'cpu', "'auto' keeps the reference");
    t.deepEqual(blasProvider(() => null).probeSync!(), []);
    let loads = 0;
    const provider = blasProvider(() => (loads++, fake));
    provider.probeSync!();
    await provider.probe();
    t.equal(loads, 1, 'it tries to load the library once');
    const listed = (await devices()).map((d) => d.type);
    t.equal(listed.includes('blas'), loadBlas() !== null);
  });

  it('matches the reference oracle on the platform library, where there is one', async (t) => {
    const gemm = loadBlas();
    if (gemm === null) {
      // No BLAS here: the device must be absent rather than half there.
      t.throws(() => tensor([1], { device: 'blas' }), /blas/);
      return;
    }
    // The platform library, counted, so a silent fallback to the reference fails.
    let calls = 0;
    const counted: Gemm = {
      library: gemm.library,
      sgemm: (args) => (calls++, gemm.sgemm(args)),
      dgemm: (args) => (calls++, gemm.dgemm(args)),
    };
    defaultRegistry.register({ ...blasProvider(() => counted, 'countedblas'), priority: -30 });
    for (const c of cases('countedblas')) {
      const got = matmul(c.a, c.b);
      const want = matmul(await toCpu(c.a), await toCpu(c.b));
      await realize(got, want);
      t.ok(await close(got, want), `${gemm.library}: ${c.name}`);
    }
    t.ok(calls >= 12, `the platform gemm ran (${calls} calls)`);
    t.equal((await device('blas')).type, 'blas', 'and the platform device is available');
    const report = await runConformance('blas');
    t.equal(report.failed, 0, formatReport(report));
    t.equal(report.skipped, 0);
  });
});

/** `x`'s values, as a reference CPU tensor. */
async function toCpu(x: Tensor): Promise<Tensor> {
  return tensor(Array.from(await x.data(), Number), { device: 'cpu', dtype: x.dtype }).reshape(
    x.shape,
  );
}

/** A realized tensor's storage description. */
function desc(x: Tensor) {
  return x.node.array!.describe();
}
