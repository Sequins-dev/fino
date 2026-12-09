/**
 * internal:llm/vocab - a GGUF model's vocabulary as a `fino:text/tokenizer`.
 *
 * GGUF stores a tokenizer as metadata: `tokenizer.ggml.model` names the
 * algorithm, `tokens`, `scores`, `token_type`, and `merges` carry the
 * vocabulary, and `tokenizer.ggml.pre` names the pre-tokenizer llama.cpp
 * applies. This module translates that into the Hugging Face tokenizer spec
 * `fino:text/tokenizer` already implements, so the tokenizer itself stays
 * independent of GGUF:
 *
 * - `gpt2` is byte-level BPE over `tokenizer.ggml.merges`, split first by the
 *   regexes llama.cpp uses for the named pre-tokenizer.
 * - `llama` is SentencePiece BPE with byte fallback. SentencePiece merges the
 *   adjacent pair whose result scores highest; ranking every pair of pieces
 *   that concatenates to another piece by that piece's score gives BPE merges
 *   with the same outcome, which is how Hugging Face's `LlamaConverter` does it.
 *
 * Control tokens, user-defined tokens, and the end-of-generation tokens
 * llama.cpp recognizes by name become added tokens, matched before the model
 * runs. GGUF stores no per-token strip attributes, only `token_type`, so the
 * lstrip/rstrip flags follow llama.cpp's per-model rules (see
 * {@link stripRules}).
 *
 * The SentencePiece space prefix follows the Hugging Face tokenizer the GGUF
 * was converted from. The converter writes `tokenizer.ggml.add_space_prefix`
 * for a Llama-family model only when its `tokenizer_config.json` sets
 * `add_prefix_space`, which makes Hugging Face use a non-legacy `Metaspace`
 * that prefixes only the start of the input, and only when it does not
 * already begin with a space. Without the key, every text segment, including
 * one that follows a special token, gets the prefix, as in the legacy
 * normalizer and in llama.cpp. llama.cpp applies the legacy rule to both, so
 * for vocabularies such as Mistral v0.3's it differs from Hugging Face; this
 * module keeps the Hugging Face ids the model was trained on.
 *
 * @internal
 */
import {
  byteAlphabet,
  Tokenizer,
  type AddedTokenSpec,
  type TokenizerSpec,
} from 'fino:text/tokenizer';
import type { GgufValue } from '../format/gguf/container.ts';

/** `tokenizer.ggml.token_type` values, as llama.cpp defines them. */
export const TOKEN_TYPE = Object.freeze({
  normal: 1,
  unknown: 2,
  control: 3,
  userDefined: 4,
  unused: 5,
  byte: 6,
});

// llama.cpp treats these as end of generation whatever their declared type.
const EOG_TEXTS = new Set([
  '<|eot_id|>',
  '<|im_end|>',
  '<|end|>',
  '<end_of_turn>',
  '<|endoftext|>',
  '<|eom_id|>',
  '<EOT>',
  '_<EOT>',
  '<|end_of_text|>',
  '<end_of_utterance>',
]);
// The first of these present names the end-of-turn token when the metadata does not.
const EOT_TEXTS = [
  '<|eot_id|>',
  '<|im_end|>',
  '<|end|>',
  '<end_of_turn>',
  '<|endoftext|>',
  '<EOT>',
  '_<EOT>',
  '<｜end▁of▁sentence｜>',
  '<end_of_utterance>',
];

const CONTRACTIONS = "(?:'[sS]|'[tT]|'[rR][eE]|'[vV][eE]|'[mM]|'[lL][lL]|'[dD])";
const LLAMA3_PATTERN = `${CONTRACTIONS}|[^\\r\\n\\p{L}\\p{N}]?\\p{L}+|\\p{N}{1,3}| ?[^\\s\\p{L}\\p{N}]+[\\r\\n]*|\\s*[\\r\\n]+|\\s+(?!\\S)|\\s+`;
const QWEN2_PATTERN = `${CONTRACTIONS}|[^\\r\\n\\p{L}\\p{N}]?\\p{L}+|\\p{N}| ?[^\\s\\p{L}\\p{N}]+[\\r\\n]*|\\s*[\\r\\n]+|\\s+(?!\\S)|\\s+`;

