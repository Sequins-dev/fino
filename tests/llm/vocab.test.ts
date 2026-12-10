import { describe, it } from 'fino:test/test';
import { DiskFileSystem, type FileSystem } from 'fino:file';
import {
  openGguf,
  parseGguf,
  writeGguf,
  type GgufEntryInput,
  type GgufValue,
} from 'fino:format/gguf';
import { HttpClient } from 'fino:net/http';
import { env, pid, Process } from 'fino:process';
import { byteAlphabet, Tokenizer, type TokenizerSpec } from 'fino:text/tokenizer';
import {
  ggufVocab,
  sentencePieceMerges,
  stripRules,
  SUPPORTED_PRE_TOKENIZERS,
  TOKEN_TYPE,
} from 'internal:llm/vocab';

const { normal, unknown, control, userDefined, unused, byte } = TOKEN_TYPE;
const decoder = new TextDecoder();

// A byte-level BPE vocabulary: ids 0-255 are the bytes, then merges and specials.
function gpt2Metadata(extra: Record<string, GgufValue> = {}): Map<string, GgufValue> {
  const tokens = [...byteAlphabet()];
  const types: number[] = tokens.map(() => normal);
  const add = (text: string, type: number = normal) => {
    tokens.push(text);
    types.push(type);
    return tokens.length - 1;
  };
  add('he'); // 256
  add('ll'); // 257
  add('hell'); // 258
  add('hello'); // 259
  add('Ġw'); // 260
  add('<|im_start|>', control); // 261
  add('<|im_end|>', control); // 262
  add('<|endoftext|>'); // 263: a normal token llama.cpp treats as end of generation
  add('[USER]', userDefined); // 264
  add('12'); // 265
  add('abc'); // 266: reachable only as a whole word
  return new Map<string, GgufValue>([
    ['tokenizer.ggml.model', 'gpt2'],
    ['tokenizer.ggml.tokens', tokens],
    ['tokenizer.ggml.token_type', Int32Array.from(types)],
    ['tokenizer.ggml.merges', ['h e', 'l l', 'he ll', 'hell o', 'Ġ w', '1 2']],
    ['tokenizer.ggml.eos_token_id', 263],
    ['tokenizer.ggml.bos_token_id', 263],
    ...Object.entries(extra),
  ]);
}

// A SentencePiece vocabulary with byte fallback.
function spmMetadata(
  scores: { ab: number; bc: number } = { ab: -1, bc: -2 },
  extra: Record<string, GgufValue> = {},
) {
  const tokens = ['<unk>', '<s>', '</s>'];
  const types: number[] = [unknown, control, control];
  const values = [0, 0, 0];
  for (let b = 0; b < 256; b++) {
    tokens.push(`<0x${b.toString(16).toUpperCase().padStart(2, '0')}>`);
    types.push(byte);
    values.push(0);
  }
  const add = (text: string, score: number) => {
    tokens.push(text);
    types.push(normal);
    values.push(score);
    return tokens.length - 1;
  };
  const ids = {
    space: add('▁', -3), // 259
    a: add('a', -4),
    b: add('b', -5),
    c: add('c', -6),
    ab: add('ab', scores.ab),
    bc: add('bc', scores.bc),
    spaceA: add('▁a', -20),
  };
  const metadata = new Map<string, GgufValue>([
    ['tokenizer.ggml.model', 'llama'],
    ['tokenizer.ggml.tokens', tokens],
    ['tokenizer.ggml.scores', Float32Array.from(values)],
    ['tokenizer.ggml.token_type', Int32Array.from(types)],
    ...Object.entries(extra),
  ]);
  return { metadata, ids };
}

const encode = (metadata: Map<string, GgufValue>, text: string) =>
  ggufVocab(metadata).tokenizer.encode(text).ids;

// Append tokens (text, type, score) to a vocabulary built by one of the helpers above.
function withTokens(
  metadata: Map<string, GgufValue>,
  extra: readonly (readonly [string, number])[],
): Map<string, number> {
  const tokens = [...(metadata.get('tokenizer.ggml.tokens') as string[])];
  const types = [...(metadata.get('tokenizer.ggml.token_type') as Int32Array)];
  const scores = metadata.get('tokenizer.ggml.scores') as Float32Array | undefined;
  const values = scores ? [...scores] : null;
  const ids = new Map<string, number>();
  for (const [text, type] of extra) {
    ids.set(text, tokens.length);
    tokens.push(text);
    types.push(type);
    values?.push(0);
  }
  metadata.set('tokenizer.ggml.tokens', tokens);
  metadata.set('tokenizer.ggml.token_type', Int32Array.from(types));
  if (values) metadata.set('tokenizer.ggml.scores', Float32Array.from(values));
  return ids;
}

