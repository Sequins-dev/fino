# Local inference on the tensor engine

Status: in progress. P1 is partly merged (the GGUF reader, #284, and
random-access safetensors, #298), with the transformers metadata in review
(#299). P3a's sampler has merged (#287). The rest of P2 and P3a is in
review: quantized operations (#286), the cpu-simd Wasm kernels (#289),
`sliceUpdate` with donation (#290), the GGUF vocab adapter (#288), Jinja
chat templates (#292), and the llama-family runtime with the worker pool
(#294). P5's `engine` option is in review (#295). llama.cpp stays the default
engine. Each section notes where the code in those PRs does not yet do what it
describes, and [Phases](#phases) lists the PR for each piece.

This document replaces llama.cpp in `fino:ai/model/local` with Fino's own
tensor engine ([tensor-engine.md](tensor-engine.md)), and goes
further: a Hugging Face model whose architecture the engine knows, published
either as a transformers repository (`config.json` plus safetensors) or as a
GGUF file, loads from the hub or from disk, is set up from its own metadata,
and runs on the engine. A model the engine does not know fails with an error
that names the missing piece. It never runs with the wrong computation.

The first goal is a small [supported set](#supported-set) of the most common
families and formats, correct and fast. Breadth then grows along a
[prioritized roadmap](#expansion-roadmap). The design keeps each step of that
roadmap cheap: usually a registry entry, sometimes one new block.

The document says what replaces each piece of llama.cpp, how models are
described and assembled, the decisions behind each part, the order in which
they land, and the measurements that decide when the llama.cpp binding can be
removed. Measured results are recorded in [Results](#results) as phases land.

## Decision

Run models in TypeScript on the tensor engine.

- **Formats.** Two front ends read a model's metadata into one normalized
  [model spec](#one-model-spec-two-front-ends):
  - Hugging Face transformers repositories: `config.json`,
    `generation_config.json`, `tokenizer.json`, `tokenizer_config.json`, and
    safetensors weights, sharded or not, in `f32`, `f16`, or `bf16`.
  - GGUF files.
- **Architectures.** They are assembled from a composable
  [block library](#a-block-library-assembled-by-a-declarative-registry). A
  declarative registry maps each architecture to its blocks and weight names,
  so a new family is mostly configuration.
- **Quantization.** Quantized weights are ordinary `u8` tensors holding ggml's
  block bytes. Quantized operations are ordinary registered graph operations,
  so they are planned, fused, pooled, hashed, and replayed like every other
  operation, and are checked against the reference backend.
- **Kernels and Rust.** No new Rust is planned. The CPU fast path is
  WebAssembly SIMD generated from TypeScript. Metal and Vulkan kernels are
  generated through `internal:kernel/ir`.

The llama.cpp binding stays the default for GGUF files until the
[acceptance criteria](#acceptance-criteria) are met on the reference machine.
After that, a final PR switches the default and removes the binding.
Transformers repositories have no llama.cpp path, so they run on the engine
from the first phase that supports them.

## Supported set

The first release supports these, from both formats unless noted:

| Kind | Families (`model_type` / GGUF architecture) | What they need beyond llama |
|---|---|---|
| Decoder | llama (Llama 2 and 3, TinyLlama, SmolLM) | none |
| Decoder | mistral, with no sliding window, or a window at least the context length | none |
| Decoder | qwen2 | QKV biases, neox RoPE |
| Decoder | qwen3 (dense) | QK-norm |
| Decoder | gemma (the first generation) | GeGLU (`gelu_tanh`), `(1 + w)` RMSNorm, embedding scale, tied head |
| Decoder | phi3 (4k context variants) | fused QKV and gate/up projections |
| Encoder | bert, including bge-style models | learned positions, token types, post-norm LayerNorm, GELU, pooling |

Only the RoPE scaling types `none`, `linear`, and `llama3` are supported.
The `llama3` type is what Llama 3.1 and 3.2 use.

Formats:

- **Safetensors**: `f32`, `f16`, `bf16`.
- **GGUF**: `F32`, `F16`, `BF16`, `Q8_0`, `Q4_0`, and the K-quant files
  `Q4_K_M`, `Q5_K_M`, and `Q6_K`. Those files are made of `Q4_K`, `Q5_K`,
  and `Q6_K` tensors. For tensors whose row length is not a multiple of 256,
  llama.cpp falls back to `Q5_0`, `Q5_1`, or `Q8_0`, so those are supported
  too.

Everything else is refused by name ([below](#unsupported-means-refused-precisely)).
That includes:

- a model in a listed family that uses an unsupported feature, such as a
  Mistral sliding window shorter than the context, Phi-3's `longrope`, or
  Qwen's YaRN;
- an unlisted family;
- a quantization type that the chosen device does not declare
  ([below](#quantized-weights-are-u8-tensors-not-new-dtypes)).

The quantization list above is what the first release is measured and tuned
for. A device may declare more types than that. The reference CPU device
decodes every type the GGUF reader can, so a file with, for example, `Q2_K`
or `Q4_1` tensors runs on it correctly, but none of the performance criteria
apply to it.

## What replaces what

| llama.cpp piece | Replacement | Module |
|---|---|---|
| `gguf.c` reader, mmap | Random-access GGUF reader: header and directory parsed through `fino:bytes/cursor`, tensor bytes read with `pread` straight into their destination | `fino:format/gguf` (P1, #284) |
| `ggml-quants.c` dequant | Reference dequantization per ggml type, in TypeScript, used as the oracle | `internal:format/gguf/quants` (P1, #284) |
| ggml quantized tensors | `u8` tensor of block bytes, shape `[rows, rowBytes]`, plus a `QuantSpec` `{ type, k }` | `internal:tensor/quant` (P2, #286) |
| `ggml_mul_mat` on quantized weights, `ggml_get_rows` | `quantMatmul`, `quantRows`, `dequantize` engine operations | `internal:tensor/quant` (P2, #286) |
| ggml-cpu SIMD kernels | Wasm SIMD128 kernels emitted from TypeScript into one shared `WebAssembly.Memory` | `internal:wasm/writer`, `internal:wasm/arena`, `internal:tensor/quant-wasm`, `internal:tensor/cpu-simd` (P2, #289) |
| ggml-cpu thread pool | Worker Realms instantiating the same kernels over that memory | `internal:wasm/pool` (P3a, #294; plan-wide execution in P4) |
| ggml-metal, ggml-vulkan kernels | IR kernel templates for the quantized operations, attention, and RoPE | `internal:kernel/templates` (P2, P3; not started) |
| `llama-arch.cpp`, `llama-model.cpp` graph builders | A block library and an architecture registry over `fino:tensor` | `internal:llm/llama` (P3a, #294), then `internal:llm/blocks`, `internal:llm/registry` (P3b) |
| `llama-kv-cache` | Per-layer K/V tensors updated by a pure `sliceUpdate` with buffer donation | `internal:tensor/update` (#290); the cache in `internal:llm/llama` (P3a, #294), then `internal:llm/blocks` (P3b) |
| `llama-sampling` | A sampler chain on host logits with a seeded counter-based generator | `internal:llm/sampling` (P3a, #287) |
| `llama-vocab` | An adapter from GGUF vocab metadata to a `fino:text/tokenizer` spec | `internal:llm/vocab` (P3a, #288) |
| `llama-chat` / minja | A Jinja subset renderer, applied to the model's chat template | `fino:format/jinja` (P3a, #292) |
| `llama_decode` loop | Prefill and decode, with `AbortSignal` and a timeout; shape-stable plans [later](#shape-stable-decode-plans) | `internal:llm/generate` (P3a, #294) |

Beyond llama.cpp's scope:

| Piece | Implementation | Module |
|---|---|---|
| Source resolution | A GGUF file from a local path, a hub repository, or a verified URL | `internal:model/source` (P5, #295) |
| Transformers files | A local directory or a hub repository pinned to one commit, with each file fetched only when read | `internal:llm/files` (P1, #299) |
| Transformers metadata | `config.json`, `generation_config.json`, `tokenizer_config.json`, chat templates, and sentence-transformers pooling, read into plain values | `internal:llm/hf` (P1, #299) |
| Load errors | `ModelFileError` for broken files and `UnsupportedModelError` naming the missing piece | `internal:llm/errors` (P1, #299) |
| Safetensors weights | A random-access reader over one file or a sharded index, reading each tensor into its destination | `internal:tensor/checkpoint` (P1, #298) |
| Tokenizer | `tokenizer.json` handed to `fino:text/tokenizer` unchanged | existing |
| Embeddings | Encoder models and pooling behind the shared `Embedder` type | `fino:ai/model/local` (P5) |

## Decisions

### Sources and file selection

A model source is one of:

- a local `.gguf` file;
- a local directory holding a transformers repository; or
- a hub repository resolved through `fino:model/hub`, with an optional
  revision and, for GGUF repositories, a file name.

A source is classified by its contents, not by its name:

- A directory, or a repository with a `config.json`, is a transformers model.
- A `.gguf` file, or a repository with a `file` that names one, is a GGUF model.
- A repository with neither is refused, and the error lists the files it does
  have.

This classification lands with P5's transformers sources. Today GGUF sources
resolve through `internal:model/source` (#295), and transformers files through
`internal:llm/files` (#299); nothing yet picks between them.

Hub downloads fetch only what the model needs, in this order:

1. `config.json`.
2. The weight index (`model.safetensors.index.json`) or the single
   `model.safetensors`.
3. Only the shards that index names.
4. The tokenizer and generation files.
5. For embedding models, the sentence-transformers `modules.json` and pooling
   configuration.

PyTorch `.bin`, ONNX, Flax, TF, `original/`, and GGUF files in the same
repository are never fetched. A repository with only `.bin` weights is refused
(pickles can execute code).

Weights are downloaded whole, resumably, and verified against their sha256
before any byte is used. This is the existing `fino:model/hub` contract, and it
is kept. A range read of an unverified remote file would make a model's
behavior depend on bytes nothing has checked. "Lazy" therefore means the
selection above, plus reading each tensor from the verified local file only
when it is placed. A ranged request for a safetensors header before download is
allowed, but only to size a plan or report progress, never as weight data.

### One model spec, two front ends

Every model is described by one normalized, structured-cloneable value, the
`ModelSpec`. Two front ends produce it:

- `internal:llm/hf` from `config.json` and its companions;
- `internal:llm/gguf-spec` from GGUF metadata (`general.architecture`,
  `<arch>.*` keys, and `tokenizer.*`).

The block library consumes only the spec, so a family supported from one format
is supported from the other once its keys are mapped. The spec has these
fields:

- **Topology:**
  - `kind`: `'decoder'` or `'encoder'`
  - `layers`, `hidden`, `intermediate`, `vocab`, `maxPositions`
- **Attention:**
  - `heads`, `kvHeads`, `headDim`
  - `qkvBias`, `outBias`
  - `qkNorm`
  - `causal`
  - per-layer `window` (sliding window or global)
  - `alibi`
  - `attnSoftcap`
  - `scale` (`query_pre_attn_scalar` and similar)
- **Positions:**
  - `rope`, either `null` or:
    - `base`, per-layer if it varies
    - `dims` (partial rotary)
    - `mode` (`'normal'` or `'neox'`)
    - `scaling`: `none`, `linear`, `dynamic`, `yarn`, or `llama3`, with its
      parameters
  - learned absolute positions
  - token-type embeddings
- **Normalization:**
  - `norm`: `rms` or `layer`, with epsilon
  - placement: pre, post, or both, plus sandwich norms
  - gemma's `(1 + w)` weight offset
- **Feed-forward:**
  - `mlp`: `swiglu`, `geglu`, or `gelu`, with the exact activation (`gelu`,
    `gelu_tanh`, `silu`)
  - `moe`, either `null` or:
    - `experts`, `topK`
    - `normTopK`
    - `sharedExperts`
    - `router` (softmax before or after top-k)
- **Output:**
  - `tiedEmbeddings`
  - `embedScale` (gemma's `√hidden`)
  - `finalSoftcap`
  - for encoders: `pooling` (`cls`, `mean`, `max`, or `last`) and `normalize`
- **Generation:**
  - BOS, EOS, and pad ids (EOS may be a list)
  - default sampling parameters from `generation_config.json`
  - the chat template

### A block library assembled by a declarative registry

The library is a set of small, independently tested blocks over `fino:tensor`:

- token embedding, with or without scaling;
- positional embeddings (learned and token-type);
- `rmsNorm` and `layerNorm`;
- linear layers (dense or quantized, with optional bias, fused or split);
- RoPE in each mode and scaling;
- attention:
  - MHA, GQA, and MQA through `groups`
  - causal or bidirectional
  - sliding-window masks
  - ALiBi biases
  - logit soft-capping
  - QK-norm
- feed-forward networks (SwiGLU, GeGLU, GELU);
- MoE routing and expert evaluation;
- residual composition with pre, post, and sandwich norms;
- the output head (tied or untied, with optional final soft-cap);
- pooling.

Each block is written once in terms of engine operations, so it runs on every
backend and is checked against the reference backend.

The registry has one declarative entry per architecture. An entry says:

- which configurations it matches: `model_type`, `architectures`, or GGUF
  `general.architecture`;
- how to fill the spec from that configuration (key names, defaults, and
  derived values);
- which layer recipe to build from the blocks; and
- how weight names map to the library's canonical names (below).

A family that differs from an existing one only in configuration, such as
Mistral relative to Llama, adds an entry and no code. Code is needed only for a
genuinely new block, which then becomes available to every entry. The
[supported set](#supported-set) lists the entries of the first release, and
the [expansion roadmap](#expansion-roadmap) the order of the rest.

Two rules keep expansion cheap and safe:

- An entry declares every configuration key it consumes or ignores.
  Supporting a new key, or a new value of one, is therefore a reviewed change
  with a fixture. A model whose configuration has a key no entry declares fails
  until that change is made.
- A new block lands with its reference composite and conformance case before
  any entry uses it, so the first family that needs it and every later one get
  the same checked implementation.

### Weight names are mapped to canonical names

Blocks name their parameters canonically, for example `layers.3.attn.q`,
`layers.3.mlp.gate`, `layers.3.moe.experts.gate`, and `embed`. Each registry
entry maps both naming schemes onto them:

- Hugging Face, for example `model.layers.{i}.self_attn.q_proj.weight` and
  `model.layers.{i}.mlp.experts.{e}.gate_proj.weight`;
- GGUF, for example `blk.{i}.attn_q.weight` and the stacked
  `blk.{i}.ffn_gate_exps.weight`.

The mapping also records the transforms that differ between schemes, so the
blocks never see them:

- **RoPE layout.** llama.cpp's converter permutes Llama Q and K rows for
  `'normal'` RoPE, while transformers keeps them in `neox` half order. The spec
  records the mode per source instead of permuting weights.
- **Fused projections.** Phi-3's `qkv_proj` and `gate_up_proj` are loaded as
  one matrix and split by views or used fused.
- **MoE experts.** Per-expert Hugging Face matrices are stacked into the
  `[experts, n, k]` layout that GGUF already stores.
- **Tied embeddings.** The output head reuses the embedding when the head is
  absent and the configuration ties them.

A weight that the recipe needs but the file lacks is an error naming the
canonical and source names. A weight in the file that no entry consumes is an
error too, unless the entry declares it ignorable, for example rotary
`inv_freq` buffers. A leftover weight usually means a component the recipe does
not implement.

### Unsupported means refused, precisely

Silent misconfiguration is the main risk of a generic loader: a model that
loads and produces plausible but wrong text. So every load is checked against
the registry before any weight is read, and refusals throw an
`UnsupportedModelError` whose `missing` field names the piece:

- **Unknown architecture.** `model_type`, `architectures`, or GGUF
  `general.architecture` matches no entry. The error names the value and lists
  the supported ones.
- **Remote code.** The architecture needs `trust_remote_code`: `auto_map` is
  present and `model_type` or an `architectures` class matches no entry.
  Custom Python is never executed or imitated. As in transformers without
  `trust_remote_code`, an `auto_map` is ignored when `model_type` and
  `architectures` match a registered entry, because the repository's copy of
  the code is then never used. Phi-3's repositories still carry one from
  before transformers shipped Phi-3. A `tokenizer_config.json` `auto_map` is
  ignored on the same condition only when `tokenizer.json` describes the
  tokenizer as data.
- **Unrecognized configuration key.** Each entry consumes a known set of keys
  and declares the rest ignorable, either by name (for example
  `transformers_version`, `use_cache`, `initializer_range`) or from a shared
  list. Any other key fails with its name, because an unknown key may change
  the computation. Adding support for it is a reviewed change with a fixture.
- **Unsupported value of a known key.** For example
  `rope_scaling.type = 'longrope'`, `hidden_act = 'relu2'`, or
  `quantization_config.quant_method = 'gptq'`.
- **Modalities out of scope.** `vision_config`, `audio_config`, or a multimodal
  architecture. The error names the tower, and
  [later phases](#phases) plan them.
- **Tokenizers not yet implemented.** Unigram, as XLM-RoBERTa-based embedders
  use. The error comes from `fino:text/tokenizer`'s own refusal.
- **Dtypes and quantization types not supported**, by name.

Tests cover each refusal with a minimal fixture configuration.

`UnsupportedModelError` and `ModelFileError` live in `internal:llm/errors`
(#299). That PR makes the refusals that the files alone decide: weights only
as PyTorch pickles, an adapter without its base model, and unimplemented
pooling. It refuses an `auto_map` unless its caller says the architecture is
native, since only the registry knows. The refusals that need the registry
(architecture, configuration keys and values) land with it in P3b, which
supplies that predicate. The P3a GGUF runtime
(#294) refuses an unknown architecture, and any RoPE scaling type other than
`none` and `linear`, with a plain `TypeError` until then. It reads llama3's
per-frequency factors from the `rope_freqs.weight` tensor, as llama.cpp does.

### Quantized weights are `u8` tensors, not new dtypes

A dtype names an element type. A ggml block type does not: a Q4_K row cannot be
indexed, sliced, or broadcast element by element. Adding `q4_k` to the dtype
lattice would make every elementwise, movement, and reduction operation refuse
it, and would make "a backend declares the dtypes it supports" mean something
else for those dtypes.

So a quantized matrix is a `u8` tensor of shape `[rows, rowBytes]` holding the
blocks exactly as GGUF stores them. The operations that understand blocks take
it as an operand, with a `QuantSpec` `{ type, k }` as their attributes: `type`
is the ggml type name, such as `'Q4_K'`, and `k` is the number of values per
row, a whole number of the type's blocks. `quantWeight(backend, bytes, rows,
spec)` makes such a tensor from block bytes, and `quantRowBytes(spec)` gives
`rowBytes`. All of these are in `internal:tensor/quant` (#286).

- `quantMatmul(x: f32[..., k], w: u8[n, rowBytes], { type, k })` gives
  `f32[..., n]`, which is `x · dequantize(w)ᵀ`. That is ggml's `mul_mat`
  orientation and `Linear`'s `[out, in]` layout.
- `quantRows(w, ids: i32[...], { type, k })` gives `f32[..., k]`, for token
  embeddings.
- `dequantize(w, { type, k })` gives `f32[n, k]`, for tests and conversion.

Every backend already holds `u8`, so the pool, plan hash, capture and replay,
and device moves need no change.

A backend computes on quantized weights only if it provides `QuantKernels`
(the `quant` field of `DeviceBackend`). Those kernels list the type names
they decode in `quant.types` and implement `matmul`, `rows`, and `dequantize`.
Composing any of the three operations for a type the device does not list
throws a `TypeError` that names the device and the types it does support.
Nothing falls back silently to `dequantize` followed by `matmul`. A slow path
that hides behind a fast device's name would make throughput depend on which
types a file happens to contain, without anyone noticing. A loader that wants
that trade makes it explicitly: it dequantizes on the host and loads dense
weights. Conformance runs the quantized cases on every device, and accepts a
skip only for a type the device does not declare, so a declared type is
always checked against the reference.

Today the reference CPU device declares `F32`, `F16`, `BF16`, `Q4_0`, `Q4_1`,
`Q5_0`, `Q5_1`, `Q8_0`, `Q2_K`, `Q3_K`, `Q4_K`, `Q5_K`, `Q6_K`, `Q8_K`,
`IQ4_NL`, and `IQ4_XS`: every type the GGUF reader can decode, apart from
plain integers. The Metal and Vulkan devices declare none yet. `cpu-simd`
extends the reference device and declares the same types. It has Wasm kernels
for `F32`, `F16`, `Q4_0`, `Q8_0`, `Q4_K`, and `Q6_K`, and runs the reference
kernels on its own memory for the rest. That is the one place a declared type
is slow, and it is visible in the kernel table rather than hidden, but it does
mean a `Q5_K_M` file is not yet fast on the CPU (see
[Numerics](#numerics-follow-ggmls-scheme-for-quantized-weights)).

Adding a quantized type is additive under the
[stability rules](tensor-engine.md#stability).

The layout is ggml's array of structs, so a tensor's bytes are the file's bytes
and can be read straight into device memory. Repacking into planes per backend
(scales apart from quants, as some ggml backends do for alignment) is allowed
later behind a `layout` attribute, but only if a measurement shows that loads
from the packed layout are the bottleneck. Q4_0 blocks are 18 bytes, so GPU
kernels read bytes and assemble words.

Types, in order of priority:

1. **The supported set's types.** F32, F16, BF16, Q8_0, Q4_0, Q4_K, Q5_K, Q6_K,
   and the fallback types Q5_0 and Q5_1. Q8_K never appears in model files:
   ggml's CPU backend uses it only for activations, and `cpu-simd` uses its
   format for the same purpose (see below).
2. **Next.** Q4_1, then Q3_K and Q2_K for the smallest files, then the IQ types
   in order of how often published files use them.

"Landing" a type here means fast kernels on each device and parity
measurements. The reference device already computes every type in both
groups that the reader can decode. A type that no device declares, such as
`IQ2_XXS` or `MXFP4`, which the reader can locate but not decode, is refused
when the first operation on it is composed.

### Full-precision weights stay in their dtype

Safetensors weights in `f32`, `f16`, or `bf16` are read into tensors of that
dtype, without conversion at load. Each backend computes `matmul` on them
natively where it can. The CPU fast path widens `f16` and `bf16` rows to `f32`
inside the kernel, so a `bf16` model costs half the memory of its `f32` copy.

That dense path is not built yet. Today `cpu-simd` has Wasm kernels only for
GGUF `F32` and `F16` weights taken through `quantMatmul`. GGUF `BF16` runs on
the reference kernels, and dense `matmul` on `f16` or `bf16` tensors from
safetensors is still the reference implementation.

Quantizing full-precision weights at load time (to Q8_0 or Q4_K, reusing the
existing quantized kernels) is a [later phase](#phases). It is a pure function
from tensors to block bytes, checked against ggml's `quantize_row_*`.

### Numerics follow ggml's scheme for quantized weights

The reference backend accumulates in `f64`, which makes it the oracle, but it is
not what llama.cpp computes:

- ggml's CPU backend quantizes the activation row to the weight type's
  `vec_dot_type` and takes integer dot products against the weight blocks.
  That is Q8_0 for Q4_0, Q5_0, and Q8_0; Q8_1 for Q4_1 and Q5_1; and Q8_K for
  the K types.
- Its Metal backend dequantizes to `half` or `float` and accumulates in `float`.

Logit parity with llama.cpp therefore requires the same scheme:

- the CPU fast path quantizes activations exactly as ggml does and computes the
  same integer block sums;
- GPU kernels dequantize to `f32` and accumulate in `f32`.

On the CPU, `cpu-simd` (#289) does this for `Q4_0`, `Q8_0`, `Q4_K`, and
`Q6_K` weights, the types with Wasm kernels:

- For `Q4_0` and `Q8_0` it quantizes activations to Q8_0, as ggml's scalar
  `quantize_row_q8_0_ref` does. Each block of 32 has scale
  `d = max|x| / 127`, computed in `f32` and stored as `f16`. Each value is
  `roundf(x · (1/d))`, rounding halves away from zero.
- For `Q4_K` and `Q6_K` it quantizes activations to Q8_K, as
  `quantize_row_q8_K_ref` does. Each block of 256 has an `f32` scale from
  `-127 / max`, where `max` is the value of largest magnitude, sign included.
  Each value is ggml's `nearest_int`, which rounds halves to even, clamped to
  127. It also computes the sixteen sums of each block's sixteen-value groups.

The quantized bytes, the scales, and the group sums equal ggml's, so every
integer block sum equals the scalar `ggml_vec_dot_*`'s. Only the order of the
`f32` arithmetic that scales and adds the blocks differs. The test bounds that
difference by `(12 · blocks + 24) · 2⁻²⁴ · Σ|terms|`. A fixture recorded from
ggml's own kernels checks all of this: Homebrew's ggml 0.9.9 (the ggml of
llama.cpp build 8600) on an M5 Max, in `tests/tensor/fixtures/ggml-vec-dot.json`,
checked by `tests/tensor/cpu-simd-ggml.test.ts`. The fixture's inputs include
exact ties for both formats, a negative signed maximum, and zero blocks.

What does not match:

- ggml's arm64 NEON `quantize_row_q8_0` rounds exact ties to even, not away
  from zero, so at a tie it can differ from both the scalar reference and
  `cpu-simd`. `cpu-simd` follows the scalar reference on every machine, which
  keeps its results deterministic.
- An activation row that holds an infinity or NaN takes the reference path,
  which gives the IEEE result where ggml's quantization would give NaN.
- `Q5_0`, `Q5_1`, and `Q5_K` have no Wasm kernel yet, nor does any other
  declared type outside the four above. `cpu-simd` runs them on the reference
  kernels: an exact decode and `f64` accumulation, with no activation
  quantization. They agree with the oracle more closely than ggml does, but not
  by ggml's scheme, and they are slow. Wasm kernels for the Q5 types, with Q8_0,
  Q8_1, and Q8_K activations respectively, are outstanding P2 work. Until they
  land, `Q5_K_M` files meet neither the parity scheme nor the CPU performance
  criteria.
- For `F16` weights ggml rounds the activations to `f16` (its `vec_dot_type`
  for F16). `cpu-simd` multiplies `F16` and `F32` weights against unrounded
  `f32` activations.

The reference implementation of `quantMatmul` dequantizes exactly, to `f32`, and
accumulates in `f64`. Accelerated kernels are checked against it with the
`matmul` tolerance, widened for activation quantization. That widening is a
fixed bound derived from Q8 rounding error, stated in the test, not a tuned
constant.

Full-precision transformers weights have no activation quantization. They
follow transformers' scheme instead: `f32` accumulation, with `bf16` and `f16`
weights widened before the product.

### CPU: Wasm SIMD from TypeScript, threads as Realms

The reference backend is plain TypeScript and orders of magnitude too slow for
inference. `blas` handles `f32` GEMM only. ggml's CPU speed comes from three
things: integer SIMD dot products, a thread pool, and never leaving its own
memory. The TypeScript-first equivalent of each:

- **SIMD.** V8 here supports:
  - Wasm SIMD128;
  - relaxed SIMD, whose `i32x4.relaxed_dot_i8x16_i7x16_add_s` lowers to `SDOT`
    on arm64;
  - shared memories;
  - memory64.

  Kernels are Wasm modules emitted at runtime by a small TypeScript Wasm writer
  (`internal:wasm/writer`), as `internal:spirv` emits SPIR-V. The writer is
  generic; the dot-product kernels are templates over it.
- **Memory.** Weights for the CPU device live in one shared
  `WebAssembly.Memory` (memory64 for models over 4 GiB). Readers read each
  tensor's bytes straight into it, so a model is resident once, with no copy
  through the JS heap. The memory is `internal:wasm/arena` (#289). It is a
  32-bit memory today, capped at 4 GiB by default; memory64 is not wired yet.
- **Threads.** Worker Realms on the reactor pool share that memory, since
  `SharedArrayBuffer` crosses Realm boundaries.
  - A matrix product is split into chunks of output rows.
  - The caller and the workers claim chunks from a control block with
    `Atomics`. The caller runs whatever the workers have not claimed, so a pool
    whose workers are busy or absent still finishes.
  - Workers spin briefly and then wait.
  - Per-operation dispatch costs too much for decode, so P4 runs a whole plan
    in the workers with a barrier between operations, as `ggml_graph_compute`
    does.

  That design is reusable for any CPU plan, not specific to models.

  `internal:wasm/pool` (#294) implements the per-operation form for quantized
  products. `cpu-simd` takes a `threads` option, which defaults to 1, and
  results are bit-identical for every thread count. It differs from the design
  in one respect: the caller claims chunks synchronously alongside the workers
  instead of waiting with `Atomics.waitAsync`, so a product never yields to the
  event loop. That is acceptable while one product takes milliseconds. P4's
  plan-wide barrier replaces it.

This is an opt-in fast CPU device (`'cpu-simd'` for now) that extends the
reference device, as `blas` does. `'auto'` keeps resolving to the exact
oracle.

### GPU: generated kernels, decode first

On Apple silicon, decode is a memory-bound matrix-vector product. ggml's Metal
kernels reach it with simdgroup reductions, which the IR already has
(`subgroup` add). Decode kernels are one simdgroup per output row (or a few rows
per simdgroup), dequantizing inline.

Prefill is a matrix-matrix product, where ggml uses `simdgroup_matrix` in half
precision. MMA is
[deferred](tensor-engine.md#matrix-units-mma-only-pay-off-in-half-precision)
in the engine, so prefill first dequantizes tiles to `f16` and uses the scalar
tiled GEMM. That costs roughly ggml's measured 0.6x on GEMM. The MMA IR concept
is the planned lever if the prefill criterion below is missed.

Vulkan uses the same templates through the SPIR-V lowering. It is held to
correctness on lavapipe in CI and is not performance-gated, because no non-Apple
GPU is available to measure on.

### Shape-stable decode plans

A plan hash covers shapes, and GPU kernels are cached per IR. If the cache
length were part of the decode graph's shapes, every token would be a new plan
and might be a new kernel. So:

- K and V are preallocated per layer as `[kvHeads, capacity, headDim]` and are
  never resized while generation runs;
- the current position and the valid length are an `i32` tensor input, which is
  external to the plan and not hashed by value;
- attention runs over a bucket of the cache (a multiple of 256, rounded up)
  with a length mask, so a plan changes only at bucket boundaries.

Two decode steps in one bucket therefore have equal plan hashes, which is what
capture and replay need in order to submit a whole step at once. Per-dispatch
submission overhead was measured at a quarter to a third of the time at these
sizes, so this matters.

P3a (#294) has the first point but not the other two. Its cache is
preallocated per layer, but each step attends over the filled prefix
`[0, length)`, and `attention`'s `offset` is an attribute. So every decode
step is a new plan. The cache writes already take their offsets as a runtime
input ([below](#the-kv-cache-needs-one-new-mechanism-donation)). Making
`attention`'s position and valid length a runtime `i32` input in the same way,
and adding the buckets, are P4 work.

Sliding-window layers first use the same full-length cache with a window mask.
A ring-buffer cache for window layers, which bounds their memory to the window,
is an optimization for after the families land.

### The KV cache needs one new mechanism: donation

Tensors are immutable and no operation mutates its inputs. Appending to a cache
by building a new tensor each step copies the whole cache every token. The
engine gains `sliceUpdate(base, value, offsets, { donate })` in
`internal:tensor/update` (#290). It is a pure operation that returns `base`
with the region of `value`'s shape at `offsets` replaced by `value`.

**Offsets** are a runtime input, not an attribute. They are one start per
axis, as an `i32` tensor of shape `[rank]`; numbers are also accepted and are
uploaded as that tensor. The update writes through the engine's `indexAxis`
operation in `'put'` mode, with a row index computed on the device from the
offsets. So updates of the same shapes at different positions have the same
plan hash, and one plan serves every position. Nothing is clamped. Each start
must satisfy `0 ≤ start` and `start + extent(value) ≤ extent(base)`.
Out-of-range numbers throw a `RangeError` when the update is composed.
Out-of-range tensor values fail the realization with a `RangeError`, leaving
`base`'s values in place: the reference backend fails at once, and a device at
its next synchronization point.

**Donation**: with `{ donate: true }` the caller hands `base` over. Its handle
is disposed at once, and the update owns its value from then on. `base` may be
realized, or an unrealized intermediate of the same plan. The executor writes
`value` into `base`'s storage, and the result takes that storage over, only
when nothing else can observe it:

- the update is `base`'s only consumer in the plan, and `base` is not also a
  target;
- no other handle or view shares the storage; and
- `base` is dense: offset 0, row-major, covering its whole storage, with no
  broadcast, slice, or transpose.

Otherwise the update copies `base` first. The result is the same either way,
so the immutability contract holds. JAX does the same with
`dynamic_update_slice` and buffer donation.

The donated value is always released:

- when the realization finishes, whether it succeeds or fails, including when
  a later operation in the same plan fails after the update ran, or when
  tensor offsets are out of range;
- when the update is disposed before it is realized, which also releases the
  root of a chain of unrealized donating updates.

Anything else composed from a donated `base` can no longer be realized, like a
tensor disposed after it was realized. Inside `tidy`, keep or realize a
donating update that later code still composes from, because the scope
disposes it, and with it the donated storage, when it closes.

The cache is a thin owner of the per-layer tensors that calls this mechanism;
donation itself is generic.

### Attention, RoPE, and MoE are engine operations

Each is written once as a reference composite, and as a fused kernel where a
backend provides one:

- `attention(q, k, v, { scale, causal, kvLen, groups, window, alibi, softcap })`
  - handles grouped-query attention without materializing repeated K and V;
  - covers MHA (`groups = 1`) and MQA (`kvHeads = 1`);
  - `window` limits each query to the last `window` keys;
  - `alibi` adds per-head linear biases;
  - `softcap` applies `c · tanh(s / c)` to the scores before the softmax.

  The GPU kernel is a single-pass online-softmax kernel (flash-style). The CPU
  path computes in blocks, also with an online softmax.
- `rope(x, positions, { dims, base, mode, scaling })`
  - `mode` is `'normal'` (adjacent pairs) or `'neox'` (halves);
  - `dims` less than the head size gives partial rotary embedding;
  - `scaling` covers `none`, `linear`, `dynamic` NTK, `yarn`, and `llama3`
    frequency factors.

  The frequency table is computed once per configuration, on the host, from
  the same formulas transformers and llama.cpp use.
- `moeMatmul(x, w: [experts, n, k], ids, gates)` evaluates each token's
  top-k experts and combines them by gate weight. It never materializes the
  dense `[tokens, experts, n]` product.
  - The reference composite gathers expert matrices.
  - The fast kernels group tokens by expert in prefill and run top-k
    matrix-vector products in decode.
  - It accepts quantized expert tensors through the same `{ type, k }`
    attributes as `quantMatmul`.

The supported set uses the core of these operations:

- GQA `attention` with `causal` and `scale`;
- `rope` in both modes, with `linear` and `llama3` scaling.

P3a (#294) implements that core in `internal:tensor/attention`, with reference
kernels in `f64` and Wasm kernels on `cpu-simd`. It is narrower than the
signatures above:

- `rope(x, cos, sin, { mode })` takes per-position cosine and sine tables of
  shape `[n, dims / 2]`, which the caller computes on the host as ggml does.
  So `base`, partial rotary (a table narrower than the head), and every
  scaling schedule belong to the caller, and the operation needs no
  `scaling` attribute.
- `attention(q, k, v, { scale, offset })` is causal grouped-query attention.
  `groups` is implied by `heads / kvHeads`, and query `i` sees keys
  `0 ..= offset + i`. Bidirectional attention, `kvLen` masking, `window`,
  `alibi`, and `softcap` are not implemented, and `offset` becomes a runtime
  input with [shape-stable plans](#shape-stable-decode-plans).

The other attributes (`window`, `alibi`, `softcap`, `dynamic` and `yarn`
scaling) and `moeMatmul` land with their [roadmap](#expansion-roadmap) items,
and bidirectional attention with the bert encoder in P3d. Until then, a model
that needs one is refused at load.

`rmsNorm`, `layerNorm`, SwiGLU and GeGLU (which elementwise fusion already
handles), the residual adds, and `matmul` already exist.

### Encoders and embeddings

Encoder families reuse the same blocks with bidirectional attention. They
have no KV cache. The supported set starts with BERT and the bge-style models
built on it: learned absolute positions, token-type embeddings, post-norm
LayerNorm residuals, and GELU. RoBERTa, nomic-bert (RoPE and SwiGLU in an
encoder), and others follow on the [roadmap](#expansion-roadmap).

Pooling comes from sentence-transformers' `modules.json` and
`1_Pooling/config.json` when present (CLS, mean, max, or last token), followed by L2
normalization when the `Normalize` module is listed. Otherwise it comes from
the registry entry's documented default.

`fino:ai/model/local` exposes them as the shared `Embedder` type from
`fino:ai/memory`, so semantic memory and retrieval can use a local model with
no adapter. A batch is padded to a common length with an attention mask. It is
split into bounded chunks so a large batch cannot exhaust memory.

### Tokenizers, generation defaults, and chat templates

`fino:text/tokenizer` stays independent of both formats, as its module docs
require.

For transformers models, `tokenizer.json` goes to `Tokenizer.fromJSON`
unchanged. The rest come from `tokenizer_config.json` and
`generation_config.json`:

- special tokens;
- `add_bos_token` and `add_eos_token`;
- `added_tokens_decoder`;
- the chat template, a string or a list of named templates, of which `default`
  is used. `chat_template.jinja` or `chat_template.json` is preferred to the
  one in `tokenizer_config.json` when present, as newer repositories ship it
  separately;
- EOS ids, which may be a list;
- default sampling parameters, which apply when a request does not set its own.

For GGUF models, `internal:llm/vocab` builds a tokenizer spec from GGUF
metadata:

- `tokenizer.ggml.model = 'gpt2'` is byte-level BPE with
  `tokenizer.ggml.merges`. The pre-tokenizer is chosen by `tokenizer.ggml.pre`
  (`llama-bpe`, `qwen2`, `smollm`, and so on), using the same regexes
  llama.cpp uses.
- `tokenizer.ggml.model = 'llama'` is SentencePiece BPE with byte fallback.
  Merges are derived from `tokenizer.ggml.scores`, as Hugging Face's
  `LlamaConverter` does, with a `▁` prefix normalizer and the matching decoder.
- Special and control tokens come from `token_type`. BOS and EOS come from
  `tokenizer.ggml.*_token_id` and `add_bos_token`.

The two tokenizers differ in edge cases, so a gated test compares token ids
against `llama-tokenize` on a corpus that includes whitespace runs, unicode,
digits, and special tokens.

Chat templates are Jinja. `fino:format/jinja` implements the subset that
published templates use:

- expressions and tests;
- filters, for example `trim`, `tojson`, `length`, `default`, `join`,
  `replace`, `upper`, `lower`, `items`, and `selectattr`;
- `if`, and `for` with `loop`;
- `set` and `namespace`;
- `macro`;
- `raise_exception`.

It never executes host code, it bounds output size and loop iterations, and it
is tested against the templates of each supported family, checked in as
fixtures. When a model has no template, the plain `Role: text` rendering
remains the fallback.

### Sampling is deterministic

The sampler runs on the host over the realized logits: vocabulary-sized `f32`,
read back every token. Argmax-only greedy decoding may reduce on the device.

The chain follows llama.cpp's order:

1. repetition, presence, and frequency penalties over a window;
2. top-k;
3. top-p;
4. min-p;
5. temperature;
6. a final draw.

Randomness comes from Philox4x32-10, keyed by `seed`, with the number of
tokens the sampler has drawn as the counter. It reuses the generator in
`internal:runtime/philox` that `internal:tensor/random` is built on. The same seed, prompt, and model
therefore give the same tokens on every device that produces the same logits.
An unseeded request draws its seed from `crypto.getRandomValues`, which
`fino:sim` makes deterministic.

Stop sequences are matched on decoded text with a holdback buffer, so a stream
never emits a prefix of a stop sequence.

### Cancellation, timeouts, and lifetime

Generation checks `request.signal` between tokens and between prefill chunks.
Every wait is bounded:

- a load has a deadline, including its downloads;
- each device realization runs under the engine's bounded waits;
- `close()` waits for the work in flight up to a deadline and then forces
  release, as #252 established.

`close()` and `[Symbol.asyncDispose]` free the weights, the KV cache, and the
worker Realms. Generations on one model are serialized, as they are today,
because they share one KV cache. Multiple sequences in one cache are out of
scope.

### Rust

None is planned. Each primitive that might seem to need it already exists:

- file reads go through `pread` in `internal:io/file`, straight into a device
  or Wasm memory pointer;
- SIMD and threads are Wasm and Realms with shared memory;
- GPU access goes through `internal:metal` and `internal:vulkan`.

mmap is not needed, because the bytes are read once into their final home.
Mapping them would only matter if the engine could compute directly on mapped
pages, and neither Wasm memory nor a private device buffer can. The one place a
Rust primitive could pay off is Metal's `newBufferWithBytesNoCopy` over a
mapping, to skip the read on unified memory. That is a load-time optimization
and would need measurements first.

## Phases

Each phase is one or more PRs with its own tests. A phase builds only on
phases that have already merged. Phases P3b to P3d can land in any order after
P3a. P3 to P5 cover only the [supported set](#supported-set). Everything else
follows the [expansion roadmap](#expansion-roadmap), after the supported set
meets its criteria.

- **P0**: this document (#283).
- **P1**: model formats and sources.
  - `fino:format/gguf` (#284, merged):
    - reads the header, metadata, and tensor directory through bounded
      random-access reads, treating the file as hostile input;
    - provides `readTensor` into a caller's buffer;
    - provides reference dequantization (`internal:format/gguf/quants`) for
      every listed type and more, tested against vectors from ggml's
      `dequantize_row_*`;
    - includes a writer, so tests can build tiny models in memory.
  - The same random-access discipline for safetensors, in a new
    `internal:tensor/checkpoint` beside `internal:tensor/safetensors` (#298,
    merged): per-tensor reads into a destination, and the sharded
    `model.safetensors.index.json`, with each shard's header validated against
    the index.
  - `internal:llm/hf`, which reads the transformers metadata files into plain
    values, `internal:llm/files`, which lists a directory's or a hub
    repository's files and fetches each only when read, and
    `internal:llm/errors` (#299).
  - Choosing between a transformers repository and a GGUF file by contents
    moves to P5, where `local()` first accepts both.
- **P2**: quantized and full-precision kernels.
  - `internal:tensor/quant`: the three operations, reference implementations,
    and conformance cases (#286).
  - The Wasm writer and the `cpu-simd` kernels (#289) for `F32`, `F16`,
    `Q4_0`, `Q8_0`, `Q4_K`, and `Q6_K`, with ggml's activation quantization,
    plus a microbenchmark (`benchmarks/tensor/quant.bench.ts`). Still to do:
    kernels for `Q5_0`, `Q5_1`, and `Q5_K`, and dense `f16` and `bf16` matrix
    products. The worker pool landed with P3a instead (#294).
  - Metal and Vulkan templates (not started).
  - Benchmarks against `llama-bench` and `test-backend-ops` on matching
    shapes.
- **P3**: the runtime and the architecture library.
  - **P3a**:
    - `sliceUpdate` and donation (#290), and `attention` and `rope` (#294);
    - a llama-family runtime from GGUF (llama, mistral, qwen2) with its KV
      cache, and the worker pool (#294);
    - sampling (#287, merged), the GGUF vocab adapter (#288), and
      `fino:format/jinja` (#292);
    - generation with streaming, stop sequences, abort, and a timeout (#294).

    Tests run on a random-weight GGUF written in the test.
  - **P3b**: the `ModelSpec`, the block library, and the registry, with the
    P3a runtime refactored onto them.
    - The transformers front end, with weight-name maps for both formats.
    - The registry's refusals (architecture, configuration keys and values)
      and their fixtures, on the `UnsupportedModelError` from P1.
    - llama, mistral, and qwen2 from safetensors.
  - **P3c**: the rest of the supported decoders:
    - QK-norm, for qwen3;
    - GeGLU, `(1 + w)` norms, and the embedding scale, for gemma;
    - fused projections, for phi3;
    - the `linear` and `llama3` RoPE scaling types.

    Each variant outside the supported set is refused by name.
  - **P3d**: the bert encoder, pooling, and the `Embedder`, with batching and
    masks.
- **P4**: parity and performance.
  - Against llama.cpp on real GGUF models, gated by
    `FINO_LOCAL_PARITY_MODEL`.
  - Against transformers fixtures (see
    [acceptance criteria](#acceptance-criteria)).
  - Worker-Realm plan execution, and kernel tuning until the criteria are met
    or the gap is explained.
- **P5**: the public surface.
  - `local({ engine: 'fino' | 'llama.cpp' })` with the same `LocalModel` API,
    over #262. #295 adds it for llama, mistral, and qwen2 GGUF files on
    `cpu-simd`, with `threads` worker Realms, and refuses `gpuLayers` other
    than 0 for `'fino'`.
  - Transformers repositories and directories accepted as sources (engine
    `'fino'` only).
  - A local `Embedder` constructor.
  - The GGUF default changes only once the criteria are met. A final PR then
    removes the binding and `LocalLlamaBindings`.

## Expansion roadmap

These come after the supported set meets its criteria, roughly in this order.
The order follows how often each appears in published models, and how much
of it is configuration rather than a new block. Each item is one or more PRs
carrying its own fixtures, transformers or llama.cpp parity, and the removal
of the matching refusal.

1. **RoPE scaling and long context.** YaRN (Qwen2.5 long context, many
   fine-tunes), dynamic NTK, and Phi-3's `longrope`. These are host-side
   frequency tables, with no new kernel.
2. **Sliding-window attention.** The `window` attribute and per-layer window
   patterns. This covers Mistral with a short window and is a prerequisite of
   Gemma 2 and 3. A ring-buffer KV cache for window layers follows as a memory
   optimization.
3. **Gemma 2 and Gemma 3 text.** Attention and final logit soft-capping,
   sandwich norms, alternating local and global layers, and per-layer RoPE
   bases.
4. **Mixture of experts.** `moeMatmul` and routing, for mixtral, qwen2_moe,
   and qwen3_moe.
5. **More encoders.** roberta, nomic_bert (RoPE and SwiGLU in an encoder),
   and gte-style models. A Unigram tokenizer unlocks XLM-RoBERTa-based
   multilingual embedders.
6. **More quantization types.** Q4_1, Q3_K, Q2_K, and the IQ types.
7. **Load-time quantization** of full-precision weights to Q8_0 or Q4_K,
   opt-in per load, with memory and parity measured against the
   full-precision run.
8. **Further families.** Phi-2 and StableLM style (partial rotary, parallel
   residual), Falcon, OLMo, and others, in order of demand. ALiBi lands with
   the first family that needs it.
9. **Multimodal.**
   - Vision towers and projectors: llava-style, qwen2-vl, and gemma3 vision.
   - Audio encoders.
   - Image and audio inputs on the message types.

Until an item lands, a model that needs it is refused with the missing piece
named.

## Acceptance criteria

The reference machine is an Apple M5 Max running Homebrew's llama.cpp, in the
same process session, with best-of-N figures measured as described in
[Measuring correctly](tensor-engine.md#measuring-correctly). The GGUF models
are TinyLlama-1.1B-Chat and Qwen2.5-0.5B-Instruct in `Q8_0`, `Q4_K_M`,
`Q5_K_M`, and `Q6_K`, plus one `F16` file.

**Correctness, GGUF** (all must hold):

- Dequantization is bit-exact against ggml for every supported type.
- Tokenization gives ids identical to `llama-tokenize` on the corpus.
- Logits for a fixed prompt agree with llama.cpp's at every position, with
  `max |Δ| / (max − min)` at most 1e-3 for `F16` and `Q8_0`, and at most 1e-2
  for `Q4_K_M`.
- Teacher-forced greedy agreement: for 64 tokens on each of eight short
  prompts, at every step the token llama.cpp chose greedily scores within 0.25
  of fino's best logit at that step, on CPU and on Metal.
  - Token-identical free-running greedy output is not required.
  - Two correct implementations diverge at near-ties. The first observed
    divergence on stories15M was a 0.044 logit gap.
  - After a divergence, the continuations compare different prefixes.
- The chat template renders identically to llama.cpp's `--jinja` output for
  each family's fixtures.

**Correctness, transformers** (all must hold):

- For each target family, a tiny model's fixture reproduces transformers'
  output.
  - The fixture is a random-weight model with a few layers and small hidden
    sizes, under 1 MB, built from that family's real `config.json` shape.
  - Its directory holds the config and tokenizer files, the weights as
    safetensors, and the expected logits or pooled embeddings for fixed token
    ids.
  - Logits agree within `max |Δ| / (max − min)` of 1e-4 for `f32` weights and
    1e-2 for `bf16`, with the same top-1 token at every position.
  - Embeddings have cosine similarity of at least 0.9999.
- Fixtures are generated offline with pinned transformers and
  sentence-transformers versions by a documented script, and checked in.
  - The test suite never runs Python and never needs the network.
- A gated test (`FINO_HF_PARITY=1`) repeats the comparison on the hub's
  `hf-internal-testing/tiny-random-*` repositories and on one real small model
  per family, pinned in a lockfile.
- Every refusal path in [Unsupported means refused](#unsupported-means-refused-precisely)
  has a fixture that triggers it, and the error names the piece.

**Performance**: the ratio of fino to llama.cpp tokens per second, for GGUF
models on the same machine with the same thread count:

| | decode (tg128) | prefill (pp512) |
|---|---|---|
| Metal | ≥ 0.8x | ≥ 0.5x |
| CPU | ≥ 0.5x | ≥ 0.3x |

Peak resident memory must be at most 1.25x llama.cpp's for the same model and
context size.

Decode carries the larger weight, since it dominates agent workloads. The
prefill bar is set below the 0.6x GEMM gap that has already been measured, and
MMA is how to raise it. If a criterion is missed after P4, the default does not
change; the gap and its cause are recorded below instead.

Transformers models have no llama.cpp baseline. Their throughput is recorded
against the GGUF conversion of the same model at `F16` or `BF16`, and must not
be slower than it by more than the dtype difference explains.

## Results

All figures are from the reference machine (M5 Max), measured while other test
suites were running, so they are lower bounds. Best-of-N runs on an idle
machine are part of P4.

The real-model parity and throughput tables below were measured on the P3a
branch (#294) before it was rebuilt on #289, when `cpu-simd` still quantized
activations with one `f32` scale per 32 values for every weight type. They
are re-measured in P4. The rebuilt #294 (head `29c0f463`) includes #289's
ggml-exact activation quantization and checks tiny-model logits in CI
(`tests/llm/reference-parity.test.ts`, six families, `F32` and `Q8_0`):

| | vs llama.cpp | vs transformers |
|---|---|---|
| `F32` | 3.6e-4 to 5.8e-4 | 1e-4 to 5.7e-4 |
| `Q8_0` on `cpu-simd` | 7.9e-3 to 1.3e-2 | 1.6e-2 to 4.4e-2 |

Errors are relative to the logit range. At position 0, where attention has
nothing to accumulate, `Q8_0` matches llama.cpp to about 1e-7 (5e-4 for gemma,
whose GELU llama.cpp reads from an `f16` table). Later positions differ
because llama.cpp's flash attention accumulates the weighted values in `f16`
and fino accumulates in `f32`.

**Parity (P3a, `cpu-simd`).** This is the teacher-forced form above,
measured on real GGUF models against llama.cpp's greedy tokens
(`tests/llm/parity.test.ts`, gated by `FINO_LOCAL_PARITY_MODEL`). The figure
is the worst gap between llama.cpp's choice and the best fino logit.

| Model | Worst gap |
|---|---|
| stories15M Q4_0 | 0.064 |
| SmolLM2-135M-Instruct Q2_K | 0 |
| Qwen2.5-0.5B-Instruct Q8_0 | 0.082 |
| Qwen2.5-0.5B-Instruct Q4_K_M | 0.046 |

`Q2_K` is outside the supported set and has no Wasm kernel. `cpu-simd` runs it
on the reference kernels, with an exact decode and `f64` accumulation, so its
row checks the runtime and the reference path rather than the fast kernels.
That explains the zero gap.

The Qwen2.5-0.5B `Q4_K_M` file is mostly not K-quants. Its hidden size, 896,
is not a multiple of 256, so llama.cpp stored 133 of its matrices as `Q5_0`,
13 as `Q8_0`, and only 12 each as `Q4_K` and `Q6_K`. The `Q5_0` matrices ran on
the reference kernels, so that row mixes the fast and reference paths. A
model whose rows are multiples of 256 is needed to measure the K-quant kernels
on their own.

Through `local({ engine })` (#295), Qwen2.5-0.5B-Instruct Q8_0 on 4 threads gave
identical greedy text for 48 tokens on both engines, in 614 ms against
llama.cpp's 183 ms.

**Throughput, single thread, tokens per second:**

| Model | | llama.cpp | fino | ratio |
|---|---|---|---|---|
| stories15M Q4_0 | pp64 | 7503 | 2120 | 0.28x |
| stories15M Q4_0 | decode | 3096 | 623 | 0.20x |
| Qwen2.5-0.5B Q8_0 | pp64 | 347 | 79 | 0.23x |
| Qwen2.5-0.5B Q8_0 | decode | 131 | 49 | 0.37x |

llama.cpp ran on the CPU (`-ngl 0`).

On 4 threads, through #294's `internal:wasm/pool` (`cpu-simd` with
`threads: 4`), Qwen2.5-0.5B Q8_0 prefills pp64 at 120 tokens per second and
decodes at 71. llama.cpp was not measured at 4 threads, so there is no ratio
for that row yet.

In a Qwen decode profile, the Q8_0 Wasm kernel takes about 60% of the time and
graph overhead most of the rest. Two kinds of change follow from that:

- **Graph overhead:** worker-Realm plan execution, and fewer operations per
  layer.
- **The kernel:** an exact relaxed-dot formulation, and scale repacking if
  measured to help.

**Regression from runtime offsets, fixed in #302.** Rebuilding #294 on #290's
runtime-offset `sliceUpdate` (head `29c0f463`) slowed single-thread decode,
because each cache write built its row index on the device from about eight
operations and three uploads. A profile of 300 stories15M decode steps put 83 ms
in building that index against 64 ms in the write itself. #302 adds an optional
`copyAt` backend method that writes a window at an `i32` offset tensor in one
operation. Interleaved runs, tokens per second, best / median of 5:

| Build | stories15M Q4_0 | Qwen2.5-0.5B Q8_0 |
|---|---|---|
| #294 `29c0f463` | 515 / 510 | 45.4 / 45.3 |
| #294 with #302 | 682 / 674 | 49.4 / 49.4 |
| #294 before the rebuild (`aa06fc18`) | 706 / 696 | 52.2 / 51.0 |

The remaining few percent come from #289's ggml-exact activation quantization.

Memory has not been measured yet.
