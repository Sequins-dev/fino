/**
 * The decoder's blocks, each against a float64 oracle on the reference
 * backend: linear layers in every full-precision storage type with biases,
 * scaled embeddings, RMS and layer norms, the three feed-forward networks,
 * RoPE tables with linear scaling and per-frequency factors, and grouped-query
 * self-attention with biases and QK-norm writing an `f32` or `f16` cache.
 */
import { describe, it } from 'fino:test/test';
import {
  Linear,
  embedTokens,
  feedForward,
  linear,
  normalize,
  ropeTables,
  selfAttention,
} from 'internal:llm/blocks';
import { fromF16Bits, toF16Bits } from 'internal:tensor/dtype';
import { quantWeight } from 'internal:tensor/quant';
import { ReferenceBackend } from 'internal:tensor/reference';
import { fromValues, type Tensor } from 'internal:tensor/tensor';

const cpu = new ReferenceBackend();

function rng(seed: number): () => number {
  let s = seed >>> 0 || 1;
  return () => {
    s ^= s << 13;
    s ^= s >>> 17;
    s ^= s << 5;
    return ((s >>> 0) / 0x100000000) * 2 - 1;
  };
}

const random = rng(99);

function values(n: number, scale = 1, offset = 0): Float32Array {
  return Float32Array.from({ length: n }, () => offset + random() * scale);
}

function bf16(v: number): number {
  const f = new Float32Array([v]);
  const bits = new Uint32Array(f.buffer);
  bits[0] = bits[0]! & 0xffff0000;
  return f[0]!;
}

/** A linear layer of `rows x k` stored as `type`, and its values as stored. */
function makeLinear(
  rows: number,
  k: number,
  type: 'F32' | 'F16' | 'BF16',
  bias: boolean,
): { layer: Linear; w: Float64Array; b: Float64Array | null } {
  const raw = values(rows * k, 1 / Math.sqrt(k));
  let bytes: Uint8Array;
  let w: Float64Array;
  if (type === 'F32') {
    bytes = new Uint8Array(raw.buffer);
    w = Float64Array.from(raw);
  } else if (type === 'F16') {
    const bits = Uint16Array.from(raw, (v) => toF16Bits(v));
    bytes = new Uint8Array(bits.buffer);
    w = Float64Array.from(bits, (b) => fromF16Bits(b));
  } else {
    const widened = Float32Array.from(raw, bf16);
    const bits = Uint16Array.from(new Uint32Array(widened.buffer), (u) => u >>> 16);
    bytes = new Uint8Array(bits.buffer);
    w = Float64Array.from(widened);
  }
  const spec = { type, k };
  const b = bias ? values(rows, 0.1) : null;
  return {
    layer: new Linear(
      quantWeight(cpu, bytes, rows, spec),
      spec,
      rows,
      b ? fromValues(cpu, b, [rows], 'f32') : null,
    ),
    w,
    b: b ? Float64Array.from(b) : null,
  };
}

function matvec(
  w: Float64Array,
  b: Float64Array | null,
  x: ArrayLike<number>,
  rows: number,
  k: number,
) {
  const y = new Float64Array(rows);
  for (let r = 0; r < rows; r++) {
    let s = b ? b[r]! : 0;
    for (let j = 0; j < k; j++) s += w[r * k + j]! * x[j]!;
    y[r] = s;
  }
  return y;
}

function maxError(actual: ArrayLike<number>, expected: ArrayLike<number>): number {
  let worst = 0;
  for (let i = 0; i < expected.length; i++)
    worst = Math.max(worst, Math.abs(actual[i]! - expected[i]!));
  return worst;
}

async function data(t: Tensor): Promise<Float32Array> {
  return (await t.data()) as Float32Array;
}

const silu = (v: number) => v / (1 + Math.exp(-v));
const erf = (x: number) => {
  // Abramowitz and Stegun 7.1.26 is too coarse; use a series for |x| < 3.
  let sum = 0;
  let term = x;
  for (let n = 0; n < 60; n++) {
    sum += term / (2 * n + 1);
    term *= (-x * x) / (n + 1);
  }
  return (2 / Math.sqrt(Math.PI)) * sum;
};
const gelu = (v: number) => 0.5 * v * (1 + erf(v / Math.SQRT2));
const geluTanh = (v: number) =>
  0.5 * v * (1 + Math.tanh(Math.sqrt(2 / Math.PI) * (v + 0.044715 * v * v * v)));

