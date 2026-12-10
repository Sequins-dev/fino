/**
 * fino:ai/model/local — optional llama.cpp adapter for local GGUF models.
 *
 * This module lets Fino applications use the same provider-neutral `Model`
 * interface for local llama.cpp models that they use for remote providers.
 * Local support is optional: `hasLlamaCpp` is computed once when the module is
 * evaluated by probing the default libllama lookup paths, and importing the
 * module never throws when libllama is absent.
 *
 * ## Design
 *
 * The adapter loads system `libllama` through `fino:ffi` and uses FFI
 * `StructType` descriptors for llama.cpp's by-value parameter structs. Model
 * sources resolve through the engine-independent `internal:model/source`
 * layer: a local `.gguf` path is used as is; a hub repository and file (your
 * own `endpoint`, or Hugging Face) or a `{ url, sha256 }` location is
 * downloaded once into the content-addressed `fino:model/hub` cache and loads
 * offline afterwards. A `{ url, sha256 }` download is verified against the
 * given digest; a hub file against the digest its lockfile pins or, failing
 * that, the sha256 the hub publishes for an LFS-tracked file (GGUF weights
 * are LFS-tracked on Hugging Face). Pinning in a lockfile is opt-in.
 * Tokenization uses the vocabulary embedded in the GGUF file, which is the
 * authority for that model; `fino:text/tokenizer` is not consulted.
 *
 * The built-in direct `libllama` path tokenizes prompts, decodes batches,
 * samples tokens through llama.cpp sampler chains, detokenizes output pieces,
 * and cleans up native resources. v1 intentionally rejects native tool calls,
 * structured response formats, and embeddings because the local adapter does
 * not yet have portable support for those capabilities.
 *
 * Library discovery honors the `LLAMA_CPP_LIBRARY` and `FINO_LLAMA_LIBRARY`
 * environment variables first, then platform-conventional install locations
 * (Homebrew and `/usr/local/lib` on macOS; `/usr/local/lib`, `/usr/lib`, and
 * multiarch directories on Linux). When a companion `libggml` is found next to
 * libllama or in the same conventional locations, its compute backends (BLAS,
 * CPU variants) are registered too. All llama.cpp and ggml logging is
 * silenced so model loading does not write to stderr.
 *
 * `stream()` yields a `text_delta` as each token piece is sampled. Text that
 * could still become a stop sequence is held back until it is ruled out, so
 * streamed text always equals the final trimmed text. Usage reports the real
 * prompt and generated token counts, and the stop reason distinguishes
 * `end_turn`, `max_tokens`, and `stop_sequence`. A request `signal` stops
 * generation between tokens. Concurrent `generate()` and `stream()` calls on
 * one model are serialized because they share a single llama.cpp context.
 *
 * ## Engines
 *
 * `engine: 'fino'` runs llama, mistral, qwen2, qwen3, gemma, and phi3 GGUF
 * models on Fino's own tensor engine instead, on the CPU (`cpu-simd`, Wasm
 * SIMD kernels over the GGUF blocks, split across `threads` worker Realms),
 * with no native library. It keeps the KV cache between requests, so a
 * prompt that extends the previous one runs only its new tokens. Both
 * engines default to a 4096-token context; the fino engine clamps that
 * default to a model's shorter sliding window (Phi-3-mini's 2047) and
 * refuses an explicit `contextSize` beyond it. Because it currently runs on
 * the CPU only (`gpuLayers: 0`) and is slower than `llama.cpp`, `'fino'`
 * remains opt-in while `'llama.cpp'` is the default.
 *
 * ```ts no_run
 * import { local } from 'fino:ai/model/local';
 *
 * const model = await local({
 *   model: './models/qwen2.5-0.5b-instruct-q8_0.gguf',
 *   engine: 'fino',
 *   threads: 4,
 * });
 * ```
 *
 * ```ts no_run
 * import { hasLlamaCpp, local } from 'fino:ai/model/local';
 *
 * if (hasLlamaCpp) {
 *   const model = await local({
 *     model: './models/tinyllama.Q4_K_M.gguf',
 *     contextSize: 4096,
 *     threads: 8,
 *   });
 *
 *   const result = await model.generate({
 *     messages: [{ role: 'user', content: 'Write one sentence about local AI.' }],
 *   });
 *   console.log(result.text);
 * }
 * ```
 */
