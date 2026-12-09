import { describe, it } from 'fino:test/test';
import { decompress } from 'fino:compress';
import { DiskFileSystem } from 'fino:file';
import { openGguf, parseGguf, type GgufValue } from 'fino:format/gguf';
import { env, Process } from 'fino:process';
import { byteAlphabet, Tokenizer } from 'fino:text/tokenizer';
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

// Offline parity with Hugging Face tokenizers; see fixtures/hf/README.md.
const HF_FIXTURES = new URL('./fixtures/hf', import.meta.url).pathname;
const HF_FAMILIES = ['smollm2', 'phi3', 'gemma2', 'mistral', 'llama3'] as const;

interface HfCase {
  readonly text: string;
  readonly ids: readonly number[];
  readonly ids_with_special?: readonly number[];
  readonly chat?: string;
}

async function readFixture(name: string): Promise<Uint8Array> {
  const file = await new DiskFileSystem().open(`${HF_FIXTURES}/${name}`, 'r');
  try {
    return await file.bytes();
  } finally {
    await file.close();
  }
}

const hfIds = JSON.parse(decoder.decode(await readFixture('tokenizer-ids.json'))) as {
  families: Record<string, { cases: readonly HfCase[] }>;
};

describe('internal:llm/vocab — Hugging Face parity', () => {
  for (const family of HF_FAMILIES) {
    it(`encodes ${family} prompts to the Hugging Face ids and decodes them back`, async (t) => {
      const gguf = parseGguf(
        decompress(await readFixture(`vocab/${family}.vocab.gguf.gz`), { format: 'gzip' }),
      );
      const vocab = ggufVocab(gguf.metadata);
      const { tokenizer } = vocab;
      // Byte-level BPE, and SentencePiece without a space prefix, decode to the exact input.
      const prefixed =
        vocab.model === 'llama' && gguf.metadata.get('tokenizer.ggml.add_space_prefix') !== false;
      const lossless = !prefixed;
      const cases = hfIds.families[family]!.cases;
      t.ok(
        cases.some((c) => c.chat),
        'covers rendered chat prompts',
      );
      for (const c of cases) {
        const label = `${family} ${JSON.stringify(c.text)}`;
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
    });
  }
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