const BYTE_LEVEL_REGEX = {
  type: 'ByteLevel',
  add_prefix_space: false,
  trim_offsets: true,
  use_regex: true,
};
const BYTE_LEVEL_BYTES = {
  type: 'ByteLevel',
  add_prefix_space: false,
  trim_offsets: true,
  use_regex: false,
};
const isolated = (pattern: string) => ({
  type: 'Sequence',
  pretokenizers: [
    { type: 'Split', pattern: { Regex: pattern }, behavior: 'Isolated', invert: false },
    BYTE_LEVEL_BYTES,
  ],
});

interface PreTokenizerFamily {
  readonly names: readonly string[];
  readonly spec: { readonly type: string; readonly [key: string]: unknown };
  /** Ranked merges never split a word that is already a token. */
  readonly ignoreMerges: boolean;
  readonly addBos: boolean;
}

// The `tokenizer.ggml.pre` values llama.cpp maps onto each of its regex sets.
const PRE_TOKENIZERS: readonly PreTokenizerFamily[] = [
  {
    names: [
      'default',
      'gpt-2',
      'phi-2',
      'jina-es',
      'jina-de',
      'jina-v1-en',
      'jina-v2-es',
      'jina-v2-de',
      'jina-v2-code',
      'olmo',
    ],
    spec: BYTE_LEVEL_REGEX,
    ignoreMerges: false,
    addBos: false,
  },
  {
    names: ['llama3', 'llama-v3', 'llama-bpe', 'falcon3', 'pixtral'],
    spec: isolated(LLAMA3_PATTERN),
    ignoreMerges: true,
    addBos: true,
  },
  {
    names: ['dbrx', 'smaug-bpe'],
    spec: isolated(LLAMA3_PATTERN),
    ignoreMerges: false,
    addBos: false,
  },
  {
    names: ['qwen2', 'deepseek-r1-qwen', 'megrez'],
    spec: isolated(QWEN2_PATTERN),
    ignoreMerges: false,
    addBos: false,
  },
  {
    names: ['starcoder', 'refact', 'command-r', 'smollm', 'codeshell', 'exaone', 'minerva-7b'],
    spec: {
      type: 'Sequence',
      pretokenizers: [{ type: 'Digits', individual_digits: true }, BYTE_LEVEL_REGEX],
    },
    ignoreMerges: false,
    addBos: false,
  },
];

/** The `tokenizer.ggml.pre` values this module can tokenize for. */
export const SUPPORTED_PRE_TOKENIZERS: readonly string[] = PRE_TOKENIZERS.flatMap(
  (family) => family.names,
);

/** A GGUF vocabulary: the tokenizer plus the ids and flags generation needs. */
export interface GgufVocab {
  /** `tokenizer.ggml.model`. */
  readonly model: 'gpt2' | 'llama';
  /** `tokenizer.ggml.pre`, or `null` for SentencePiece vocabularies. */
  readonly pre: string | null;
  readonly tokens: readonly string[];
  readonly tokenTypes: Int32Array;
  readonly bosId: number | null;
  readonly eosId: number | null;
  readonly eotId: number | null;
  readonly unkId: number | null;
  readonly padId: number | null;
  /** Whether encoding a prompt prepends the BOS token. */
  readonly addBos: boolean;
  /** Whether encoding a prompt appends the EOS token. */
  readonly addEos: boolean;
  /** Tokens that end generation. */
  readonly eogIds: ReadonlySet<number>;
  /** `tokenizer.chat_template`, if the model ships one. */
  readonly chatTemplate: string | null;
  /** The spec the tokenizer was built from; structured-cloneable. */
  readonly spec: TokenizerSpec;
  readonly tokenizer: Tokenizer;
  /**
   * The bytes a token contributes to generated text, as llama.cpp's
   * `token_to_piece` renders them. Control and unknown tokens render their text
   * only when `special` is set; unused tokens render nothing. A multi-byte character may span tokens, so decode the
   * concatenation with a streaming `TextDecoder`.
   */
  pieceBytes(id: number, special?: boolean): Uint8Array;
}

