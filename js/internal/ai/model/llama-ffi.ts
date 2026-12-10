/**
 * internal:ai/model/llama-ffi — direct `libllama` and `libggml` FFI bindings
 * and struct marshaling for `fino:ai/model/local`.
 *
 * Symmetric with `internal:llm/engine`: this module implements the
 * `LocalLlamaBindings` contract by loading system `libllama` through
 * `fino:ffi`, marshaling by-value llama.cpp parameter structs, tokenizing
 * prompts, decoding batches, sampling tokens, detokenizing UTF-8 pieces
 * through `decodeGeneration()`, and releasing native model/context handles.
 *
 * Default library discovery probes `LLAMA_CPP_LIBRARY`, `FINO_LLAMA_LIBRARY`,
 * and conventional macOS/Linux library locations once at module evaluation
 * time and never throws when `libllama` is absent.
 *
 * @internal
 */
import type {
  LocalGenerateOptions,
  LocalGeneration,
  LocalLlamaBindings,
  LocalOpenOptions,
} from 'fino:ai/model/local';
import {
  dlopen,
  FfiCallback,
  Pointer,
  structType,
  type NativePointer,
  type NativeSymbolMap,
} from 'fino:ffi';
import { env, os } from 'fino:process';
import { encodeUtf8 } from 'internal:encoding';
import { libraryCandidates, loadFirst, openFirst } from 'internal:ffi/library';
import {
  decodeGeneration,
  selectContextReset,
  type ContextReset,
} from 'internal:ai/model/local-runtime';

const DEFAULT_CONTEXT_SIZE = 4096;
const DEFAULT_TEMPERATURE = 0.8;
const DEFAULT_TOP_K = 40;
const DEFAULT_TOP_P = 0.95;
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
} satisfies NativeSymbolMap;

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
} satisfies NativeSymbolMap;

type LlamaSymbols = Record<keyof typeof LLAMA_SYMBOLS, (...args: any[]) => any>;
type GgmlSymbols = Record<keyof typeof GGML_SYMBOLS, (...args: any[]) => any>;

let silentLogCallback: InstanceType<typeof FfiCallback> | null = null;

class FfiLlamaBindings implements LocalLlamaBindings {
  readonly handlesStopSequences = true;
  #lib: LlamaSymbols;
  #ggml: GgmlSymbols | null = null;
  #libraryPath: string;
  #resetContext: ContextReset | null;
  #backendInitialized = false;