describe('internal:llm/vocab — byte-level BPE (gpt2)', () => {
  it('encodes with the merges, control tokens, and user-defined tokens', (t) => {
    const metadata = gpt2Metadata();
    // " world": Ġw merges; o, r, l, d stay single bytes.
    t.deepEqual(encode(metadata, 'hello world'), [259, 260, 111, 114, 108, 100]);
    t.deepEqual(encode(metadata, '<|im_start|>hello<|im_end|>'), [261, 259, 262]);
    t.deepEqual(encode(metadata, '[USER]hello'), [264, 259]);
    t.deepEqual(encode(metadata, ''), []);
  });

  it('adds BOS and EOS only as the metadata asks', (t) => {
    t.deepEqual(
      encode(gpt2Metadata(), 'hello'),
      [259],
      'no BOS by default for the default pre-tokenizer',
    );
    t.deepEqual(
      encode(gpt2Metadata({ 'tokenizer.ggml.add_bos_token': true }), 'hello'),
      [263, 259],
    );
    t.deepEqual(
      encode(gpt2Metadata({ 'tokenizer.ggml.add_eos_token': true }), 'hello'),
      [259, 263],
    );
    const vocab = ggufVocab(gpt2Metadata({ 'tokenizer.ggml.add_bos_token': true }));
    t.deepEqual(vocab.tokenizer.encode('hello', { addSpecialTokens: false }).ids, [259]);
  });

  it('splits words with the regexes llama.cpp uses for each pre-tokenizer', (t) => {
    const withPre = (pre: string) => gpt2Metadata({ 'tokenizer.ggml.pre': pre });
    // gpt2: digit runs stay together, so "12" merges twice.
    t.deepEqual(encode(withPre('default'), '1212'), [265, 265]);
    t.deepEqual(encode(gpt2Metadata(), '1212'), [265, 265], 'no pre key means default');
    // llama3: digits in groups of up to three, and whole words found in the vocabulary skip the merges.
    // llama3 also adds BOS (263) by default.
    t.deepEqual(encode(withPre('llama-bpe'), '1212'), [263, 265, 49, 50]);
    t.deepEqual(encode(withPre('llama-bpe'), 'abc'), [263, 266]);
    t.deepEqual(
      encode(withPre('dbrx'), 'abc'),
      [97, 98, 99],
      'dbrx shares the regex but not ignore_merges',
    );
    // qwen2 and smollm: every digit on its own.
    t.deepEqual(encode(withPre('qwen2'), '1212'), [49, 50, 49, 50]);
    t.deepEqual(encode(withPre('smollm'), '1212'), [49, 50, 49, 50]);
    t.deepEqual(encode(withPre('qwen2'), 'abc'), [97, 98, 99]);
    t.equal(ggufVocab(withPre('llama3')).addBos, true, 'llama3 vocabularies add BOS by default');
    t.ok(SUPPORTED_PRE_TOKENIZERS.includes('smollm'));
  });

  it('round-trips synthetic llama3 and gemma-style vocabularies through writeGguf', (t) => {
    // Covers pre-tokenizer / SentencePiece edge cases (llama3 3-digit grouping,
    // contractions, BOS-by-default; gemma add_space_prefix=false with turn tokens
    // and byte fallback) using synthetic GGUF bytes rather than third-party blobs.
    const llama3Meta = gpt2Metadata({
      'tokenizer.ggml.pre': 'llama3',
      'tokenizer.ggml.bos_token_id': 261,
      'tokenizer.ggml.eos_token_id': 262,
    });
    const llama3Bytes = writeGguf(
      [
        ['tokenizer.ggml.model', { type: 'string', value: 'gpt2' }],
        ['tokenizer.ggml.pre', { type: 'string', value: 'llama3' }],
        [
          'tokenizer.ggml.tokens',
          {
            type: 'array',
            itemType: 'string',
            value: llama3Meta.get('tokenizer.ggml.tokens') as string[],
          },
        ],
        [
          'tokenizer.ggml.token_type',
          {
            type: 'array',
            itemType: 'i32',
            value: llama3Meta.get('tokenizer.ggml.token_type') as Int32Array,
          },
        ],
        [
          'tokenizer.ggml.merges',
          {
            type: 'array',
            itemType: 'string',
            value: llama3Meta.get('tokenizer.ggml.merges') as string[],
          },
        ],
        ['tokenizer.ggml.bos_token_id', { type: 'u32', value: 261 }],
        ['tokenizer.ggml.eos_token_id', { type: 'u32', value: 262 }],
      ],
      [],
    );
    const llama3Vocab = ggufVocab(parseGguf(llama3Bytes).metadata);
    t.equal(llama3Vocab.addBos, true);
    t.deepEqual(llama3Vocab.tokenizer.encode('1212').ids, [261, 265, 49, 50]);
    t.deepEqual(
      llama3Vocab.tokenizer.encode('hello world', { addSpecialTokens: false }).ids,
      [259, 260, 111, 114, 108, 100],
    );
    t.equal(
      llama3Vocab.tokenizer.decode(
        llama3Vocab.tokenizer.encode('<|im_start|>hello world<|im_end|>', {
          addSpecialTokens: false,
        }).ids,
        { skipSpecialTokens: false },
      ),
      '<|im_start|>hello world<|im_end|>',
    );

    // Gemma-style SentencePiece: no leading space prefix, explicit <bos>/<start_of_turn>/<end_of_turn>,
    // and byte fallback for multi-byte UTF-8.
    const { metadata: gemmaMeta, ids: gIds } = spmMetadata(undefined, {
      'tokenizer.ggml.add_space_prefix': false,
      'tokenizer.ggml.add_bos_token': true,
    });
    const turnIds = withTokens(gemmaMeta, [
      ['<start_of_turn>', control],
      ['<end_of_turn>', control],
    ]);
    const gemmaBytes = writeGguf(
      [
        ['tokenizer.ggml.model', { type: 'string', value: 'llama' }],
        ['tokenizer.ggml.add_space_prefix', { type: 'bool', value: false }],
        ['tokenizer.ggml.add_bos_token', { type: 'bool', value: true }],
        [
          'tokenizer.ggml.tokens',
          {
            type: 'array',
            itemType: 'string',
            value: gemmaMeta.get('tokenizer.ggml.tokens') as string[],
          },
        ],
        [
          'tokenizer.ggml.scores',
          {
            type: 'array',
            itemType: 'f32',
            value: gemmaMeta.get('tokenizer.ggml.scores') as Float32Array,
          },
        ],
        [
          'tokenizer.ggml.token_type',
          {
            type: 'array',
            itemType: 'i32',
            value: gemmaMeta.get('tokenizer.ggml.token_type') as Int32Array,
          },
        ],
      ],
      [],
    );
    const gemmaVocab = ggufVocab(parseGguf(gemmaBytes).metadata);
    const startTurn = turnIds.get('<start_of_turn>')!;
    const endTurn = turnIds.get('<end_of_turn>')!;
    const encoded = gemmaVocab.tokenizer.encode('<start_of_turn>abé<end_of_turn>', {
      addSpecialTokens: false,
    }).ids;
    t.deepEqual(encoded, [startTurn, gIds.ab, 3 + 0xc3, 3 + 0xa9, endTurn]);
    t.deepEqual(
      gemmaVocab.tokenizer.encode('ab').ids,
      [1, gIds.ab],
      'adds BOS without inserting a leading space',
    );
    t.equal(
      gemmaVocab.tokenizer.decode(encoded, { skipSpecialTokens: false }),
      '<start_of_turn>abé<end_of_turn>',
    );
  });

  it('collects end-of-generation tokens and the end-of-turn token', (t) => {
    const vocab = ggufVocab(gpt2Metadata());
    t.deepEqual(
      [...vocab.eogIds].sort((a, b) => a - b),
      [262, 263],
    );
    t.equal(vocab.eotId, 262, '<|im_end|> is the first end-of-turn name present');
    t.equal(
      vocab.tokenTypes[263],
      control,
      'a named end-of-generation token is treated as control',
    );
    t.deepEqual(encode(gpt2Metadata(), 'x<|endoftext|>'), [120, 263]);
    const explicit = ggufVocab(gpt2Metadata({ 'tokenizer.ggml.eot_token_id': 259 }));
    t.equal(explicit.eotId, 259);
    t.ok(explicit.eogIds.has(259));
  });

  it('renders token pieces as llama.cpp does', (t) => {
    const vocab = ggufVocab(gpt2Metadata());
    t.equal(decoder.decode(vocab.pieceBytes(260)), ' w');
    t.equal(decoder.decode(vocab.pieceBytes(259)), 'hello');
    t.equal(vocab.pieceBytes(261).length, 0, 'control tokens are hidden');
    t.equal(decoder.decode(vocab.pieceBytes(261, true)), '<|im_start|>');
    t.equal(decoder.decode(vocab.pieceBytes(264)), '[USER]', 'user-defined tokens always render');
    // é is two bytes; each is its own token and pieces concatenate to UTF-8.
    const ids = vocab.tokenizer.encode('é').ids;
    t.deepEqual(ids, [0xc3, 0xa9]);
    const stream = new TextDecoder();
    t.equal(stream.decode(vocab.pieceBytes(ids[0]!), { stream: true }), '');
    t.equal(stream.decode(vocab.pieceBytes(ids[1]!)), 'é');
    t.throws(() => vocab.pieceBytes(9999), RangeError);
    t.throws(() => vocab.pieceBytes(-1), RangeError);
    t.equal(vocab.tokenizer.decode([259, 260, 111]), 'hello wo');
  });

  it('exposes a spec that rebuilds an identical tokenizer after structured cloning', (t) => {
    const vocab = ggufVocab(gpt2Metadata({ 'tokenizer.chat_template': '{{ x }}' }));
    const rebuilt = Tokenizer.fromJSON(structuredClone(vocab.spec));
    t.deepEqual(
      rebuilt.encode('<|im_start|>hello world').ids,
      vocab.tokenizer.encode('<|im_start|>hello world').ids,
    );
    t.equal(vocab.chatTemplate, '{{ x }}');
    t.equal(ggufVocab(gpt2Metadata()).chatTemplate, null);
  });
});

