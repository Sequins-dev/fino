/**
 * Logit parity with Hugging Face transformers for safetensors decoders (see
 * fixtures/hf-models/README.md): every registered family, loaded from a
 * model directory through `openHfModel`, on the reference device and on
 * cpu-simd, at all twelve positions of one teacher-forced sequence.
 *
 * Errors are `max |Δ| / (max − min)` over every position, the design's
 * acceptance measure: at most 1e-4 for `f32` weights and 1e-2 for `bf16`,
 * with the same top-1 token at every position. The cache is `f32`, as in
 * transformers, so nothing but summation order separates the two.
 *
 * The GGUF fixtures in fixtures/models are llama.cpp conversions of the same
 * models, so the two front ends must describe each one identically, apart
 * from what differs by format: the RoPE pair layout of llama-family weights,
 * the family Mistral's converter files under (`llama`), and token ids.
 */
import { describe, it } from 'fino:test/test';
import { openGguf } from 'fino:format/gguf';
import { openHfModel } from 'internal:llm/decoder';
import { localModelFiles } from 'internal:llm/files';
import { ggufModelSpec } from 'internal:llm/gguf-spec';
import { hfModelSpec } from 'internal:llm/hf-spec';
import { openHfCheckpoint, readHfMetadata } from 'internal:llm/hf';
import type { ModelSpec } from 'internal:llm/spec';
import type { DeviceBackend } from 'internal:tensor/backend';
import { CpuSimdBackend } from 'internal:tensor/cpu-simd';
import { ReferenceBackend } from 'internal:tensor/reference';
import {
  compareLogits,
  GGUF_MODELS,
  HF_MODELS,
  reference,
  VOCAB,
} from './fixtures/hf-reference.ts';

const HF = HF_MODELS;
const GGUF = GGUF_MODELS;

const MODELS = [
  'llama',
  'llama-bf16',
  'llama-tied',
  'mistral',
  'qwen2',
  'qwen3',
  'gemma',
  'phi3',
] as const;

const DEVICES: Record<string, DeviceBackend> = {
  reference: new ReferenceBackend(),
  'cpu-simd': new CpuSimdBackend(0, { maximumPages: 1024 }),
};

async function hfSpec(model: string): Promise<ModelSpec> {
  const files = await localModelFiles(`${HF}/${model}`);
  const metadata = await readHfMetadata(files);
  await using checkpoint = await openHfCheckpoint(files);
  return hfModelSpec(metadata, checkpoint.tensors, files.label);
}

/** The parts of a spec both formats must agree on. */
function comparable(spec: ModelSpec) {
  const { weights, format, family, tokens, rope, norm, ...rest } = spec;
  return {
    ...rest,
    rope: rope && { ...rope, mode: undefined },
    norm: { ...norm, epsilon: Math.fround(norm.epsilon) },
    parameters: Object.keys(weights).sort(),
  };
}

describe('internal:llm/decoder — transformers parity for safetensors models', () => {
  it('uses the reference token ids', (t) => {
    t.deepEqual(reference.ids, [1, 17, 42, 99, 5, 64, 127, 3, 88, 23, 51, 9]);
    for (const model of MODELS) t.equal(reference.models[model]!.logits.length, 12);
  });

  for (const [deviceName, device] of Object.entries(DEVICES)) {
    for (const model of MODELS) {
      it(`${model} on ${deviceName}`, async (t) => {
        const files = await localModelFiles(`${HF}/${model}`);
        const { model: decoder, metadata } = await openHfModel(files, device);
        using _ = decoder;
        t.equal(decoder.cacheType, 'f32');
        t.equal(decoder.spec.format, 'safetensors');
        t.equal(metadata.bosTokenId, 1);
        using cache = await decoder.createCache(reference.ids.length);
        const logits = await decoder.forward(cache, reference.ids, { allLogits: true });
        t.equal(logits.length, reference.ids.length * VOCAB);
        compareLogits(
          t,
          `${model} on ${deviceName}`,
          logits,
          reference.models[model]!.logits,
          model.endsWith('bf16') ? 1e-2 : 1e-4,
        );
      });
    }
  }

  it('describes each model the same way from GGUF and from safetensors', async (t) => {
    for (const model of ['llama', 'llama-tied', 'mistral', 'qwen2', 'qwen3', 'gemma']) {
      await using file = await openGguf(`${GGUF}/${model}-f32.gguf`);
      const fromGguf = ggufModelSpec(file);
      const fromHf = await hfSpec(model);
      t.deepEqual(comparable(fromGguf), comparable(fromHf), `${model}: specs differ`);
      t.equal(fromHf.rope!.mode, 'neox', `${model}: transformers keeps neox order`);
      t.equal(fromGguf.format, 'gguf');
    }
    // llama.cpp's converter permutes llama query and key rows into normal order.
    await using llama = await openGguf(`${GGUF}/llama-f32.gguf`);
    t.equal(ggufModelSpec(llama).rope!.mode, 'normal');
  });

  it('reads bf16 weights in place and folds Gemma norms', async (t) => {
    const bf16 = await hfSpec('llama-bf16');
    t.equal(bf16.weights['layers.0.attn.q']!.type, 'BF16');
    t.equal(bf16.weights['embed']!.type, 'BF16');
    const gemma = await hfSpec('gemma');
    t.equal(gemma.norm.offset, 1);
    t.equal(gemma.weights['layers.0.attnNorm']!.offset, 1);
    t.equal(gemma.weights['norm']!.offset, 1);
    t.equal(gemma.weights['layers.0.attn.q']!.offset, undefined);
    t.ok(gemma.tiedEmbeddings);
    t.equal(gemma.embedScale, Math.fround(Math.sqrt(32)));
  });

  it('splits Phi-3 fused projections by rows', async (t) => {
    const spec = await hfSpec('phi3');
    const qkv = 'model.layers.1.self_attn.qkv_proj.weight';
    t.deepEqual(
      ['q', 'k', 'v'].map((p) => ({ ...spec.weights[`layers.1.attn.${p}`]!.rows })),
      [
        { start: 0, count: 32 },
        { start: 32, count: 32 },
        { start: 64, count: 32 },
      ],
    );
    t.equal(spec.weights['layers.1.attn.v']!.name, qkv);
    t.deepEqual({ ...spec.weights['layers.0.mlp.up']!.rows }, { start: 64, count: 64 });
    t.equal(spec.weights['layers.0.mlp.gate']!.name, 'model.layers.0.mlp.gate_up_proj.weight');
  });
});
