/**
 * internal:llm/generate - token generation over a language model and its
 * vocabulary.
 *
 * A {@link Session} owns one sequence's key/value cache and remembers the
 * tokens in it, so a prompt that extends the previous one (the next turn of
 * a chat) only runs its new suffix. {@link Session.generate} prefills the
 * prompt in batches, then samples one token at a time, streaming text that
 * is valid UTF-8 and free of any stop sequence, and finishes on an
 * end-of-generation token, a stop sequence, the token limit, or a full
 * context. Cancellation is through an `AbortSignal`, checked between model
 * steps; a step itself is not interrupted.
 *
 * The model is anything with a {@link LanguageModel} shape, so the session
 * works for every architecture and backend, and tests can drive it with a
 * scripted model.
 *
 * @internal
 */
import { abortScope } from 'internal:abort';
import { Sampler, type SamplingOptions } from 'internal:llm/sampling';
import type { GgufVocab } from 'internal:llm/vocab';
import { StopMatcher } from 'internal:text/stop';

/** A sequence cache a {@link LanguageModel} appends to. */
export interface SequenceCache {
  readonly capacity: number;
  readonly length: number;
  truncate(length: number): void;
  dispose(): void;
}

/** The context a {@link Session} gets when none is requested, unless the model holds fewer. */
export const DEFAULT_CONTEXT_SIZE = 4096;

/** What {@link Session} needs of a model. */
export interface LanguageModel<C extends SequenceCache = SequenceCache> {
  readonly config: { readonly vocabSize: number };
  createCache(capacity: number): Promise<C>;
  /**
   * The capacity to use when the caller requested none: `preferred`, or
   * less when the model cannot hold that many positions. Without it,
   * `preferred` is used.
   */
  defaultContextSize?(preferred: number): number;
  /** Run `tokens` at the cache's next positions and return the last position's logits. */
  forward(cache: C, tokens: readonly number[]): Promise<Float32Array>;
}

/** Why generation ended. */
export type FinishReason = 'eog' | 'stop' | 'length' | 'context';

/** Options for {@link Session.generate}. */
export interface GenerateOptions extends SamplingOptions {
  /** Most tokens to generate. Default 512. */
  maxTokens?: number;
  /** Strings that end generation; the text is cut before the first one. */
  stop?: readonly string[];
  /** Stop at the vocabulary's end-of-generation tokens. Default true. */
  stopAtEog?: boolean;
  /** Cancels generation between model steps, rejecting with the signal's reason. */
  signal?: AbortSignal;
  /** Cancels generation after this many milliseconds with a `TimeoutError`. */
  timeoutMs?: number;
}

/** A finished generation. */
export interface GenerateResult {
  readonly text: string;
  readonly tokens: readonly number[];
  readonly finishReason: FinishReason;
  /** The stop sequence that ended generation, when `finishReason` is `'stop'`. */
  readonly stopSequence?: string;
  readonly promptTokens: number;
  /** Prompt tokens served from the cache instead of being run again. */
  readonly cachedTokens: number;
}

/** Options for {@link Session}. */
export interface SessionOptions {
  /**
   * Positions in the cache: the longest prompt plus completion. Default
   * {@link DEFAULT_CONTEXT_SIZE}, clamped by the model's
   * {@link LanguageModel.defaultContextSize}; a value given here is never
   * clamped, so one the model cannot hold fails.
   */
  contextSize?: number;
  /** Most prompt tokens per model step. Default 512. */
  batchSize?: number;
}

/** One sequence of a model: its cache and the tokens in it. */
export class Session<C extends SequenceCache = SequenceCache> {
  readonly model: LanguageModel<C>;
  readonly vocab: GgufVocab;
  readonly batchSize: number;
  readonly #cache: C;
  #tokens: number[] = [];
  #busy = false;
  #disposed = false;

  private constructor(model: LanguageModel<C>, vocab: GgufVocab, cache: C, batchSize: number) {
    this.model = model;
    this.vocab = vocab;
    this.#cache = cache;
    this.batchSize = batchSize;
  }

  static async create<C extends SequenceCache>(
    model: LanguageModel<C>,
    vocab: GgufVocab,
    options: SessionOptions = {},
  ): Promise<Session<C>> {
    const batchSize = options.batchSize ?? 512;
    if (!Number.isSafeInteger(batchSize) || batchSize <= 0) {
      throw new RangeError(`batchSize must be a positive integer; got ${batchSize}`);
    }
    if (vocab.tokens.length > model.config.vocabSize) {
      throw new RangeError(
        `the vocabulary has ${vocab.tokens.length} tokens but the model only ${model.config.vocabSize}`,
      );
    }
    const contextSize =
      options.contextSize ??
      model.defaultContextSize?.(DEFAULT_CONTEXT_SIZE) ??
      DEFAULT_CONTEXT_SIZE;
    const cache = await model.createCache(contextSize);
    return new Session(model, vocab, cache, batchSize);
  }

  get contextSize(): number {
    return this.#cache.capacity;
  }

