/**
 * internal:tensor/attention: RoPE and causal grouped-query attention agree
 * with a float64 oracle on every path — the reference kernels, the
 * composition of ordinary operations a device without kernels gets, and the
 * cpu-simd device's Wasm and typed-array passes.
 */
import { describe, it } from 'fino:test/test';
import 'internal:tensor/create';
import { attention, rope, type RopeMode } from 'internal:tensor/attention';
import { CpuSimdBackend } from 'internal:tensor/cpu-simd';
import { ReferenceBackend } from 'internal:tensor/reference';
import { fromValues, type Tensor } from 'internal:tensor/tensor';
import type { DeviceBackend } from 'internal:tensor/backend';
import type { DType } from 'internal:tensor/dtype';

// A reference device without transformer kernels: rope and attention compose ordinary operations.
function plainDevice(): ReferenceBackend {
  const device = new ReferenceBackend(0, 'cpu-plain');
  Object.defineProperty(device, 'transformer', { value: undefined });
  return device;
}

const DEVICES: readonly [string, () => DeviceBackend][] = [
  ['reference kernels', () => new ReferenceBackend()],
  ['composed operations', plainDevice],
  ['cpu-simd', () => new CpuSimdBackend(0, { maximumPages: 256 })],
];

// Deterministic values that binary16 holds exactly: multiples of 1/32 in [-0.44, 0.44].
function values(count: number, seed: number): number[] {
  return Array.from({ length: count }, (_, i) => (((i * 37 + seed * 11) % 29) - 14) / 32);
}

async function read(t: Tensor): Promise<number[]> {
  return Array.from((await t.data()) as Float32Array);
}

function assertClose(
  t: { ok(value: unknown, message?: string): void },
  got: number[],
  want: number[],
  what: string,
) {
  t.ok(got.length === want.length, `${what}: ${got.length} values, wanted ${want.length}`);
  let worst = 0;
  for (let i = 0; i < want.length; i++) worst = Math.max(worst, Math.abs(got[i]! - want[i]!));
  t.ok(worst <= 2e-5, `${what}: off by up to ${worst}`);
}

// q [heads, n, d], k [kvHeads, T, d], v [kvHeads, T, dv], all row-major.
function attentionOracle(
  q: number[],
  k: number[],
  v: number[],
  [heads, n, d, kvHeads, length, dv]: readonly [number, number, number, number, number, number],
  scale: number,
  offset: number,
): number[] {
  const out: number[] = [];
  for (let h = 0; h < heads; h++) {
    const kv = Math.floor(h / (heads / kvHeads));
    for (let i = 0; i < n; i++) {
      const visible = Math.min(length, offset + i + 1);
      const scores: number[] = [];
      for (let j = 0; j < visible; j++) {
        let dot = 0;
        for (let c = 0; c < d; c++) dot += q[(h * n + i) * d + c]! * k[(kv * length + j) * d + c]!;
        scores.push(dot * scale);
      }
      const peak = Math.max(...scores);
      const weights = scores.map((s) => Math.exp(s - peak));
      const total = weights.reduce((a, b) => a + b, 0);
      for (let c = 0; c < dv; c++) {
        let sum = 0;
        for (let j = 0; j < visible; j++)
          sum += (weights[j]! / total) * v[(kv * length + j) * dv + c]!;
        out.push(sum);
      }
    }
  }
  return out;
}

// x [n, heads, dim], cos and sin [n, half].
function ropeOracle(
  x: number[],
  cos: number[],
  sin: number[],
  [n, heads, dim, half]: readonly [number, number, number, number],
  mode: RopeMode,
): number[] {
  const out = [...x];
  for (let p = 0; p < n; p++) {
    for (let h = 0; h < heads; h++) {
      const base = (p * heads + h) * dim;
      for (let i = 0; i < half; i++) {
        const a = mode === 'neox' ? base + i : base + 2 * i;
        const b = mode === 'neox' ? a + half : a + 1;
        const [c, s] = [cos[p * half + i]!, sin[p * half + i]!];
        out[a] = x[a]! * c - x[b]! * s;
        out[b] = x[a]! * s + x[b]! * c;
      }
    }
  }
  return out;
}