import type {
  ContentPart,
  GenerateRequest,
  GenerateResult,
  Model,
  ModelCreateOptions,
  ModelInfo,
  ModelProvider,
  ModelStream,
  StreamEvent,
} from 'fino:ai/model';
import type { Pricing } from 'fino:ai/context';
import { dlopen, FfiCallback, Pointer, structType } from 'fino:ffi';
import { env, os } from 'fino:process';
import { libraryCandidates, loadFirst, openFirst } from 'internal:ffi/library';
import { encodeUtf8 } from 'internal:encoding';
import { ModelStreamImpl } from 'internal:ai/shared';
import { SerialExecutor } from 'internal:serial-executor';
import type { HubClient } from 'fino:model/hub';
import {
  decodeGeneration,
  selectContextReset,
  type ContextReset,
} from 'internal:ai/model/local-runtime';
import { modelSourceId, resolveModelFile, type ModelFileSource } from 'internal:model/source';
import { Channel } from 'fino:stream';
const DEFAULT_CONTEXT_SIZE = 4096;
const DEFAULT_MAX_TOKENS = 512;
/** How long close() waits for an aborted generation to return, by default. */
const CLOSE_TIMEOUT_MS = 30_000;
const DEFAULT_TEMPERATURE = .8;
const DEFAULT_TOP_K = 40;
const DEFAULT_TOP_P = .95;
const LLAMA_DEFAULT_SEED = 4294967295;
const POINTER_SIZE = 8;
const LlamaModelParams = structType(
  [
    ['devices', 'pointer'],
    ['tensor_buft_overrides', 'pointer'],
    ['n_gpu_layers', 'i32'],
    ['split_mode', 'i32'],
    ['main_gpu', 'i32'],
    {
      name: '_pad0',
      type: 'bytes',
      size: 4,
    },
    ['tensor_split', 'pointer'],
    ['progress_callback', 'pointer'],
    ['progress_callback_user_data', 'pointer'],
    ['kv_overrides', 'pointer'],
    ['vocab_only', 'bool'],
    ['use_mmap', 'bool'],
    ['use_direct_io', 'bool'],
    ['use_mlock', 'bool'],
    ['check_tensors', 'bool'],
    ['use_extra_bufts', 'bool'],
    ['no_host', 'bool'],
    ['no_alloc', 'bool'],
  ],
  {
    size: 72,
    align: 8,
  },
);
const LlamaContextParams = structType(
  [
    ['n_ctx', 'u32'],
    ['n_batch', 'u32'],
    ['n_ubatch', 'u32'],
    ['n_seq_max', 'u32'],
    ['n_threads', 'i32'],
    ['n_threads_batch', 'i32'],
    ['rope_scaling_type', 'i32'],
    ['pooling_type', 'i32'],
    ['attention_type', 'i32'],
    ['flash_attn_type', 'i32'],
    ['rope_freq_base', 'f32'],
    ['rope_freq_scale', 'f32'],
    ['yarn_ext_factor', 'f32'],
    ['yarn_attn_factor', 'f32'],
    ['yarn_beta_fast', 'f32'],
    ['yarn_beta_slow', 'f32'],
    ['yarn_orig_ctx', 'u32'],
    ['defrag_thold', 'f32'],
    ['cb_eval', 'pointer'],
    ['cb_eval_user_data', 'pointer'],
    ['type_k', 'i32'],
    ['type_v', 'i32'],
    ['abort_callback', 'pointer'],
    ['abort_callback_data', 'pointer'],
    ['embeddings', 'bool'],
    ['offload_kqv', 'bool'],
    ['no_perf', 'bool'],
    ['op_offload', 'bool'],
    ['swa_full', 'bool'],
    ['kv_unified', 'bool'],
    {
      name: '_pad2',
      type: 'bytes',
      size: 2,
    },
    ['samplers', 'pointer'],
    ['n_samplers', 'usize'],
  ],
  {
    size: 136,
    align: 8,
  },
);
const LlamaBatch = structType(
  [
    ['n_tokens', 'i32'],
    {
      name: '_pad0',
      type: 'bytes',
      size: 4,
    },
    ['token', 'pointer'],
    ['embd', 'pointer'],
    ['pos', 'pointer'],
    ['n_seq_id', 'pointer'],
    ['seq_id', 'pointer'],
    ['logits', 'pointer'],
  ],
  {
    size: 56,
    align: 8,
  },
);
const LlamaSamplerChainParams = structType([['no_perf', 'bool']], {
  size: 1,
  align: 1,
});
const LLAMA_SYMBOLS = {
  llama_backend_init: {
    parameters: [],
    result: 'void',
  },
  llama_log_set: {
    parameters: ['pointer', 'pointer'],
    result: 'void',
  },
  llama_model_default_params: {
    parameters: [],
    result: LlamaModelParams,
  },
  llama_context_default_params: {
    parameters: [],
    result: LlamaContextParams,
  },
  llama_sampler_chain_default_params: {
    parameters: [],
    result: LlamaSamplerChainParams,
  },
  llama_model_load_from_file: {
    parameters: ['buffer', LlamaModelParams],
    result: 'pointer',
    async: true,
  },
  llama_init_from_model: {
    parameters: ['pointer', LlamaContextParams],
    result: 'pointer',
    async: true,
  },
  llama_free: {
    parameters: ['pointer'],
    result: 'void',
  },
  llama_model_free: {
    parameters: ['pointer'],
    result: 'void',
  },
  llama_model_get_vocab: {
    parameters: ['pointer'],
    result: 'pointer',
  },
  llama_n_batch: {
    parameters: ['pointer'],
    result: 'u32',
  },
  llama_batch_init: {
    parameters: ['i32', 'i32', 'i32'],
    result: LlamaBatch,
  },
  llama_batch_free: {
    parameters: [LlamaBatch],
    result: 'void',
  },
  llama_decode: {
    parameters: ['pointer', LlamaBatch],
    result: 'i32',
    async: true,
  },
  llama_tokenize: {
    parameters: ['pointer', 'buffer', 'i32', 'buffer', 'i32', 'bool', 'bool'],
    result: 'i32',
  },
  llama_token_to_piece: {
    parameters: ['pointer', 'i32', 'buffer', 'i32', 'i32', 'bool'],
    result: 'i32',
  },
  llama_vocab_is_eog: {
    parameters: ['pointer', 'i32'],
    result: 'bool',
  },
  llama_sampler_chain_init: {
    parameters: [LlamaSamplerChainParams],
    result: 'pointer',
  },
  llama_sampler_chain_add: {
    parameters: ['pointer', 'pointer'],
    result: 'void',
  },
  llama_sampler_init_top_k: {
    parameters: ['i32'],
    result: 'pointer',
  },
  llama_sampler_init_top_p: {
    parameters: ['f32', 'usize'],
    result: 'pointer',
  },
  llama_sampler_init_temp: {
    parameters: ['f32'],
    result: 'pointer',
  },
  llama_sampler_init_dist: {
    parameters: ['u32'],
    result: 'pointer',
  },
  llama_sampler_init_greedy: {
    parameters: [],
    result: 'pointer',
  },
  llama_sampler_sample: {
    parameters: ['pointer', 'pointer', 'i32'],
    result: 'i32',
  },
  llama_sampler_accept: {
    parameters: ['pointer', 'i32'],
    result: 'void',
  },
  llama_sampler_free: {
    parameters: ['pointer'],
    result: 'void',
  },
};
const GGML_SYMBOLS = {
  ggml_backend_load: {
    parameters: ['buffer'],
    result: 'pointer',
  },
  ggml_backend_load_all: {
    parameters: [],
    result: 'void',
  },
  ggml_log_set: {
    parameters: ['pointer', 'pointer'],
    result: 'void',
  },
};
let silentLogCallback: ReturnType<typeof FfiCallback> | null = null;
/**
 * Source accepted by the local llama.cpp adapter.
 *
 * In order of preference:
 *
 * - A plain string or `{ path }` names a GGUF file on disk. Nothing is
 *   downloaded and no network or cache is touched.
 * - `{ repo, file, revision }` names a GGUF file in a Hugging Face-compatible
 *   hub — your own `endpoint` (or `hub` client), else the public Hugging
 *   Face hub. It is downloaded into the shared model cache on first use
 *   (`revision` defaults to `main`) and loads offline afterwards.
 * - `{ url, sha256 }` names a GGUF file at any HTTP(S) URL. The sha256 is
 *   required and verified before the file is used; a cached file with that
 *   digest loads without a request.
 *
 * Every form must name a `.gguf` file — the adapter refuses to guess
 * quantizations or resolve non-GGUF artifacts and throws for anything else.
 */
export type LocalModelSource = ModelFileSource;
/**
 * Internal binding shape used by tests and by the direct FFI wrapper.
 *
 * Application code normally does not provide bindings directly. Use
 * `libraryPath` to point at a system `libllama`. A bindings object owns the
 * whole native lifecycle: `open` produces an opaque handle, `generate` runs
 * one prompt to completion against that handle, and `close` releases it.
 *
 * ```ts no_run
 * import { local, type LocalLlamaBindings } from 'fino:ai/model/local';
 *
 * const fake: LocalLlamaBindings = {
 *   async open(path, options) { return { path, options }; },
 *   async generate(handle, prompt, options) { return `echo: ${prompt}`; },
 *   close(handle) {},
 * };
 * const model = await local({ model: '/tmp/model.gguf', bindings: fake });
 * ```
 *
 * @internal
 */
export interface LocalLlamaBindings {
  /**
   * Load the GGUF file at `path` and resolve with an opaque handle for
   * subsequent `generate` and `close` calls.
   */
  open(path: string, options: LocalOpenOptions): Promise<unknown>;
  /**
   * Run one generation for `prompt` against an open handle. Report each
   * sampled piece through `options.onPiece` as it is produced, and resolve
   * with the trimmed text and token counts. Bindings that resolve with a bare
   * string are still accepted; their output streams as one delta and their
   * usage is reported as zero.
   */
  generate(
    handle: unknown,
    prompt: string,
    options: LocalGenerateOptions,
  ): Promise<LocalGeneration | string>;
  /**
   * Release every native resource held by `handle`.
   */
  close(handle: unknown): void;
}
/**
 * Options passed to libllama when opening a model.
 *
 * `local()` fills every field from `LocalModelOptions` before calling
 * `LocalLlamaBindings.open`, so bindings always receive concrete values.
 *
 * ```ts no_run
 * import type { LocalOpenOptions } from 'fino:ai/model/local';
 *
 * const options: LocalOpenOptions = { contextSize: 4096, threads: 0, batchSize: 512, gpuLayers: 0 };
 * ```
 *
 * @internal
 */
