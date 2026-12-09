# Tiny transformers models

These files were generated once, offline, outside this repository. No Python is
checked in and none runs in CI. `tests/llm/hf-parity.test.ts` and
`tests/llm/model-spec.test.ts` load them through the safetensors front end and
compare the logits with Hugging Face transformers without network access.

## Generator

| Tool | Version |
|---|---|
| Python | 3.12 (uv virtual environment) |
| transformers | 5.27.0 |
| torch | 2.15.0 (CPU) |

## Models

Random-weight models built with `AutoModelForCausalLM.from_config` and saved
with `save_pretrained` (`config.json`, `generation_config.json`,
`model.safetensors`):

- hidden size 32, intermediate size 64, two layers;
- four attention heads and two KV heads (Phi-3 uses four);
- vocabulary of 128.

Weights were drawn from a seeded normal distribution: σ 0.2, and norms 1 ± 0.1
(Gemma's 0 ± 0.1, because Gemma scales by 1 + w).

| Directory | Class | Notes |
|---|---|---|
| llama | LlamaForCausalLM | untied, θ 10000 |
| llama-tied | LlamaForCausalLM | tied embeddings, θ 500000 |
| llama-bf16 | LlamaForCausalLM | `llama` stored as bf16; reference computed after widening to f32 |
| mistral | MistralForCausalLM | `sliding_window: null`, θ 1e6 |
| qwen2 | Qwen2ForCausalLM | QKV biases, tied, θ 1e6 |
| qwen3 | Qwen3ForCausalLM | QK-norm, head_dim 8, tied |
| gemma | GemmaForCausalLM | `gelu_pytorch_tanh`, head_dim 8 |
| phi3 | Phi3ForCausalLM | fused QKV and gate/up |

## Expected logits

The reference logits live beside the GGUF conversions of the same models, in
`../models/transformers-reference.json`: for every model above, the f32
logits transformers computes for `ids` (12 tokens) at every position. The
`gguf/` conversions in `../models` (all but Phi-3, whose llama.cpp vocab
loader needs Phi-3's own special tokens) are `convert_hf_to_gguf.py` outputs
of these exact directories, so the two front ends can be checked to describe
each model identically.
