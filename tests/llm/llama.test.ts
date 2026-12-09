/**
 * The llama-family transformer on the reference backend agrees with a naive
 * float64 forward pass over the same decoded weights: whole-sequence
 * prefill, incremental decode through the KV cache, qwen2's neox RoPE,
 * attention biases on any architecture, tied output, partial and scaled
 * RoPE, and the refusals. reference-parity.test.ts checks every family
 * against llama.cpp and transformers; model-spec.test.ts covers the GGUF
 * front end's other refusals.
 */
import { describe, it } from 'fino:test/test';
import {
  dequantize,
  ggmlTypeByName,
  parseGguf,
  writeGguf,
  type GgufEntryInput,
} from 'fino:format/gguf';
import { fromF16Bits, toF16Bits } from 'internal:tensor/dtype';
import { ReferenceBackend } from 'internal:tensor/reference';
import { UnsupportedModelError } from 'internal:llm/errors';
import { ggufModelSpec } from 'internal:llm/gguf-spec';
import { LlamaModel } from 'internal:llm/llama';
import type { ModelSpec } from 'internal:llm/spec';
import { makeBlocks } from '../format/fixtures/ggml-blocks.ts';

const cpu = new ReferenceBackend();

interface Shape {
  arch?: string;
  vocab?: number;
  d?: number;
  heads?: number;
  kvHeads?: number;
  ff?: number;
  layers?: number;
  ropeDims?: number;
  /** The type of the attention and feed-forward matrices. */
  type?: 'F32' | 'F16' | 'Q8_0' | 'Q4_K';
  tied?: boolean;
  bias?: boolean;
  /** Also give `attn_output` a bias. */
  outputBias?: boolean;
  linearScale?: number;
  freqFactors?: boolean;
  /** Give each layer QK-norm weights; the default for qwen3. */
  qkNorm?: boolean;
  extra?: Record<string, GgufEntryInput>;
  drop?: string;
}

interface Fixture {
  bytes: Uint8Array;
  /** Every tensor decoded to f32, by name. */
  weights: Map<string, { dims: number[]; values: Float32Array }>;
  shape: Required<Omit<Shape, 'extra' | 'drop' | 'linearScale' | 'outputBias' | 'qkNorm'>> & {
    linearScale: number;
  };
}

function rng(seed: number): () => number {
  let s = seed >>> 0 || 1;
  return () => {
    s ^= s << 13;
    s ^= s >>> 17;
    s ^= s << 5;
    return ((s >>> 0) / 0x100000000) * 2 - 1;
  };
}

function f32Bytes(values: Float32Array): Uint8Array {
  return new Uint8Array(values.buffer, values.byteOffset, values.byteLength);
}