function fail(message: string): never {
  throw new TypeError(`GGUF vocabulary: ${message}`);
}

function stringArray(
  metadata: ReadonlyMap<string, GgufValue>,
  key: string,
  required: true,
): readonly string[];
function stringArray(
  metadata: ReadonlyMap<string, GgufValue>,
  key: string,
  required: false,
): readonly string[] | null;
function stringArray(metadata: ReadonlyMap<string, GgufValue>, key: string, required: boolean) {
  const value = metadata.get(key);
  if (value === undefined) return required ? fail(`${key} is missing`) : null;
  if (!Array.isArray(value) || value.some((item) => typeof item !== 'string'))
    fail(`${key} must be a string array`);
  return value as readonly string[];
}

function numberArray(
  metadata: ReadonlyMap<string, GgufValue>,
  key: string,
  length: number,
): ArrayLike<number> | null {
  const value = metadata.get(key);
  if (value === undefined) return null;
  if (
    !ArrayBuffer.isView(value) ||
    value instanceof BigInt64Array ||
    value instanceof BigUint64Array
  ) {
    fail(`${key} must be a numeric array`);
  }
  const array = value as unknown as ArrayLike<number>;
  if (array.length !== length) fail(`${key} has ${array.length} entries for ${length} tokens`);
  return array;
}

function integer(metadata: ReadonlyMap<string, GgufValue>, key: string): number | null {
  const value = metadata.get(key);
  if (value === undefined) return null;
  const n = typeof value === 'bigint' ? Number(value) : value;
  if (typeof n !== 'number' || !Number.isInteger(n)) fail(`${key} must be an integer`);
  return n;
}

function flag(metadata: ReadonlyMap<string, GgufValue>, key: string): boolean | null {
  const value = metadata.get(key);
  if (value === undefined) return null;
  if (typeof value !== 'boolean') fail(`${key} must be a boolean`);
  return value;
}

/**
 * Ranked SentencePiece merges: every split of a piece into two pieces, by the
 * score of the piece they form, highest first. Ties keep vocabulary order and,
 * within one piece, order by the ids of its halves, as `LlamaConverter` does.
 */
export function sentencePieceMerges(
  tokens: readonly string[],
  scores: ArrayLike<number>,
): [string, string][] {
  const ids = new Map<string, number>();
  for (let id = 0; id < tokens.length; id++) ids.set(tokens[id]!, id);
  const merges: { left: string; right: string; score: number }[] = [];
  for (let id = 0; id < tokens.length; id++) {
    const chars = Array.from(tokens[id]!);
    const local: { left: string; right: string; leftId: number; rightId: number }[] = [];
    for (let at = 1; at < chars.length; at++) {
      const left = chars.slice(0, at).join('');
      const right = chars.slice(at).join('');
      const leftId = ids.get(left);
      const rightId = ids.get(right);
      if (leftId !== undefined && rightId !== undefined)
        local.push({ left, right, leftId, rightId });
    }
    local.sort((a, b) => a.leftId - b.leftId || a.rightId - b.rightId);
    for (const pair of local)
      merges.push({ left: pair.left, right: pair.right, score: scores[id]! });
  }
  // Array.prototype.sort is stable, so equal scores keep the order built above.
  merges.sort((a, b) => b.score - a.score);
  return merges.map((merge) => [merge.left, merge.right]);
}

function vocabObject(tokens: readonly string[]): Record<string, number> {
  // A null prototype keeps a token spelled `__proto__` an ordinary key.
  const vocab = Object.create(null) as Record<string, number>;
  for (let id = 0; id < tokens.length; id++) vocab[tokens[id]!] = id;
  return vocab;
}

