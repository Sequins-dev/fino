/**
 * The model spec, the registry, and the two front ends that fill specs:
 *
 * - every registry entry declares each key it reads or ignores, and a
 *   configuration with any other key is refused, naming it;
 * - each refusal (architecture, remote code, modality, quantization,
 *   configuration key, configuration value, dtype, leftover tensor) is an
 *   `UnsupportedModelError` whose `missing` names the piece, and malformed
 *   files are a `ModelFileError`;
 * - sliding windows limit the cache instead of being refused;
 * - linear and llama3 RoPE scaling, partial rotation, and tied heads;
 * - sharded checkpoints, hub repositories (refusing before any shard is
 *   fetched), and a Phi-3 GGUF written from the safetensors fixture;
 * - real hub `config.json` files (fixtures/hf-configs), each loading or
 *   refused with the precise piece; and
 * - an `auto_map` ignored for native architectures, as transformers does
 *   without `trust_remote_code`, and the default context clamped to a
 *   sliding window.
 *
 * hf-parity.test.ts checks the logits of every fixture against transformers.
 */
import { describe, it } from 'fino:test/test';
import { DiskFileSystem } from 'fino:file';
import { MemoryFileSystem } from 'fino:file/memory';
import { parseGguf, writeGguf, type GgufEntryInput } from 'fino:format/gguf';
import type { FetchOptions, HubFile, HubFileInfo, RepoRef } from 'fino:model/hub';
import { encodeSafetensors } from 'fino:tensor/io';
import { ropeFactors } from 'internal:llm/blocks';
import { DecoderModel, openHfModel } from 'internal:llm/decoder';
import { DEFAULT_CONTEXT_SIZE } from 'internal:llm/generate';
import { ModelFileError, UnsupportedModelError, type MissingPiece } from 'internal:llm/errors';
import { hubModelFiles, localModelFiles, type ModelHub } from 'internal:llm/files';
import { ggufModelSpec } from 'internal:llm/gguf-spec';
import {
  hfModelShape,
  hfModelSpec,
  isNativeHfConfig,
  type HfTensorInfo,
} from 'internal:llm/hf-spec';
import {
  ConfigReader,
  FAMILIES,
  GGUF_SHARED_IGNORED,
  GGUF_SHARED_KEYS,
  HF_SHARED_IGNORED,
  HF_SHARED_KEYS,
} from 'internal:llm/registry';
import { checkModelSpec, type ModelSpec } from 'internal:llm/spec';
import { openSafetensors } from 'internal:tensor/checkpoint';
import { ReferenceBackend } from 'internal:tensor/reference';
import { compareLogits, GGUF_MODELS, HF_MODELS, reference } from './fixtures/hf-reference.ts';

const cpu = new ReferenceBackend();
const MODELS = ['llama', 'llama-tied', 'mistral', 'qwen2', 'qwen3', 'gemma', 'phi3'] as const;
type Json = Record<string, unknown>;

const encoder = new TextEncoder();
const decoder = new TextDecoder();

async function readBytes(path: string): Promise<Uint8Array> {
  const file = await new DiskFileSystem().open(path, 'r');
  try {
    return await file.bytes();
  } finally {
    await file.close();
  }
}

async function configOf(model: string): Promise<Json> {
  return JSON.parse(decoder.decode(await readBytes(`${HF_MODELS}/${model}/config.json`))) as Json;
}

async function tensorsOf(model: string): Promise<HfTensorInfo[]> {
  await using file = await openSafetensors(`${HF_MODELS}/${model}/model.safetensors`);
  return file.tensors.map((t) => ({ name: t.name, dtype: t.dtype, shape: t.shape }));
}

function input(config: Json) {
  return { config, bosTokenId: 1, eosTokenIds: [2], padTokenId: null };
}

function caught(fn: () => unknown): unknown {
  try {
    fn();
  } catch (error) {
    return error;
  }
  throw new Error('expected a throw');
}

function refused(fn: () => unknown): UnsupportedModelError {
  const error = caught(fn);
  if (!(error instanceof UnsupportedModelError)) throw error;
  return error;
}

function malformed(fn: () => unknown): ModelFileError {
  const error = caught(fn);
  if (!(error instanceof ModelFileError)) throw error;
  return error;
}

/** The spec of `model`'s fixture with `edit` applied to its config. */
async function specWith(
  model: string,
  edit: (config: Json) => void,
  tensors?: HfTensorInfo[],
): Promise<() => ModelSpec> {
  const config = await configOf(model);
  edit(config);
  const directory = tensors ?? (await tensorsOf(model));
  return () => hfModelSpec(input(config), directory, `fixtures/${model}`);
}

async function refusal(
  model: string,
  edit: (config: Json) => void,
): Promise<UnsupportedModelError> {
  return refused(await specWith(model, edit));
}

function missingOf(error: UnsupportedModelError): MissingPiece {
  return { ...error.missing };
}