function buildModel(options: Shape = {}): Fixture {
  const shape = {
    arch: options.arch ?? 'llama',
    vocab: options.vocab ?? 24,
    d: options.d ?? 32,
    heads: options.heads ?? 4,
    kvHeads: options.kvHeads ?? 2,
    ff: options.ff ?? 64,
    layers: options.layers ?? 2,
    ropeDims: options.ropeDims ?? (options.d ?? 32) / (options.heads ?? 4),
    type: options.type ?? 'F32',
    tied: options.tied ?? false,
    bias: options.bias ?? false,
    linearScale: options.linearScale ?? 1,
    freqFactors: options.freqFactors ?? false,
  };
  const { arch, vocab, d, heads, kvHeads, ff, layers } = shape;
  const headDim = d / heads;
  const random = rng(1234 + layers * 7 + d);
  const specs: { name: string; dims: number[]; type: string; data: Uint8Array }[] = [];
  const f32 = (name: string, dims: number[], scale = 0.5, offset = 0) => {
    const n = dims.reduce((a, b) => a * b, 1);
    const values = Float32Array.from({ length: n }, () => offset + random() * scale);
    specs.push({ name, dims, type: 'F32', data: f32Bytes(values) });
  };
  const matrix = (name: string, k: number, rows: number) => {
    const type = shape.type;
    if (type === 'F32') return f32(name, [k, rows], 1 / Math.sqrt(k));
    if (type === 'F16') {
      const bits = Uint16Array.from({ length: k * rows }, () => toF16Bits(random() / Math.sqrt(k)));
      specs.push({ name, dims: [k, rows], type, data: new Uint8Array(bits.buffer) });
      return;
    }
    const info = ggmlTypeByName(type)!;
    const blocks = (k * rows) / info.blockSize;
    const data = makeBlocks(info, blocks, Math.floor((random() + 1) * 1000));
    // Rescale so weights are about 1 / sqrt(k): the fixture's scales are far larger.
    const view = new DataView(data.buffer);
    const scale = type === 'Q8_0' ? 1 / (127 * Math.sqrt(k)) : 1 / (63 * 15 * Math.sqrt(k));
    for (let b = 0; b < blocks; b++) {
      for (const offset of type === 'Q8_0' ? [0] : [0, 2]) {
        view.setUint16(b * info.typeSize + offset, toF16Bits(scale * (1 + random())), true);
      }
    }
    specs.push({ name, dims: [k, rows], type, data });
  };
  f32('token_embd.weight', [d, vocab], 1);
  for (let i = 0; i < layers; i++) {
    const p = `blk.${i}`;
    f32(`${p}.attn_norm.weight`, [d], 0.2, 1);
    matrix(`${p}.attn_q.weight`, d, heads * headDim);
    matrix(`${p}.attn_k.weight`, d, kvHeads * headDim);
    matrix(`${p}.attn_v.weight`, d, kvHeads * headDim);
    if (shape.bias) {
      f32(`${p}.attn_q.bias`, [heads * headDim], 0.1);
      f32(`${p}.attn_k.bias`, [kvHeads * headDim], 0.1);
      f32(`${p}.attn_v.bias`, [kvHeads * headDim], 0.1);
    }
    if (options.qkNorm ?? arch === 'qwen3') {
      f32(`${p}.attn_q_norm.weight`, [headDim], 0.2, 1);
      f32(`${p}.attn_k_norm.weight`, [headDim], 0.2, 1);
    }
    matrix(`${p}.attn_output.weight`, heads * headDim, d);
    if (options.outputBias) f32(`${p}.attn_output.bias`, [d], 0.1);
    f32(`${p}.ffn_norm.weight`, [d], 0.2, 1);
    matrix(`${p}.ffn_gate.weight`, d, ff);
    matrix(`${p}.ffn_up.weight`, d, ff);
    matrix(`${p}.ffn_down.weight`, ff, d);
  }
  f32('output_norm.weight', [d], 0.2, 1);
  if (!shape.tied) f32('output.weight', [d, vocab], 1 / Math.sqrt(d));
  if (shape.freqFactors) f32('rope_freqs.weight', [shape.ropeDims / 2], 1, 2);

  const key = (name: string) => `${arch}.${name}`;
  const metadata: Record<string, GgufEntryInput> = {
    'general.architecture': { type: 'string', value: arch },
    [key('context_length')]: { type: 'u32', value: 64 },
    [key('embedding_length')]: { type: 'u32', value: d },
    [key('block_count')]: { type: 'u32', value: layers },
    [key('feed_forward_length')]: { type: 'u32', value: ff },
    [key('attention.head_count')]: { type: 'u32', value: heads },
    [key('attention.head_count_kv')]: { type: 'u32', value: kvHeads },
    [key('attention.layer_norm_rms_epsilon')]: { type: 'f32', value: 1e-5 },
    [key('rope.freq_base')]: { type: 'f32', value: 10000 },
    [key('rope.dimension_count')]: { type: 'u32', value: shape.ropeDims },
    'tokenizer.ggml.tokens': {
      type: 'array',
      itemType: 'string',
      value: Array.from({ length: vocab }, (_, i) => `t${i}`),
    },
  };
  if (shape.linearScale !== 1) {
    metadata[key('rope.scaling.type')] = { type: 'string', value: 'linear' };
    metadata[key('rope.scaling.factor')] = { type: 'f32', value: shape.linearScale };
  }
  Object.assign(metadata, options.extra);
  const kept = specs.filter((s) => s.name !== options.drop);
  const weights = new Map<string, { dims: number[]; values: Float32Array }>();
  for (const s of specs) {
    const n = s.dims.reduce((a, b) => a * b, 1);
    weights.set(s.name, { dims: s.dims, values: dequantize(s.type, s.data, n) });
  }
  return { bytes: writeGguf(metadata, kept), weights, shape };
}

// ---- the naive oracle: float64, whole sequence, no cache -------------------