describe('internal:llm/vocab — SentencePiece (llama)', () => {
  it('merges the highest-scoring pair first, with a space prefix and BOS', (t) => {
    const { metadata, ids } = spmMetadata({ ab: -1, bc: -2 });
    t.deepEqual(encode(metadata, 'abc'), [1, ids.space, ids.ab, ids.c]);
    const swapped = spmMetadata({ ab: -2, bc: -1 });
    // bc merges first, which leaves ▁ and a adjacent to merge in turn.
    t.deepEqual(encode(swapped.metadata, 'abc'), [1, swapped.ids.spaceA, swapped.ids.bc]);
    t.deepEqual(encode(metadata, 'a a'), [1, ids.spaceA, ids.spaceA]);
    t.deepEqual(encode(metadata, ''), [1]);
  });

  it('falls back to byte tokens and parses control tokens', (t) => {
    const { metadata, ids } = spmMetadata();
    t.deepEqual(encode(metadata, 'é'), [1, ids.space, 3 + 0xc3, 3 + 0xa9]);
    // The space prefix also follows a control token, as llama.cpp does.
    t.deepEqual(encode(metadata, '<s>a</s>'), [1, 1, ids.spaceA, 2]);
    t.deepEqual(
      encode(spmMetadata(undefined, { 'tokenizer.ggml.add_space_prefix': false }).metadata, 'a'),
      [1, ids.a],
    );
    t.deepEqual(
      encode(spmMetadata(undefined, { 'tokenizer.ggml.add_bos_token': false }).metadata, 'a'),
      [ids.spaceA],
    );
  });

  it('decodes and renders pieces', (t) => {
    const { metadata, ids } = spmMetadata();
    const vocab = ggufVocab(metadata);
    t.equal(vocab.tokenizer.decode([1, ids.spaceA, ids.spaceA, 3 + 0xc3, 3 + 0xa9]), 'a aé');
    t.equal(decoder.decode(vocab.pieceBytes(ids.spaceA)), ' a');
    t.deepEqual([...vocab.pieceBytes(3 + 0x0a)], [0x0a]);
    t.equal(vocab.pieceBytes(1).length, 0);
    t.equal(decoder.decode(vocab.pieceBytes(1, true)), '<s>');
    t.equal(vocab.pieceBytes(0).length, 0, 'the unknown token is hidden, as llama.cpp does');
    t.equal(decoder.decode(vocab.pieceBytes(0, true)), '<unk>', 'and shown with special tokens');
    t.deepEqual([vocab.bosId, vocab.eosId, vocab.unkId, vocab.padId], [1, 2, 0, null]);
    t.deepEqual([...vocab.eogIds], [2]);
  });

  it('renders unused and undefined tokens as nothing, as llama.cpp does', (t) => {
    const { metadata } = spmMetadata();
    const ids = withTokens(metadata, [
      ['<unused0>', unused],
      ['undefined', 0],
    ]);
    const vocab = ggufVocab(metadata);
    for (const id of ids.values()) {
      t.equal(vocab.pieceBytes(id).length, 0);
      t.equal(vocab.pieceBytes(id, true).length, 0, 'even when special tokens are shown');
    }
    const gpt2 = gpt2Metadata();
    const gpt2Ids = withTokens(gpt2, [
      ['<unk>', unknown],
      ['<0x41>', byte],
    ]);
    const bpe = ggufVocab(gpt2);
    t.equal(bpe.pieceBytes(gpt2Ids.get('<unk>')!).length, 0);
    t.equal(decoder.decode(bpe.pieceBytes(gpt2Ids.get('<unk>')!, true)), '<unk>');
    t.equal(bpe.pieceBytes(gpt2Ids.get('<0x41>')!).length, 0, 'byte tokens exist only in SPM');
  });

  it('prefixes only the start of the input when the GGUF declares add_space_prefix', (t) => {
    const declared = spmMetadata(undefined, { 'tokenizer.ggml.add_space_prefix': true });
    const { ids } = declared;
    t.deepEqual(encode(declared.metadata, 'a'), [1, ids.spaceA]);
    t.deepEqual(encode(declared.metadata, ' a'), [1, ids.spaceA], 'no second mark');
    t.deepEqual(encode(declared.metadata, '<s>a</s>a'), [1, 1, ids.a, 2, ids.a]);
    t.deepEqual(encode(declared.metadata, '<s> a'), [1, 1, ids.spaceA]);
    t.equal(ggufVocab(declared.metadata).tokenizer.decode([1, ids.spaceA, ids.a]), 'aa');
    // Without the key every segment gets the prefix, as in the legacy normalizer.
    const legacy = spmMetadata();
    t.deepEqual(encode(legacy.metadata, ' a'), [1, ids.space, ids.spaceA]);
    t.deepEqual(encode(legacy.metadata, '<s>a</s>a'), [1, 1, ids.spaceA, 2, ids.spaceA]);
  });

  it('rstrips Phi-3 added tokens, as llama.cpp does', (t) => {
    const phi3 = (extra: Record<string, GgufValue>) => {
      const { metadata, ids } = spmMetadata(undefined, extra);
      const added = withTokens(metadata, [
        ['<|endoftext|>', control],
        ['<|user|>', control],
        ['<|assistant|>', control],
        ['<|system|>', control],
        ['<|end|>', control],
        ['<|tool|>', userDefined],
      ]);
      return { metadata, ids, added };
    };
    for (const extra of [
      { 'general.architecture': 'phi3' },
      { 'general.name': 'Phi-3 mini' },
      { 'general.name': 'my-PHI3-finetune' },
    ]) {
      const { metadata, ids, added } = phi3(extra);
      const vocab = ggufVocab(metadata);
      const user = added.get('<|user|>')!;
      const end = added.get('<|end|>')!;
      const assistant = added.get('<|assistant|>')!;
      t.deepEqual(
        vocab.tokenizer.encode('<|user|>\na<|end|>\n<|assistant|>\n', { addSpecialTokens: false })
          .ids,
        [user, ids.spaceA, end, assistant],
        JSON.stringify(extra),
      );
      const flags = new Map(
        (vocab.spec.added_tokens as { content: string; rstrip: boolean }[]).map((token) => [
          token.content,
          token.rstrip,
        ]),
      );
      for (const content of [
        '<|user|>',
        '<|assistant|>',
        '<|system|>',
        '<|end|>',
        '</s>',
        '<|tool|>',
      ])
        t.equal(flags.get(content), true, content);
      for (const content of ['<unk>', '<s>', '<|endoftext|>']) t.equal(flags.get(content), false);
      t.deepEqual(
        vocab.tokenizer.encode('</s> a', { addSpecialTokens: false }).ids,
        [2, ids.spaceA],
        '</s> swallows the space, and the next segment is prefixed again',
      );
      t.deepEqual(
        vocab.tokenizer.encode('<s> a', { addSpecialTokens: false }).ids,
        [1, ids.space, ids.spaceA],
        '<s> keeps the space',
      );
    }
    const other = phi3({ 'general.name': 'Llama 2', 'general.architecture': 'llama' });
    t.deepEqual(
      encode(other.metadata, '<|user|>\na'),
      [1, other.added.get('<|user|>')!, other.ids.space, 3 + 0x0a, other.ids.a],
      'other models keep the whitespace after a special token',
    );
  });

  it('keeps the whitespace after Phi-4 added tokens despite the phi3 architecture', (t) => {
    // Phi-4 converts to the phi3 architecture with a GPT-2 tokenizer, which llama.cpp
    // b8600 pre-tokenizes as dbrx; Hugging Face strips nothing around its added tokens.
    const metadata = gpt2Metadata({
      'general.architecture': 'phi3',
      'general.name': 'Phi 4',
      'tokenizer.ggml.pre': 'dbrx',
    });
    const added = withTokens(metadata, [
      ['<|im_sep|>', control],
      ['<|end|>', control],
    ]);
    const vocab = ggufVocab(metadata);
    for (const token of vocab.spec.added_tokens as { content: string; rstrip: boolean }[])
      t.equal(token.rstrip, false, token.content);
    const newline = byteAlphabet()[0x0a]!;
    const id = (text: string) => vocab.tokens.indexOf(text);
    t.deepEqual(
      vocab.tokenizer.encode('<|im_start|>\n<|im_sep|>\n<|end|> w', { addSpecialTokens: false })
        .ids,
      [261, id(newline), added.get('<|im_sep|>')!, id(newline), added.get('<|end|>')!, 260],
    );
  });

  it('lstrips mask tokens for the vocabularies llama.cpp names', (t) => {
    const tokens = ['<s>', '<mask>', '[MASK]', 'a'];
    const metadata = (entries: Record<string, string>) => new Map(Object.entries(entries));
    const jina = stripRules(metadata({ 'tokenizer.ggml.pre': 'jina-v2-code' }), tokens, [0, 1]);
    t.deepEqual([...jina.lstrip], [1]);
    t.deepEqual([...jina.rstrip], []);
    t.deepEqual(
      [...stripRules(metadata({ 'general.architecture': 'jina-bert-v3' }), tokens, []).lstrip],
      [1],
    );
    t.deepEqual(
      [
        ...stripRules(metadata({ 'general.name': 'ModernBERT modern-bert-base' }), tokens, [])
          .lstrip,
      ],
      [2],
    );
    const none = stripRules(metadata({ 'general.name': 'Gemma' }), tokens, [0, 1, 2]);
    t.deepEqual([none.lstrip.size, none.rstrip.size], [0, 0]);
    t.deepEqual(
      [...stripRules(metadata({ 'tokenizer.ggml.pre': 'jina-v2-de' }), ['a'], []).lstrip],
      [],
      'a missing <mask> is skipped',
    );
    // The lstrip flag reaches the tokenizer.
    const gpt2 = gpt2Metadata({ 'tokenizer.ggml.pre': 'jina-v2-es' });
    const mask = withTokens(gpt2, [['<mask>', control]]).get('<mask>')!;
    t.deepEqual(encode(gpt2, 'hello <mask>'), [259, mask]);
  });

  it('ranks merges by the merged piece score, then by the ids of its halves', (t) => {
    const tokens = ['a', 'b', 'c', 'ab', 'bc', 'abc', 'x'];
    const scores = [0, 0, 0, -2, -1, -1, 0];
    // abc splits as a+bc and ab+c; both rank with abc's score, ordered by the left half's id.
    t.deepEqual(sentencePieceMerges(tokens, scores), [
      ['b', 'c'],
      ['a', 'bc'],
      ['ab', 'c'],
      ['a', 'b'],
    ]);
    t.deepEqual(
      sentencePieceMerges(['𝒜', '𝒜𝒜'], [0, 1]),
      [['𝒜', '𝒜']],
      'splits at code points, not UTF-16 units',
    );
  });
});