describe('internal:tensor/attention — attention', () => {
  // Four query heads over two key heads; d = 6 leaves a tail past one 4-wide step.
  const [heads, n, d, kvHeads, capacity, dv] = [4, 3, 6, 2, 8, 5];
  const q = values(heads * n * d, 1);
  const k = values(kvHeads * capacity * d, 2);
  const v = values(kvHeads * capacity * dv, 3);
  // The first `length` positions of each cache head, row-major.
  const visible = (data: number[], width: number, length: number) =>
    Array.from({ length: kvHeads }, (_, h) =>
      data.slice(h * capacity * width, (h * capacity + length) * width),
    ).flat();

  for (const [name, make] of DEVICES) {
    for (const dtype of ['f32', 'f16'] as DType[]) {
      it(`decodes over a view of an ${dtype} cache on ${name}`, async (t) => {
        const device = make();
        const length = 7;
        const offset = 4;
        const qt = fromValues(device, q, [heads, n, d], 'f32');
        const kt = fromValues(device, k, [kvHeads, capacity, d], dtype).slice([
          null,
          { end: length },
        ]);
        const vt = fromValues(device, v, [kvHeads, capacity, dv], dtype).slice([
          null,
          { end: length },
        ]);
        const got = await read(attention(qt, kt, vt, { scale: 0.4, offset }));
        const want = attentionOracle(
          q,
          visible(k, d, length),
          visible(v, dv, length),
          [heads, n, d, kvHeads, length, dv],
          0.4,
          offset,
        );
        assertClose(t, got, want, `${name} ${dtype}`);
      });
    }

    it(`masks the future of a prompt read in one pass on ${name}`, async (t) => {
      const device = make();
      const qt = fromValues(device, q, [heads, n, d], 'f32');
      const kt = fromValues(device, visible(k, d, n), [kvHeads, n, d], 'f16');
      const vt = fromValues(device, visible(v, dv, n), [kvHeads, n, dv], 'f16');
      const got = await read(attention(qt, kt, vt, { scale: 1, offset: 0 }));
      const want = attentionOracle(
        q,
        visible(k, d, n),
        visible(v, dv, n),
        [heads, n, d, kvHeads, n, dv],
        1,
        0,
      );
      assertClose(t, got, want, name);
    });

    it(`reads keys whose values are not contiguous on ${name}`, async (t) => {
      const device = make();
      // k stored as [kvHeads, d, T] and viewed transposed: a stride of T between values.
      const length = 5;
      const kRows = visible(k, d, length);
      const stored: number[] = [];
      for (let h = 0; h < kvHeads; h++)
        for (let c = 0; c < d; c++)
          for (let j = 0; j < length; j++) stored.push(kRows[(h * length + j) * d + c]!);
      const qt = fromValues(device, q, [heads, n, d], 'f32');
      const kt = fromValues(device, stored, [kvHeads, d, length], 'f32').permute([0, 2, 1]);
      const vt = fromValues(device, visible(v, dv, length), [kvHeads, length, dv], 'f32');
      const got = await read(attention(qt, kt, vt, { scale: 0.5, offset: 2 }));
      const want = attentionOracle(
        q,
        kRows,
        visible(v, dv, length),
        [heads, n, d, kvHeads, length, dv],
        0.5,
        2,
      );
      assertClose(t, got, want, name);
    });
  }

  it('refuses bad options and shapes', (t) => {
    const device = new ReferenceBackend();
    const qt = fromValues(device, q, [heads, n, d], 'f32');
    const kt = fromValues(device, k, [kvHeads, capacity, d], 'f16');
    const vt = fromValues(device, v, [kvHeads, capacity, dv], 'f16');
    t.throws(() => attention(qt, kt, vt, { scale: NaN, offset: 0 }), /scale must be finite/);
    t.throws(
      () => attention(qt, kt, vt, { scale: 1, offset: -1 }),
      /offset must be a non-negative integer/,
    );
    t.throws(
      () => attention(qt, kt, vt, { scale: 1, offset: 0.5 }),
      /offset must be a non-negative integer/,
    );
    t.throws(
      () => attention(qt.cast('f16'), kt, vt, { scale: 1, offset: 0 }),
      /q must be f32 \[heads, n, d\]/,
    );
    t.throws(
      () => attention(qt, kt.cast('i32'), vt, { scale: 1, offset: 0 }),
      /k must be f32 or f16/,
    );
    t.throws(
      () => attention(qt, kt.slice([null, null, { end: 4 }]), vt, { scale: 1, offset: 0 }),
      /k has 4 values per head, but q has 6/,
    );
    t.throws(
      () => attention(qt, kt, vt.slice([null, { end: 3 }]), { scale: 1, offset: 0 }),
      /v must be \[2, 8, dv\]/,
    );
    const three = fromValues(device, values(3 * capacity * d, 4), [3, capacity, d], 'f16');
    t.throws(
      () => attention(qt, three, three, { scale: 1, offset: 0 }),
      /4 query heads to be a multiple of 3 key heads/,
    );
  });

  it('matches oracle on long-context decode (offset+1 >= length) and odd dv across all backends', async (t) => {
    const length = 37;
    const d = 13;
    const dv = 11;
    const scale = 1 / Math.sqrt(d);
    for (const [heads, kvHeads] of [
      [2, 2],
      [4, 2],
    ] as const) {
      const q = values(heads * 1 * d, 31);
      const k = values(kvHeads * length * d, 32);
      const v = values(kvHeads * length * dv, 33);
      const expected = attentionOracle(
        q,
        k,
        v,
        [heads, 1, d, kvHeads, length, dv],
        scale,
        length - 1,
      );
      for (const [name, make] of DEVICES) {
        for (const kvType of ['f16', 'f32'] as DType[]) {
          const device = make();
          const got = await read(
            attention(
              fromValues(device, q, [heads, 1, d], 'f32'),
              fromValues(device, k, [kvHeads, length, d], kvType),
              fromValues(device, v, [kvHeads, length, dv], kvType),
              { scale, offset: length - 1 },
            ),
          );
          assertClose(t, got, expected, `${name} ${kvType} heads=${heads}/${kvHeads}`);
        }
      }
    }
  });
});