function oracle(fixture: Fixture, tokens: readonly number[]): Float64Array[] {
  const { weights, shape } = fixture;
  const { vocab, d, heads, kvHeads, ff, layers, ropeDims, arch } = shape;
  const headDim = d / heads;
  const w = (name: string) => weights.get(name)!.values;
  const n = tokens.length;
  // y[rows] = W[rows, k] x[k]; ggml dims are [k, rows], so row r starts at r * k.
  const linear = (name: string, x: Float64Array, k: number, rows: number, bias?: string) => {
    const m = w(name);
    const b = bias && weights.has(bias) ? w(bias) : null;
    const y = new Float64Array(rows);
    for (let r = 0; r < rows; r++) {
      let s = 0;
      for (let j = 0; j < k; j++) s += m[r * k + j]! * x[j]!;
      y[r] = s + (b ? b[r]! : 0);
    }
    return y;
  };
  const norm = (x: Float64Array, name: string) => {
    let ss = 0;
    for (const v of x) ss += v * v;
    const scale = 1 / Math.sqrt(ss / x.length + 1e-5);
    const g = w(name);
    return x.map((v, i) => v * scale * g[i]!);
  };
  const factors = weights.get('rope_freqs.weight')?.values;
  const rope = (x: Float64Array, nh: number, pos: number) => {
    const out = x.slice();
    const half = ropeDims / 2;
    for (let h = 0; h < nh; h++) {
      for (let i = 0; i < half; i++) {
        const theta =
          (pos * Math.pow(10000, (-2 * i) / ropeDims)) /
          (factors ? factors[i]! : 1) /
          shape.linearScale;
        const [a, b] = arch === 'qwen2' ? [i, i + half] : [2 * i, 2 * i + 1];
        const x0 = x[h * headDim + a]!;
        const x1 = x[h * headDim + b]!;
        out[h * headDim + a] = x0 * Math.cos(theta) - x1 * Math.sin(theta);
        out[h * headDim + b] = x0 * Math.sin(theta) + x1 * Math.cos(theta);
      }
    }
    return out;
  };
  const f16 = (x: Float64Array) => x.map((v) => fromF16Bits(toF16Bits(v)));
  const emb = w('token_embd.weight');
  let hs: Float64Array<ArrayBufferLike>[] = tokens.map((t) =>
    Float64Array.from(emb.subarray(t * d, (t + 1) * d)),
  );
  for (let l = 0; l < layers; l++) {
    const p = `blk.${l}`;
    const qs: Float64Array[] = [];
    const ks: Float64Array[] = [];
    const vs: Float64Array[] = [];
    for (let t = 0; t < n; t++) {
      const x = norm(hs[t]!, `${p}.attn_norm.weight`);
      qs.push(
        rope(linear(`${p}.attn_q.weight`, x, d, heads * headDim, `${p}.attn_q.bias`), heads, t),
      );
      ks.push(
        f16(
          rope(
            linear(`${p}.attn_k.weight`, x, d, kvHeads * headDim, `${p}.attn_k.bias`),
            kvHeads,
            t,
          ),
        ),
      );
      vs.push(f16(linear(`${p}.attn_v.weight`, x, d, kvHeads * headDim, `${p}.attn_v.bias`)));
    }
    const next: Float64Array<ArrayBufferLike>[] = [];
    for (let t = 0; t < n; t++) {
      const attended = new Float64Array(heads * headDim);
      for (let h = 0; h < heads; h++) {
        const kv = Math.floor(h / (heads / kvHeads));
        const scores = new Float64Array(t + 1);
        for (let j = 0; j <= t; j++) {
          let s = 0;
          for (let c = 0; c < headDim; c++)
            s += qs[t]![h * headDim + c]! * ks[j]![kv * headDim + c]!;
          scores[j] = s / Math.sqrt(headDim);
        }
        const max = Math.max(...scores);
        let sum = 0;
        for (let j = 0; j <= t; j++) sum += scores[j] = Math.exp(scores[j]! - max);
        for (let j = 0; j <= t; j++) {
          for (let c = 0; c < headDim; c++) {
            attended[h * headDim + c]! += (scores[j]! / sum) * vs[j]![kv * headDim + c]!;
          }
        }
      }
      const o = linear(
        `${p}.attn_output.weight`,
        attended,
        heads * headDim,
        d,
        `${p}.attn_output.bias`,
      );
      const h1 = hs[t]!.map((v, i) => v + o[i]!);
      const y = norm(h1, `${p}.ffn_norm.weight`);
      const gate = linear(`${p}.ffn_gate.weight`, y, d, ff);
      const up = linear(`${p}.ffn_up.weight`, y, d, ff);
      const act = gate.map((g, i) => (g / (1 + Math.exp(-g))) * up[i]!);
      const down = linear(`${p}.ffn_down.weight`, act, ff, d);
      next.push(h1.map((v, i) => v + down[i]!));
    }
    hs = next;
  }
  const out = shape.tied ? 'token_embd.weight' : 'output.weight';
  return hs.map((h) => linear(out, norm(h, 'output_norm.weight'), d, vocab));
}

