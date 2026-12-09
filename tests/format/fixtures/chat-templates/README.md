# Chat template fixtures

Each file is the `chat_template` field of a model's `tokenizer_config.json`,
copied verbatim to test `fino:format/jinja` against templates models really
ship. All come from permissively licensed repositories:

| File | Source repository | License |
|---|---|---|
| `qwen2.5.jinja` | `Qwen/Qwen2.5-0.5B-Instruct` | Apache-2.0 |
| `qwen3.jinja` | `Qwen/Qwen3-0.6B` | Apache-2.0 |
| `smollm2.jinja` | `HuggingFaceTB/SmolLM2-135M-Instruct` | Apache-2.0 |
| `tinyllama.jinja` | `TinyLlama/TinyLlama-1.1B-Chat-v1.0` | Apache-2.0 |
| `phi3.jinja` | `microsoft/Phi-3-mini-4k-instruct` | MIT |
| `mistral-v0.3.jinja` | `unsloth/mistral-7b-instruct-v0.3` (mirror of `mistralai/Mistral-7B-Instruct-v0.3`) | Apache-2.0 |