describe('internal:tensor/attention — rope', () => {
  // Two heads of eight; the angles rotate all eight, or the leading four.
  const [n, heads, dim] = [3, 2, 8];
  const x = values(n * heads * dim, 5);

  for (const [name, make] of DEVICES) {
    for (const mode of ['normal', 'neox'] as RopeMode[]) {
      for (const half of [4, 2]) {
        it(`rotates ${2 * half} of ${dim} values in ${mode} mode on ${name}`, async (t) => {
          const device = make();
          const cos = values(n * half, 6);
          const sin = values(n * half, 7);
          const got = await read(
            rope(
              fromValues(device, x, [n, heads, dim], 'f32'),
              fromValues(device, cos, [n, half], 'f32'),
              fromValues(device, sin, [n, half], 'f32'),
              { mode },
            ),
          );
          assertClose(
            t,
            got,
            ropeOracle(x, cos, sin, [n, heads, dim, half], mode),
            `${name} ${mode}`,
          );
        });
      }
    }
  }

  it('refuses bad modes and shapes', (t) => {
    const device = new ReferenceBackend();
    const xt = fromValues(device, x, [n, heads, dim], 'f32');
    const table = fromValues(device, values(n * 4, 6), [n, 4], 'f32');
    t.throws(
      () => rope(xt, table, table, { mode: 'glm' as RopeMode }),
      /mode must be 'normal' or 'neox'/,
    );
    t.throws(
      () => rope(xt.reshape([n, heads * dim]) as Tensor, table, table, { mode: 'normal' }),
      /rope takes f32 \[n, heads, dim\]/,
    );
    t.throws(
      () => rope(xt, table.slice([{ end: 2 }]), table, { mode: 'normal' }),
      /cos must be f32 \[3, at most 4\]/,
    );
    const wide = fromValues(device, values(n * 5, 6), [n, 5], 'f32');
    t.throws(() => rope(xt, wide, wide, { mode: 'normal' }), /cos must be f32 \[3, at most 4\]/);
    t.throws(
      () => rope(xt, table, table.slice([null, { end: 2 }]), { mode: 'normal' }),
      /cos and sin must have the same shape/,
    );
  });
});