export interface LocalOpenOptions {
  /**
   * Token window of the context. `undefined` leaves it to the engine: the
   * llama.cpp binding uses 4096 tokens, and the `'fino'` engine 4096 or a
   * shorter sliding window.
   */
  contextSize?: number;
  /**
   * CPU worker thread count; `0` lets libllama choose.
   */
  threads: number;
  /**
   * Maximum tokens submitted per decode batch.
   */
  batchSize: number;
  /**
   * Number of transformer layers offloaded to the GPU.
   */
  gpuLayers: number;
}
/**
 * Options passed to libllama when generating text.
 *
 * Sampling fields left `undefined` fall back to the adapter defaults
 * (temperature 0.8, top-k 40, top-p 0.95) inside the binding.
 *
 * ```ts no_run
 * import type { LocalGenerateOptions } from 'fino:ai/model/local';
 *
 * const options: LocalGenerateOptions = { maxTokens: 64, temperature: 0, stopSequences: ['\n'] };
 * ```
 *
 * @internal
 */
export interface LocalGenerateOptions {
  /**
   * Hard cap on the number of generated tokens.
   */
  maxTokens: number;
  /**
   * Sampling temperature; values of `0` or below select greedy sampling.
   */
  temperature?: number;
  /**
   * Nucleus sampling threshold; applied only when strictly between 0 and 1.
   */
  topP?: number;
  /**
   * Top-k cutoff; applied only when positive.
   */
  topK?: number;
  /**
   * Sequences that end generation; output is trimmed at the first match.
   */
  stopSequences: string[];
  /**
   * Called synchronously with each decoded piece, in order, as it is sampled.
   */
  onPiece?: (piece: string) => void;
  /**
   * Stops generation between tokens when aborted; the binding rejects with
   * the abort reason.
   */
  signal?: AbortSignal;
}
/**
 * Result of one binding generation.
 *
 * `text` has stop sequences already trimmed. `outputTokens` counts every
 * sampled token, including one that completed a stop sequence.
 *
 * @internal
 */
export interface LocalGeneration {
  /** Generated text with stop sequences trimmed. */
  text: string;
  /** Prompt tokens evaluated by the model. */
  promptTokens: number;
  /** Tokens sampled for the output. */
  outputTokens: number;
  /** Why generation stopped. */
  stopReason: 'end_turn' | 'max_tokens' | 'stop_sequence';
}
/**
 * The engines {@link local} can run a model on.
 *
 * ```ts no_run
 * import { local, type LocalEngine } from 'fino:ai/model/local';
 *
 * const engine: LocalEngine = 'fino';
 * const model = await local({ model: '/models/qwen2.5-0.5b-instruct-q8_0.gguf', engine });
 * ```
 */
export type LocalEngine = 'llama.cpp' | 'fino';
const LOCAL_ENGINES: readonly LocalEngine[] = ['llama.cpp', 'fino'];
/**
 * Options for creating a local model.
 *
 * Inherited `ModelCreateOptions` fields act as generation defaults: requests
 * that omit `maxTokens` or `temperature` fall back to the values given here,
 * then to the module defaults (512 tokens, temperature 0.8).
 *
 * ```ts no_run
 * import { local } from 'fino:ai/model/local';
 *
 * const model = await local({
 *   model: {
 *     repo: 'bartowski/SmolLM2-135M-Instruct-GGUF',
 *     file: 'SmolLM2-135M-Instruct-Q2_K.gguf',
 *   },
 *   cacheDir: '/tmp/fino-models',
 *   contextSize: 2048,
 *   threads: 4,
 *   maxTokens: 64,
 *   temperature: 0,
 *   stopSequences: ['\n'],
 * });
 * ```
 */
export interface LocalModelOptions extends ModelCreateOptions {
  /**
   * Stable id exposed on the constructed `Model`.
   *
   * Defaults to the local path or Hugging Face file identity. Providers use
   * this to preserve configured ids from `ModelInfo`.
   */
  id?: string;
  /**
   * Local GGUF path or explicit Hugging Face GGUF file.
   */
  model: LocalModelSource;
  /**
   * What runs the model. `'llama.cpp'` (the default) loads system
   * `libllama`; `'fino'` runs llama, mistral, qwen2, qwen3, gemma, and
   * phi3 GGUF models on Fino's tensor engine, on the CPU, with no native
   * library. Both expose the same `LocalModel` API, sampling defaults, and
   * stop handling; `'fino'` is CPU-only (`gpuLayers: 0`) and currently slower
   * than `'llama.cpp'`, while avoiding any native library dependency.
   */
  engine?: LocalEngine;
  /**
   * Explicit path to a system `libllama`.
   *
   * When omitted, the module-level default libllama discovery is used. Only
   * the `'llama.cpp'` engine uses it.
   */
  libraryPath?: string;
  /**
   * Model cache root for downloads. Defaults to the shared `fino:model/hub`
   * cache. Files that an older Fino stored under `.fino/models` (or under
   * `cacheDir` in the old `<owner>__<name>/<revision>/<file>` layout) are
   * reused instead of downloaded again.
   */
  cacheDir?: string;
  /** Hub root for `{ repo, file }` sources. Defaults to Hugging Face. */
  endpoint?: string;
  /**
   * Lockfile that pins hub downloads to commits and digests. Defaults to none,
   * so `local()` never writes a file you did not ask for.
   */
  lockfile?: string;
  /**
   * Hugging Face token for private repositories. Defaults to the hub client's
   * token resolution (`HF_TOKEN`, then `HUGGING_FACE_HUB_TOKEN`). Ignored when
   * `hub` is given.
   */
  hfToken?: string;
  /**
   * Context size in tokens. Defaults to 4096 on the `'llama.cpp'` engine.
   * The `'fino'` engine also defaults to 4096 but clamps that default to a
   * shorter sliding window, so Phi-3-mini opens with 2047; it refuses an
   * explicit size beyond the window.
   */
  contextSize?: number;
  /**
   * CPU worker thread count. Defaults to 0, which lets the engine choose:
   * libllama's own default, or up to four threads from the reactor pool for
   * the `'fino'` engine.
   */
  threads?: number;
  /**
   * Prompt batch size. Defaults to 512.
   */
  batchSize?: number;
  /**
   * Number of layers to place on GPU. Defaults to 0, the only value the
   * `'fino'` engine accepts for now.
   */
  gpuLayers?: number;
  /**
   * Sampling nucleus. Defaults to 0.95; values outside the exclusive (0, 1)
   * range disable the top-p stage.
   */
  topP?: number;
  /**
   * Sampling top-k. Defaults to 40; values of 0 or below disable the top-k
   * stage.
   */
  topK?: number;
  /**
   * Default stop sequences for requests that do not supply their own.
   *
   * Generation ends at the first match and the matched sequence is trimmed
   * from the returned text.
   */
  stopSequences?: string[];
  /**
   * How long `close()` waits, in milliseconds, for an aborted generation to
   * return before giving up and leaking its native context rather than freeing
   * it while in use. Defaults to 30000.
   */
  closeTimeout?: number;
  /**
   * Hub client used to resolve `{ repo, file }` sources. Defaults to one
   * client per `cacheDir`, token, `endpoint`, and `lockfile`, shared across
   * `local()` calls so concurrent loads of one file download it once. Pass one
   * to supply a custom transport.
   */
  hub?: HubClient;
  /**
   * Direct bindings used by tests and embedders that provide their own
   * wrapper.
   *
   * @internal
   */
  bindings?: LocalLlamaBindings;
}
/**
 * Configured model entry exposed by `localProvider()`.
 *
 * Entries are static configuration: `listModels()` reports each one as a
 * `ModelInfo` row, and the model's GGUF source is only resolved and opened
 * when the entry is instantiated through `createModel()` or
 * `ModelInfo.create()`.
 *
 * ```ts no_run
 * import type { LocalModelProviderEntry } from 'fino:ai/model/local';
 *
 * const entry: LocalModelProviderEntry = {
 *   id: 'smol',
 *   model: { repo: 'bartowski/SmolLM2-135M-Instruct-GGUF', file: 'SmolLM2-135M-Instruct-Q2_K.gguf' },
 *   displayName: 'SmolLM2 135M',
 * };
 * ```
 */