describe('internal:llm/vocab — metadata validation', () => {
  it('rejects unsupported or malformed vocabularies', (t) => {
    const without = (key: string) => {
      const metadata = gpt2Metadata();
      metadata.delete(key);
      return metadata;
    };
    t.throws(() => ggufVocab(without('tokenizer.ggml.model')), /tokenizer\.ggml\.model is missing/);
    t.throws(
      () => ggufVocab(gpt2Metadata({ 'tokenizer.ggml.model': 'bert' })),
      /'bert' is not supported/,
    );
    t.throws(
      () => ggufVocab(without('tokenizer.ggml.tokens')),
      /tokenizer\.ggml\.tokens is missing/,
    );
    t.throws(
      () => ggufVocab(gpt2Metadata({ 'tokenizer.ggml.tokens': [] })),
      /tokenizer\.ggml\.tokens is empty/,
    );
    t.throws(
      () => ggufVocab(gpt2Metadata({ 'tokenizer.ggml.tokens': Int32Array.of(1) })),
      /must be a string array/,
    );
    t.throws(
      () => ggufVocab(without('tokenizer.ggml.merges')),
      /tokenizer\.ggml\.merges is missing/,
    );
    t.throws(
      () => ggufVocab(gpt2Metadata({ 'tokenizer.ggml.token_type': Int32Array.of(1) })),
      /has 1 entries for 267 tokens/,
    );
    t.throws(
      () => ggufVocab(gpt2Metadata({ 'tokenizer.ggml.token_type': ['x'] })),
      /must be a numeric array/,
    );
    t.throws(
      () => ggufVocab(gpt2Metadata({ 'tokenizer.ggml.pre': 'mystery' })),
      /pre-tokenizer 'mystery' is not supported; supported: default/,
    );
    t.throws(
      () => ggufVocab(gpt2Metadata({ 'tokenizer.ggml.pre': 7 })),
      /tokenizer\.ggml\.pre must be a string/,
    );
    t.throws(
      () => ggufVocab(gpt2Metadata({ 'tokenizer.ggml.add_bos_token': 1 })),
      /add_bos_token must be a boolean/,
    );
    t.throws(
      () => ggufVocab(gpt2Metadata({ 'tokenizer.ggml.eos_token_id': 1.5 })),
      /eos_token_id must be an integer/,
    );
    const spm = spmMetadata().metadata;
    spm.delete('tokenizer.ggml.scores');
    t.throws(() => ggufVocab(spm), /tokenizer\.ggml\.scores is missing/);
  });

  it('treats an out-of-range special id as unset, as llama.cpp does', (t) => {
    const vocab = ggufVocab(
      spmMetadata(undefined, { 'tokenizer.ggml.padding_token_id': 0xffffffff }).metadata,
    );
    t.equal(vocab.padId, null);
    t.equal(ggufVocab(gpt2Metadata({ 'tokenizer.ggml.bos_token_id': 10n ** 12n })).bosId, null);
    t.equal(
      ggufVocab(spmMetadata(undefined, { 'tokenizer.ggml.padding_token_id': 5n }).metadata).padId,
      5,
    );
  });
});