function postProcessor(
  bosId: number | null,
  eosId: number | null,
  addBos: boolean,
  addEos: boolean,
  tokens: readonly string[],
) {
  const bos = addBos && bosId !== null ? tokens[bosId]! : null;
  const eos = addEos && eosId !== null ? tokens[eosId]! : null;
  if (bos === null && eos === null) return null;
  const wrap = (sequence: 'A' | 'B') => [
    ...(bos === null ? [] : [{ SpecialToken: { id: bos, type_id: 0 } }]),
    { Sequence: { id: sequence, type_id: 0 } },
    ...(eos === null ? [] : [{ SpecialToken: { id: eos, type_id: 0 } }]),
  ];
  const special: Record<string, { id: string; ids: number[]; tokens: string[] }> = {};
  if (bos !== null) special[bos] = { id: bos, ids: [bosId!], tokens: [bos] };
  if (eos !== null) special[eos] = { id: eos, ids: [eosId!], tokens: [eos] };
  return {
    type: 'TemplateProcessing',
    single: wrap('A'),
    pair: [...wrap('A'), ...wrap('B')],
    special_tokens: special,
  };
}

// Like llama.cpp, an id outside the vocabulary (often u32 -1 for "none") means unset.
function checkId(id: number | null, size: number): number | null {
  return id === null || id < 0 || id >= size ? null : id;
}

/** Per-token strip flags for the added tokens of one vocabulary. */
export interface StripRule {
  readonly lstrip: ReadonlySet<number>;
  readonly rstrip: ReadonlySet<number>;
}

/**
 * The added-token strip flags llama.cpp sets by model, tokenizer, and
 * architecture name (`llama_vocab::impl::load`):
 *
 * - Jina v2 vocabularies and the `nomic-bert-moe` and `jina-bert-v3`
 *   architectures lstrip `<mask>`; ModernBERT lstrips `[MASK]`.
 * - Phi-3 rstrips every added token except `<unk>`, `<s>`, and
 *   `<|endoftext|>`, so `<|user|>\n` and `<|end|>\n` swallow the newline.
 *   llama.cpp recognizes Phi-3 by a `phi-3` or `phi3` model name; the
 *   current converter names it "Phi 3 …", so a `phi3` architecture with a
 *   SentencePiece (`llama`) vocabulary counts too, which matches the
 *   Hugging Face tokenizer. Phi-4 also converts to the `phi3` architecture,
 *   but with a byte-level BPE (`gpt2`) vocabulary whose added tokens keep
 *   the whitespace beside them, so the architecture alone is not enough.
 */
export function stripRules(
  metadata: ReadonlyMap<string, GgufValue>,
  tokens: readonly string[],
  added: readonly number[],
): StripRule {
  const text = (key: string) => {
    const value = metadata.get(key);
    return typeof value === 'string' ? value : '';
  };
  const name = text('general.name').toLowerCase();
  const pre = text('tokenizer.ggml.pre');
  const arch = text('general.architecture');
  const model = text('tokenizer.ggml.model');
  const has = (value: string, parts: readonly string[]) =>
    parts.some((part) => value.includes(part));
  const idOf = (content: string) => {
    const id = tokens.indexOf(content);
    return id < 0 ? [] : [id];
  };
  if (
    has(pre, ['jina-v2-de', 'jina-v2-es', 'jina-v2-code']) ||
    has(arch, ['nomic-bert-moe', 'jina-bert-v3'])
  ) {
    return { lstrip: new Set(idOf('<mask>')), rstrip: new Set() };
  }
  if (has(name, ['phi-3', 'phi3']) || (arch === 'phi3' && model === 'llama')) {
    const rstrip = new Set([...added, ...idOf('</s>')]);
    for (const content of ['<unk>', '<s>', '<|endoftext|>'])
      for (const id of idOf(content)) rstrip.delete(id);
    return { lstrip: new Set(), rstrip };
  }
  if (name.includes('modern-bert')) return { lstrip: new Set(idOf('[MASK]')), rstrip: new Set() };
  return { lstrip: new Set(), rstrip: new Set() };
}