function maxError(actual: ArrayLike<number>, expected: ArrayLike<number>): number {
  let worst = 0;
  for (let i = 0; i < expected.length; i++)
    worst = Math.max(worst, Math.abs(actual[i]! - expected[i]!));
  return worst;
}

async function load(fixture: Fixture): Promise<LlamaModel> {
  return LlamaModel.load(parseGguf(fixture.bytes), cpu);
}

const TOKENS = [3, 17, 0, 9, 22, 5, 11];

async function checkPrefill(
  t: { ok(v: unknown, m?: string): void },
  options: Shape,
  tolerance = 2e-3,
) {
  const fixture = buildModel(options);
  const expected = oracle(fixture, TOKENS);
  const model = await load(fixture);
  try {
    const cache = await model.createCache(16);
    const logits = await model.forward(cache, TOKENS, { allLogits: true });
    const vocab = fixture.shape.vocab;
    for (let i = 0; i < TOKENS.length; i++) {
      const err = maxError(logits.subarray(i * vocab, (i + 1) * vocab), expected[i]!);
      t.ok(err < tolerance, `${JSON.stringify(options)} position ${i} differs by ${err}`);
    }
    cache.dispose();
  } finally {
    model.dispose();
  }
}

function specOf(options: Shape): ModelSpec {
  return ggufModelSpec(parseGguf(buildModel(options).bytes));
}

function refusal(fn: () => unknown): UnsupportedModelError {
  try {
    fn();
  } catch (error) {
    if (error instanceof UnsupportedModelError) return error;
    throw error;
  }
  throw new Error('expected an UnsupportedModelError');
}

