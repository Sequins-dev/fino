/**
 * Tiny llama-family GGUF models built in memory, with every weight decoded,
 * for tests of the model runtime and the engines that run it. A `phi3`
 * model fuses its projections as Phi-3 GGUFs do, so `weights` holds the
 * fused `attn_qkv` and `ffn_up` matrices.
 */
import { dequantize, ggmlTypeByName, writeGguf, type GgufEntryInput } from 'fino:format/gguf';
import { toF16Bits } from 'internal:tensor/dtype';
import { makeBlocks } from '../../format/fixtures/ggml-blocks.ts';

/** The shape of a fixture model. */
export interface Shape {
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

export interface Fixture {
  bytes: Uint8Array;
  /** Every tensor decoded to f32, by name. */
  weights: Map<string, { dims: number[]; values: Float32Array }>;
  shape: Required<Omit<Shape, 'extra' | 'drop' | 'linearScale' | 'outputBias' | 'qkNorm'>> & {
    linearScale: number;
  };
}

export function rng(seed: number): () => number {
  let s = seed >>> 0 || 1;
  return () => {
    s ^= s << 13;
    s ^= s >>> 17;
    s ^= s << 5;
    return ((s >>> 0) / 0x100000000) * 2 - 1;
  };
}

export function f32Bytes(values: Float32Array): Uint8Array {
  return new Uint8Array(values.buffer, values.byteOffset, values.byteLength);
}

interface TensorSpec {
  name: string;
  dims: number[];
  type: string;
  data: Uint8Array;
}

/** Replace the matrices `parts` with one named `name` holding their rows in order. */
function fuse(specs: TensorSpec[], name: string, parts: string[]): void {
  const pieces = parts.map(
    (part) =>
      specs.splice(
        specs.findIndex((s) => s.name === part),
        1,
      )[0]!,
  );
  const data = new Uint8Array(pieces.reduce((n, p) => n + p.data.byteLength, 0));
  let offset = 0;
  for (const piece of pieces) {
    data.set(piece.data, offset);
    offset += piece.data.byteLength;
  }
  const rows = pieces.reduce((n, p) => n + p.dims[1]!, 0);
  specs.push({ name, dims: [pieces[0]!.dims[0]!, rows], type: pieces[0]!.type, data });
}

export function buildModel(options: Shape = {}): Fixture {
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
  const specs: TensorSpec[] = [];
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
  // Phi-3 GGUFs fuse q, k, v into attn_qkv and gate, up into ffn_up, rows in that order.
  if (arch === 'phi3') {
    for (let i = 0; i < layers; i++) {
      const p = `blk.${i}`;
      fuse(
        specs,
        `${p}.attn_qkv.weight`,
        ['q', 'k', 'v'].map((m) => `${p}.attn_${m}.weight`),
      );
      fuse(specs, `${p}.ffn_up.weight`, [`${p}.ffn_gate.weight`, `${p}.ffn_up.weight`]);
    }
  }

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