// On-demand parity with pinned Apache-2.0 / MIT Hugging Face models.
// Only GGUF headers (1–8 MiB via HTTP Range) and tokenizer.json are fetched
// and cached on disk under FINO_TEST_CACHE_DIR (default /tmp/fino-test-hf-cache).
const disk = new DiskFileSystem();
const HF_CACHE_DIR = `${env.FINO_TEST_CACHE_DIR || '/tmp/fino-test-hf-cache'}/gguf-vocab`;
const FETCH_TIMEOUT_MS = 30_000;
let tmpSeq = 0;

async function ensureDir(dir: string): Promise<void> {
  const parts = dir.split('/').filter(Boolean);
  let cur = dir.startsWith('/') ? '' : '.';
  for (const part of parts) {
    cur = `${cur}/${part}`;
    try {
      await disk.mkdir(cur, 0o755);
    } catch (error) {
      if ((error as { code?: string }).code !== 'EEXIST') throw error;
    }
  }
}

async function writeAtomic(path: string, bytes: Uint8Array): Promise<void> {
  await ensureDir(HF_CACHE_DIR);
  const tmp = `${path}.tmp.${pid}-${tmpSeq++}-${Math.random().toString(36).slice(2, 10)}`;
  try {
    await disk.writeFile(tmp, bytes);
    await disk.rename(tmp, path);
  } catch (error) {
    try {
      await disk.unlink(tmp);
    } catch {
      // Ignore cleanup error if write failed early, rename moved, or another process unlinked.
    }
    throw error;
  }
}

function cacheKey(repo: string, revision: string, file: string, suffix: string): string {
  const safe = (s: string) => s.replace(/[^A-Za-z0-9._-]/g, '__');
  return `${HF_CACHE_DIR}/${safe(repo)}--${safe(revision)}--${safe(file)}${suffix}`;
}

async function fetchBytesWithTimeout(
  url: string,
  headers?: Record<string, string>,
): Promise<{
  status: number;
  ok: boolean;
  contentRange: string | null;
  finalUrl: string;
  bytes: Uint8Array;
}> {
  const controller = new AbortController();
  const timer = setTimeout(() => {
    controller.abort(new Error(`timed out after ${FETCH_TIMEOUT_MS}ms fetching ${url}`));
  }, FETCH_TIMEOUT_MS);
  try {
    await using client = new HttpClient();
    const response = await client.fetch(url, {
      ...(headers ? { headers } : {}),
      signal: controller.signal,
    });
    const bytes = new Uint8Array(await response.arrayBuffer());
    return {
      status: response.status,
      ok: response.ok,
      contentRange: response.headers.get('content-range'),
      finalUrl: response.url || url,
      bytes,
    };
  } finally {
    clearTimeout(timer);
  }
}

async function fetchRange(
  url: string,
  start: number,
  end: number,
): Promise<{ bytes: Uint8Array; total: number; finalUrl: string }> {
  const response = await fetchBytesWithTimeout(url, { Range: `bytes=${start}-${end}` });
  if (response.status !== 206 && !(start === 0 && response.status === 200)) {
    throw new Error(`HTTP ${response.status} fetching ${url} (bytes=${start}-${end})`);
  }
  const range = response.contentRange;
  const match = range ? /^bytes \d+-\d+\/(\d+)$/.exec(range) : null;
  const total = match ? Number(match[1]) : response.bytes.byteLength;
  return { bytes: response.bytes, total, finalUrl: response.finalUrl };
}

/**
 * Load a pinned GGUF file's metadata from Hugging Face via HTTP Range requests,
 * caching the extracted vocab-only GGUF on disk so multi-GB weights are never
 * downloaded and repeated runs stay local.
 */
async function loadHfGgufMetadata(spec: {
  readonly repo: string;
  readonly revision: string;
  readonly file: string;
  readonly initialBytes: number;
}): Promise<ReadonlyMap<string, GgufValue>> {
  const path = cacheKey(spec.repo, spec.revision, spec.file, '.vocab.gguf');
  try {
    return parseGguf(await disk.readFile(path)).metadata;
  } catch (error) {
    if ((error as { code?: string }).code !== 'ENOENT') throw error;
  }
  const url = `https://huggingface.co/${spec.repo}/resolve/${spec.revision}/${spec.file}`;
  const first = await fetchRange(url, 0, spec.initialBytes - 1);
  let buf = first.bytes;
  const total = first.total;
  const resolvedUrl = first.finalUrl;
  const rangeFs = {
    async open() {
      return {
        async size() {
          return BigInt(total);
        },
        async pread(position: number, length: number) {
          const end = Math.min(total, position + length);
          if (end > buf.byteLength) {
            const wantEnd = Math.min(total, Math.max(end, buf.byteLength * 2));
            const more = await fetchRange(resolvedUrl, buf.byteLength, wantEnd - 1);
            const grown = new Uint8Array(buf.byteLength + more.bytes.byteLength);
            grown.set(buf);
            grown.set(more.bytes, buf.byteLength);
            buf = grown;
          }
          return buf.subarray(position, end);
        },
        async close() {},
      };
    },
  } as unknown as FileSystem;

  await using gguf = await openGguf(spec.file, { fs: rangeFs });
  const entries: [string, GgufEntryInput][] = gguf.entries
    .filter((e) => e.key.startsWith('tokenizer.') || e.key.startsWith('general.'))
    .map((e) => [
      e.key,
      (e.type === 'array'
        ? { type: 'array', itemType: e.itemType!, value: e.value }
        : { type: e.type, value: e.value }) as GgufEntryInput,
    ]);
  const vocabOnly = writeGguf(entries, []);
  await writeAtomic(path, vocabOnly);
  return parseGguf(vocabOnly).metadata;
}