describe('internal:llm/registry — declared keys', () => {
  it('declares each key once per entry, with defaults only for declared keys', (t) => {
    for (const family of FAMILIES) {
      const hfRead = [...HF_SHARED_KEYS, ...family.hf.keys];
      const hfIgnored = [...HF_SHARED_IGNORED, ...family.hf.ignored];
      t.equal(
        new Set(hfRead).size,
        hfRead.length,
        `${family.name}: a transformers key is read twice`,
      );
      for (const key of hfIgnored) {
        t.ok(!hfRead.includes(key), `${family.name}: ${key} is both read and ignored`);
      }
      for (const key of Object.keys(family.hf.defaults)) {
        t.ok(hfRead.includes(key), `${family.name}: default for undeclared ${key}`);
      }
      const ggufRead = [...GGUF_SHARED_KEYS, ...family.gguf.keys];
      for (const key of [...GGUF_SHARED_IGNORED, ...family.gguf.ignored]) {
        t.ok(!ggufRead.includes(key), `${family.name}: GGUF ${key} is both read and ignored`);
      }
    }
    t.deepEqual(
      FAMILIES.map((f) => f.name),
      ['llama', 'mistral', 'qwen2', 'qwen3', 'gemma', 'phi3'],
    );
  });

  it('refuses to read a key the entry did not declare', (t) => {
    const reader = new ConfigReader(new Map([['a', 1]]), ['a'], ['b'], { c: 3 });
    t.equal(reader.get('a'), 1);
    t.throws(() => reader.get('c'), /reads "c" without declaring it/);
    t.throws(() => reader.has('b'), /reads "b" without declaring it/);
    t.deepEqual([...reader.read], ['a']);
  });

  it('refuses a configuration key no entry declares, naming it', async (t) => {
    for (const model of MODELS) {
      const error = await refusal(model, (c) => {
        c.num_experts = 8;
      });
      t.deepEqual(missingOf(error), { kind: 'config-key', name: 'num_experts' }, model);
      t.match(error.message, /config.json key num_experts is not recognized/);
    }
    // A key one family declares is unknown to another.
    const bias = await refusal('mistral', (c) => {
      c.mlp_bias = false;
    });
    t.deepEqual(missingOf(bias), { kind: 'config-key', name: 'mlp_bias' });
  });

  it('refuses GGUF keys outside the declared ones, ignoring descriptive namespaces', async (t) => {
    const bytes = await readBytes(`${GGUF_MODELS}/llama-f32.gguf`);
    const file = parseGguf(bytes);
    const withKey = (key: string, value: unknown) => {
      const metadata = new Map(file.metadata);
      metadata.set(key, value as never);
      return () => ggufModelSpec({ metadata, tensors: file.tensors }, { label: 'llama-f32.gguf' });
    };
    t.deepEqual(missingOf(refused(withKey('llama.attention.causal', false))), {
      kind: 'config-key',
      name: 'llama.attention.causal',
    });
    t.deepEqual(missingOf(refused(withKey('qwen2.context_length', 64))), {
      kind: 'config-key',
      name: 'qwen2.context_length',
    });
    for (const key of ['general.url', 'tokenizer.chat_template', 'quantize.imatrix.file']) {
      t.equal(withKey(key, 'x')().family, 'llama');
    }
    t.equal(withKey('llama.rope.scaling.finetuned', true)().family, 'llama');
    t.deepEqual(missingOf(refused(withKey('split.count', 2))), {
      kind: 'config-value',
      name: 'split.count',
      value: 2,
    });
    t.deepEqual(missingOf(refused(withKey('llama.rope.scaling.attn_factor', 2)))!, {
      kind: 'config-value',
      name: 'llama.rope.scaling.attn_factor',
      value: 2,
    });
    const window = withKey('llama.attention.sliding_window', 16)();
    t.equal(window.attention.window, 16);
    t.equal(withKey('llama.attention.sliding_window', 64)().attention.window, null);
  });
});