describe('internal:llm/llama — GGUF spec', () => {
  it('reads the hyperparameters', (t) => {
    const spec = specOf({ arch: 'qwen2', ropeDims: 4, linearScale: 4 });
    const { weights, ...rest } = spec;
    t.deepEqual(rest, {
      kind: 'decoder',
      family: 'qwen2',
      format: 'gguf',
      layers: 2,
      hidden: 32,
      intermediate: 64,
      vocab: 24,
      maxPositions: 64,
      attention: {
        heads: 4,
        kvHeads: 2,
        headDim: 8,
        qkvBias: false,
        outBias: false,
        qkNorm: false,
        causal: true,
        window: null,
        scale: 1 / Math.sqrt(8),
        softcap: null,
      },
      rope: { base: 10000, dims: 4, mode: 'neox', scaling: { type: 'linear', factor: 4 } },
      norm: { kind: 'rms', epsilon: Math.fround(1e-5), offset: 0 },
      mlp: { kind: 'swiglu', activation: 'silu', bias: false },
      tiedEmbeddings: false,
      embedScale: 1,
      finalSoftcap: null,
      tokens: { bos: null, eos: [], pad: null },
    });
    t.deepEqual(weights['layers.1.attn.k'], {
      name: 'blk.1.attn_k.weight',
      type: 'F32',
      shape: [16, 32],
    });
    t.ok(Object.isFrozen(spec) && Object.isFrozen(spec.attention) && Object.isFrozen(weights));
    t.deepEqual(structuredClone(spec), spec);
  });

  it('reads qwen3 and gemma', (t) => {
    const qwen3 = specOf({ arch: 'qwen3' });
    t.equal(qwen3.rope!.mode, 'neox');
    t.ok(qwen3.attention.qkNorm);
    t.equal(qwen3.embedScale, 1);
    t.equal(qwen3.mlp.activation, 'silu');
    const gemma = specOf({ arch: 'gemma' });
    t.equal(gemma.rope!.mode, 'neox');
    t.equal(gemma.embedScale, Math.fround(Math.sqrt(32)));
    t.deepEqual({ ...gemma.mlp }, { kind: 'geglu', activation: 'geluTanh', bias: false });
    t.equal(gemma.norm.offset, 1);
    // GGUF norm weights already hold Gemma's 1 + w.
    t.equal(gemma.weights['norm']!.offset, undefined);
    t.equal(specOf({}).rope!.mode, 'normal');
    t.equal(specOf({ arch: 'mistral' }).rope!.mode, 'normal');
  });

  it('reads the linear RoPE factor as llama.cpp does', (t) => {
    const scale = (extra: Record<string, GgufEntryInput>) => {
      const scaling = specOf({ extra }).rope!.scaling;
      return scaling.type === 'linear' ? 1 / scaling.factor : 1;
    };
    const f32 = (value: number): GgufEntryInput => ({ type: 'f32', value });
    const type = (value: string): GgufEntryInput => ({ type: 'string', value });
    // The older key, with or without a scaling type.
    t.equal(scale({ 'llama.rope.scale_linear': f32(4) }), 0.25);
    t.equal(
      scale({ 'llama.rope.scaling.type': type('linear'), 'llama.rope.scale_linear': f32(2) }),
      0.5,
    );
    // rope.scaling.factor wins over rope.scale_linear.
    t.equal(
      scale({ 'llama.rope.scaling.factor': f32(8), 'llama.rope.scale_linear': f32(2) }),
      0.125,
    );
    // A factor of 0 means none; an explicit 'none' ignores the factor.
    t.equal(scale({ 'llama.rope.scale_linear': f32(0) }), 1);
    t.equal(
      scale({ 'llama.rope.scaling.type': type('none'), 'llama.rope.scale_linear': f32(4) }),
      1,
    );
    t.equal(scale({}), 1);
    t.throws(
      () => scale({ 'llama.rope.scaling.type': type('linear') }),
      /llama.rope.scale_linear is missing/,
    );
    t.throws(() => scale({ 'llama.rope.scale_linear': f32(-2) }), /must not be negative/);
    // Per-frequency factors combine with a linear factor.
    t.deepEqual(
      { ...specOf({ freqFactors: true, linearScale: 2 }).rope!.scaling },
      { type: 'factors', factor: 2 },
    );
  });

  it('refuses what it cannot run, naming the piece', (t) => {
    const config = (extra: Record<string, GgufEntryInput>, arch = 'llama') =>
      specOf({ arch, extra });
    const arch = refusal(() => config({}, 'falcon'));
    t.deepEqual({ ...arch.missing }, { kind: 'architecture', name: 'falcon' });
    t.match(arch.message, /architecture 'falcon' is not supported; supported: llama, mistral/);
    const moe = refusal(() => config({ 'llama.expert_count': { type: 'u32', value: 8 } }));
    t.deepEqual({ ...moe.missing }, { kind: 'config-value', name: 'llama.expert_count', value: 8 });
    t.match(moe.message, /mixture-of-experts models are not supported; llama.expert_count is 8/);
    t.throws(
      () => config({ 'qwen2.expert_count': { type: 'u32', value: 4 } }, 'qwen2'),
      /mixture-of-experts models are not supported; qwen2.expert_count is 4/,
    );
    t.equal(config({ 'llama.expert_count': { type: 'u32', value: 0 } }).layers, 2);
    const value = refusal(() =>
      config({ 'llama.attention.value_length': { type: 'u32', value: 4 } }),
    );
    t.equal(value.missing.name, 'llama.attention.value_length');
    t.match(value.message, /attention.value_length 4 must equal attention.key_length 8/);
    const yarn = refusal(() =>
      config({ 'llama.rope.scaling.type': { type: 'string', value: 'yarn' } }),
    );
    t.deepEqual(
      { ...yarn.missing },
      { kind: 'config-value', name: 'llama.rope.scaling.type', value: 'yarn' },
    );
    t.match(yarn.message, /rope scaling 'yarn' is not supported/);
    t.throws(
      () => config({ 'llama.attention.head_count_kv': { type: 'u32', value: 3 } }),
      /not a multiple of head_count_kv/,
    );
    t.throws(
      () => config({ 'llama.rope.dimension_count': { type: 'u32', value: 3 } }),
      /must be even/,
    );
    t.throws(
      () => config({ 'llama.block_count': { type: 'u32', value: 0 } }),
      /block_count must be a positive integer/,
    );
    t.throws(
      () => config({ 'llama.feed_forward_length': { type: 'string', value: 'x' } }),
      /must be a number/,
    );
    t.throws(
      () => ggufModelSpec({ metadata: new Map(), tensors: [] }),
      /general.architecture is missing/,
    );
  });
});