async function loadHfJson<T>(repo: string, revision: string, file: string): Promise<T> {
  const path = cacheKey(repo, revision, file, '');
  try {
    return JSON.parse(decoder.decode(await disk.readFile(path))) as T;
  } catch (error) {
    if ((error as { code?: string }).code !== 'ENOENT') throw error;
  }
  const url = `https://huggingface.co/${repo}/resolve/${revision}/${file}`;
  const response = await fetchBytesWithTimeout(url);
  if (!response.ok) throw new Error(`HTTP ${response.status} fetching ${url}`);
  const { bytes } = response;
  await writeAtomic(path, bytes);
  return JSON.parse(decoder.decode(bytes)) as T;
}

interface HfCase {
  readonly text: string;
  readonly ids: readonly number[];
  readonly ids_with_special?: readonly number[];
  readonly chat?: string;
}

interface HfVocabSpec {
  readonly family: string;
  readonly repo: string;
  readonly revision: string;
  readonly file: string;
  readonly initialBytes: number;
  readonly cases: readonly HfCase[];
}

// Expected token IDs recorded against Hugging Face transformers for pinned
// Apache-2.0 (SmolLM2, Mistral v0.3) and MIT (Phi-3) models.
const HF_VOCAB_SPECS: readonly HfVocabSpec[] = [
  {
    family: 'smollm2',
    repo: 'bartowski/SmolLM2-135M-Instruct-GGUF',
    revision: '09816acd5d99df7be770d85ea30822623dab342c',
    file: 'SmolLM2-135M-Instruct-Q4_K_M.gguf',
    initialBytes: 2 * 1024 * 1024,
    cases: [
      { text: 'Hello world', ids: [19556, 905], ids_with_special: [19556, 905] },
      {
        text: ' leading space and  double  spaces',
        ids: [2899, 1898, 284, 216, 5561, 216, 5600],
        ids_with_special: [2899, 1898, 284, 216, 5561, 216, 5600],
      },
      {
        text: 'Numbers: 1234567 3.14159 -42',
        ids: [
          39006, 42, 216, 33, 34, 35, 36, 37, 38, 39, 216, 35, 30, 33, 36, 33, 37, 41, 731, 36, 34,
        ],
        ids_with_special: [
          39006, 42, 216, 33, 34, 35, 36, 37, 38, 39, 216, 35, 30, 33, 36, 33, 37, 41, 731, 36, 34,
        ],
      },
      {
        text: 'Unicode: café naïve 日本語 😀 Ελληνικά',
        ids: [
          3706, 15817, 42, 37366, 15486, 46494, 17097, 241, 115, 40993, 179, 120, 248, 40303, 218,
          5664, 239, 17162, 17162, 25723, 11517, 12001, 21118, 26112,
        ],
        ids_with_special: [
          3706, 15817, 42, 37366, 15486, 46494, 17097, 241, 115, 40993, 179, 120, 248, 40303, 218,
          5664, 239, 17162, 17162, 25723, 11517, 12001, 21118, 26112,
        ],
      },
      {
        text: 'tabs\tand\nnewlines\n\n  indented',
        ids: [100, 7366, 197, 397, 198, 2241, 5110, 8866, 641, 6574],
        ids_with_special: [100, 7366, 197, 397, 198, 2241, 5110, 8866, 641, 6574],
      },
      {
        text: "contractions: don't, it's, we'll, I'M",
        ids: [26169, 438, 42, 1326, 982, 28, 357, 506, 28, 392, 3060, 28, 339, 23, 61],
        ids_with_special: [26169, 438, 42, 1326, 982, 28, 357, 506, 28, 392, 3060, 28, 339, 23, 61],
      },
      {
        text: 'code: def f(x):\n    return x**2  # square',
        ids: [4635, 42, 753, 275, 24, 104, 727, 472, 1003, 1792, 828, 34, 216, 907, 5222],
        ids_with_special: [
          4635, 42, 753, 275, 24, 104, 727, 472, 1003, 1792, 828, 34, 216, 907, 5222,
        ],
      },
      { text: '', ids: [], ids_with_special: [] },
      {
        text: '<|im_start|>system\nYou are a helpful AI assistant named SmolLM, trained by Hugging Face<|im_end|>\n<|im_start|>user\nHello! How are you?<|im_end|>\n<|im_start|>assistant\n',
        ids: [
          1, 9690, 198, 2683, 359, 253, 5356, 5646, 11173, 3365, 3511, 308, 34519, 28, 7018, 411,
          407, 19712, 8182, 2, 198, 1, 4093, 198, 19556, 17, 1073, 359, 346, 47, 2, 198, 1, 520,
          9531, 198,
        ],
        chat: 'user',
      },
      {
        text: '<|im_start|>system\nYou are a helpful AI assistant named SmolLM, trained by Hugging Face<|im_end|>\n<|im_start|>user\nWhat is 2+2?<|im_end|>\n<|im_start|>assistant\nIt is 4.<|im_end|>\n<|im_start|>user\n  And 3+3?\n<|im_end|>\n<|im_start|>assistant\n',
        ids: [
          1, 9690, 198, 2683, 359, 253, 5356, 5646, 11173, 3365, 3511, 308, 34519, 28, 7018, 411,
          407, 19712, 8182, 2, 198, 1, 4093, 198, 1780, 314, 216, 34, 27, 34, 47, 2, 198, 1, 520,
          9531, 198, 1589, 314, 216, 36, 30, 2, 198, 1, 4093, 3805, 1350, 216, 35, 27, 35, 47, 198,
          2, 198, 1, 520, 9531, 198,
        ],
        chat: 'multi_turn',
      },
    ],
  },
  {
    family: 'phi3',
    repo: 'bartowski/Phi-3.5-mini-instruct-GGUF',
    revision: '6d70da17e749a471ccb62ade694486011a75cda3',
    file: 'Phi-3.5-mini-instruct-IQ4_XS.gguf',
    initialBytes: 1024 * 1024,
    cases: [
      { text: 'Hello world', ids: [15043, 3186], ids_with_special: [15043, 3186] },
      {
        text: ' leading space and  double  spaces',
        ids: [29871, 8236, 2913, 322, 29871, 3765, 29871, 8162],
        ids_with_special: [29871, 8236, 2913, 322, 29871, 3765, 29871, 8162],
      },
      {
        text: 'Numbers: 1234567 3.14159 -42',
        ids: [
          11848, 2596, 29901, 29871, 29896, 29906, 29941, 29946, 29945, 29953, 29955, 29871, 29941,
          29889, 29896, 29946, 29896, 29945, 29929, 448, 29946, 29906,
        ],
        ids_with_special: [
          11848, 2596, 29901, 29871, 29896, 29906, 29941, 29946, 29945, 29953, 29955, 29871, 29941,
          29889, 29896, 29946, 29896, 29945, 29929, 448, 29946, 29906,
        ],
      },
      {
        text: 'Unicode: café naïve 日本語 😀 Ελληνικά',
        ids: [
          23862, 29901, 274, 28059, 1055, 30085, 345, 29871, 30325, 30346, 30968, 29871, 243, 162,
          155, 131, 29871, 30311, 30142, 30142, 30183, 30133, 30136, 30173, 30216,
        ],
        ids_with_special: [
          23862, 29901, 274, 28059, 1055, 30085, 345, 29871, 30325, 30346, 30968, 29871, 243, 162,
          155, 131, 29871, 30311, 30142, 30142, 30183, 30133, 30136, 30173, 30216,
        ],
      },
      {
        text: 'tabs\tand\nnewlines\n\n  indented',
        ids: [18859, 12, 392, 13, 1482, 9012, 13, 13, 29871, 1399, 14927],
        ids_with_special: [18859, 12, 392, 13, 1482, 9012, 13, 13, 29871, 1399, 14927],
      },
      {
        text: "contractions: don't, it's, we'll, I'M",
        ids: [
          6761, 1953, 29901, 1016, 29915, 29873, 29892, 372, 29915, 29879, 29892, 591, 29915, 645,
          29892, 306, 29915, 29924,
        ],
        ids_with_special: [
          6761, 1953, 29901, 1016, 29915, 29873, 29892, 372, 29915, 29879, 29892, 591, 29915, 645,
          29892, 306, 29915, 29924,
        ],
      },
      {
        text: 'code: def f(x):\n    return x**2  # square',
        ids: [
          775, 29901, 822, 285, 29898, 29916, 1125, 13, 1678, 736, 921, 1068, 29906, 29871, 396,
          6862,
        ],
        ids_with_special: [
          775, 29901, 822, 285, 29898, 29916, 1125, 13, 1678, 736, 921, 1068, 29906, 29871, 396,
          6862,
        ],
      },
      { text: '', ids: [], ids_with_special: [] },
      {
        text: '<|user|>\nHello! How are you?<|end|>\n<|assistant|>\n',
        ids: [32010, 15043, 29991, 1128, 526, 366, 29973, 32007, 32001],
        chat: 'user',
      },
      {
        text: '<|user|>\nWhat is 2+2?<|end|>\n<|assistant|>\nIt is 4.<|end|>\n<|user|>\n  And 3+3?\n<|end|>\n<|assistant|>\n',
        ids: [
          32010, 1724, 338, 29871, 29906, 29974, 29906, 29973, 32007, 32001, 739, 338, 29871, 29946,
          29889, 32007, 32010, 1126, 29871, 29941, 29974, 29941, 29973, 13, 32007, 32001,
        ],
        chat: 'multi_turn',
      },
    ],
  },
  {
    family: 'mistral',
    repo: 'second-state/Mistral-7B-Instruct-v0.3-GGUF',
    revision: '1b61eaebc05628c996532ffb676c6f209824216a',
    file: 'Mistral-7B-Instruct-v0.3-Q2_K.gguf',
    initialBytes: 1024 * 1024,
    cases: [
      { text: 'Hello world', ids: [23325, 2294], ids_with_special: [1, 23325, 2294] },
      {
        text: ' leading space and  double  spaces',
        ids: [6142, 3532, 1072, 29473, 4347, 29473, 11367],
        ids_with_special: [1, 6142, 3532, 1072, 29473, 4347, 29473, 11367],
      },
      {
        text: 'Numbers: 1234567 3.14159 -42',
        ids: [
          16523, 2659, 29515, 29473, 29508, 29518, 29538, 29549, 29550, 29552, 29555, 29473, 29538,
          29491, 29508, 29549, 29508, 29550, 29542, 1155, 29549, 29518,
        ],
        ids_with_special: [
          1, 16523, 2659, 29515, 29473, 29508, 29518, 29538, 29549, 29550, 29552, 29555, 29473,
          29538, 29491, 29508, 29549, 29508, 29550, 29542, 1155, 29549, 29518,
        ],
      },
      {
        text: 'Unicode: café naïve 日本語 😀 Ελληνικά',
        ids: [
          1703, 16303, 29515, 29113, 2647, 29688, 1101, 29473, 29910, 29887, 31089, 29473, 31343,
          29473, 30331, 29795, 29795, 29817, 29744, 29748, 29813, 29969,
        ],
        ids_with_special: [
          1, 1703, 16303, 29515, 29113, 2647, 29688, 1101, 29473, 29910, 29887, 31089, 29473, 31343,
          29473, 30331, 29795, 29795, 29817, 29744, 29748, 29813, 29969,
        ],
      },
      {
        text: 'tabs\tand\nnewlines\n\n  indented',
        ids: [1029, 5505, 780, 1159, 781, 1863, 8831, 781, 781, 29473, 1944, 13481],
        ids_with_special: [1, 1029, 5505, 780, 1159, 781, 1863, 8831, 781, 781, 29473, 1944, 13481],
      },
      {
        text: "contractions: don't, it's, we'll, I'M",
        ids: [
          12155, 2076, 29515, 1717, 29510, 29475, 29493, 1146, 29510, 29481, 29493, 1246, 29510,
          1352, 29493, 1083, 29510, 29523,
        ],
        ids_with_special: [
          1, 12155, 2076, 29515, 1717, 29510, 29475, 29493, 1146, 29510, 29481, 29493, 1246, 29510,
          1352, 29493, 1083, 29510, 29523,
        ],
      },
      {
        text: 'code: def f(x):\n    return x**2  # square',
        ids: [
          3464, 29515, 1569, 1053, 29500, 29512, 2097, 781, 3055, 1372, 2086, 1116, 29518, 29473,
          1190, 8698,
        ],
        ids_with_special: [
          1, 3464, 29515, 1569, 1053, 29500, 29512, 2097, 781, 3055, 1372, 2086, 1116, 29518, 29473,
          1190, 8698,
        ],
      },
      { text: '', ids: [], ids_with_special: [1] },
      {
        text: '<s>[INST] Hello! How are you?[/INST]',
        ids: [1, 3, 23325, 29576, 2370, 1228, 1136, 29572, 4],
        chat: 'user',
      },
      {
        text: '<s>[INST] What is 2+2?[/INST] It is 4.</s>[INST]   And 3+3?\n[/INST]',
        ids: [
          1, 3, 2592, 1117, 29473, 29518, 29574, 29518, 29572, 4, 1429, 1117, 29473, 29549, 29491,
          2, 3, 1027, 1783, 29473, 29538, 29574, 29538, 29572, 781, 4,
        ],
        chat: 'multi_turn',
      },
    ],
  },
];