  constructor(lib: ReturnType<typeof dlopen>, libraryPath: string) {
    this.#lib = lib.symbols as LlamaSymbols;
    this.#libraryPath = libraryPath;
    this.#resetContext = selectContextReset(
      (symbols) => dlopen(libraryPath, symbols as never) as never,
    );
  }

  async open(path: string, options: LocalOpenOptions): Promise<ArrayBuffer> {
    this.#initBackend();
    const modelParams = this.#lib.llama_model_default_params() as ArrayBuffer;
    LlamaModelParams.set(modelParams, 'n_gpu_layers', options.gpuLayers);
    const contextParams = this.#lib.llama_context_default_params() as ArrayBuffer;
    LlamaContextParams.set(contextParams, 'n_ctx', options.contextSize ?? DEFAULT_CONTEXT_SIZE);
    LlamaContextParams.set(contextParams, 'n_batch', options.batchSize);
    LlamaContextParams.set(contextParams, 'n_threads', options.threads);
    LlamaContextParams.set(contextParams, 'n_threads_batch', options.threads);
    const model = (await this.#lib.llama_model_load_from_file(
      cstring(path),
      modelParams,
    )) as ArrayBuffer | null;
    if (model === null) throw new Error('llama.cpp model open failed');
    const ctx = (await this.#lib.llama_init_from_model(model, contextParams)) as ArrayBuffer | null;
    if (ctx === null) {
      this.#lib.llama_model_free(model);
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
    const vocab = this.#lib.llama_model_get_vocab(model) as ArrayBuffer | null;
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
      const nBatch = Math.max(1, Number(this.#lib.llama_n_batch(ctx)) || 1);
      for (let offset = 0; offset < promptTokens.length; offset += nBatch) {
        const chunk = promptTokens.slice(offset, offset + nBatch);
        promptBatch = this.#makeBatch(chunk, offset, offset + chunk.length >= promptTokens.length);
        const promptRc = Number(await this.#lib.llama_decode(ctx, promptBatch));
        this.#lib.llama_batch_free(promptBatch);
        promptBatch = null;
        if (promptRc < 0) throw new Error(`llama.cpp prompt decode failed with code ${promptRc}`);
      }
      let pos = promptTokens.length;
      let previous: number | null = null;
      const stepper = {
        next: async (): Promise<Uint8Array | null> => {
          if (previous !== null) {
            this.#lib.llama_sampler_accept(sampler, previous);
            tokenBatch = this.#makeBatch([previous], pos, true);
            const rc = Number(await this.#lib.llama_decode(ctx, tokenBatch));
            this.#lib.llama_batch_free(tokenBatch);
            tokenBatch = null;
            if (rc < 0) throw new Error(`llama.cpp decode failed with code ${rc}`);
            pos++;
          }
          const next = Number(this.#lib.llama_sampler_sample(sampler, ctx, -1));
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
      if (tokenBatch !== null) this.#lib.llama_batch_free(tokenBatch);
      if (promptBatch !== null) this.#lib.llama_batch_free(promptBatch);
      this.#lib.llama_sampler_free(sampler);
    }
  }

  close(handle: unknown): void {
    const { model, ctx } = unpackHandles(handle as ArrayBuffer);
    this.#lib.llama_free(ctx);
    this.#lib.llama_model_free(model);
  }

  #initBackend(): void {
    if (this.#backendInitialized) return;
    installLlamaLogSilencer(this.#lib);
    this.#ggml = tryOpenGgml(this.#libraryPath);
    if (this.#ggml !== null) {
      installGgmlLogSilencer(this.#ggml);
      if (!loadPreferredGgmlBackends(this.#ggml, this.#libraryPath)) {
        this.#ggml.ggml_backend_load_all();
      }
    }
    this.#lib.llama_backend_init();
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
        this.#lib.llama_tokenize(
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
      const rc = Number(this.#lib.llama_token_to_piece(vocab, token, out, capacity, 0, true));
      if (rc >= 0) return out.subarray(0, rc);
      capacity = Math.max(capacity * 2, -rc);
    }
  }

  #isEog(vocab: ArrayBuffer, token: number): boolean {
    return Boolean(this.#lib.llama_vocab_is_eog(vocab, token));
  }

  #createSampler(options: LocalGenerateOptions): ArrayBuffer {
    const params = this.#lib.llama_sampler_chain_default_params() as ArrayBuffer;
    const chain = this.#lib.llama_sampler_chain_init(params) as ArrayBuffer | null;
    if (chain === null) throw new Error('llama.cpp sampler creation failed');
    const temperature = options.temperature ?? DEFAULT_TEMPERATURE;
    if (temperature <= 0) {
      this.#lib.llama_sampler_chain_add(chain, this.#lib.llama_sampler_init_greedy());
      return chain;
    }
    const topK = options.topK ?? DEFAULT_TOP_K;
    if (topK > 0) {
      this.#lib.llama_sampler_chain_add(chain, this.#lib.llama_sampler_init_top_k(topK));
    }
    const topP = options.topP ?? DEFAULT_TOP_P;
    if (topP > 0 && topP < 1) {
      this.#lib.llama_sampler_chain_add(chain, this.#lib.llama_sampler_init_top_p(topP, 1));
    }
    this.#lib.llama_sampler_chain_add(chain, this.#lib.llama_sampler_init_temp(temperature));
    this.#lib.llama_sampler_chain_add(chain, this.#lib.llama_sampler_init_dist(LLAMA_DEFAULT_SEED));
    return chain;
  }

  #makeBatch(tokens: number[], startPos: number, logitsLast: boolean): ArrayBuffer {
    const batch = this.#lib.llama_batch_init(tokens.length, 0, 1) as ArrayBuffer;
    LlamaBatch.set(batch, 'n_tokens', tokens.length);
    const tokenPtr = LlamaBatch.get(batch, 'token') as NativePointer;
    const posPtr = LlamaBatch.get(batch, 'pos') as NativePointer;
    const nSeqIdPtr = LlamaBatch.get(batch, 'n_seq_id') as NativePointer;
    const seqIdPtr = LlamaBatch.get(batch, 'seq_id') as NativePointer;
    const logitsPtr = LlamaBatch.get(batch, 'logits') as NativePointer;
    for (let i = 0; i < tokens.length; i++) {
      Pointer.writeI32(tokenPtr, i * 4, tokens[i]!);
      Pointer.writeI32(posPtr, i * 4, startPos + i);
      Pointer.writeI32(nSeqIdPtr, i * 4, 1);
      const seqSlot = Pointer.readPointer(seqIdPtr, i * POINTER_SIZE) as NativePointer;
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
  const outPtr = Pointer.of(out) as NativePointer;
  Pointer.writePointer(outPtr, 0, model as unknown as NativePointer);
  Pointer.writePointer(outPtr, 8, ctx as unknown as NativePointer);
  return out;
}

function unpackHandles(handle: ArrayBuffer): {
  model: ArrayBuffer;
  ctx: ArrayBuffer;
} {
  const ptr = Pointer.of(handle) as NativePointer;
  return {
    model: Pointer.readPointer(ptr, 0) as unknown as ArrayBuffer,
    ctx: Pointer.readPointer(ptr, 8) as unknown as ArrayBuffer,
  };
}

function getSilentLogCallback(): InstanceType<typeof FfiCallback> {
  silentLogCallback ??= new FfiCallback(
    {
      parameters: ['i32', 'pointer', 'pointer'],
      result: 'void',
    },
    () => {},
  );
  return silentLogCallback;
}

function installLlamaLogSilencer(lib: LlamaSymbols): void {
  lib.llama_log_set(getSilentLogCallback().pointer, Pointer.null());
}

function installGgmlLogSilencer(ggml: GgmlSymbols): void {
  ggml.ggml_log_set(getSilentLogCallback().pointer, Pointer.null());
}

function candidateLibraryPaths(): string[] {
  return [...new Set(libraryCandidates('llama', os, env) as string[])];
}

function candidateGgmlPaths(llamaPath: string): string[] {
  const paths: string[] = [];
  const slash = llamaPath.lastIndexOf('/');
  if (slash >= 0) {
    paths.push(
      `${llamaPath.slice(0, slash)}/libggml.dylib`,
      `${llamaPath.slice(0, slash)}/libggml.so`,
    );
  }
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

function loadPreferredGgmlBackends(ggml: GgmlSymbols, llamaPath: string): boolean {
  let loaded = false;
  for (const path of candidateGgmlBackendPaths(llamaPath)) {
    try {
      const reg = ggml.ggml_backend_load(cstring(path)) as ArrayBuffer | null;
      if (reg !== null) loaded = true;
    } catch {}
  }
  return loaded;
}

function tryOpenGgml(llamaPath: string): GgmlSymbols | null {
  const lib = openFirst(candidateGgmlPaths(llamaPath), GGML_SYMBOLS)?.value ?? null;
  return lib ? (lib.symbols as GgmlSymbols) : null;
}

/**
 * Attempt to open a system `libllama` shared library at `path` and return
 * direct FFI bindings, or `null` if the library cannot be opened.
 */
export function openLlamaBindings(path: string): LocalLlamaBindings | null {
  try {
    return new FfiLlamaBindings(dlopen(path, LLAMA_SYMBOLS), path);
  } catch {
    return null;
  }
}

/**
 * Default system `libllama` bindings discovered at module evaluation time, or
 * `null` when no candidate library could be opened.
 */
export const defaultLlamaBindings: LocalLlamaBindings | null =
  loadFirst(candidateLibraryPaths(), openLlamaBindings)?.value ?? null;
