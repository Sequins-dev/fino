# Hugging Face hub configurations

Each `<owner>/<repo>.json` is that repository's `config.json`, downloaded
unchanged from `https://huggingface.co/<owner>/<repo>/resolve/<revision>/config.json`
on 2026-12-10. The tests read them to check that real hub configurations are
accepted or refused exactly as intended. Only configurations are kept: no
weights, tokenizers, or model cards.

The licence is the one the repository declares. The gated `google/gemma-*`
and `meta-llama/*` repositories refuse anonymous downloads, so their
`unsloth/*` mirrors stand in; those carry the upstream configuration plus
Unsloth's `unsloth_fixed` or `unsloth_version` markers, and the upstream
models remain under the Gemma Terms of Use and the Llama 3.1 and 3.2
community licences.

| File | Revision | Licence | Expected |
|---|---|---|---|
| [TinyLlama/TinyLlama-1.1B-Chat-v1.0](https://huggingface.co/TinyLlama/TinyLlama-1.1B-Chat-v1.0) | fe8a4ea1ffedaf415f4da2f062534de366a451e6 | Apache-2.0 | loads |
| [HuggingFaceTB/SmolLM2-135M-Instruct](https://huggingface.co/HuggingFaceTB/SmolLM2-135M-Instruct) | 12fd25f77366fa6b3b4b768ec3050bf629380bac | Apache-2.0 | loads |
| [HuggingFaceTB/SmolLM2-360M-Instruct](https://huggingface.co/HuggingFaceTB/SmolLM2-360M-Instruct) | a10cc1512eabd3dde888204e902eca88bddb4951 | Apache-2.0 | loads |
| [HuggingFaceTB/SmolLM2-1.7B-Instruct](https://huggingface.co/HuggingFaceTB/SmolLM2-1.7B-Instruct) | 31b70e2e869a7173562077fd711b654946d38674 | Apache-2.0 | loads |
| [Qwen/Qwen2.5-0.5B-Instruct](https://huggingface.co/Qwen/Qwen2.5-0.5B-Instruct) | 7ae557604adf67be50417f59c2c2f167def9a775 | Apache-2.0 | loads |
| [Qwen/Qwen2.5-7B-Instruct](https://huggingface.co/Qwen/Qwen2.5-7B-Instruct) | a09a35458c702b33eeacc393d103063234e8bc28 | Apache-2.0 | loads |
| [Qwen/Qwen3-0.6B](https://huggingface.co/Qwen/Qwen3-0.6B) | c1899de289a04d12100db370d81485cdf75e47ca | Apache-2.0 | loads |
| [Qwen/Qwen3-8B](https://huggingface.co/Qwen/Qwen3-8B) | b968826d9c46dd6066d109eabc6255188de91218 | Apache-2.0 | loads |
| [mistralai/Mistral-7B-v0.1](https://huggingface.co/mistralai/Mistral-7B-v0.1) | 27d67f1b5f57dc0953326b2601d68371d40ea8da | Apache-2.0 | loads (4096-position window) |
| [mistralai/Mistral-7B-Instruct-v0.3](https://huggingface.co/mistralai/Mistral-7B-Instruct-v0.3) | c170c708c41dac9275d15a8fff4eca08d52bab71 | Apache-2.0 | loads |
| [unsloth/mistral-7b-instruct-v0.3](https://huggingface.co/unsloth/mistral-7b-instruct-v0.3) | 60b99dcbc7f853b7cd18472a607e8d045b96f03e | Apache-2.0 | loads |
| [microsoft/Phi-3-mini-4k-instruct](https://huggingface.co/microsoft/Phi-3-mini-4k-instruct) | f39ac1d28e925b323eae81227eaba4464caced4e | MIT | loads, ignoring `auto_map` (2047-position window) |
| [microsoft/Phi-3.5-mini-instruct](https://huggingface.co/microsoft/Phi-3.5-mini-instruct) | 2fe192450127e6a83f7441aef6e3ca586c338b77 | MIT | refused: longrope RoPE |
| [deepseek-ai/DeepSeek-R1-Distill-Qwen-1.5B](https://huggingface.co/deepseek-ai/DeepSeek-R1-Distill-Qwen-1.5B) | ad9f0ae0864d7fbcd1cd905e3c6c5b069cc8b562 | MIT | loads |
| [unsloth/Llama-3.2-1B-Instruct](https://huggingface.co/unsloth/Llama-3.2-1B-Instruct) | 5a8abab4a5d6f164389b1079fb721cfab8d7126c | Llama 3.2 | loads (llama3 RoPE) |
| [unsloth/Llama-3.1-8B-Instruct](https://huggingface.co/unsloth/Llama-3.1-8B-Instruct) | 4699cc75b550f9c6f3173fb80f4703b62d946aa5 | Llama 3.1 | loads (llama3 RoPE) |
| [unsloth/gemma-2b-it](https://huggingface.co/unsloth/gemma-2b-it) | 5ae754dee0b5cbf7f7fb39a7731aefa6b7987c2d | declared Apache-2.0 (Gemma) | loads |
| [unsloth/gemma-7b](https://huggingface.co/unsloth/gemma-7b) | a0aa8221f534401bd60aa694dd8dd3022dbaf47a | declared Apache-2.0 (Gemma) | loads |
| [unsloth/gemma-2-2b-it](https://huggingface.co/unsloth/gemma-2-2b-it) | 457f2e15bf550c227ce6ad86e2ec108d3e42c106 | Gemma | refused: `model_type` gemma2 |
| [unsloth/gemma-3-1b-it](https://huggingface.co/unsloth/gemma-3-1b-it) | 5b11413a10db4e486ef16a20101fd028f8f2499c | Gemma | refused: `model_type` gemma3_text |