const QWEN25_PROMPTS = [
  'Hello world',
  ' leading space and  double  spaces',
  'Numbers: 1234567 3.14159 -42',
  'Unicode: café naïve 日本語 😀 Ελληνικά',
  'tabs\tand\nnewlines\n\n  indented',
  "contractions: don't, it's, we'll, I'M",
  'code: def f(x):\n    return x**2  # square',
  '',
  '<|im_start|>system\nYou are Qwen.<|im_end|>\n<|im_start|>user\nHello! How are you?<|im_end|>\n<|im_start|>assistant\n',
  '<|im_start|>user\nWhat is 2+2?<|im_end|>\n<|im_start|>assistant\nIt is 4.<|im_end|>\n<|im_start|>user\n  And 3+3?\n<|im_end|>\n<|im_start|>assistant\n',
];

describe('internal:llm/vocab — Hugging Face parity', () => {
  for (const spec of HF_VOCAB_SPECS) {
    it(
      `encodes ${spec.family} prompts to the Hugging Face ids and decodes them back`,
      { timeout: 60_000 },
      async (t) => {
        const metadata = await loadHfGgufMetadata(spec);
        const vocab = ggufVocab(metadata);
        const { tokenizer } = vocab;
        // Byte-level BPE, and SentencePiece without a space prefix, decode to the exact input.
        const prefixed =
          vocab.model === 'llama' && metadata.get('tokenizer.ggml.add_space_prefix') !== false;
        const lossless = !prefixed;
        t.ok(
          spec.cases.some((c) => c.chat),
          'covers rendered chat prompts',
        );
        for (const c of spec.cases) {
          const label = `${spec.family} ${JSON.stringify(c.text)}`;
          t.deepEqual(tokenizer.encode(c.text, { addSpecialTokens: false }).ids, c.ids, label);
          if (c.ids_with_special)
            t.deepEqual(tokenizer.encode(c.text).ids, c.ids_with_special, label);
          const text = tokenizer.decode(c.ids, { skipSpecialTokens: false });
          if (lossless) t.equal(text, c.text, `${label} decodes exactly`);
          t.deepEqual(
            tokenizer.encode(text, { addSpecialTokens: false }).ids,
            c.ids,
            `${label} survives a decode round trip`,
          );
          // Streaming pieces agree with the tokenizer's decode, less the space prefix.
          const stream = new TextDecoder();
          let pieces = '';
          for (const id of c.ids)
            pieces += stream.decode(vocab.pieceBytes(id, true), { stream: true });
          pieces += stream.decode();
          if (prefixed && pieces.startsWith(' ')) pieces = pieces.slice(1);
          t.equal(pieces, text, `${label} pieces`);
        }
      },
    );
  }

  it(
    'encodes qwen2.5 GGUF prompts to the exact ids of Qwen2.5 tokenizer.json',
    { timeout: 60_000 },
    async (t) => {
      const [metadata, hfSpec] = await Promise.all([
        loadHfGgufMetadata({
          repo: 'Qwen/Qwen2.5-0.5B-Instruct-GGUF',
          revision: '9217f5db79a29953eb74d5343926648285ec7e67',
          file: 'qwen2.5-0.5b-instruct-q4_k_m.gguf',
          initialBytes: 8 * 1024 * 1024,
        }),
        loadHfJson<TokenizerSpec>(
          'Qwen/Qwen2.5-0.5B-Instruct',
          '7ae557604adf67be50417f59c2c2f167def9a775',
          'tokenizer.json',
        ),
      ]);
      const vocab = ggufVocab(metadata);
      const ref = Tokenizer.fromJSON(hfSpec);
      for (const text of QWEN25_PROMPTS) {
        const label = `qwen2.5 ${JSON.stringify(text)}`;
        const expected = ref.encode(text, { addSpecialTokens: false }).ids;
        const actual = vocab.tokenizer.encode(text, { addSpecialTokens: false }).ids;
        t.deepEqual(actual, expected, label);
        t.deepEqual(vocab.tokenizer.encode(text).ids, ref.encode(text).ids, `${label} special`);
        t.equal(
          vocab.tokenizer.decode(actual, { skipSpecialTokens: false }),
          text,
          `${label} decodes exactly`,
        );
        const stream = new TextDecoder();
        let pieces = '';
        for (const id of actual)
          pieces += stream.decode(vocab.pieceBytes(id, true), { stream: true });
        pieces += stream.decode();
        t.equal(pieces, text, `${label} pieces`);
      }
    },
  );
});

