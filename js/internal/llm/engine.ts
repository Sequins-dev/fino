/**
 * internal:llm/engine - local GGUF models on the tensor engine, behind the
 * binding contract `fino:ai/model/local` already drives llama.cpp through.
 *
 * `open` reads the file's vocabulary and llama-family weights onto a
 * `cpu-simd` device and starts a {@link Session}; `generate` runs one prompt
 * through it with the same sampling defaults, stop handling, and stop
 * reasons as the llama.cpp binding; `close` releases the device and the file.
 * A session keeps its cache between generations, so a prompt that extends the
 * previous one only runs its new tokens.
 *
 * @internal
 */
import type {
  LocalGenerateOptions,
  LocalGeneration,
  LocalLlamaBindings,
  LocalOpenOptions,
} from 'fino:ai/model/local';
import { openGguf, type GgufFile } from 'fino:format/gguf';
import { Session, type FinishReason } from 'internal:llm/generate';
import { DecoderModel } from 'internal:llm/decoder';
import { ggufVocab } from 'internal:llm/vocab';
import { reactorPoolStats } from 'internal:scheduler-native';
import { CpuSimdBackend } from 'internal:tensor/cpu-simd';

/** The llama.cpp binding's sampling defaults, so both engines sample alike. */
const DEFAULT_TEMPERATURE = 0.8;
const DEFAULT_TOP_K = 40;
const DEFAULT_TOP_P = 0.95;
/** Most threads `threads: 0` picks; products stop scaling past a few on the reactor pool. */
const AUTO_THREADS = 4;

interface Handle {
  readonly file: GgufFile;
  readonly backend: CpuSimdBackend;
  readonly model: DecoderModel;
  readonly session: Session;
}

const STOP_REASONS: Record<FinishReason, LocalGeneration['stopReason']> = {
  eog: 'end_turn',
  stop: 'stop_sequence',
  length: 'max_tokens',
  context: 'max_tokens',
};

/** Threads for `requested`, where 0 picks a count from the reactor pool's size. */
export function engineThreads(
  requested: number,
  poolWorkers = reactorPoolStats()?.workers ?? 1,
): number {
  if (!Number.isSafeInteger(requested) || requested < 0) {
    throw new RangeError(`threads must be a non-negative whole number, not ${requested}`);
  }
  if (requested > 0) return requested;
  return Math.max(1, Math.min(AUTO_THREADS, poolWorkers - 1));
}

/**
 * `topK` as the llama.cpp binding applies it, in the form the sampler takes
 * (`0` keeps every token). That binding adds its top-k stage only for a
 * positive value and passes it as an `i32`, which truncates toward zero, so
 * `2.5` keeps 2 tokens and `0.5` keeps all. Zero, negative, NaN, and values
 * too large for an `i32` (which keep at least the whole vocabulary) keep all.
 */
export function engineTopK(topK: number = DEFAULT_TOP_K): number {
  if (!(topK > 0) || topK >= 2 ** 31) return 0;
  return Math.trunc(topK);
}

/**
 * `topP` as the llama.cpp binding applies it, in the form the sampler takes
 * (`1` keeps every token). That binding adds its top-p stage only for a value
 * strictly inside (0, 1); anything else, NaN included, disables it.
 */
export function engineTopP(topP: number = DEFAULT_TOP_P): number {
  return topP > 0 && topP < 1 ? topP : 1;
}

/** Bindings that run GGUF models on the tensor engine. */
export function finoEngineBindings(): LocalLlamaBindings {
  return {
    handlesStopSequences: true,
    async open(path: string, options: LocalOpenOptions): Promise<Handle> {
      if (options.gpuLayers !== 0) {
        throw new RangeError('the fino engine runs on the CPU for now; gpuLayers must be 0');
      }
      const file = await openGguf(path);
      let backend: CpuSimdBackend | null = null;
      let model: DecoderModel | null = null;
      try {
        const vocab = ggufVocab(file.metadata);
        backend = new CpuSimdBackend(0, { threads: engineThreads(options.threads) });
        model = await DecoderModel.load(file, backend);
        // Without a requested size the session picks its default, clamped to a
        // sliding window shorter than it (Phi-3-mini's 2047).
        const { contextSize } = options;
        if (contextSize !== undefined && contextSize > model.maxCacheCapacity) {
          throw new RangeError(
            `contextSize ${contextSize} exceeds the model's ${model.maxCacheCapacity}-position ` +
              'sliding window; pass a smaller contextSize or omit it to use the window',
          );
        }
        const session = await Session.create(model, vocab, {
          ...(contextSize === undefined ? {} : { contextSize }),
          batchSize: options.batchSize,
        });
        return { file, backend, model, session };
      } catch (error) {
        model?.dispose();
        backend?.dispose();
        await file.close();
        throw error;
      }
    },

    async generate(
      handle: unknown,
      prompt: string,
      options: LocalGenerateOptions,
    ): Promise<LocalGeneration> {
      const { session } = handle as Handle;
      const result = await session.generate(
        prompt,
        {
          maxTokens: options.maxTokens,
          temperature: options.temperature ?? DEFAULT_TEMPERATURE,
          topK: engineTopK(options.topK),
          topP: engineTopP(options.topP),
          // The llama.cpp binding's chain has no min-p stage.
          minP: 0,
          stop: options.stopSequences,
          ...(options.signal ? { signal: options.signal } : {}),
        },
        options.onPiece,
      );
      return {
        text: result.text,
        promptTokens: result.promptTokens,
        outputTokens: result.tokens.length,
        stopReason: STOP_REASONS[result.finishReason],
      };
    },

    close(handle: unknown): Promise<void> {
      const { file, backend, model, session } = handle as Handle;
      session.dispose();
      model.dispose();
      backend.dispose();
      return file.close();
    },
  };
}