describe('internal:llm/blocks', () => {
  it('linear layers in F32, F16, and BF16, with and without bias', async (t) => {
    const x = values(16);
    for (const type of ['F32', 'F16', 'BF16'] as const) {
      for (const bias of [false, true]) {
        const { layer, w, b } = makeLinear(8, 16, type, bias);
        const got = await data(linear(layer, fromValues(cpu, x, [1, 16], 'f32')));
        t.ok(maxError(got, matvec(w, b, x, 8, 16)) < 1e-5, `${type} bias=${bias}`);
      }
    }
  });

  it('Linear class exposes project, embed, and dispose', async (t) => {
    const x = values(16);
    const { layer: raw, w, b } = makeLinear(8, 16, 'F32', true);
    const layer = new Linear(raw.weight, raw.spec, raw.rows, raw.bias);
    t.ok(layer instanceof Linear);
    const projected = await data(layer.project(fromValues(cpu, x, [1, 16], 'f32')));
    t.ok(maxError(projected, matvec(w, b, x, 8, 16)) < 1e-5);

    const ids = fromValues(cpu, [2, 0], [2], 'i32');
    const embedded = await data(layer.embed(ids, 2));
    const wantEmbed = [2, 0].flatMap((id) =>
      Array.from(w.subarray(id * 16, id * 16 + 16), (v) => 2 * v),
    );
    t.ok(maxError(embedded, wantEmbed) < 1e-5);

    layer[Symbol.dispose]();
    t.equal(layer.weight.disposed, true);
    t.equal(layer.bias!.disposed, true);
  });

  it('embeds tokens, scaled', async (t) => {
    const { layer, w } = makeLinear(6, 4, 'BF16', false);
    const ids = fromValues(cpu, [5, 0, 5], [3], 'i32');
    const got = await data(embedTokens(layer, ids, 2));
    const want = [5, 0, 5].flatMap((id) =>
      Array.from(w.subarray(id * 4, id * 4 + 4), (v) => 2 * v),
    );
    t.ok(maxError(got, want) < 1e-6);
    t.ok(
      maxError(
        await data(embedTokens(layer, ids)),
        want.map((v) => v / 2),
      ) < 1e-6,
    );
  });

  it('RMS and layer normalization', async (t) => {
    const x = values(8, 2);
    const weight = values(8, 0.2, 1);
    const bias = values(8, 0.1);
    const xt = fromValues(cpu, x, [1, 8], 'f32');
    const wt = fromValues(cpu, weight, [8], 'f32');
    const bt = fromValues(cpu, bias, [8], 'f32');
    const ms = x.reduce((s, v) => s + v * v, 0) / 8;
    const rms = Array.from(x, (v, i) => (v / Math.sqrt(ms + 1e-6)) * weight[i]!);
    t.ok(
      maxError(await data(normalize(xt, { weight: wt }, { kind: 'rms', epsilon: 1e-6 })), rms) <
        1e-5,
    );
    const mean = x.reduce((s, v) => s + v, 0) / 8;
    const variance = x.reduce((s, v) => s + (v - mean) ** 2, 0) / 8;
    const layer = Array.from(
      x,
      (v, i) => ((v - mean) / Math.sqrt(variance + 1e-5)) * weight[i]! + bias[i]!,
    );
    const got = await data(
      normalize(xt, { weight: wt, bias: bt }, { kind: 'layer', epsilon: 1e-5 }),
    );
    t.ok(maxError(got, layer) < 1e-5);
  });

  it('SwiGLU, GeGLU (erf and tanh), and ungated GELU networks', async (t) => {
    const x = values(8);
    const xt = fromValues(cpu, x, [1, 8], 'f32');
    const gate = makeLinear(12, 8, 'F32', true);
    const up = makeLinear(12, 8, 'F16', false);
    const down = makeLinear(8, 12, 'F32', true);
    const cases = [
      ['swiglu', 'silu', silu],
      ['geglu', 'gelu', gelu],
      ['geglu', 'geluTanh', geluTanh],
      ['gelu', 'gelu', gelu],
    ] as const;
    for (const [kind, activation, f] of cases) {
      const u = matvec(up.w, up.b, x, 12, 8);
      const hidden =
        kind === 'gelu' ? u.map(f) : matvec(gate.w, gate.b, x, 12, 8).map((g, i) => f(g) * u[i]!);
      const want = matvec(down.w, down.b, hidden, 8, 12);
      const weights = { gate: kind === 'gelu' ? null : gate.layer, up: up.layer, down: down.layer };
      const got = await data(feedForward(xt, weights, { kind, activation, bias: true }));
      t.ok(maxError(got, want) < 1e-5, `${kind} ${activation}: ${maxError(got, want)}`);
    }
    t.throws(
      () =>
        feedForward(
          xt,
          { gate: null, up: up.layer, down: down.layer },
          { kind: 'swiglu', activation: 'silu', bias: false },
        ),
      /a swiglu network needs a gate projection/,
    );
  });

  it('RoPE tables with linear scaling and per-frequency factors', (t) => {
    const factors = Float32Array.from([1, 2, 4]);
    const rope = {
      base: 10000,
      dims: 6,
      mode: 'neox' as const,
      scaling: { type: 'factors' as const, factor: 2 },
    };
    const { cos, sin } = ropeTables(rope, factors, 5, 3);
    for (let p = 0; p < 3; p++) {
      for (let i = 0; i < 3; i++) {
        const angle = ((5 + p) * Math.pow(10000, (-2 * i) / 6)) / factors[i]! / 2;
        t.ok(Math.abs(cos[p * 3 + i]! - Math.cos(angle)) < 1e-5, `cos ${p} ${i}`);
        t.ok(Math.abs(sin[p * 3 + i]! - Math.sin(angle)) < 1e-5, `sin ${p} ${i}`);
      }
    }
    const linear4 = ropeTables({ ...rope, scaling: { type: 'linear', factor: 4 } }, null, 8, 1);
    t.ok(Math.abs(linear4.cos[0]! - Math.cos(2)) < 1e-6);
    const plain = ropeTables({ ...rope, scaling: { type: 'none' } }, null, 0, 1);
    t.deepEqual(Array.from(plain.cos), [1, 1, 1]);
  });

  for (const cacheType of ['f32', 'f16'] as const) {
    it(`grouped-query self-attention with biases and QK-norm into an ${cacheType} cache`, async (t) => {
      const heads = 4;
      const kvHeads = 2;
      const headDim = 4;
      const d = 16;
      const n = 3;
      const capacity = 5;
      const x = values(n * d);
      const q = makeLinear(heads * headDim, d, 'F32', true);
      const k = makeLinear(kvHeads * headDim, d, 'F32', true);
      const v = makeLinear(kvHeads * headDim, d, 'F32', true);
      const o = makeLinear(d, heads * headDim, 'F32', false);
      const qNorm = values(headDim, 0.2, 1);
      const kNorm = values(headDim, 0.2, 1);
      const zeros = () => {
        const z = fromValues(
          cpu,
          new Float32Array(kvHeads * capacity * headDim),
          [kvHeads, capacity, headDim],
          'f32',
        );
        return cacheType === 'f32' ? z : z.cast('f16');
      };
      const out = selfAttention(
        fromValues(cpu, x, [n, d], 'f32'),
        {
          q: q.layer,
          k: k.layer,
          v: v.layer,
          o: o.layer,
          qNorm: fromValues(cpu, qNorm, [headDim], 'f32'),
          kNorm: fromValues(cpu, kNorm, [headDim], 'f32'),
        },
        { heads, kvHeads, headDim, scale: 1 / Math.sqrt(headDim) },
        { key: zeros(), value: zeros() },
        {
          cos: null,
          sin: null,
          mode: 'neox',
          at: fromValues(cpu, [0, 0, 0], [3], 'i32'),
          start: 0,
          total: n,
          epsilon: 1e-6,
        },
      );
      t.equal(out.key.dtype, cacheType);
      const round = (a: Float64Array) =>
        cacheType === 'f16' ? a.map((u) => fromF16Bits(toF16Bits(u))) : a;
      const norm = (vec: Float64Array, w: Float32Array) => {
        const outv = new Float64Array(vec.length);
        for (let h = 0; h < vec.length / headDim; h++) {
          const s = vec.subarray(h * headDim, (h + 1) * headDim);
          const ms = s.reduce((a, b) => a + b * b, 0) / headDim;
          for (let c = 0; c < headDim; c++)
            outv[h * headDim + c] = (s[c]! / Math.sqrt(ms + 1e-6)) * w[c]!;
        }
        return outv;
      };
      const rows = Array.from({ length: n }, (_, p) => x.subarray(p * d, (p + 1) * d));
      const qs = rows.map((r) => norm(matvec(q.w, q.b, r, heads * headDim, d), qNorm));
      const ks = rows.map((r) => round(norm(matvec(k.w, k.b, r, kvHeads * headDim, d), kNorm)));
      const vs = rows.map((r) => round(matvec(v.w, v.b, r, kvHeads * headDim, d)));
      const want: number[] = [];
      for (let p = 0; p < n; p++) {
        const attended = new Float64Array(heads * headDim);
        for (let h = 0; h < heads; h++) {
          const g = Math.floor(h / (heads / kvHeads));
          const scores = Array.from({ length: p + 1 }, (_, j) => {
            let s = 0;
            for (let c = 0; c < headDim; c++)
              s += qs[p]![h * headDim + c]! * ks[j]![g * headDim + c]!;
            return s / Math.sqrt(headDim);
          });
          const max = Math.max(...scores);
          const e = scores.map((s) => Math.exp(s - max));
          const sum = e.reduce((a, b) => a + b, 0);
          for (let j = 0; j <= p; j++) {
            for (let c = 0; c < headDim; c++)
              attended[h * headDim + c]! += (e[j]! / sum) * vs[j]![g * headDim + c]!;
          }
        }
        want.push(...matvec(o.w, o.b, attended, d, heads * headDim));
      }
      t.ok(maxError(await data(out.out), want) < 1e-4);
      // The step's keys sit at positions 0 ..< n of the cache; the rest stay zero.
      const cached = await data(out.key.cast('f32'));
      for (let p = 0; p < capacity; p++) {
        const expect = p < n ? ks[p]!.subarray(0, headDim) : new Float64Array(headDim);
        t.ok(maxError(cached.subarray(p * headDim, (p + 1) * headDim), expect) < 1e-5, `key ${p}`);
      }
    });
  }
});
