# Local inference on the tensor engine

Status: proposed. This document replaces llama.cpp in `fino:ai/model/local`
with Fino's own tensor engine ([tensor-engine.md](tensor-engine.md)). It says
what replaces each piece of llama.cpp, the decisions behind each, the order in
which they land, and the measurements that decide when the llama.cpp binding
can be removed. Measured results are recorded in [Results](#results) as phases
land.

## Decision

Run GGUF models in TypeScript on the tensor engine. Quantized weights are
ordinary `u8` tensors holding ggml's block bytes, and quantized operations are
ordinary registered graph operations, so they are planned, fused, pooled,
hashed, and replayed like every other operation and are checked against the
reference backend. No new Rust is planned. The CPU fast path is WebAssembly
SIMD generated from TypeScript. Metal and Vulkan kernels are generated through
`internal:kernel/ir`.

The llama.cpp binding stays the default until the
[acceptance criteria](#acceptance-criteria) are met on the reference machine.
After that, a final PR switches the default and removes the binding.

## What replaces what

| llama.cpp piece | Replacement | Module |
|---|---|---|
| `gguf.c` reader, mmap | Random-access GGUF reader: header and directory parsed through `fino:bytes/cursor`, tensor bytes read with `pread` straight into their destination | `fino:format/gguf` (P1) |
| `ggml-quants.c` dequant | Reference dequantization per ggml type, in TypeScript, used as the oracle | `fino:format/gguf` (P1) |
| ggml quantized tensors | `u8` tensor of block bytes, shape `[rows, rowBytes]`, plus `{ type, cols }` | `internal:tensor/quant` (P2) |
| `ggml_mul_mat` on quantized weights, `ggml_get_rows` | `quantMatmul`, `quantRows`, `dequantize` engine operations | `internal:tensor/quant` (P2) |
| ggml-cpu SIMD kernels, thread pool | Wasm SIMD128 kernels emitted from TypeScript, run across worker Realms sharing one `WebAssembly.Memory` | `internal:wasm/*`, `internal:tensor/cpu` (P2, P4) |
| ggml-metal, ggml-vulkan kernels | IR kernel templates for the quantized operations, attention, and RoPE | `internal:kernel/templates` (P2, P3) |
| `llama-model.cpp` graph builders | One llama-family block builder over `fino:tensor` | `internal:llm/llama` (P3) |
| `llama-kv-cache` | Per-layer K/V tensors updated by a pure `sliceUpdate` with buffer donation | `internal:llm/kv` (P3) |
| `llama-sampling` | A sampler chain on host logits with a seeded counter-based generator | `internal:llm/sampling` (P3) |
| `llama-vocab` | An adapter from GGUF vocab metadata to a `fino:text/tokenizer` spec | `internal:llm/vocab` (P3) |
| `llama-chat` / minja | A Jinja subset renderer, applied to `tokenizer.chat_template` | `fino:format/jinja` (P3) |
| `llama_decode` loop | Prefill and decode on a shape-stable plan, with `AbortSignal` and deadlines | `internal:llm/runtime` (P3) |

Model sources stay as they are: a local path (`string` or `{ path }`) or a hub
source resolved through `fino:model/hub` once #262 lands. The engine receives a
local path either way.

## Decisions

### Quantized weights are `u8` tensors, not new dtypes

A dtype names an element type. A ggml block type does not: a Q4_K row cannot be
indexed, sliced, or broadcast element by element. Adding `q4_k` to the dtype
lattice would make every elementwise, movement, and reduction operation refuse
it, and would make "a backend declares the dtypes it supports" mean something
else for those dtypes.

So a quantized matrix is a `u8` tensor of shape `[rows, rowBytes]` holding the
blocks exactly as GGUF stores them, and the operations that understand blocks
take it as an operand with `{ type, cols }` attributes:

- `quantMatmul(x: f32[..., k], w: u8[n, rowBytes], { type, k })` gives
  `f32[..., n]`, which is `x · dequantize(w)ᵀ`. That is ggml's `mul_mat`
  orientation and `Linear`'s `[out, in]` layout.
- `quantRows(w, ids: i32[...], { type, k })` gives `f32[..., k]`, for token
  embeddings.
- `dequantize(w, { type, k })` gives `f32[n, k]`, for tests, conversion, and
  backends without a quantized kernel.

Every backend already holds `u8`, so the pool, plan hash, capture and replay,
and device moves need no change. A backend opts into each operation through
`supportsOp`; one without a kernel for a type falls back to `dequantize`
followed by `matmul`, which is correct but slow. Adding a quantized type is
additive under the [stability rules](tensor-engine.md#stability).

The layout is ggml's array of structs, so a tensor's bytes are the file's bytes
and can be read straight into device memory. Repacking into planes per backend
(scales apart from quants, as some ggml backends do for alignment) is allowed
later behind a `layout` attribute, but only if a measurement shows that loads
from the packed layout are the bottleneck. Q4_0 blocks are 18 bytes, so GPU
kernels read bytes and assemble words.

Types, in order of priority: F32, F16, BF16, Q8_0, Q4_0, Q4_K, Q6_K (these
cover the common `Q4_K_M` and `Q8_0` files), then Q4_1, Q5_0, Q5_1, Q5_K, and
Q8_K. Q8_K never appears in model files. ggml's CPU backend uses it only for
activations, and it is needed here for the same purpose (see below). Q2_K,
Q3_K, and the IQ types are read by the reader but refused at load with a
specific error until there is demand.

### Numerics follow ggml's scheme, not the reference's

The reference backend accumulates in `f64`, which makes it the oracle, but it is
not what llama.cpp computes. ggml's CPU backend quantizes the activation row to
Q8_0 (or Q8_K for the K types) and takes integer dot products against the
weight blocks. Its Metal backend dequantizes to `half` or `float` and
accumulates in `float`. Logit parity with llama.cpp therefore requires the same
scheme:

- the CPU fast path quantizes activations exactly as `quantize_row_q8_0` and
  `quantize_row_q8_K` do, and computes the same integer block sums;
- GPU kernels dequantize to `f32` and accumulate in `f32`.

The reference implementation of `quantMatmul` dequantizes exactly, to `f32`, and
accumulates in `f64`. Accelerated kernels are checked against it with the
`matmul` tolerance, widened for activation quantization. That widening is a
fixed bound derived from Q8 rounding error, stated in the test, not a tuned
constant.

### CPU: Wasm SIMD from TypeScript, threads as Realms

The reference backend is plain TypeScript and orders of magnitude too slow for
inference. `blas` handles `f32` GEMM only. ggml's CPU speed comes from three
things: integer SIMD dot products, a thread pool, and never leaving its own
memory. The TypeScript-first equivalent of each:

- **SIMD.** V8 here supports Wasm SIMD128, relaxed SIMD (whose
  `i32x4.relaxed_dot_i8x16_i7x16_add_s` lowers to `SDOT` on arm64), shared
  memories, and memory64. Kernels are Wasm modules emitted at runtime by a small
  TypeScript Wasm writer (`internal:wasm/writer`), as `internal:spirv` emits
  SPIR-V. The writer is generic; the quantized dot-product kernels are templates
  over it.
- **Memory.** Weights for the CPU device live in one shared
  `WebAssembly.Memory` (memory64 for models over 4 GiB). The GGUF reader reads
  each tensor's bytes straight into it, at the address `ffi.addr` reports, so a
  model is resident once, with no copy through the JS heap.
- **Threads.** Worker Realms on the reactor pool share that memory, since
  `SharedArrayBuffer` crosses Realm boundaries. A matrix product is split by
  output rows. Synchronization uses `Atomics` on a control block in the same
  memory. Workers spin briefly and then wait; the coordinating thread never
  blocks the event loop, and uses `Atomics.waitAsync`. Per-operation dispatch
  costs too much for decode, so P4 runs a whole plan in the workers with a
  barrier between operations, as `ggml_graph_compute` does. That design is
  reusable for any CPU plan, not specific to models.

This is an opt-in fast CPU device (`'cpu-simd'` for now) that extends the
reference device, as `blas` does. `'auto'` keeps resolving to the exact
oracle.

### GPU: generated kernels, decode first

On Apple silicon, decode is a memory-bound matrix-vector product, and ggml's
Metal kernels reach it with simdgroup reductions, which the IR already has
(`subgroup` add). Decode kernels are one simdgroup per output row (or a few rows
per simdgroup), dequantizing inline. Prefill is a matrix-matrix product, where
ggml uses `simdgroup_matrix` in half precision. MMA is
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

- K and V are preallocated per layer as `[kvHeads, capacity, headDim]` in `f16`
  (llama.cpp's default) and are never resized while generation runs;
- the current position and the valid length are an `i32` tensor input, which is
  external to the plan and not hashed by value;
- attention runs over a bucket of the cache (a multiple of 256, rounded up)
  with a length mask, so a plan changes only at bucket boundaries.

Two decode steps in one bucket therefore have equal plan hashes, which is what
capture and replay need in order to submit a whole step at once. Per-dispatch
submission overhead was measured at a quarter to a third of the time at these
sizes, so this matters.

### The KV cache needs one new mechanism: donation

Tensors are immutable and no operation mutates its inputs. Appending to a cache
by building a new tensor each step copies the whole cache every token. The
engine gains:

- `sliceUpdate(base, value, axis, offset: i32 tensor)`, a pure operation that
  returns `base` with a slice replaced; and
- **donation**: when `base` is realized, its storage has exactly one reference,
  and the caller has released its handle (`base.donate()` composes the update
  and disposes `base`), the executor writes into `base`'s storage instead of
  copying it.

Nothing can observe the difference, so the immutability contract holds. JAX
does the same with `dynamic_update_slice` and buffer donation. The cache is a
thin owner of the per-layer tensors that calls this mechanism; donation itself
is generic.

### Attention and RoPE are engine operations

Both are written once as reference composites, and as fused kernels where a
backend provides them:

- `attention(q, k, v, { scale, causal, kvLen, groups })` handles grouped-query
  attention without materializing repeated K and V. The GPU kernel is a
  single-pass online-softmax kernel (flash-style). The CPU path computes in
  blocks, also with an online softmax.
- `rope(x, positions, { dims, base, mode, scaling })`. `mode` is `'normal'`
  (adjacent pairs; GGUF's llama weights are permuted for it) or `'neox'`
  (halves; Qwen2). `scaling` covers `none`, `linear`, `yarn`, and `llama3`
  frequency factors.

`rmsNorm`, SwiGLU (`silu(a) * b`, which elementwise fusion already handles),
the residual adds, and `matmul` already exist.

### Architectures

The first target is the llama family through one block builder parameterized by
GGUF metadata: `llama` (Llama 2 and 3, TinyLlama, SmolLM), `mistral` (GGUF
reports it as `llama`), and `qwen2` (QKV biases, neox RoPE). Each block is
RMSNorm, attention with RoPE and GQA, a residual add, RMSNorm, a SwiGLU feed
forward network, and a residual add, followed by a final norm and an output
projection that is tied to `token_embd` when `output.weight` is absent. `phi3`,
`gemma`, and `qwen3` follow when needed, as small deltas to the same builder.
MoE and sliding-window attention are out of scope for this document.

### Tokenizer and chat templates reuse shared modules

`fino:text/tokenizer` stays independent of GGUF, as its module docs require.
`internal:llm/vocab` builds a tokenizer spec from GGUF metadata:

- `tokenizer.ggml.model = 'gpt2'` is byte-level BPE with
  `tokenizer.ggml.merges`, and a pre-tokenizer chosen by `tokenizer.ggml.pre`
  (`llama-bpe`, `qwen2`, `smollm`, and so on), using the same regexes
  llama.cpp uses.
- `tokenizer.ggml.model = 'llama'` is SentencePiece BPE with byte fallback.
  Merges are derived from `tokenizer.ggml.scores`, as Hugging Face's
  `LlamaConverter` does, with a `▁` prefix normalizer and the matching decoder.
- Special and control tokens come from `token_type`, and BOS and EOS from
  `tokenizer.ggml.*_token_id` and `add_bos_token`.

The two tokenizers differ in edge cases, so a gated test compares token ids
against `llama-tokenize` on a corpus that includes whitespace runs, unicode,
digits, and special tokens.

Chat templates are Jinja. `fino:format/jinja` implements the subset that
published templates use: expressions, tests, filters (`trim`, `tojson`,
`length`, `default`, `join`, `replace`, `upper`, `lower`, `items`, `selectattr`,
…), `if`, `for` with `loop`, `set` and `namespace`, `macro`, and
`raise_exception`. It never executes host code, it bounds output size and loop
iterations, and it is tested against the templates of each supported family,
checked in as fixtures. When a model has no template, the current plain
`Role: text` rendering remains the fallback.

### Sampling is deterministic

The sampler runs on the host over the realized logits (vocabulary-sized `f32`,
read back every token; argmax-only greedy decoding may reduce on the device).
The chain follows llama.cpp's order: repetition, presence, and frequency
penalties over a window; then top-k; top-p; min-p; temperature; and finally a
draw. Randomness comes from philox, keyed by `seed` with the token index as the
counter, reusing `internal:tensor/random`. The same seed, prompt, and model
therefore give the same tokens on every device that produces the same logits.
An unseeded request draws its seed from `crypto.getRandomValues`, which
`fino:sim` makes deterministic. Stop sequences are matched on decoded text with
a holdback buffer, so a stream never emits a prefix of a stop sequence.

### Cancellation, timeouts, and lifetime

Generation checks `request.signal` between tokens and between prefill chunks.
Every wait is bounded: a load has a deadline, each device realization runs
under the engine's bounded waits, and `close()` waits for the work in flight up
to a deadline and then forces release, as #252 established. `close()` and
`[Symbol.asyncDispose]` free the weights, the KV cache, and the worker Realms.
Generations on one model are serialized, as they are today, because they share
one KV cache. Multiple sequences in one cache are out of scope.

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
phases that have already merged.

- **P0**: this document.
- **P1**: `fino:format/gguf`, which reads the header, metadata, and tensor
  directory through bounded random-access reads, treating the file as hostile
  input, as `fino:tensor/io` does safetensors. It also provides `readTensor`
  into a caller's buffer, and reference dequantization for every listed type,
  tested against vectors from ggml's `dequantize_row_*`. A writer is included
  so tests can build tiny models in memory.
- **P2**: `internal:tensor/quant` (the three operations, reference
  implementations, and conformance cases); the Wasm writer and the
  `cpu-simd` single-thread kernels; Metal and Vulkan templates; and
  benchmarks against `llama-bench`/`test-backend-ops` on matching shapes.
- **P3**: `sliceUpdate` and donation, `attention`, `rope`, the llama-family
  runtime, the KV cache, sampling, the GGUF vocab adapter, `fino:format/jinja`,
  and generation with streaming, stop sequences, abort, and deadlines. Tests
  run on a random-weight GGUF written in the test.
- **P4**: parity and performance against llama.cpp on a real model (gated by
  `FINO_LOCAL_PARITY_MODEL`), worker-Realm plan execution, and kernel tuning
  until the criteria are met or the gap is explained.
- **P5**: `local({ engine: 'fino' | 'llama.cpp' })` with the same `LocalModel`
  API, rebased over #262. The default changes only once the criteria are met.
  A final PR then removes the binding and `LocalLlamaBindings`.

## Acceptance criteria

The reference machine is an Apple M5 Max running Homebrew's llama.cpp, in the
same process session, with best-of-N figures measured as described in
[Measuring correctly](tensor-engine.md#measuring-correctly). Models are
TinyLlama-1.1B-Chat and Qwen2.5-0.5B-Instruct in `Q8_0` and `Q4_K_M`, plus one
`F16` file.

**Correctness** (all must hold):

- Dequantization is bit-exact against ggml for every supported type.
- Tokenization gives ids identical to `llama-tokenize` on the corpus.
- Logits for a fixed prompt agree with llama.cpp's at every position, with the
  same top-1 token, and with `max |Δ| / (max − min)` at most 1e-3 for `F16`
  and `Q8_0`, and at most 1e-2 for `Q4_K_M`.
- Greedy generation is token-for-token identical to llama.cpp for 64 tokens
  on each of eight short prompts, on CPU and on Metal.
- The chat template renders identically to llama.cpp's `--jinja` output for
  each family's fixtures.

**Performance** (ratio of fino to llama.cpp tokens per second, same machine,
same thread count):

| | decode (tg128) | prefill (pp512) |
|---|---|---|
| Metal | ≥ 0.8x | ≥ 0.5x |
| CPU | ≥ 0.5x | ≥ 0.3x |

Peak resident memory must be at most 1.25x llama.cpp's for the same model and
context size.

Decode carries the larger weight, since it dominates agent workloads. The
prefill bar is set below the 0.6x GEMM gap that has already been measured; MMA
is how to raise it. If a criterion is missed after P4, the default does not
change. The gap and its cause are recorded below instead.

## Results

Nothing has been measured yet. Each phase records its numbers here.