export interface LocalModelProviderEntry {
  /**
   * Stable identifier used by `listModels()` and `createModel()`, and
   * preserved as the constructed model's `id`.
   */
  id: string;
  /**
   * GGUF source opened when the entry is instantiated.
   */
  model: LocalModelSource;
  /**
   * Human-readable name surfaced on the listed `ModelInfo`.
   */
  displayName?: string;
  /**
   * Extra `ModelInfo` metadata. Defaults to `{ source: model }` when omitted.
   */
  metadata?: Record<string, unknown>;
}
/**
 * Options for a local provider.
 *
 * Everything except `models` is shared `LocalModelOptions` configuration —
 * library path, cache directory, sampling defaults, and so on — applied to
 * every model the provider creates. Per-call `ModelCreateOptions` passed to
 * `createModel()` layer on top of these shared options.
 *
 * ```ts no_run
 * import { localProvider } from 'fino:ai/model/local';
 *
 * const provider = localProvider({
 *   cacheDir: '/tmp/fino-models',
 *   contextSize: 2048,
 *   models: [{ id: 'tiny', model: '/models/tiny.Q4_K_M.gguf' }],
 * });
 * ```
 */
export interface LocalProviderOptions extends Omit<LocalModelOptions, 'model'> {
  /**
   * Models returned by `listModels()`.
   */
  models?: LocalModelProviderEntry[];
}
/**
 * Error thrown when libllama cannot be loaded.
 *
 * `local()` throws this when an explicit `libraryPath` fails to open, or when
 * no `libraryPath` is given and default discovery found no libllama (that is,
 * `hasLlamaCpp` is `false`).
 *
 * ```ts no_run
 * import { local, LocalModelLibraryError } from 'fino:ai/model/local';
 *
 * try {
 *   await local({ model: '/tmp/model.gguf', libraryPath: '/opt/llama/lib/libllama.so' });
 * } catch (err) {
 *   if (err instanceof LocalModelLibraryError) {
 *     console.error(`libllama unavailable at ${err.libraryPath}`);
 *   }
 * }
 * ```
 */
export class LocalModelLibraryError extends Error {
  /**
   * The explicit library path that failed to load, when one was provided.
   * Absent when default discovery found no candidate at all.
   */
  libraryPath?: string;
  /**
   * Create the error, optionally recording the library path that failed.
   */
  constructor(
    message: string,
    opts: {
      libraryPath?: string;
    } = {},
  ) {
    super(message);
    this.name = 'LocalModelLibraryError';
    this.libraryPath = opts.libraryPath;
  }
}
/**
 * Error thrown for model request features that the local adapter does not
 * support.
 *
 * Raised for tool definitions or any explicit `toolChoice`, native
 * `responseFormat` requests, non-text content parts (images, documents), and
 * `embed()` calls. Catch it to fall back to a remote provider for requests
 * that need those capabilities.
 *
 * ```ts no_run
 * import { local, LocalModelUnsupportedError } from 'fino:ai/model/local';
 *
 * const model = await local({ model: './models/tiny.Q4_K_M.gguf' });
 * try {
 *   await model.generate({
 *     messages: [{ role: 'user', content: 'What is the weather?' }],
 *     tools: [{ name: 'weather', description: 'Look up weather', parameters: {} }],
 *   });
 * } catch (err) {
 *   if (err instanceof LocalModelUnsupportedError) {
 *     // route this request to a remote model instead
 *   }
 * }
 * ```
 */