describe('internal:llm/hf-spec — refusals name the piece', () => {
  it('refuses architectures it does not run', async (t) => {
    const type = await refusal('llama', (c) => {
      c.model_type = 'falcon';
    });
    t.deepEqual(missingOf(type), { kind: 'architecture', name: 'falcon' });
    t.match(type.message, /model_type "falcon" is not supported; supported: llama, mistral, qwen2/);
    const head = await refusal('llama', (c) => {
      c.architectures = ['LlamaForSequenceClassification'];
    });
    t.deepEqual(missingOf(head), { kind: 'architecture', name: 'LlamaForSequenceClassification' });
    const moe = await refusal('qwen2', (c) => {
      c.model_type = 'qwen2_moe';
    });
    t.equal(moe.missing.name, 'qwen2_moe');
  });

  it('refuses remote code for architectures it does not run, ignoring it for native ones', async (t) => {
    const autoMap = { AutoModelForCausalLM: 'modeling.Custom' };
    // A native model_type and class: transformers uses its own class, and so does this runtime.
    const native = await specWith('llama', (c) => {
      c.auto_map = autoMap;
    });
    t.equal(native().family, 'llama');
    // An unknown model_type or class with auto_map needs the repository's Python.
    for (const edit of [
      (c: Json) => (c.model_type = 'custom_llama'),
      (c: Json) => (c.architectures = ['CustomForCausalLM']),
    ]) {
      const remote = await refusal('llama', (c) => {
        c.auto_map = autoMap;
        edit(c);
      });
      t.deepEqual(missingOf(remote), {
        kind: 'remote-code',
        name: 'AutoModelForCausalLM=modeling.Custom',
      });
      t.match(remote.message, /not implemented natively.*trust_remote_code/);
    }
    t.ok(isNativeHfConfig({ model_type: 'phi3', architectures: ['Phi3ForCausalLM'] }));
    t.ok(isNativeHfConfig({ model_type: 'qwen2' }));
    t.ok(!isNativeHfConfig({ model_type: 'phi3', architectures: ['Phi3ForCausalLM', 'Custom'] }));
    t.ok(!isNativeHfConfig({ model_type: 'phi', architectures: ['PhiForCausalLM'] }));
    t.ok(!isNativeHfConfig({ architectures: ['LlamaForCausalLM'] }));
    t.ok(!isNativeHfConfig({ model_type: 'llama', architectures: 'LlamaForCausalLM' }));
    const vision = await refusal('llama', (c) => {
      c.vision_config = { hidden_size: 8 };
    });
    t.deepEqual(missingOf(vision), { kind: 'modality', name: 'vision_config' });
    const quant = await refusal('llama', (c) => {
      c.quantization_config = { quant_method: 'gptq', bits: 4 };
    });
    t.deepEqual(missingOf(quant), { kind: 'quantization', name: 'gptq' });
    // An explicit null is no quantization.
    const plain = await specWith('llama', (c) => {
      c.quantization_config = null;
    });
    t.equal(plain().family, 'llama');
  });

  it('refuses RoPE types other than default, linear, and llama3', async (t) => {
    for (const type of ['yarn', 'dynamic', 'longrope', 'su', 'mrope']) {
      const modern = await refusal('llama', (c) => {
        c.rope_parameters = { rope_type: type, rope_theta: 10000, factor: 4 };
      });
      t.deepEqual(missingOf(modern), {
        kind: 'config-value',
        name: 'rope_parameters.rope_type',
        value: type,
      });
      const legacy = await refusal('phi3', (c) => {
        delete c.rope_parameters;
        c.rope_theta = 10000;
        c.rope_scaling = { type, short_factor: [1], long_factor: [1] };
      });
      t.deepEqual(missingOf(legacy), {
        kind: 'config-value',
        name: 'rope_scaling.type',
        value: type,
      });
    }
    const extra = await refusal('llama', (c) => {
      c.rope_parameters = { rope_type: 'default', rope_theta: 10000, beta_fast: 32 };
    });
    t.deepEqual(missingOf(extra), { kind: 'config-key', name: 'rope_parameters.beta_fast' });
    const perLayer = await refusal('llama', (c) => {
      c.rope_parameters = { full_attention: { rope_type: 'default', rope_theta: 10000 } };
    });
    t.equal(perLayer.missing.name, 'rope_parameters');
    // transformers' Phi-3 runs only default and longrope RoPE.
    const phiLinear = await refusal('phi3', (c) => {
      c.rope_parameters = { rope_type: 'linear', rope_theta: 10000, factor: 2 };
    });
    t.deepEqual(missingOf(phiLinear), {
      kind: 'config-value',
      name: 'rope_parameters.rope_type',
      value: 'linear',
    });
    t.match(phiLinear.message, /phi3 models run RoPE types default in transformers/);
    // Only Phi-3 rotates part of each head; the others' classes rotate it whole.
    for (const model of ['llama', 'mistral', 'qwen2', 'qwen3', 'gemma']) {
      const partial = await refusal(model, (c) => {
        c.rope_parameters = { rope_type: 'default', rope_theta: 10000, partial_rotary_factor: 0.5 };
      });
      t.deepEqual(
        missingOf(partial),
        { kind: 'config-value', name: 'partial_rotary_factor', value: 0.5 },
        model,
      );
    }
  });

  it('refuses soft-capping, unknown activations, and bidirectional attention', async (t) => {
    const cap = await refusal('gemma', (c) => {
      c.final_logit_softcapping = 30;
    });
    t.deepEqual(missingOf(cap), {
      kind: 'config-value',
      name: 'final_logit_softcapping',
      value: 30,
    });
    const attnCap = await refusal('llama', (c) => {
      c.attn_logit_softcapping = 50;
    });
    t.equal(attnCap.missing.name, 'attn_logit_softcapping');
    for (const off of [null, false]) {
      const fine = await specWith('gemma', (c) => {
        c.final_logit_softcapping = off;
      });
      t.equal(fine().finalSoftcap, null);
    }
    const act = await refusal('llama', (c) => {
      c.hidden_act = 'relu2';
    });
    t.deepEqual(missingOf(act), { kind: 'config-value', name: 'hidden_act', value: 'relu2' });
    const gemmaAct = await refusal('gemma', (c) => {
      c.hidden_activation = 'relu';
    });
    t.equal(gemmaAct.missing.name, 'hidden_activation');
    const bidi = await refusal('gemma', (c) => {
      c.use_bidirectional_attention = true;
    });
    t.deepEqual(missingOf(bidi), {
      kind: 'config-value',
      name: 'use_bidirectional_attention',
      value: true,
    });
    const layerType = await refusal('qwen2', (c) => {
      c.layer_types = ['full_attention', 'chunked_attention'];
    });
    t.deepEqual(missingOf(layerType), {
      kind: 'config-value',
      name: 'layer_types',
      value: 'chunked_attention',
    });
    const phiBias = await refusal('phi3', (c) => {
      c.attention_bias = true;
    });
    t.deepEqual(missingOf(phiBias), { kind: 'config-value', name: 'attention_bias', value: true });
    t.match(phiBias.message, /phi3 attention biases are not implemented/);
    // The refusal is the recipe's, not a family-name check: Phi-3's fused projections have no bias.
    t.deepEqual(
      FAMILIES.map((f) => [f.name, f.hf.recipe.attentionBias]),
      [
        ['llama', 'load'],
        ['mistral', 'load'],
        ['qwen2', 'load'],
        ['qwen3', 'load'],
        ['gemma', 'load'],
        ['phi3', 'refuse'],
      ],
    );
    const llamaBias = (
      await specWith(
        'llama',
        (c) => {
          c.attention_bias = true;
        },
        [
          ...(await tensorsOf('llama')),
          ...[0, 1].flatMap((i) =>
            ['q', 'k', 'v', 'o'].map((p) => ({
              name: `model.layers.${i}.self_attn.${p}_proj.bias`,
              dtype: 'f32',
              shape: [p === 'k' || p === 'v' ? 16 : 32],
            })),
          ),
        ],
      )
    )();
    t.ok(llamaBias.attention.qkvBias && llamaBias.attention.outBias);
    const mrope = await refusal('qwen2', (c) => {
      c.use_mrope = true;
    });
    t.deepEqual(missingOf(mrope), { kind: 'config-value', name: 'use_mrope', value: true });
    t.equal(
      (
        await specWith('qwen2', (c) => {
          c.use_mrope = false;
        })
      )().family,
      'qwen2',
    );
  });

  it('reads Gemma activations as transformers 4 and 5 both would', async (t) => {
    // The released Gemma configs say hidden_act "gelu", which transformers 5
    // rewrites to the tanh approximation, and hidden_activation null.
    const released = (
      await specWith('gemma', (c) => {
        c.hidden_act = 'gelu';
        c.hidden_activation = null;
      })
    )();
    t.deepEqual({ ...released.mlp }, { kind: 'geglu', activation: 'geluTanh', bias: false });
    const omitted = (
      await specWith('gemma', (c) => {
        delete c.hidden_act;
        delete c.hidden_activation;
      })
    )();
    t.equal(omitted.mlp.activation, 'geluTanh');
    // transformers 4 used hidden_activation; exact gelu there disagrees with 5's reading.
    const split = await refusal('gemma', (c) => {
      c.hidden_act = 'gelu_pytorch_tanh';
      c.hidden_activation = 'gelu';
    });
    t.deepEqual(missingOf(split), {
      kind: 'config-value',
      name: 'hidden_activation',
      value: 'gelu',
    });
    t.match(split.message, /disagrees with hidden_act/);
    // Elsewhere gelu stays exact.
    const llama = (
      await specWith('llama', (c) => {
        c.hidden_act = 'gelu';
      })
    )();
    t.equal(llama.mlp.activation, 'gelu');
  });

  it('refuses unloadable dtypes and tensors no parameter consumes', async (t) => {
    const tensors = await tensorsOf('llama');
    const f64 = tensors.map((x) => (x.name === 'model.norm.weight' ? { ...x, dtype: 'f64' } : x));
    const dtype = refused(await specWith('llama', () => {}, f64));
    t.deepEqual(missingOf(dtype), { kind: 'dtype', name: 'F64' });
    t.match(dtype.message, /model.norm.weight is stored as F64/);
    const extra = [
      ...tensors,
      { name: 'model.layers.0.mlp.experts.0.w1.weight', dtype: 'f32', shape: [64, 32] },
    ];
    const leftover = refused(await specWith('llama', () => {}, extra));
    t.deepEqual(missingOf(leftover), {
      kind: 'weights',
      name: 'model.layers.0.mlp.experts.0.w1.weight',
    });
    // Rotary buffers are declared ignorable.
    const buffers = [
      ...tensors,
      { name: 'model.layers.1.self_attn.rotary_emb.inv_freq', dtype: 'f32', shape: [4] },
    ];
    t.equal((await specWith('llama', () => {}, buffers))().family, 'llama');
  });

  it('reports missing, misshapen, and malformed pieces as file errors', async (t) => {
    const tensors = await tensorsOf('llama');
    const dropped = tensors.filter((x) => x.name !== 'model.layers.1.mlp.up_proj.weight');
    const missing = malformed(await specWith('llama', () => {}, dropped));
    t.equal(missing.code, 'missing');
    t.match(missing.message, /model.layers.1.mlp.up_proj.weight \(layers.1.mlp.up\) is missing/);
    const head = malformed(
      await specWith('llama-tied', (c) => {
        c.tie_word_embeddings = false;
      }),
    );
    t.match(head.message, /lm_head.weight \(head\) is missing/);
    const narrow = malformed(
      await specWith('llama', (c) => {
        c.intermediate_size = 48;
      }),
    );
    t.equal(narrow.code, 'structure');
    t.match(
      narrow.message,
      /model.layers.0.mlp.gate_proj.weight \(layers.0.mlp.gate\) must be \[48, 32\], not \[64, 32\]/,
    );
    const text = malformed(
      await specWith('llama', (c) => {
        c.hidden_size = '32';
      }),
    );
    t.equal(text.file, 'config.json');
    t.match(text.message, /hidden_size must be a positive integer/);
    const absent = malformed(
      await specWith('llama', (c) => {
        delete c.vocab_size;
      }),
    );
    t.match(absent.message, /vocab_size is missing/);
    const groups = malformed(
      await specWith('llama', (c) => {
        c.num_key_value_heads = 3;
      }),
    );
    t.match(groups.message, /4 is not a multiple of num_key_value_heads 3/);
  });
});

