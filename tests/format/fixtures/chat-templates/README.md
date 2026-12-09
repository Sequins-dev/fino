# Chat template fixtures

Each file is the `chat_template` field of a model's `tokenizer_config.json`,
copied verbatim to test `fino:format/jinja` against templates models really
ship:

| File | Source repository | Revision | Licence |
|---|---|---|---|
| `qwen2.5.jinja` | `Qwen/Qwen2.5-0.5B-Instruct` | 7ae557604adf67be50417f59c2c2f167def9a775 | Apache-2.0 |
| `qwen3.jinja` | `Qwen/Qwen3-0.6B` | c1899de289a04d12100db370d81485cdf75e47ca | Apache-2.0 |
| `smollm2.jinja` | `HuggingFaceTB/SmolLM2-135M-Instruct` | 12fd25f77366fa6b3b4b768ec3050bf629380bac | Apache-2.0 |
| `tinyllama.jinja` | `TinyLlama/TinyLlama-1.1B-Chat-v1.0` | fe8a4ea1ffedaf415f4da2f062534de366a451e6 | Apache-2.0 |
| `phi3.jinja` | `microsoft/Phi-3-mini-4k-instruct` | f39ac1d28e925b323eae81227eaba4464caced4e | MIT |
| `mistral-v0.3.jinja` | `unsloth/mistral-7b-instruct-v0.3` (mirror of `mistralai/Mistral-7B-Instruct-v0.3`) | 60b99dcbc7f853b7cd18472a607e8d045b96f03e | Apache-2.0 |

## Hugging Face renderings (`hf-rendered.json`)

This file was generated once, offline, outside this repository. No Python is
checked in and none runs in CI. It lets the tests compare `fino:format/jinja`
byte for byte with Hugging Face transformers, without network access.

| Tool | Version |
|---|---|
| Python | 3.12 (uv virtual environment) |
| transformers | 5.27.0 |
| torch | 2.15.0 (CPU) |

Each family's template was rendered with
`tokenizer.apply_chat_template(messages, tokenize=False, add_generation_prompt=…, date_string='26 Jul 2024')`
for four conversations (`user`, `system_user`, `multi_turn`, `unicode`), each
with and without a generation prompt. Each case records:

- the full template context: messages, `add_generation_prompt`, `date_string`,
  and the tokenizer's `bos_token`, `eos_token`, `unk_token`, and `pad_token`;
- the expected output, or the error the template raised.

The template text itself is included, so the tests need no download.

| Family | Repository | Revision |
|---|---|---|
| llama3 | unsloth/llama-3-8b-Instruct | f3710969eb766fb49d4d1ed3aeabcb03390772bd |
| llama3.1 | unsloth/Meta-Llama-3.1-8B-Instruct | a2856192dd7c25b842431f39c179a6c2c2f627d1 |
| llama3.2 | unsloth/Llama-3.2-1B-Instruct | 5a8abab4a5d6f164389b1079fb721cfab8d7126c |
| gemma2 | unsloth/gemma-2-2b-it | 457f2e15bf550c227ce6ad86e2ec108d3e42c106 |
| gemma3 | unsloth/gemma-3-1b-it | 5b11413a10db4e486ef16a20101fd028f8f2499c |
| qwen2 | Qwen/Qwen2.5-0.5B-Instruct | 7ae557604adf67be50417f59c2c2f167def9a775 |
| mistral | unsloth/mistral-7b-instruct-v0.3 | 60b99dcbc7f853b7cd18472a607e8d045b96f03e |
| phi3 | microsoft/Phi-3-mini-4k-instruct | f39ac1d28e925b323eae81227eaba4464caced4e |
| smollm2 (ChatML) | HuggingFaceTB/SmolLM2-135M-Instruct | 12fd25f77366fa6b3b4b768ec3050bf629380bac |

The `unsloth/*` repositories are ungated mirrors of the corresponding Meta,
Google, and Mistral releases, with identical tokenizer files.

## Licences

These fixtures come from third-party models and stay under those models'
licences, not Fino's. Most are Apache-2.0 or MIT, but the Llama templates
come from repositories under Meta's Llama 3, 3.1, and 3.2 Community
Licenses, and the Gemma templates from repositories under Google's Gemma
Terms of Use. `NOTICE` lists, per file and family, the source repository and
revision, the licence, and the attribution each licence requires; the licence
texts are in `licenses/`.