export class LocalModelUnsupportedError extends Error {
  /**
   * Create the error with a description of the unsupported capability.
   */
  constructor(message: string) {
    super(message);
    this.name = 'LocalModelUnsupportedError';
  }
}
class FfiLlamaBindings implements LocalLlamaBindings {
  #lib: ReturnType<typeof dlopen>;
  #ggml: ReturnType<typeof dlopen> | null = null;
  #libraryPath: string;
  #resetContext: ContextReset | null;
  #backendInitialized = false;
  constructor(lib: ReturnType<typeof dlopen>, libraryPath: string) {
    this.#lib = lib;
    this.#libraryPath = libraryPath;
    this.#resetContext = selectContextReset(
      (symbols) => dlopen(libraryPath, symbols as never) as never,
    );
  }
  async open(path: string, options: LocalOpenOptions): Promise<ArrayBuffer> {
    this.#initBackend();
    const modelParams = this.#lib.symbols.llama_model_default_params() as ArrayBuffer;
    LlamaModelParams.set(modelParams, 'n_gpu_layers', options.gpuLayers);
    const contextParams = this.#lib.symbols.llama_context_default_params() as ArrayBuffer;
    LlamaContextParams.set(contextParams, 'n_ctx', options.contextSize ?? DEFAULT_CONTEXT_SIZE);
    LlamaContextParams.set(contextParams, 'n_batch', options.batchSize);
    LlamaContextParams.set(contextParams, 'n_threads', options.threads);
    LlamaContextParams.set(contextParams, 'n_threads_batch', options.threads);
    const model = (await this.#lib.symbols.llama_model_load_from_file(
      cstring(path),
      modelParams,
    )) as ArrayBuffer | null;
    if (model === null) throw new Error('llama.cpp model open failed');
    const ctx = (await this.#lib.symbols.llama_init_from_model(
      model,
      contextParams,
    )) as ArrayBuffer | null;
    if (ctx === null) {
      this.#lib.symbols.llama_model_free(model);
      throw new Error('llama.cpp context creation failed');
    }
    return packHandles(model, ctx);
  }
  async generate(
    handle: unknown,
    prompt: string,
    options: LocalGenerateOptions,
  ): Promise<LocalGeneration> {
    const { model, ctx } = unpackHandles(handle as ArrayBuffer);
    const vocab = this.#lib.symbols.llama_model_get_vocab(model) as ArrayBuffer | null;
    if (vocab === null) throw new Error('llama.cpp model has no vocabulary');
    // Each generation decodes its prompt from position 0, so the previous
    // generation's KV cells must go first or llama_decode rejects the batch.
    this.#resetContext?.(ctx);
    const promptTokens = this.#tokenize(vocab, prompt, true, true);
    if (promptTokens.length === 0) {
      return { text: '', promptTokens: 0, outputTokens: 0, stopReason: 'end_turn' };
    }
    const sampler = this.#createSampler(options);
    let promptBatch: ArrayBuffer | null = null;
    let tokenBatch: ArrayBuffer | null = null;
    try {
      const nBatch = Math.max(1, Number(this.#lib.symbols.llama_n_batch(ctx)) || 1);
      for (let offset = 0; offset < promptTokens.length; offset += nBatch) {
        const chunk = promptTokens.slice(offset, offset + nBatch);
        promptBatch = this.#makeBatch(chunk, offset, offset + chunk.length >= promptTokens.length);
        const promptRc = Number(await this.#lib.symbols.llama_decode(ctx, promptBatch));
        this.#lib.symbols.llama_batch_free(promptBatch);
        promptBatch = null;
        if (promptRc < 0) throw new Error(`llama.cpp prompt decode failed with code ${promptRc}`);
      }
      let pos = promptTokens.length;
      let previous: number | null = null;
      const stepper = {
        next: async (): Promise<Uint8Array | null> => {
          if (previous !== null) {
            this.#lib.symbols.llama_sampler_accept(sampler, previous);
            tokenBatch = this.#makeBatch([previous], pos, true);
            const rc = Number(await this.#lib.symbols.llama_decode(ctx, tokenBatch));
            this.#lib.symbols.llama_batch_free(tokenBatch);
            tokenBatch = null;
            if (rc < 0) throw new Error(`llama.cpp decode failed with code ${rc}`);
            pos++;
          }
          const next = Number(this.#lib.symbols.llama_sampler_sample(sampler, ctx, -1));
          if (this.#isEog(vocab, next)) return null;
          previous = next;
          return this.#tokenBytes(vocab, next);
        },
      };
      const decoded = await decodeGeneration(stepper, {
        maxTokens: options.maxTokens,
        stopSequences: options.stopSequences,
        signal: options.signal,
        onPiece: options.onPiece,
      });
      return { ...decoded, promptTokens: promptTokens.length };
    } finally {
      if (tokenBatch !== null) this.#lib.symbols.llama_batch_free(tokenBatch);
      if (promptBatch !== null) this.#lib.symbols.llama_batch_free(promptBatch);
      this.#lib.symbols.llama_sampler_free(sampler);
    }
  }
  close(handle: unknown): void {
    const { model, ctx } = unpackHandles(handle as ArrayBuffer);
    this.#lib.symbols.llama_free(ctx);
    this.#lib.symbols.llama_model_free(model);
  }
  #initBackend(): void {
    if (this.#backendInitialized) return;
    installLlamaLogSilencer(this.#lib);
    this.#ggml = tryOpenGgml(this.#libraryPath);
    if (this.#ggml !== null) {
      installGgmlLogSilencer(this.#ggml);
      if (!loadPreferredGgmlBackends(this.#ggml, this.#libraryPath)) {
        this.#ggml.symbols.ggml_backend_load_all();
      }
    }
    this.#lib.symbols.llama_backend_init();
    this.#backendInitialized = true;
  }
  #tokenize(
    vocab: ArrayBuffer,
    text: string,
    addSpecial: boolean,
    parseSpecial: boolean,
  ): number[] {
    const bytes = encodeUtf8(text);
    let capacity = Math.max(8, bytes.byteLength + 8);
    for (;;) {
      const tokenBytes = new Uint8Array(capacity * 4);
      const rc = Number(
        this.#lib.symbols.llama_tokenize(
          vocab,
          bytes,
          bytes.byteLength,
          tokenBytes,
          capacity,
          addSpecial,
          parseSpecial,
        ),
      );
      if (rc >= 0) return readI32Array(tokenBytes, rc);
      capacity = Math.max(capacity * 2, -rc);
    }
  }
  #tokenBytes(vocab: ArrayBuffer, token: number): Uint8Array {
    let capacity = 32;
    for (;;) {
      const out = new Uint8Array(capacity);
      const rc = Number(
        this.#lib.symbols.llama_token_to_piece(vocab, token, out, capacity, 0, true),
      );
      if (rc >= 0) return out.subarray(0, rc);
      capacity = Math.max(capacity * 2, -rc);
    }
  }
  #isEog(vocab: ArrayBuffer, token: number): boolean {
    return Boolean(this.#lib.symbols.llama_vocab_is_eog(vocab, token));
  }
  #createSampler(options: LocalGenerateOptions): ArrayBuffer {
    const params = this.#lib.symbols.llama_sampler_chain_default_params() as ArrayBuffer;
    const chain = this.#lib.symbols.llama_sampler_chain_init(params) as ArrayBuffer | null;
    if (chain === null) throw new Error('llama.cpp sampler creation failed');
    const temperature = options.temperature ?? DEFAULT_TEMPERATURE;
    if (temperature <= 0) {
      this.#lib.symbols.llama_sampler_chain_add(
        chain,
        this.#lib.symbols.llama_sampler_init_greedy(),
      );
      return chain;
    }
    const topK = options.topK ?? DEFAULT_TOP_K;
    if (topK > 0) {
      this.#lib.symbols.llama_sampler_chain_add(
        chain,
        this.#lib.symbols.llama_sampler_init_top_k(topK),
      );
    }
    const topP = options.topP ?? DEFAULT_TOP_P;
    if (topP > 0 && topP < 1) {
      this.#lib.symbols.llama_sampler_chain_add(
        chain,
        this.#lib.symbols.llama_sampler_init_top_p(topP, 1),
      );
    }
    this.#lib.symbols.llama_sampler_chain_add(
      chain,
      this.#lib.symbols.llama_sampler_init_temp(temperature),
    );
    this.#lib.symbols.llama_sampler_chain_add(
      chain,
      this.#lib.symbols.llama_sampler_init_dist(LLAMA_DEFAULT_SEED),
    );
    return chain;
  }
  #makeBatch(tokens: number[], startPos: number, logitsLast: boolean): ArrayBuffer {
    const batch = this.#lib.symbols.llama_batch_init(tokens.length, 0, 1) as ArrayBuffer;
    LlamaBatch.set(batch, 'n_tokens', tokens.length);
    const tokenPtr = LlamaBatch.get(batch, 'token') as ArrayBuffer;
    const posPtr = LlamaBatch.get(batch, 'pos') as ArrayBuffer;
    const nSeqIdPtr = LlamaBatch.get(batch, 'n_seq_id') as ArrayBuffer;
    const seqIdPtr = LlamaBatch.get(batch, 'seq_id') as ArrayBuffer;
    const logitsPtr = LlamaBatch.get(batch, 'logits') as ArrayBuffer;
    for (let i = 0; i < tokens.length; i++) {
      Pointer.writeI32(tokenPtr, i * 4, tokens[i]);
      Pointer.writeI32(posPtr, i * 4, startPos + i);
      Pointer.writeI32(nSeqIdPtr, i * 4, 1);
      const seqSlot = Pointer.readPointer(seqIdPtr, i * POINTER_SIZE) as ArrayBuffer;
      Pointer.writeI32(seqSlot, 0, 0);
      Pointer.writeU8(logitsPtr, i, logitsLast && i === tokens.length - 1 ? 1 : 0);
    }
    return batch;
  }
}
function cstring(value: string): Uint8Array {
  const bytes = encodeUtf8(value);
  const out = new Uint8Array(bytes.byteLength + 1);
  out.set(bytes);
  return out;
}
function readI32Array(bytes: Uint8Array, count: number): number[] {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const out: number[] = [];
  for (let i = 0; i < count; i++) out.push(view.getInt32(i * 4, true));
  return out;
}
function packHandles(model: ArrayBuffer, ctx: ArrayBuffer): ArrayBuffer {
  const out = new ArrayBuffer(16);
  const outPtr = Pointer.of(out);
  Pointer.writePointer(outPtr, 0, model);
  Pointer.writePointer(outPtr, 8, ctx);
  return out;
}
function unpackHandles(handle: ArrayBuffer): {
  model: ArrayBuffer;
  ctx: ArrayBuffer;
} {
  const ptr = Pointer.of(handle);
  return {
    model: Pointer.readPointer(ptr, 0) as ArrayBuffer,
    ctx: Pointer.readPointer(ptr, 8) as ArrayBuffer,
  };
}
function getSilentLogCallback(): ReturnType<typeof FfiCallback> {
  silentLogCallback ??= new FfiCallback(
    {
      parameters: ['i32', 'pointer', 'pointer'],
      result: 'void',
    },
    () => {},
  );
  return silentLogCallback;
}
function installLlamaLogSilencer(lib: ReturnType<typeof dlopen>): void {
  lib.symbols.llama_log_set(getSilentLogCallback().pointer, Pointer.null());
}
function installGgmlLogSilencer(ggml: ReturnType<typeof dlopen>): void {
  ggml.symbols.ggml_log_set(getSilentLogCallback().pointer, Pointer.null());
}
function candidateLibraryPaths(): string[] {
  return [...new Set(libraryCandidates('llama', os, env) as string[])];
}
function candidateGgmlPaths(llamaPath: string): string[] {
  const paths: string[] = [];
  const slash = llamaPath.lastIndexOf('/');
  if (slash >= 0)
    paths.push(
      `${llamaPath.slice(0, slash)}/libggml.dylib`,
      `${llamaPath.slice(0, slash)}/libggml.so`,
    );
  paths.push(...(libraryCandidates('ggml', os) as string[]));
  return [...new Set(paths)];
}
function candidateGgmlBackendPaths(llamaPath: string): string[] {
  const paths: string[] = [];
  const slash = llamaPath.lastIndexOf('/');
  if (slash >= 0 && os !== 'darwin') {
    const dir = llamaPath.slice(0, slash);
    paths.push(`${dir}/libggml-cpu.so`);
  }
  if (os === 'darwin') {
    if (!llamaPath.startsWith('/usr/local/')) {
      paths.push(
        '/opt/homebrew/opt/ggml/libexec/libggml-blas.so',
        '/opt/homebrew/opt/ggml/libexec/libggml-cpu-apple_m4.so',
        '/opt/homebrew/opt/ggml/libexec/libggml-cpu-apple_m2_m3.so',
        '/opt/homebrew/opt/ggml/libexec/libggml-cpu-apple_m1.so',
      );
    }
    if (!llamaPath.startsWith('/opt/homebrew/')) {
      paths.push(
        '/usr/local/opt/ggml/libexec/libggml-blas.so',
        '/usr/local/opt/ggml/libexec/libggml-cpu-apple_m4.so',
        '/usr/local/opt/ggml/libexec/libggml-cpu-apple_m2_m3.so',
        '/usr/local/opt/ggml/libexec/libggml-cpu-apple_m1.so',
      );
    }
  } else if (os === 'linux') {
    paths.push(
      'libggml-cpu.so',
      '/usr/local/lib/libggml-cpu.so',
      '/usr/lib/libggml-cpu.so',
      '/usr/lib/x86_64-linux-gnu/libggml-cpu.so',
      '/usr/lib/aarch64-linux-gnu/libggml-cpu.so',
    );
  }
  return [...new Set(paths)];
}
function loadPreferredGgmlBackends(ggml: ReturnType<typeof dlopen>, llamaPath: string): boolean {
  let loaded = false;
  for (const path of candidateGgmlBackendPaths(llamaPath)) {
    try {
      const reg = ggml.symbols.ggml_backend_load(cstring(path)) as ArrayBuffer | null;
      if (reg !== null) loaded = true;
    } catch {}
  }
  return loaded;
}
function tryOpenGgml(llamaPath: string): ReturnType<typeof dlopen> | null {
  return openFirst(candidateGgmlPaths(llamaPath), GGML_SYMBOLS)?.value ?? null;
}
function tryOpenBindings(path: string): LocalLlamaBindings | null {
  try {
    return new FfiLlamaBindings(dlopen(path, LLAMA_SYMBOLS), path);
  } catch {
    return null;
  }
}
function resolveDefaultBindings(): LocalLlamaBindings | null {
  return loadFirst(candidateLibraryPaths(), tryOpenBindings)?.value ?? null;
}
const defaultBindings = resolveDefaultBindings();
/**
 * Whether the default libllama was found during module evaluation.
 *
 * This boolean only reflects the default lookup paths. Passing
 * `libraryPath` to `local()` can still succeed when this is `false`.
 */
