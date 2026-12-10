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
  ModelCapabilities,
  ModelCreateOptions,
  ModelInfo,
  ModelProvider,
  ModelStream,
  StreamEvent,
} from 'fino:ai/model';
import type { Pricing } from 'fino:ai/context';
import { ModelStreamImpl } from 'internal:ai/shared';
import { defaultLlamaBindings, openLlamaBindings } from 'internal:ai/model/llama-ffi';
import { Held } from 'internal:concurrency/held';
import { SerialExecutor } from 'internal:serial-executor';
import { StopMatcher } from 'internal:text/stop';
import type { HubClient } from 'fino:model/hub';
import { modelSourceId, resolveModelFile, type ModelFileSource } from 'internal:model/source';
import { Channel } from 'fino:stream';
const DEFAULT_CONTEXT_SIZE = 4096;
const DEFAULT_MAX_TOKENS = 512;
/** How long close() waits for an aborted generation to return, by default. */
const CLOSE_TIMEOUT_MS = 30_000;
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
  close(handle: unknown): void | Promise<void>;
  /**
   * True when `generate()` already gates `onPiece` through `StopMatcher`, so
   * `LocalLlamaModel.stream()` can emit pieces directly without double gating.
   */
  readonly handlesStopSequences?: boolean;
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
/**
 * Whether the default libllama was found during module evaluation.
 *
 * This boolean only reflects the default lookup paths. Passing
 * `libraryPath` to `local()` can still succeed when this is `false`.
 */
export const hasLlamaCpp = defaultLlamaBindings !== null;
function requireBindings(opts: LocalModelOptions): LocalLlamaBindings {
  if (opts.bindings) return opts.bindings;
  if (opts.libraryPath) {
    const explicit = openLlamaBindings(opts.libraryPath);
    if (explicit) return explicit;
    throw new LocalModelLibraryError(`Unable to load libllama at ${opts.libraryPath}`, {
      libraryPath: opts.libraryPath,
    });
  }
  if (defaultLlamaBindings) return defaultLlamaBindings;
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
function localCapabilities(): ModelCapabilities {
  return {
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
      audio: false,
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
  readonly capabilities: ModelCapabilities = localCapabilities();
  readonly pricing: Pricing;
  readonly dimensions = 0;
  #bindings: LocalLlamaBindings;
  #held: Held<unknown>;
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
  #released: Promise<void> | null = null;
  #closeTimeout: number;
  constructor(id: string, bindings: LocalLlamaBindings, handle: unknown, opts: LocalModelOptions) {
    this.id = id;
    this.#closeTimeout = opts.closeTimeout ?? CLOSE_TIMEOUT_MS;
    this.name = id;
    this.pricing = opts.pricing ?? LOCAL_PRICING;
    this.#bindings = bindings;
    this.#held = new Held(handle, (owned) => this.#bindings.close(owned));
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
      const stops = self.#stopSequences(req);
      const matcher =
        !self.#bindings.handlesStopSequences && stops.length > 0 ? new StopMatcher(stops) : null;
      let emitted = '';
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
          let text: string;
          if (matcher) {
            if (matcher.stopped) continue;
            text = matcher.push(piece).text;
          } else {
            text = piece;
          }
          if (text) {
            emitted += text;
            yield { type: 'text_delta', index: 0, text };
          }
        }
        const result = await run;
        const generation: LocalGeneration =
          typeof result === 'string'
            ? { text: result, promptTokens: 0, outputTokens: 0, stopReason: 'end_turn' }
            : result;
        const flushed = matcher && !matcher.stopped ? matcher.flush() : '';
        if (flushed && generation.text.startsWith(emitted + flushed)) {
          emitted += flushed;
          yield { type: 'text_delta', index: 0, text: flushed };
        }
        if (generation.text.startsWith(emitted) && generation.text.length > emitted.length) {
          yield { type: 'text_delta', index: 0, text: generation.text.slice(emitted.length) };
        }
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
    for (const controller of this.#active) controller.abort(this.#closedError());
    const drained = this.#held.whenReleased();
    this.#held.close();
    void this.#generations.close();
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
      drained.then(
        () => {
          clearTimeout(timer);
          resolve();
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
    if (this.#held.closed) throw this.#closedError();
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
    return await this.#generations.run(async () => {
      // Work queued before close() must not reach a context being released.
      if (this.#held.closed) throw this.#closedError();
      this.#held.use();
      try {
        return await this.#bindings.generate(this.#held.handle, prompt, options);
      } finally {
        this.#held.done();
      }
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
      capabilities: localCapabilities(),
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