describe('internal:llm/hf-spec — configuration', () => {
  it('reads both RoPE spellings, linear and llama3 scaling, and partial rotation', async (t) => {
    const legacy = (
      await specWith('llama', (c) => {
        delete c.rope_parameters;
        c.rope_theta = 500000;
        c.rope_scaling = { type: 'linear', factor: 4 };
      })
    )();
    t.deepEqual(
      { ...legacy.rope!, scaling: { ...legacy.rope!.scaling } },
      {
        base: 500000,
        dims: 8,
        mode: 'neox',
        scaling: { type: 'linear', factor: 4 },
      },
    );
    const llama3 = (
      await specWith('llama', (c) => {
        c.rope_parameters = {
          rope_type: 'llama3',
          rope_theta: 500000,
          factor: 8,
          low_freq_factor: 1,
          high_freq_factor: 4,
          original_max_position_embeddings: 8192,
        };
      })
    )();
    t.deepEqual(
      { ...llama3.rope!.scaling },
      {
        type: 'llama3',
        factor: 8,
        lowFreqFactor: 1,
        highFreqFactor: 4,
        originalMaxPositions: 8192,
      },
    );
    const incomplete = malformed(
      await specWith('llama', (c) => {
        c.rope_parameters = { rope_type: 'llama3', rope_theta: 500000, factor: 8 };
      }),
    );
    t.match(incomplete.message, /rope_parameters.low_freq_factor is missing/);
    const partial = (
      await specWith('phi3', (c) => {
        (c.rope_parameters as Json).partial_rotary_factor = 0.5;
      })
    )();
    t.equal(partial.rope!.dims, 4);
    const odd = refused(
      await specWith('phi3', (c) => {
        (c.rope_parameters as Json).partial_rotary_factor = 0.375;
      }),
    );
    t.equal(odd.missing.name, 'partial_rotary_factor');
  });

  it('computes llama3 factors as transformers and llama.cpp do', (t) => {
    const rope = {
      base: 500000,
      dims: 128,
      mode: 'neox' as const,
      scaling: {
        type: 'llama3' as const,
        factor: 8,
        lowFreqFactor: 1,
        highFreqFactor: 4,
        originalMaxPositions: 8192,
      },
    };
    const factors = ropeFactors(rope, null)!;
    t.equal(factors.length, 64);
    // transformers' _compute_llama3_parameters, transcribed in float64.
    for (let i = 0; i < 64; i++) {
      const freq = 1 / Math.pow(500000, (2 * i) / 128);
      const wavelen = (2 * Math.PI) / freq;
      let scaled = freq;
      if (wavelen > 8192) scaled = freq / 8;
      else if (wavelen >= 2048) {
        const smooth = (8192 / wavelen - 1) / 3;
        scaled = (1 - smooth) * (freq / 8) + smooth * freq;
      }
      t.ok(Math.abs(freq / scaled - factors[i]!) <= 1e-5 * factors[i]!, `factor ${i}`);
    }
    t.equal(factors[0], 1);
    t.equal(factors[63], 8);
    t.ok(
      factors.some((f) => f > 1 && f < 8),
      'the band between is interpolated',
    );
    t.equal(ropeFactors({ ...rope, scaling: { type: 'none' } }, null), null);
    t.throws(
      () => ropeFactors({ ...rope, scaling: { type: 'factors', factor: 1 } }, new Float32Array(3)),
      /must have 64 entries/,
    );
  });

  it('runs llama3 and linear scaling end to end where they are the identity', async (t) => {
    for (const rope of [
      { rope_type: 'linear', rope_theta: 10000, factor: 1 },
      {
        rope_type: 'llama3',
        rope_theta: 10000,
        factor: 1,
        low_freq_factor: 1,
        high_freq_factor: 4,
        original_max_position_embeddings: 64,
      },
    ]) {
      const fs = new MemoryFileSystem();
      await fs.mkdir('/m');
      const config = await configOf('llama');
      config.rope_parameters = rope;
      await fs.writeFile('/m/config.json', encoder.encode(JSON.stringify(config)));
      await fs.writeFile(
        '/m/model.safetensors',
        await readBytes(`${HF_MODELS}/llama/model.safetensors`),
      );
      const { model } = await openHfModel(await localModelFiles('/m', { fs }), cpu);
      using _ = model;
      t.equal(model.spec.rope!.scaling.type, rope.rope_type);
      using cache = await model.createCache(12);
      const logits = await model.forward(cache, reference.ids, { allLogits: true });
      compareLogits(
        t,
        `llama with ${rope.rope_type}`,
        logits,
        reference.models['llama']!.logits,
        1e-4,
      );
    }
  });

  it('limits the cache to a sliding window instead of refusing it', async (t) => {
    const windowed = (
      await specWith('mistral', (c) => {
        c.sliding_window = 16;
      })
    )();
    t.equal(windowed.attention.window, 16);
    for (const wide of [64, 4096, null]) {
      const spec = (
        await specWith('mistral', (c) => {
          c.sliding_window = wide;
        })
      )();
      t.equal(spec.attention.window, null, `sliding_window ${wide}`);
    }
    // Qwen slides only with use_sliding_window and a sliding layer.
    const qwen = (use: boolean, types?: string[]) =>
      specWith('qwen2', (c) => {
        c.use_sliding_window = use;
        c.sliding_window = 8;
        if (types) c.layer_types = types;
        else delete c.layer_types;
        c.max_window_layers = 1;
      });
    t.equal((await qwen(false))().attention.window, null);
    t.equal((await qwen(true))().attention.window, 8);
    t.equal((await qwen(true, ['full_attention', 'full_attention']))().attention.window, null);
    t.equal((await qwen(true, ['sliding_attention', 'full_attention']))().attention.window, 8);

    const fs = new MemoryFileSystem();
    await fs.mkdir('/m');
    const config = await configOf('mistral');
    config.sliding_window = 8;
    await fs.writeFile('/m/config.json', encoder.encode(JSON.stringify(config)));
    await fs.writeFile(
      '/m/model.safetensors',
      await readBytes(`${HF_MODELS}/mistral/model.safetensors`),
    );
    const { model } = await openHfModel(await localModelFiles('/m', { fs }), cpu);
    using _ = model;
    t.equal(model.maxCacheCapacity, 8);
    await t.rejects(() => model.createCache(9), /exceeds the model's 8-position sliding window/);
    using cache = await model.createCache();
    t.equal(cache.capacity, 8);
    // Within the window the result is the windowless model's.
    const logits = await model.forward(cache, reference.ids.slice(0, 8), { allLogits: true });
    const want = reference.models['mistral']!.logits.slice(0, 8);
    compareLogits(t, 'mistral within its window', logits, want, 1e-4);
  });

  it('opens a Phi-3 with an auto_map and clamps its default context to the window', async (t) => {
    // Phi-3-mini-4k: a 2047-position window inside a 4096-position context.
    const fs = new MemoryFileSystem();
    await fs.mkdir('/m');
    const config = await configOf('phi3');
    config.sliding_window = 2047;
    config.max_position_embeddings = 4096;
    // Its auto_map, too, which openHfModel ignores because Phi-3 is native.
    config.auto_map = {
      AutoConfig: 'configuration_phi3.Phi3Config',
      AutoModelForCausalLM: 'modeling_phi3.Phi3ForCausalLM',
    };
    await fs.writeFile('/m/config.json', encoder.encode(JSON.stringify(config)));
    await fs.writeFile(
      '/m/model.safetensors',
      await readBytes(`${HF_MODELS}/phi3/model.safetensors`),
    );
    const { model, metadata } = await openHfModel(await localModelFiles('/m', { fs }), cpu);
    using _ = model;
    t.equal(metadata.remoteCode.length, 2);
    t.equal(model.spec.attention.window, 2047);
    t.equal(model.defaultContextSize(DEFAULT_CONTEXT_SIZE), 2047);
    t.equal(model.defaultContextSize(1024), 1024);
    t.throws(() => model.defaultContextSize(0), RangeError);
    using cache = await model.createCache(model.defaultContextSize(DEFAULT_CONTEXT_SIZE));
    t.equal(cache.capacity, 2047);
    await t.rejects(
      () => model.createCache(4096),
      /a cache of 4096 positions exceeds the model's 2047-position sliding window/,
    );
    // A model without a window keeps the preferred size.
    const { model: plain } = await openHfModel(await localModelFiles(`${HF_MODELS}/phi3`), cpu);
    using __ = plain;
    t.equal(plain.defaultContextSize(DEFAULT_CONTEXT_SIZE), DEFAULT_CONTEXT_SIZE);
  });

  it('reads defaults for omitted keys as transformers does', async (t) => {
    const spec = (
      await specWith(
        'llama',
        (c) => {
          delete c.num_key_value_heads;
          delete c.head_dim;
          delete c.tie_word_embeddings;
          delete c.attention_bias;
          delete c.rms_norm_eps;
        },
        (
          await tensorsOf('llama')
        ).map((x) =>
          x.name.includes('k_proj') || x.name.includes('v_proj') ? { ...x, shape: [32, 32] } : x,
        ),
      )
    )();
    t.equal(spec.attention.kvHeads, 4);
    t.equal(spec.attention.headDim, 8);
    t.equal(spec.tiedEmbeddings, false);
    t.equal(spec.norm.epsilon, 1e-6);
    t.equal(spec.attention.qkvBias, false);
    // Gemma ties by default; transformers ignores a tied checkpoint's head.
    const tensors = await tensorsOf('gemma');
    const gemma = (
      await specWith(
        'gemma',
        (c) => {
          delete c.tie_word_embeddings;
        },
        [...tensors, { name: 'lm_head.weight', dtype: 'f32', shape: [128, 32] }],
      )
    )();
    t.ok(gemma.tiedEmbeddings);
    t.equal(gemma.weights['head'], undefined);
    // head_dim defaults to the config class's value, not hidden / heads,
    // for Qwen3 (128) and Gemma (256); the 32-wide fixtures make 8.
    const headDims: Record<string, number> = {};
    for (const model of ['llama', 'mistral', 'qwen2', 'qwen3', 'gemma', 'phi3']) {
      const config = await configOf(model);
      delete config.head_dim;
      headDims[model] = hfModelShape(input(config), model).shape.attention.headDim;
    }
    t.deepEqual(headDims, { llama: 8, mistral: 8, qwen2: 8, qwen3: 128, gemma: 256, phi3: 8 });
  });

  it('refuses on the configuration alone, before weights are read', async (t) => {
    const config = await configOf('llama');
    config.rope_parameters = { rope_type: 'yarn', rope_theta: 1, factor: 2 };
    t.throws(() => hfModelShape(input(config), 'x'), UnsupportedModelError);
  });
});

/** Real hub `config.json` files (fixtures/hf-configs/README.md) and what each must give. */
const HUB_CONFIGS: Record<string, Json | { refused: MissingPiece }> = {
  'TinyLlama/TinyLlama-1.1B-Chat-v1.0': { family: 'llama', headDim: 64, kvHeads: 4 },
  'HuggingFaceTB/SmolLM2-135M-Instruct': { family: 'llama', headDim: 64, kvHeads: 3 },
  'HuggingFaceTB/SmolLM2-360M-Instruct': { family: 'llama', headDim: 64, kvHeads: 5 },
  'HuggingFaceTB/SmolLM2-1.7B-Instruct': { family: 'llama', headDim: 64, kvHeads: 32 },
  'Qwen/Qwen2.5-0.5B-Instruct': { family: 'qwen2', headDim: 64, qkvBias: true },
  'Qwen/Qwen2.5-7B-Instruct': { family: 'qwen2', headDim: 128, qkvBias: true },
  'Qwen/Qwen3-0.6B': { family: 'qwen3', headDim: 128, qkNorm: true },
  'Qwen/Qwen3-8B': { family: 'qwen3', headDim: 128, qkNorm: true },
  'mistralai/Mistral-7B-v0.1': { family: 'mistral', headDim: 128, window: 4096 },
  'mistralai/Mistral-7B-Instruct-v0.3': { family: 'mistral', headDim: 128, window: null },
  'unsloth/mistral-7b-instruct-v0.3': { family: 'mistral', headDim: 128, window: null },
  'microsoft/Phi-3-mini-4k-instruct': { family: 'phi3', headDim: 96, window: 2047 },
  'deepseek-ai/DeepSeek-R1-Distill-Qwen-1.5B': { family: 'qwen2', headDim: 128 },
  'unsloth/Llama-3.2-1B-Instruct': { family: 'llama', headDim: 64, scaling: 'llama3' },
  'unsloth/Llama-3.1-8B-Instruct': { family: 'llama', headDim: 128, scaling: 'llama3' },
  'unsloth/gemma-2b-it': { family: 'gemma', headDim: 256, activation: 'geluTanh' },
  'unsloth/gemma-7b': { family: 'gemma', headDim: 256, activation: 'geluTanh' },
  'microsoft/Phi-3.5-mini-instruct': {
    refused: { kind: 'config-value', name: 'rope_scaling.type', value: 'longrope' },
  },
  'unsloth/gemma-2-2b-it': { refused: { kind: 'architecture', name: 'gemma2' } },
  'unsloth/gemma-3-1b-it': { refused: { kind: 'architecture', name: 'gemma3_text' } },
};

describe('internal:llm/hf-spec — real hub configurations', () => {
  const dir = new URL('./fixtures/hf-configs', import.meta.url).pathname;

  it('loads or refuses every recorded hub configuration as expected', async (t) => {
    const fs = new DiskFileSystem();
    const files: string[] = [];
    for (const { name: owner } of await (await fs.dir(dir)).entries()) {
      if (owner.endsWith('.md')) continue;
      for (const { name } of await (await fs.dir(`${dir}/${owner}`)).entries()) {
        files.push(`${owner}/${name.replace(/\.json$/, '')}`);
      }
    }
    t.deepEqual(files.sort(), Object.keys(HUB_CONFIGS).sort(), 'every fixture has an expectation');
    for (const [repo, want] of Object.entries(HUB_CONFIGS)) {
      const config = JSON.parse(decoder.decode(await readBytes(`${dir}/${repo}.json`))) as Json;
      const shape = () => hfModelShape(input(config), repo).shape;
      if ('refused' in want) {
        t.deepEqual(missingOf(refused(shape)), want.refused, repo);
        continue;
      }
      const got = shape();
      const fields: Json = {
        family: got.family,
        headDim: got.attention.headDim,
        kvHeads: got.attention.kvHeads,
        qkvBias: got.attention.qkvBias,
        qkNorm: got.attention.qkNorm,
        window: got.attention.window,
        scaling: got.rope!.scaling.type,
        activation: got.mlp.activation,
      };
      t.deepEqual(Object.fromEntries(Object.keys(want).map((k) => [k, fields[k]])), want, repo);
    }
  });

  it('still refuses semantics-changing values in otherwise accepted configs', async (t) => {
    const read = async (repo: string) =>
      JSON.parse(decoder.decode(await readBytes(`${dir}/${repo}.json`))) as Json;
    const deepseek = await read('deepseek-ai/DeepSeek-R1-Distill-Qwen-1.5B');
    t.equal(deepseek.use_mrope, false);
    t.deepEqual(
      missingOf(refused(() => hfModelShape(input({ ...deepseek, use_mrope: true }), 'd'))),
      {
        kind: 'config-value',
        name: 'use_mrope',
        value: true,
      },
    );
    const phi3 = await read('microsoft/Phi-3-mini-4k-instruct');
    t.ok(phi3.auto_map, 'the Phi-3 config carries an auto_map');
    const custom = { ...phi3, architectures: ['Phi3SmallForCausalLM'] };
    t.equal(missingOf(refused(() => hfModelShape(input(custom), 'p'))).kind, 'remote-code');
    const smol = await read('HuggingFaceTB/SmolLM2-135M-Instruct');
    const interleaved = {
      ...smol,
      rope_parameters: { ...(smol.rope_parameters as Json), partial_rotary_factor: 0.5 },
    };
    t.equal(
      missingOf(refused(() => hfModelShape(input(interleaved), 's'))).name,
      'partial_rotary_factor',
    );
  });
});

describe('internal:llm/spec — consistency', () => {
  it('checks dimensions and the weight map', async (t) => {
    const spec = (await specWith('qwen2', () => {}))();
    t.doesNotThrow(() => checkModelSpec(spec));
    const clone = structuredClone(spec) as ModelSpec & Json;
    t.deepEqual(clone, spec);
    const edit = (change: (s: Json) => void) => {
      const copy = structuredClone(spec) as unknown as Json;
      change(copy);
      return () => checkModelSpec(copy as unknown as ModelSpec);
    };
    t.throws(
      edit((s) => delete (s.weights as Json)['layers.1.attn.q.bias']),
      /has no layers.1.attn.q.bias/,
    );
    t.throws(
      edit((s) => ((s.weights as Json)['extra'] = (s.weights as Json)['norm'])),
      /extra is not a parameter/,
    );
    t.throws(
      edit((s) => ((s.attention as Json).kvHeads = 3)),
      /do not group evenly/,
    );
    t.throws(
      edit((s) => ((s.rope as Json).dims = 7)),
      /rope.dims 7 must be even/,
    );
    t.throws(
      edit((s) => ((s.attention as Json).heads = 0)),
      /attention.heads must be a positive integer/,
    );
    t.throws(
      edit(
        (s) =>
          ((s.weights as Json)['layers.0.mlp.up'] = {
            ...((s.weights as Json)['layers.0.mlp.up'] as Json),
            shape: [32, 32],
          }),
      ),
      /layers.0.mlp.up \(model.layers.0.mlp.up_proj.weight\) must be \[64, 32\]/,
    );
  });
});

/** The llama fixture split into two shards by an index, in memory. */
async function shardedLlama(): Promise<MemoryFileSystem> {
  const fs = new MemoryFileSystem();
  await fs.mkdir('/sharded');
  await using file = await openSafetensors(`${HF_MODELS}/llama/model.safetensors`);
  const halves: Record<string, Awaited<ReturnType<typeof file.loadTensor>>>[] = [{}, {}];
  const weightMap: Record<string, string> = {};
  for (const [i, info] of file.tensors.entries()) {
    const shard = i % 2;
    halves[shard]![info.name] = await file.loadTensor(info.name);
    weightMap[info.name] = `model-0000${shard + 1}-of-00002.safetensors`;
  }
  for (const [i, half] of halves.entries()) {
    await fs.writeFile(
      `/sharded/model-0000${i + 1}-of-00002.safetensors`,
      await encodeSafetensors(half),
    );
    for (const t of Object.values(half)) t.dispose();
  }
  await fs.writeFile(
    '/sharded/model.safetensors.index.json',
    encoder.encode(JSON.stringify({ metadata: {}, weight_map: weightMap })),
  );
  await fs.writeFile('/sharded/config.json', await readBytes(`${HF_MODELS}/llama/config.json`));
  return fs;
}

/** A hub serving `files` at commit `c0ffee`, recording downloads. */
class FixtureHub implements ModelHub {
  readonly fs = new MemoryFileSystem();
  readonly downloads: string[] = [];
  readonly #files: Record<string, Uint8Array>;

  constructor(files: Record<string, Uint8Array>) {
    this.#files = files;
  }

  async init(): Promise<this> {
    await this.fs.mkdir('/blobs');
    for (const [name, bytes] of Object.entries(this.#files)) {
      await this.fs.writeFile(`/blobs/${name.replace(/\//g, '_')}`, bytes);
    }
    return this;
  }

  async resolveRevision(_ref: RepoRef): Promise<string> {
    return 'c0ffee';
  }

  async listFiles(_ref: RepoRef): Promise<HubFileInfo[]> {
    return Object.keys(this.#files).map((name) => ({ name, size: null, sha256: null }));
  }

  async download(ref: RepoRef, name: string, _options: FetchOptions = {}): Promise<HubFile> {
    this.downloads.push(name);
    return {
      type: 'model',
      repo: ref.repo,
      revision: ref.revision ?? 'main',
      commit: 'c0ffee',
      name,
      path: `/blobs/${name.replace(/\//g, '_')}`,
      sha256: '',
      size: 0,
      cached: false,
    };
  }
}

describe('internal:llm/decoder — sources', () => {
  it('loads a sharded checkpoint exactly as the single file', async (t) => {
    const fs = await shardedLlama();
    const files = await localModelFiles('/sharded', { fs });
    t.ok(files.has('model.safetensors.index.json') && !files.has('model.safetensors'));
    const { model: sharded, metadata } = await openHfModel(files, cpu);
    using _a = sharded;
    t.equal(metadata.weights.kind, 'sharded');
    const { model: single } = await openHfModel(await localModelFiles(`${HF_MODELS}/llama`), cpu);
    using _b = single;
    using cacheA = await sharded.createCache(12);
    using cacheB = await single.createCache(12);
    const a = await sharded.forward(cacheA, reference.ids, { allLogits: true });
    const b = await single.forward(cacheB, reference.ids, { allLogits: true });
    t.deepEqual(a, b);
  });

  it('opens a hub repository, and refuses before fetching any shard', async (t) => {
    const bytes = (name: string) => readBytes(`${HF_MODELS}/qwen2/${name}`);
    const hub = await new FixtureHub({
      'config.json': await bytes('config.json'),
      'generation_config.json': await bytes('generation_config.json'),
      'model.safetensors': await bytes('model.safetensors'),
    }).init();
    const files = await hubModelFiles(hub, { repo: 'tiny/qwen2' }, { fs: hub.fs });
    const { model } = await openHfModel(files, cpu);
    using _ = model;
    t.equal(model.spec.family, 'qwen2');
    t.deepEqual(hub.downloads.sort(), [
      'config.json',
      'generation_config.json',
      'model.safetensors',
    ]);
    using cache = await model.createCache(12);
    const logits = await model.forward(cache, reference.ids, { allLogits: true });
    compareLogits(t, 'qwen2 from the hub', logits, reference.models['qwen2']!.logits, 1e-4);

    const config = JSON.parse(decoder.decode(await bytes('config.json'))) as Json;
    config.rope_parameters = { rope_type: 'yarn', rope_theta: 1e6, factor: 4 };
    const refusing = await new FixtureHub({
      'config.json': encoder.encode(JSON.stringify(config)),
      'model.safetensors': await bytes('model.safetensors'),
    }).init();
    const refusedFiles = await hubModelFiles(refusing, { repo: 'tiny/yarn' }, { fs: refusing.fs });
    const error = await (async () => {
      try {
        await openHfModel(refusedFiles, cpu);
      } catch (e) {
        return e;
      }
      return null;
    })();
    t.ok(error instanceof UnsupportedModelError);
    t.equal((error as UnsupportedModelError).model, 'tiny/yarn@c0ffee');
    t.deepEqual(refusing.downloads, ['config.json']);
  });

  it('runs a Phi-3 GGUF with fused projections', async (t) => {
    await using file = await openSafetensors(`${HF_MODELS}/phi3/model.safetensors`);
    const rename = (name: string): string =>
      name
        .replace('model.embed_tokens.weight', 'token_embd.weight')
        .replace('model.norm.weight', 'output_norm.weight')
        .replace('lm_head.weight', 'output.weight')
        .replace(/^model\.layers\.(\d+)\./, 'blk.$1.')
        .replace('input_layernorm.weight', 'attn_norm.weight')
        .replace('post_attention_layernorm.weight', 'ffn_norm.weight')
        .replace('self_attn.qkv_proj.weight', 'attn_qkv.weight')
        .replace('self_attn.o_proj.weight', 'attn_output.weight')
        .replace('mlp.gate_up_proj.weight', 'ffn_up.weight')
        .replace('mlp.down_proj.weight', 'ffn_down.weight');
    const tensors = [];
    for (const info of file.tensors) {
      tensors.push({
        name: rename(info.name),
        dims: [...info.shape].reverse(),
        type: 'F32',
        data: await file.readTensor(info.name),
      });
    }
    const u32 = (value: number): GgufEntryInput => ({ type: 'u32', value });
    const bytes = writeGguf(
      {
        'general.architecture': { type: 'string', value: 'phi3' },
        'phi3.context_length': u32(64),
        'phi3.embedding_length': u32(32),
        'phi3.block_count': u32(2),
        'phi3.feed_forward_length': u32(64),
        'phi3.attention.head_count': u32(4),
        'phi3.attention.head_count_kv': u32(4),
        'phi3.attention.layer_norm_rms_epsilon': { type: 'f32', value: 1e-5 },
        'phi3.rope.dimension_count': u32(8),
        'phi3.rope.freq_base': { type: 'f32', value: 10000 },
        'tokenizer.ggml.bos_token_id': u32(1),
        'tokenizer.ggml.eos_token_id': u32(2),
      },
      tensors,
    );
    using model = await DecoderModel.load(parseGguf(bytes), cpu, { cacheType: 'f32' });
    t.equal(model.spec.family, 'phi3');
    t.deepEqual(
      { ...model.spec.tokens, eos: [...model.spec.tokens.eos] },
      { bos: 1, eos: [2], pad: null },
    );
    t.equal(model.spec.weights['layers.0.attn.k']!.name, 'blk.0.attn_qkv.weight');
    using cache = await model.createCache(12);
    const logits = await model.forward(cache, reference.ids, { allLogits: true });
    compareLogits(t, 'phi3 from GGUF', logits, reference.models['phi3']!.logits, 1e-4);
  });

  it('frees what it loaded when a weight fails to read', async (t) => {
    const bytes = await readBytes(`${GGUF_MODELS}/qwen2-f32.gguf`);
    const file = parseGguf(bytes);
    const spec = ggufModelSpec(file);
    let reads = 0;
    const source = {
      async readTensor(name: string) {
        if (++reads === 5) throw new Error(`read of ${name} failed`);
        return file.readTensor(name);
      },
    };
    await t.rejects(() => DecoderModel.fromSpec(spec, source, cpu), /read of .* failed/);
    await t.rejects(
      () => DecoderModel.fromSpec(spec, file, cpu, { cacheType: 'f64' as never }),
      /cacheType must be 'f16' or 'f32'/,
    );
  });
});