export const hasLlamaCpp = defaultBindings !== null;
function requireBindings(opts: LocalModelOptions): LocalLlamaBindings {
  if (opts.bindings) return opts.bindings;
  if (opts.libraryPath) {
    const explicit = tryOpenBindings(opts.libraryPath);
    if (explicit) return explicit;
    throw new LocalModelLibraryError(`Unable to load libllama at ${opts.libraryPath}`, {
      libraryPath: opts.libraryPath,
    });
  }
  if (defaultBindings) return defaultBindings;
  throw new LocalModelLibraryError(
    'llama.cpp support is not available. Check hasLlamaCpp or pass libraryPath to a system libllama.',
  );
}
function assertGguf(file: string): void {
  if (!file.toLowerCase().endsWith('.gguf')) {
    throw new Error(`Local llama.cpp models must be explicit GGUF files; got "${file}"`);
  }
}
/** The pre-hub cache root, whose files are reused instead of re-downloaded. */
const LEGACY_CACHE_DIR = '.fino/models';
async function resolveModelPath(opts: LocalModelOptions): Promise<string> {
  if ((opts as { client?: unknown }).client !== undefined) {
    throw new TypeError(
      'local(): the client option was removed; pass hub: new HubClient({ fetch }) to control downloads',
    );
  }
  return resolveModelFile(opts.model, {
    cacheDir: opts.cacheDir,
    token: opts.hfToken,
    endpoint: opts.endpoint,
    lockfile: opts.lockfile,
    hub: opts.hub,
    legacyCacheDir: opts.cacheDir ?? LEGACY_CACHE_DIR,
    accept: assertGguf,
  });
}
/**
 * Holds back streamed text that could still turn into a stop sequence, so the
 * concatenated deltas always equal the final trimmed text.
 */
