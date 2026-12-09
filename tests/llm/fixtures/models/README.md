# Tiny-model logit fixtures

These files were generated once, offline, outside this repository. No Python is
checked in and none runs in CI. `tests/llm/reference-parity.test.ts` uses them
to compare the llama runtime's logits with Hugging Face transformers and
llama.cpp without network access; `tests/llm/hf-parity.test.ts` uses the
transformers logits for the safetensors models in `../hf-models`.

## Generator

| Tool | Version |
|---|---|
| Python | 3.12 (uv virtual environment) |
| transformers | 5.27.0 |
| torch | 2.15.0 (CPU) |
| tokenizers | 0.23.3 |
| sentencepiece | 0.2.3 |
| huggingface_hub | 2.6.0 |
| llama.cpp | 8600 (0b6ff4799), Homebrew, with ggml 0.9.9 |
| `convert_hf_to_gguf.py` | from that llama.cpp build |

## Models

Random-weight models built with `AutoModelForCausalLM.from_config`:

- hidden size 32, intermediate size 64, two layers;
- four attention heads and two KV heads;
- vocabulary of 128.

Weights were drawn from a seeded normal distribution: σ 0.2, and norms 1 ± 0.1
(Gemma's 0 ± 0.1, because Gemma scales by 1 + w).

| Model | Class | Notes |
|---|---|---|
| llama | LlamaForCausalLM | untied, θ 10000 |
| llama-tied | LlamaForCausalLM | tied embeddings, θ 500000 |
| mistral | MistralForCausalLM | `sliding_window: null`, θ 1e6 |
| qwen2 | Qwen2ForCausalLM | QKV biases, tied, θ 1e6 |
| qwen3 | Qwen3ForCausalLM | QK-norm, head_dim 8, tied |
| gemma | GemmaForCausalLM | `gelu_pytorch_tanh`, head_dim 8 |

## Files

- **`<model>-f32.gguf`, `<model>-q8_0.gguf`**: `convert_hf_to_gguf.py
  --outtype f32|q8_0` of each model. They share one 128-piece SentencePiece
  tokenizer trained on synthetic text.
- **`transformers-reference.json`**: for each model above, and for the
  `llama-bf16` and `phi3` safetensors models in `../hf-models`, the f32 logits
  transformers computes for `ids` (12 tokens) at every position. This is the
  generator's file without its BERT entry; the values are unchanged.
- **`llamacpp-reference.json`**: llama.cpp's logits for the same ids on each
  GGUF. These were computed with the ggml CPU backend
  (`libggml-cpu-apple_m4.so`), one thread, one batch, logits requested at every
  position.

Agreement between the two references, as `max |Δ| / (max − min)` over all
positions:

| GGUF | relative error vs transformers | same top-1 |
|---|---|---|
| F32 (all families) | ≤ 9.3e-4 (llama.cpp keeps its KV cache in f16) | 12/12 |
| Q8_0 | ≤ 5.7e-2 | 10–12/12 |