describe('internal:llm/llama — forward against a float64 oracle', () => {
  it('llama with grouped-query attention, prefill', async (t) => {
    await checkPrefill(t, {});
  });

  it('Q8_0, Q4_K, and F16 weight matrices', async (t) => {
    await checkPrefill(t, { type: 'Q8_0' });
    await checkPrefill(t, { type: 'Q4_K', d: 256, heads: 8, ff: 256, layers: 1 }, 2e-2);
    await checkPrefill(t, { type: 'F16', layers: 1 });
  });

  it('qwen2: neox RoPE, QKV bias, tied output', async (t) => {
    await checkPrefill(t, { arch: 'qwen2', bias: true, tied: true });
  });

  it('applies attention biases on any architecture that has them', async (t) => {
    await checkPrefill(t, { arch: 'llama', bias: true, outputBias: true });
    await checkPrefill(t, { arch: 'mistral', bias: true, layers: 1 });
    await checkPrefill(t, { arch: 'qwen2', outputBias: true, layers: 1 });
  });

  it('requires qwen3 query and key norms', async (t) => {
    await t.rejects(
      () => load(buildModel({ arch: 'qwen3', layers: 1, qkNorm: false })),
      /blk.0.attn_q_norm.weight \(layers.0.attn.qNorm\) is missing/,
    );
  });

  it('mistral, multi-head attention, partial RoPE', async (t) => {
    await checkPrefill(t, { arch: 'mistral', kvHeads: 4, ropeDims: 4 });
    await checkPrefill(t, { arch: 'qwen2', ropeDims: 4, layers: 1 });
  });

  it('linear RoPE scaling and per-frequency factors', async (t) => {
    await checkPrefill(t, { linearScale: 4, layers: 1 });
    await checkPrefill(t, { freqFactors: true, layers: 1 });
  });

  it('decodes one token at a time through the cache', async (t) => {
    const fixture = buildModel({ arch: 'qwen2', bias: true });
    const expected = oracle(fixture, TOKENS);
    const model = await load(fixture);
    const cache = await model.createCache(TOKENS.length);
    try {
      let logits = await model.forward(cache, TOKENS.slice(0, 3));
      t.equal(logits.length, fixture.shape.vocab);
      t.ok(maxError(logits, expected[2]!) < 2e-3, 'prefill last position');
      for (let i = 3; i < TOKENS.length; i++) {
        logits = await model.forward(cache, [TOKENS[i]!]);
        t.ok(maxError(logits, expected[i]!) < 2e-3, `decode position ${i}`);
      }
      t.equal(cache.length, TOKENS.length);
      await t.rejects(
        () => model.forward(cache, [1]),
        /8 positions exceed the cache capacity of 7/,
      );

      // Rewinding and replaying gives the same logits as the first pass.
      cache.truncate(4);
      logits = await model.forward(cache, [TOKENS[4]!]);
      t.ok(maxError(logits, expected[4]!) < 2e-3, 'replay after truncate');
      t.throws(() => cache.truncate(6), RangeError);
    } finally {
      cache.dispose();
      model.dispose();
    }
  });

  it('refuses bad input and use after dispose', async (t) => {
    const model = await load(buildModel({ layers: 1 }));
    const cache = await model.createCache(4);
    await t.rejects(() => model.forward(cache, []), /at least one token/);
    await t.rejects(
      () => model.forward(cache, [24]),
      /token 24 is outside the 24-token vocabulary/,
    );
    await t.rejects(() => model.forward(cache, [1.5]), /outside/);
    await t.rejects(() => model.createCache(0), /positive integer/);
    t.equal(cache.length, 0);
    cache.dispose();
    cache.dispose();
    await t.rejects(() => model.forward(cache, [1]), /KV cache was disposed/);
    model.dispose();
    model.dispose();
    await t.rejects(() => model.createCache(4), /model was disposed/);
  });

  it('refuses a file with a missing or misshapen tensor', async (t) => {
    await t.rejects(
      () => load(buildModel({ drop: 'blk.0.ffn_up.weight' })),
      /blk.0.ffn_up.weight \(layers.0.mlp.up\) is missing/,
    );
    await t.rejects(
      () =>
        load(buildModel({ extra: { 'llama.feed_forward_length': { type: 'u32', value: 32 } } })),
      /blk.0.ffn_gate.weight \(layers.0.mlp.gate\) must be \[32, 32\], not \[64, 32\]/,
    );
  });
});
