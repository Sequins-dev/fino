/**
 * internal:ai/model/local-runtime — engine-side helpers for local models.
 *
 * `decodeGeneration()` turns a stream of token byte pieces into text. It is
 * independent of the engine: llama.cpp feeds it today and any other token
 * generator can feed it the same way. Tokens do not align with UTF-8 code
 * points (a multibyte character is often split across tokens), so pieces go
 * through one streaming `TextDecoder` per generation and only complete code
 * points are ever emitted or matched against stop sequences.
 *
 * `selectContextReset()` picks the libllama call that clears a context's KV
 * memory between generations, across the API generations libllama has had.
 *
 * @internal
 */

/** Yields the bytes of each generated token, or `null` at end of generation. */
export interface TokenStepper {
  next(): Promise<Uint8Array | null>;
}

/** Options for `decodeGeneration()`. */
export interface DecodeGenerationOptions {
  /** Most tokens to read from the stepper. */
  maxTokens: number;
  /** Text that ends generation; the match is trimmed from the result. */
  stopSequences: string[];
  /** Checked before each token; aborting rejects with its reason. */
  signal?: AbortSignal | undefined;
  /** Receives each newly complete piece of text, in order. */
  onPiece?: ((piece: string) => void) | undefined;
}

/** Text and accounting for one decoded generation. */
export interface DecodedGeneration {
  text: string;
  outputTokens: number;
  stopReason: 'end_turn' | 'max_tokens' | 'stop_sequence';
}

/** Cut `text` at the first occurrence of any non-empty stop sequence. */
export function trimAtStop(text: string, stopSequences: string[]): string {
  let end = text.length;
  for (const stop of stopSequences) {
    if (stop === '') continue;
    const at = text.indexOf(stop);
    if (at >= 0 && at < end) end = at;
  }
  return text.slice(0, end);
}

/**
 * Read tokens from `stepper` until it ends, a stop sequence appears, or
 * `maxTokens` is reached, decoding their bytes as one UTF-8 stream.
 */
export async function decodeGeneration(
  stepper: TokenStepper,
  options: DecodeGenerationOptions,
): Promise<DecodedGeneration> {
  const decoder = new TextDecoder('utf-8');
  const stops = options.stopSequences.filter((stop) => stop !== '');
  let text = '';
  let outputTokens = 0;
  let stopReason: DecodedGeneration['stopReason'] = 'max_tokens';
  for (let i = 0; i < options.maxTokens; i++) {
    options.signal?.throwIfAborted();
    const bytes = await stepper.next();
    if (bytes === null) {
      stopReason = 'end_turn';
      break;
    }
    outputTokens++;
    const piece = decoder.decode(bytes, { stream: true });
    if (piece === '') continue;
    text += piece;
    options.onPiece?.(piece);
    if (stops.some((stop) => text.includes(stop))) {
      stopReason = 'stop_sequence';
      break;
    }
  }
  if (stopReason !== 'stop_sequence') {
    // Bytes of a code point cut off at the end decode to U+FFFD.
    const tail = decoder.decode();
    if (tail !== '') {
      text += tail;
      options.onPiece?.(tail);
    }
  }
  return { text: trimAtStop(text, stops), outputTokens, stopReason };
}

/** A dlopen-like function that binds `symbols` or throws when one is missing. */
export type SymbolOpener = (symbols: Record<string, unknown>) => {
  symbols: Record<string, ((...args: unknown[]) => unknown) | undefined>;
};

/** Clears one context's KV memory so the next prompt can start at position 0. */
export type ContextReset = (ctx: unknown) => void;

/**
 * The newest available way to clear a llama.cpp context's KV memory:
 * `llama_memory_clear` (current), then `llama_kv_self_clear`, then
 * `llama_kv_cache_clear` (the oldest). Returns `null` when the library has
 * none, in which case a context can serve only one generation.
 */
export function selectContextReset(open: SymbolOpener): ContextReset | null {
  try {
    const memory = open({
      llama_get_memory: { parameters: ['pointer'], result: 'pointer' },
      llama_memory_clear: { parameters: ['pointer', 'bool'], result: 'void' },
    }).symbols;
    return (ctx) => {
      const handle = memory.llama_get_memory!(ctx);
      if (handle !== null) memory.llama_memory_clear!(handle, true);
    };
  } catch {}
  for (const name of ['llama_kv_self_clear', 'llama_kv_cache_clear']) {
    try {
      const clear = open({ [name]: { parameters: ['pointer'], result: 'void' } }).symbols[name]!;
      return (ctx) => void clear(ctx);
    } catch {}
  }
  return null;
}