// Live parity: set FINO_LOCAL_PARITY_MODEL to a GGUF file and put llama-tokenize
// on PATH (or name it with FINO_LLAMA_TOKENIZE).
const PARITY_MODEL = env.FINO_LOCAL_PARITY_MODEL;
const CORPUS = [
  'Hello, world!',
  '  leading and   multiple   spaces  ',
  'tabs\tand\nnewlines\n\n\nend',
  'Numbers 1234567 and 3.14159, 2024-12-09',
  'unicode: café naïve 日本語 😀🎉 Ελληνικά',
  '<|im_start|>user\nHi there<|im_end|>\n<|im_start|>assistant\n',
  "don't I'll we're THEY'LL",
  'code: def f(x):\n    return x**2  # square',
  '<s>text</s> and <|endoftext|>after',
  'x y and ﬁ ligature',
  '',
  '\n',
];

async function readAll(stream: AsyncIterable<Uint8Array>): Promise<string> {
  const stream_ = new TextDecoder();
  let text = '';
  for await (const chunk of stream) text += stream_.decode(chunk, { stream: true });
  return text + stream_.decode();
}

async function llamaTokenize(model: string, text: string): Promise<number[]> {
  await using proc = new Process(env.FINO_LLAMA_TOKENIZE ?? 'llama-tokenize', [
    '-m',
    model,
    '--stdin',
    '--ids',
    '--log-disable',
  ]);
  await proc.stdin.write(new TextEncoder().encode(text));
  proc.stdin.close();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      proc.kill();
      reject(new Error('llama-tokenize did not finish within 30s'));
    }, 30_000);
  });
  try {
    const [stdout, , status] = await Promise.race([
      Promise.all([readAll(proc.stdout), readAll(proc.stderr), proc.wait()]),
      deadline,
    ]);
    if (status.code !== 0) throw new Error(`llama-tokenize exited with ${status.code}`);
    return JSON.parse(stdout.trim().split('\n').at(-1)!) as number[];
  } finally {
    clearTimeout(timer);
  }
}

describe('internal:llm/vocab — llama.cpp parity', () => {
  it(
    'tokenizes a corpus to the same ids as llama-tokenize',
    {
      skip: PARITY_MODEL
        ? false
        : 'set FINO_LOCAL_PARITY_MODEL to a GGUF file to compare with llama.cpp',
      timeout: 120_000,
    },
    async (t) => {
      await using file = await openGguf(PARITY_MODEL!);
      const vocab = ggufVocab(file.metadata);
      for (const text of CORPUS) {
        t.deepEqual(
          vocab.tokenizer.encode(text).ids,
          await llamaTokenize(PARITY_MODEL!, text),
          JSON.stringify(text),
        );
      }
    },
  );
});