class StopSequenceGate {
  readonly #stops: string[];
  #text = '';
  #sent = 0;
  #stopped = false;
  constructor(stops: string[]) {
    this.#stops = stops.filter((stop) => stop !== '');
  }
  /** Accept one piece and return the text that is now safe to emit. */
  push(piece: string): string {
    if (this.#stopped) return '';
    this.#text += piece;
    let safe = this.#text.length;
    for (const stop of this.#stops) {
      const index = this.#text.indexOf(stop);
      if (index >= 0) {
        this.#stopped = true;
        safe = Math.min(safe, index);
        continue;
      }
      // The longest tail of the text that begins this stop sequence.
      for (let k = Math.min(stop.length - 1, this.#text.length); k > 0; k--) {
        if (this.#text.endsWith(stop.slice(0, k))) {
          safe = Math.min(safe, this.#text.length - k);
          break;
        }
      }
    }
    return this.#take(safe);
  }
  /** Emit whatever of `final` has not been sent yet. */
  finish(final: string): string {
    if (!final.startsWith(this.#text.slice(0, this.#sent))) return '';
    return final.slice(this.#sent);
  }
  #take(end: number): string {
    if (end <= this.#sent) return '';
    const out = this.#text.slice(this.#sent, end);
    this.#sent = end;
    return out;
  }
}
function contentText(content: string | ContentPart[]): string {
  if (typeof content === 'string') return content;
  return content
    .map((part) => {
      if (part.type === 'text') return part.text;
      if (part.type === 'tool_result')
        return typeof part.content === 'string' ? part.content : contentText(part.content);
      throw new LocalModelUnsupportedError(
        `Local llama.cpp models only support text content parts; got ${part.type}`,
      );
    })
    .join('');
}
function renderPrompt(req: GenerateRequest): string {
  const lines: string[] = [];
  if (req.system != null) {
    const sys =
      typeof req.system === 'string' ? req.system : req.system.map((p) => p.text).join('');
    if (sys) lines.push(`System: ${sys}`);
  }
  for (const message of req.messages) {
    const role = message.role[0].toUpperCase() + message.role.slice(1);
    lines.push(`${role}: ${contentText(message.content)}`);
  }
  lines.push('Assistant:');
  return lines.join('\n');
}
function assertSupported(req: GenerateRequest): void {
  if (req.tools?.length || req.toolChoice != null) {
    throw new LocalModelUnsupportedError('Local llama.cpp models do not support tool calling yet.');
  }
  if (req.responseFormat != null) {
    throw new LocalModelUnsupportedError(
      'Local llama.cpp models do not support native response formats yet.',
    );
  }
}
// Local inference has no per-token bill, so USD budgets can price it explicitly.
const LOCAL_PRICING: Pricing = Object.freeze({ inputPer1M: 0, outputPer1M: 0 });
/**
 * A chat model backed by an open llama.cpp context.
 *
 * Returned by `local()`. The model owns native llama.cpp state until it is
 * closed: `close()`, `[Symbol.dispose]()`, and `[Symbol.asyncDispose]()` all
 * release the context, so a model can be held with `using` or `await using`.
 * Closing is idempotent and never frees the context under a running
 * generation: that generation completes, queued and later ones reject, and the
 * context is freed afterwards. Only `await using` waits for the release.
 *
 * ```ts no_run
 * import { local } from 'fino:ai/model/local';
 *
 * await using model = await local({ model: './models/tiny.gguf' });
 * const result = await model.generate({ messages: [{ role: 'user', content: 'Hi' }] });
 * console.log(result.text);
 * ```
 */
export interface LocalModel extends Model {
  /**
   * Close the model. New and queued generations reject at once; a generation
   * already running finishes, and the llama.cpp context is freed after it
   * returns. Repeated calls are harmless.
   */
  close(): void;
  /** Equivalent to `close()`, for `using`; the context is freed once running work drains. */
  [Symbol.dispose](): void;
  /** Like `close()`, and resolves once the llama.cpp context has been freed. */
  [Symbol.asyncDispose](): Promise<void>;
}
class LocalLlamaModel implements LocalModel {
  readonly id: string;
  readonly name: string;
  readonly provider = 'local';
  readonly capabilities = {
    streaming: true,
    toolCalling: false,
    toolChoice: {
      auto: false,
      any: false,
      none: true,
      named: false,
    },
    structuredOutput: {
      jsonSchema: false,
      strictJsonSchema: false,
      native: false,
    },
    input: {
      text: true,
      image: false,
      document: false,
    },
    sampling: {
      temperature: true,
      topP: true,
      seed: false,
      stopSequences: true,
    },
    local: true,
  };
  readonly pricing: Pricing;
  readonly dimensions = 0;
  #bindings: LocalLlamaBindings;
  #handle: unknown;
  #defaults: Required<
    Pick<LocalModelOptions, 'maxTokens' | 'threads' | 'batchSize' | 'gpuLayers'>
  > & {
    temperature?: number;
    topP?: number;
    topK?: number;
    stopSequences: string[];
  };
  // One llama.cpp context: generations run one at a time, failures do not block later ones.
  #generations = new SerialExecutor();
  /** Abort controllers of streams in progress, aborted by close(). */
  #active = new Set<AbortController>();
  #closed = false;
  #released: Promise<void> | null = null;
  #closeTimeout: number;
  constructor(id: string, bindings: LocalLlamaBindings, handle: unknown, opts: LocalModelOptions) {
    this.id = id;
    this.#closeTimeout = opts.closeTimeout ?? CLOSE_TIMEOUT_MS;
    this.name = id;
    this.pricing = opts.pricing ?? LOCAL_PRICING;
    this.#bindings = bindings;
    this.#handle = handle;
    this.#defaults = {
      maxTokens: opts.maxTokens ?? DEFAULT_MAX_TOKENS,
      threads: opts.threads ?? 0,
      batchSize: opts.batchSize ?? 512,
      gpuLayers: opts.gpuLayers ?? 0,
      ...(opts.temperature != null ? { temperature: opts.temperature } : {}),
      ...(opts.topP != null ? { topP: opts.topP } : {}),
      ...(opts.topK != null ? { topK: opts.topK } : {}),
      stopSequences: opts.stopSequences ?? [],
    };
  }
  stream(req: GenerateRequest): ModelStream {
    const self = this;
    async function* gen(): AsyncGenerator<StreamEvent> {
      const pieces = new Channel<string>({ highWaterMark: Number.POSITIVE_INFINITY });
      const gate = new StopSequenceGate(self.#stopSequences(req));
      // Abandoning the stream (or close()) stops the native generation too.
      const controller = new AbortController();
      self.#active.add(controller);
      const signal = req.signal
        ? AbortSignal.any([req.signal, controller.signal])
        : controller.signal;
      try {
        const run = self.#generate(req, signal, (piece) => void pieces.send(piece)).finally(() =>
          pieces.close(),
        );
        // Surface a generation failure from `run`, not as an unhandled rejection.
        run.catch(() => {});
        for await (const piece of pieces) {
          const text = gate.push(piece);
          if (text) yield { type: 'text_delta', index: 0, text };
        }
        const result = await run;
        const generation: LocalGeneration =
          typeof result === 'string'
            ? { text: result, promptTokens: 0, outputTokens: 0, stopReason: 'end_turn' }
            : result;
        const rest = gate.finish(generation.text);
        if (rest) yield { type: 'text_delta', index: 0, text: rest };
        yield {
          type: 'usage',
          usage: {
            inputTokens: generation.promptTokens,
            outputTokens: generation.outputTokens,
          },
        };
        yield { type: 'stop', reason: generation.stopReason };
      } finally {
        controller.abort(new DOMException('Local model stream was abandoned', 'AbortError'));
        self.#active.delete(controller);
      }
    }
    return new ModelStreamImpl(gen());
  }
  async generate(req: GenerateRequest): Promise<GenerateResult> {
    return this.stream(req).result();
  }
  async embed(_texts: string[]): Promise<Float32Array[]> {
    throw new LocalModelUnsupportedError('Local llama.cpp embeddings are not supported yet.');
  }
  close(): void {
    void this.#release();
  }
  [Symbol.dispose](): void {
    void this.#release();
  }
  [Symbol.asyncDispose](): Promise<void> {
    return this.#release();
  }
  /**
   * Refuse new and queued generations at once and abort the running one, but
   * free the native context only after that generation has returned. A
   * generation checks its signal between tokens, so it stops after the native
   * call in progress; if it has not stopped within the close timeout the
   * release rejects and the context is leaked rather than freed under it.
   */
  #release(): Promise<void> {
    if (this.#released !== null) return this.#released;
    this.#closed = true;
    for (const controller of this.#active) controller.abort(this.#closedError());
    const idle = this.#generations.close();
    this.#released = new Promise<void>((resolve, reject) => {
      const timer = setTimeout(
        () =>
          reject(
            new Error(
              `Local model "${this.id}" generation did not stop within ${this.#closeTimeout}ms; ` +
                'its context was not freed',
            ),
          ),
        this.#closeTimeout,
      );
      idle.then(
        () => {
          clearTimeout(timer);
          try {
            resolve(this.#bindings.close(this.#handle));
          } catch (error) {
            reject(error);
          }
        },
        (error: unknown) => {
          clearTimeout(timer);
          reject(error);
        },
      );
    });
    // close() and the sync dispose hook cannot report a release failure;
    // asyncDispose() still rejects with it.
    this.#released.catch(() => {});
    return this.#released;
  }
  #stopSequences(req: GenerateRequest): string[] {
    return req.stopSequences ?? this.#defaults.stopSequences;
  }
  async #generate(
    req: GenerateRequest,
    signal: AbortSignal,
    onPiece: (piece: string) => void,
  ): Promise<LocalGeneration | string> {
    if (this.#closed) throw this.#closedError();
    assertSupported(req);
    signal.throwIfAborted();
    const prompt = renderPrompt(req);
    const options: LocalGenerateOptions = {
      maxTokens: req.maxTokens ?? this.#defaults.maxTokens,
      temperature: req.temperature ?? this.#defaults.temperature,
      topP: req.topP ?? this.#defaults.topP,
      topK: this.#defaults.topK,
      stopSequences: this.#stopSequences(req),
      onPiece,
      signal,
    };
    return await this.#generations.run(() => {
      // Work queued before close() must not reach a context being released.
      if (this.#closed) throw this.#closedError();
      return this.#bindings.generate(this.#handle, prompt, options);
    });
  }
  #closedError(): Error {
    return new Error(`Local model "${this.id}" is closed`);
  }
}
/**
 * Create a llama.cpp-backed local model.
 *
 * Construction resolves the model source, downloads Hugging Face GGUF files
 * into the cache when necessary, loads the optional libllama, and opens the
 * model. Requests fall back to the option defaults given here, then to the
 * module defaults (512 max tokens, temperature 0.8, top-k 40, top-p 0.95); a
 * temperature of `0` or below switches to deterministic greedy sampling.
 * Concurrent `generate()` and `stream()` calls are serialized on the single
 * llama.cpp context. The returned `LocalModel` owns that context: close it with
 * `model.close()` or hold it with `await using` when your application is done.
 *
 * Throws `LocalModelLibraryError` when the `'llama.cpp'` engine cannot load
 * libllama, a `TypeError` for an unknown `engine` or a `libraryPath` given to
 * the `'fino'` engine, and a plain `Error` when the source is not a `.gguf`
 * file, a Hugging Face download fails, or the model itself fails to open.
 *
 * ```ts no_run
 * import { local } from 'fino:ai/model/local';
 *
 * const model = await local({
 *   model: {
 *     repo: 'bartowski/SmolLM2-135M-Instruct-GGUF',
 *     file: 'SmolLM2-135M-Instruct-Q2_K.gguf',
 *   },
 *   contextSize: 2048,
 *   maxTokens: 64,
 * });
 *
 * for await (const event of model.stream({
 *   messages: [{ role: 'user', content: 'Tell me a joke.' }],
 * })) {
 *   if (event.type === 'text_delta') console.log(event.text);
 * }
 * ```
 */
export async function local(opts: LocalModelOptions): Promise<LocalModel> {
  const closeTimeout = opts.closeTimeout;
  if (closeTimeout !== undefined && !(Number.isFinite(closeTimeout) && closeTimeout >= 0)) {
    throw new RangeError('local: closeTimeout must be a finite, non-negative number of ms');
  }
  const engine = opts.engine ?? 'llama.cpp';
  if (!LOCAL_ENGINES.includes(engine)) {
    throw new TypeError(`local(): engine must be 'llama.cpp' or 'fino'; got ${String(engine)}`);
  }
  if (engine === 'fino' && opts.libraryPath !== undefined && opts.bindings === undefined) {
    throw new TypeError("local(): libraryPath applies to the 'llama.cpp' engine, not 'fino'");
  }
  // Loaded on demand, so applications on llama.cpp never evaluate the engine.
  const bindings =
    opts.bindings ??
    (engine === 'fino'
      ? (await import('internal:llm/engine')).finoEngineBindings()
      : requireBindings(opts));
  const path = await resolveModelPath(opts);
  // The fino engine picks its own default so it can clamp it to a sliding window.
  const contextSize = opts.contextSize ?? (engine === 'fino' ? undefined : DEFAULT_CONTEXT_SIZE);
  const handle = await bindings.open(path, {
    ...(contextSize === undefined ? {} : { contextSize }),
    threads: opts.threads ?? 0,
    batchSize: opts.batchSize ?? 512,
    gpuLayers: opts.gpuLayers ?? 0,
  });
  return new LocalLlamaModel(opts.id ?? modelSourceId(opts.model), bindings, handle, opts);
}
class LocalModelProvider implements ModelProvider {
  readonly provider = 'local';
  #opts: LocalProviderOptions;
  constructor(opts: LocalProviderOptions = {}) {
    this.#opts = opts;
  }
  async listModels(
    _opts: {
      signal?: AbortSignal;
    } = {},
  ): Promise<ModelInfo[]> {
    return (this.#opts.models ?? []).map((entry) => ({
      id: entry.id,
      provider: this.provider,
      ...(entry.displayName ? { displayName: entry.displayName } : {}),
      pricing: this.#opts.pricing ?? LOCAL_PRICING,
      capabilities: {
        streaming: true,
        toolCalling: false,
        toolChoice: {
          auto: false,
          any: false,
          none: true,
          named: false,
        },
        structuredOutput: {
          jsonSchema: false,
          strictJsonSchema: false,
          native: false,
        },
        input: {
          text: true,
          image: false,
          document: false,
        },
        sampling: {
          temperature: true,
          topP: true,
          seed: false,
          stopSequences: true,
        },
        local: true,
      },
      metadata: entry.metadata ?? { source: entry.model },
      create: (opts?: ModelCreateOptions) => this.createModel(entry.id, opts),
    }));
  }
  createModel(id: string, opts: ModelCreateOptions = {}): Promise<Model> {
    const entry = (this.#opts.models ?? []).find((model) => model.id === id);
    if (!entry) throw new Error(`Local model "${id}" is not configured`);
    return local({
      ...this.#opts,
      ...opts,
      id,
      model: entry.model,
    });
  }
}
/**
 * Create a local provider for configured GGUF models.
 *
 * `listModels()` returns the static `models` entries supplied here. It does not
 * scan local directories or query Hugging Face. `createModel(id)` — or the
 * `create()` callback on a listed `ModelInfo` — opens the entry's GGUF source
 * through `local()` with the provider's shared options, and throws when `id`
 * was not configured.
 *
 * ```ts no_run
 * import { localProvider } from 'fino:ai/model/local';
 *
 * const provider = localProvider({
 *   cacheDir: '/tmp/fino-models',
 *   models: [
 *     {
 *       id: 'smol',
 *       model: {
 *         repo: 'bartowski/SmolLM2-135M-Instruct-GGUF',
 *         file: 'SmolLM2-135M-Instruct-Q2_K.gguf',
 *       },
 *       displayName: 'SmolLM2 135M',
 *     },
 *   ],
 * });
 *
 * const [info] = await provider.listModels();
 * const model = await info.create({ maxTokens: 128 });
 * ```
 */
export function localProvider(opts: LocalProviderOptions = {}): ModelProvider {
  return new LocalModelProvider(opts);
}
