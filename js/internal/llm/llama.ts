/**
 * internal:llm/llama - the llama-family GGUF runtime, now the generic
 * decoder.
 *
 * `LlamaModel` is `internal:llm/decoder`'s `DecoderModel`: `load(file,
 * backend)` reads an open GGUF file's spec through `internal:llm/gguf-spec`
 * and loads it, for every family the registry lists (`llama`, `mistral`,
 * `qwen2`, `qwen3`, `gemma`, and `phi3`). This module keeps the name the P3a
 * runtime's callers import.
 *
 * @internal
 */
export {
  DecoderModel as LlamaModel,
  KvCache,
  type DecoderConfig,
  type DecoderOptions,
  type ForwardOptions,
} from 'internal:llm/decoder';