  /** The prompt's tokens as the vocabulary encodes them, with BOS when the model wants it. */
  encode(text: string): number[] {
    const ids = this.vocab.tokenizer.encode(text, { addSpecialTokens: false }).ids;
    const { addBos, bosId, addEos, eosId } = this.vocab;
    return [
      ...(addBos && bosId !== null ? [bosId] : []),
      ...ids,
      ...(addEos && eosId !== null ? [eosId] : []),
    ];
  }

  /**
   * Generate after `prompt` (text, encoded with {@link encode}, or token
   * ids), calling `onText` with each piece of text as it becomes final.
   */
  async generate(
    prompt: string | readonly number[],
    options: GenerateOptions = {},
    onText?: (text: string) => void,
  ): Promise<GenerateResult> {
    if (this.#disposed) throw new Error('the session was disposed');
    if (this.#busy) throw new Error('the session is already generating');
    const maxTokens = options.maxTokens ?? 512;
    if (!Number.isSafeInteger(maxTokens) || maxTokens < 0) {
      throw new RangeError(`maxTokens must be a non-negative integer; got ${maxTokens}`);
    }
    const ids = typeof prompt === 'string' ? this.encode(prompt) : [...prompt];
    if (ids.length === 0) throw new RangeError('the prompt has no tokens');
    if (ids.length > this.contextSize) {
      throw new RangeError(
        `the prompt's ${ids.length} tokens exceed the ${this.contextSize}-token context`,
      );
    }
    const sampler = new Sampler(this.model.config.vocabSize, options);
    const stops = new StopMatcher(options.stop ?? []);
    const eog = options.stopAtEog === false ? new Set<number>() : new Set(this.vocab.eogIds);
    const scope = abortScope({ signal: options.signal, timeoutMs: options.timeoutMs });
    const signal = scope.signal;
    const decoder = new TextDecoder('utf-8', { fatal: false });
    const generated: number[] = [];
    let text = '';
    const emit = (piece: string) => {
      if (piece === '') return;
      text += piece;
      onText?.(piece);
    };
    this.#busy = true;
    try {
      signal.throwIfAborted();
      const cached = await this.#prefill(ids, signal);
      for (const id of ids) sampler.accept(id);
      let logits = cached.logits;
      let finishReason: FinishReason = 'length';
      let stopSequence: string | undefined;
      while (generated.length < maxTokens) {
        const token = sampler.sample(logits);
        if (eog.has(token)) {
          finishReason = 'eog';
          break;
        }
        sampler.accept(token);
        generated.push(token);
        const result = stops.push(decoder.decode(this.vocab.pieceBytes(token), { stream: true }));
        emit(result.text);
        if (result.stopped) {
          finishReason = 'stop';
          stopSequence = result.sequence;
          break;
        }
        if (generated.length === maxTokens) break;
        if (this.#tokens.length + 1 > this.contextSize) {
          finishReason = 'context';
          break;
        }
        signal.throwIfAborted();
        logits = await this.#step([token]);
      }
      if (finishReason !== 'stop') {
        const tail = stops.push(decoder.decode());
        emit(tail.text);
        if (tail.stopped) {
          finishReason = 'stop';
          stopSequence = tail.sequence;
        } else {
          emit(stops.flush());
        }
      }
      return {
        text,
        tokens: generated,
        finishReason,
        ...(stopSequence === undefined ? {} : { stopSequence }),
        promptTokens: ids.length,
        cachedTokens: cached.reused,
      };
    } finally {
      scope.dispose();
      this.#busy = false;
    }
  }

  /** Free the cache. */
  dispose(): void {
    if (this.#disposed) return;
    this.#disposed = true;
    this.#cache.dispose();
  }

  [Symbol.dispose](): void {
    this.dispose();
  }

  // Bring the cache to exactly `ids`, reusing the longest prefix already in it.
  // At least the last prompt token always runs, since its logits are needed.
  async #prefill(
    ids: number[],
    signal: AbortSignal,
  ): Promise<{ logits: Float32Array; reused: number }> {
    let reused = 0;
    const limit = Math.min(this.#tokens.length, ids.length - 1);
    while (reused < limit && this.#tokens[reused] === ids[reused]) reused++;
    this.#truncate(reused);
    let logits: Float32Array | null = null;
    for (let at = reused; at < ids.length; at += this.batchSize) {
      signal.throwIfAborted();
      logits = await this.#step(ids.slice(at, at + this.batchSize));
    }
    return { logits: logits!, reused };
  }

  async #step(tokens: number[]): Promise<Float32Array> {
    try {
      const logits = await this.model.forward(this.#cache, tokens);
      this.#tokens.push(...tokens);
      return logits;
    } catch (error) {
      // The cache may hold part of the step; forget everything after what is known.
      this.#truncate(Math.min(this.#tokens.length, this.#cache.length));
      throw error;
    }
  }

  #truncate(length: number): void {
    this.#tokens.length = length;
    if (this.#cache.length > length) this.#cache.truncate(length);
  }
}