/** Build the tokenizer and generation metadata from a GGUF file's metadata. */
export function ggufVocab(metadata: ReadonlyMap<string, GgufValue>): GgufVocab {
  const model = metadata.get('tokenizer.ggml.model');
  if (model !== 'gpt2' && model !== 'llama') {
    fail(
      model === undefined
        ? 'tokenizer.ggml.model is missing'
        : `tokenizer.ggml.model '${String(model)}' is not supported; expected 'gpt2' or 'llama'`,
    );
  }
  const tokens = stringArray(metadata, 'tokenizer.ggml.tokens', true);
  if (tokens.length === 0) fail('tokenizer.ggml.tokens is empty');
  const size = tokens.length;
  const declaredTypes = numberArray(metadata, 'tokenizer.ggml.token_type', size);
  const tokenTypes = new Int32Array(size).fill(TOKEN_TYPE.normal);
  if (declaredTypes) tokenTypes.set(Array.from(declaredTypes));

  // llama.cpp's defaults when the metadata leaves the special ids out.
  const defaults = model === 'llama' ? { bos: 1, eos: 2, unk: 0 } : { bos: 11, eos: 11, unk: -1 };
  const id = (name: string, fallback: number | null) => {
    const key = `tokenizer.ggml.${name}_token_id`;
    const value = integer(metadata, key);
    return checkId(value ?? fallback, size);
  };
  const bosId = id('bos', defaults.bos);
  const eosId = id('eos', defaults.eos);
  const unkId = id('unknown', defaults.unk);
  const padId = id('padding', null);
  let eotId = id('eot', null);
  const eomId = id('eom', null);

  const byText = new Map<string, number>();
  for (let i = 0; i < size; i++) byText.set(tokens[i]!, i);
  if (eotId === null) {
    for (const text of EOT_TEXTS) {
      const found = byText.get(text);
      if (found !== undefined) {
        eotId = found;
        break;
      }
    }
  }
  const eogIds = new Set<number>();
  for (const candidate of [eosId, eotId, eomId]) if (candidate !== null) eogIds.add(candidate);
  for (const text of EOG_TEXTS) {
    const found = byText.get(text);
    if (found === undefined) continue;
    eogIds.add(found);
    tokenTypes[found] = TOKEN_TYPE.control;
  }

  let pre: string | null = null;
  let family: PreTokenizerFamily | null = null;
  if (model === 'gpt2') {
    const declared = metadata.get('tokenizer.ggml.pre');
    if (declared !== undefined && typeof declared !== 'string')
      fail('tokenizer.ggml.pre must be a string');
    pre = declared === undefined || declared === '' ? 'default' : declared;
    family = PRE_TOKENIZERS.find((candidate) => candidate.names.includes(pre!)) ?? null;
    if (!family) {
      fail(
        `pre-tokenizer '${pre}' is not supported; supported: ${SUPPORTED_PRE_TOKENIZERS.join(', ')}`,
      );
    }
  }
  const addBos =
    flag(metadata, 'tokenizer.ggml.add_bos_token') ?? (model === 'llama' || family!.addBos);
  const addEos = flag(metadata, 'tokenizer.ggml.add_eos_token') ?? false;
  const declaredSpacePrefix = flag(metadata, 'tokenizer.ggml.add_space_prefix');
  const addSpacePrefix = declaredSpacePrefix ?? model === 'llama';

  const addedIds: number[] = [];
  for (let i = 0; i < size; i++) {
    const type = tokenTypes[i];
    const isUnknown = type === TOKEN_TYPE.unknown || i === unkId;
    if (type !== TOKEN_TYPE.control && type !== TOKEN_TYPE.userDefined && !isUnknown) continue;
    if (tokens[i] === '') continue;
    addedIds.push(i);
  }
  const strip = stripRules(metadata, tokens, addedIds);
  const added: AddedTokenSpec[] = addedIds.map((i) => ({
    id: i,
    content: tokens[i]!,
    single_word: false,
    lstrip: strip.lstrip.has(i),
    rstrip: strip.rstrip.has(i),
    normalized: false,
    special: tokenTypes[i] !== TOKEN_TYPE.userDefined,
  }));

  let spec: TokenizerSpec;
  if (model === 'gpt2') {
    const merges = stringArray(metadata, 'tokenizer.ggml.merges', true);
    spec = {
      version: '1.0',
      added_tokens: added,
      normalizer: null,
      pre_tokenizer: family!.spec,
      post_processor: postProcessor(bosId, eosId, addBos, addEos, tokens),
      decoder: { type: 'ByteLevel', add_prefix_space: true, trim_offsets: true, use_regex: true },
      model: {
        type: 'BPE',
        dropout: null,
        unk_token: null,
        continuing_subword_prefix: null,
        end_of_word_suffix: null,
        fuse_unk: false,
        byte_fallback: false,
        ignore_merges: family!.ignoreMerges,
        vocab: vocabObject(tokens),
        merges: [...merges],
      },
    };
  } else {
    const scores = numberArray(metadata, 'tokenizer.ggml.scores', size);
    if (!scores) fail('tokenizer.ggml.scores is missing');
    const escape = { type: 'Replace', pattern: { String: ' ' }, content: '▁' };
    // An explicit prefix flag means Hugging Face's non-legacy Metaspace; see the module comment.
    const firstOnly = declaredSpacePrefix === true;
    spec = {
      version: '1.0',
      added_tokens: added,
      normalizer: firstOnly
        ? null
        : addSpacePrefix
          ? { type: 'Sequence', normalizers: [{ type: 'Prepend', prepend: '▁' }, escape] }
          : escape,
      pre_tokenizer: firstOnly
        ? { type: 'Metaspace', replacement: '▁', prepend_scheme: 'first', split: false }
        : null,
      post_processor: postProcessor(bosId, eosId, addBos, addEos, tokens),
      decoder: {
        type: 'Sequence',
        decoders: [
          { type: 'Replace', pattern: { String: '▁' }, content: ' ' },
          { type: 'ByteFallback' },
          { type: 'Fuse' },
          ...(addSpacePrefix ? [{ type: 'Strip', content: ' ', start: 1, stop: 0 }] : []),
        ],
      },
      model: {
        type: 'BPE',
        dropout: null,
        unk_token: unkId === null ? null : tokens[unkId],
        continuing_subword_prefix: null,
        end_of_word_suffix: null,
        fuse_unk: true,
        byte_fallback: true,
        ignore_merges: false,
        vocab: vocabObject(tokens),
        merges: sentencePieceMerges(tokens, scores),
      },
    };
  }

  const tokenizer = Tokenizer.fromJSON(spec);
  const chatTemplate = metadata.get('tokenizer.chat_template');
  const pieces = new Array<Uint8Array | undefined>(size);
  const encoder = new TextEncoder();
  const charToByte = new Map<string, number>();
  byteAlphabet().forEach((char, byte) => charToByte.set(char, byte));

  const normalPiece = (text: string): Uint8Array => {
    if (model === 'llama') return encoder.encode(text.replaceAll('▁', ' '));
    const bytes: number[] = [];
    for (const char of text) {
      const byte = charToByte.get(char);
      // A character outside the byte alphabet is passed through as UTF-8, as llama.cpp does.
      if (byte === undefined) bytes.push(...encoder.encode(char));
      else bytes.push(byte);
    }
    return Uint8Array.from(bytes);
  };
  const EMPTY = new Uint8Array(0);

  return {
    model,
    pre,
    tokens,
    tokenTypes,
    bosId,
    eosId,
    eotId,
    unkId,
    padId,
    addBos,
    addEos,
    eogIds,
    chatTemplate: typeof chatTemplate === 'string' ? chatTemplate : null,
    spec,
    tokenizer,
    pieceBytes(token: number, special = false): Uint8Array {
      if (!Number.isInteger(token) || token < 0 || token >= size) {
        throw new RangeError(`token ${token} is outside the ${size}-token vocabulary`);
      }
      // Mirrors llama_vocab::impl::token_to_piece: unknown and control tokens
      // show their text only when special tokens are rendered, and unused,
      // undefined, or (for gpt2) byte tokens render as nothing.
      const type = tokenTypes[token];
      if (type === TOKEN_TYPE.control || type === TOKEN_TYPE.unknown)
        return special ? encoder.encode(tokens[token]) : EMPTY;
      if (type === TOKEN_TYPE.userDefined) return encoder.encode(tokens[token]);
      if (type === TOKEN_TYPE.normal) return (pieces[token] ??= normalPiece(tokens[token]!));
      if (type === TOKEN_TYPE.byte && model === 'llama') {
        const hex = /^<0x([0-9A-Fa-f]{2})>$/.exec(tokens[token]!);
        if (hex) return Uint8Array.of(parseInt(hex[1]!, 16));
      }
      return EMPTY;
    },
  };
}
