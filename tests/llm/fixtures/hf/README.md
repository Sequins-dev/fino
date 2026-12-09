# Hugging Face tokenizer fixtures

These files were generated once, offline, outside this repository. No Python is
checked in and none runs in CI. `tests/llm/vocab.test.ts` uses them to compare
the GGUF vocabulary adapter with Hugging Face tokenizers without network access.

## Generator

| Tool | Version |
|---|---|
| Python | 3.12 (uv virtual environment) |
| transformers | 5.27.0 |
| tokenizers | 0.23.3 |
| sentencepiece | 0.2.3 |
| huggingface_hub | 2.6.0 |
| llama.cpp | 8600 (0b6ff4799), Homebrew, with ggml 0.9.9 |
| `convert_hf_to_gguf.py` | from that llama.cpp build |

## Sources

| Family | Repository | Revision |
|---|---|---|
| llama3 | unsloth/llama-3-8b-Instruct | f3710969eb766fb49d4d1ed3aeabcb03390772bd |
| gemma2 | unsloth/gemma-2-2b-it | 457f2e15bf550c227ce6ad86e2ec108d3e42c106 |
| mistral | unsloth/mistral-7b-instruct-v0.3 | 60b99dcbc7f853b7cd18472a607e8d045b96f03e |
| phi3 | microsoft/Phi-3-mini-4k-instruct | f39ac1d28e925b323eae81227eaba4464caced4e |
| smollm2 (ChatML) | HuggingFaceTB/SmolLM2-135M-Instruct | 12fd25f77366fa6b3b4b768ec3050bf629380bac |

The `unsloth/*` repositories are ungated mirrors of the corresponding Meta,
Google, and Mistral releases, with identical tokenizer files.

## Files

- **`tokenizer-ids.json`**: for each family,
  `tok.encode(text, add_special_tokens=False)` (`ids`) and
  `add_special_tokens=True` (`ids_with_special`) for eight prompts covering
  whitespace runs, digits, unicode, contractions, code, and the empty string,
  plus the `ids` of two chat prompts rendered by the model's own chat template
  (`chat`).
- **`vocab/<family>.vocab.gguf.gz`**: a gzipped vocab-only GGUF, written by
  `convert_hf_to_gguf.py --vocab-only` from that revision's tokenizer files.

| File | Size |
|---|---|
| `vocab/llama3.vocab.gguf.gz` | 2.1 MB |
| `vocab/gemma2.vocab.gguf.gz` | 1.7 MB |
| `vocab/smollm2.vocab.gguf.gz` | 497 KB |
| `vocab/phi3.vocab.gguf.gz` | 185 KB |
| `vocab/mistral.vocab.gguf.gz` | 185 KB |

## Licences

These fixtures are derived from third-party tokenizers and stay under their
models' licences, not Fino's. `NOTICE` lists, per file, the source repository
and revision, the licence, and the attribution each licence requires; the
licence texts are in `licenses/`.
