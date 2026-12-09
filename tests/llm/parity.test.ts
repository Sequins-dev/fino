/**
 * Live parity with llama.cpp: greedy generation from a real GGUF model on
 * the tensor engine produces the same text as `llama-simple`.
 *
 * Set FINO_LOCAL_PARITY_MODEL to a llama, mistral, or qwen2 GGUF file and put
 * llama-simple on PATH (or name it with FINO_LLAMA_SIMPLE). Skipped otherwise.
 */
import { describe, it } from 'fino:test/test';
import { openGguf } from 'fino:format/gguf';
import { env, Process } from 'fino:process';
import { Session } from 'internal:llm/generate';
import { LlamaModel } from 'internal:llm/llama';
import { ggufVocab } from 'internal:llm/vocab';
import { ReferenceBackend } from 'internal:tensor/reference';

const PARITY_MODEL = env.FINO_LOCAL_PARITY_MODEL;
const PROMPTS = ['Once upon a time', 'The capital of France is'];
const TOKENS = 24;

async function readAll(stream: AsyncIterable<Uint8Array>): Promise<string> {
  const decoder = new TextDecoder();
  let text = '';
  for await (const chunk of stream) text += decoder.decode(chunk, { stream: true });
  return text + decoder.decode();
}

// llama-simple prints the prompt's pieces and then the greedy continuation.
async function llamaSimple(model: string, prompt: string): Promise<string> {
  await using proc = new Process(env.FINO_LLAMA_SIMPLE ?? 'llama-simple', [
    '-m',
    model,
    '-n',
    String(TOKENS),
    prompt,
  ]);
  proc.stdin.close();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      proc.kill();
      reject(new Error('llama-simple did not finish within 60s'));
    }, 60_000);
  });
  try {
    const [stdout, , status] = await Promise.race([
      Promise.all([readAll(proc.stdout), readAll(proc.stderr), proc.wait()]),
      deadline,
    ]);
    if (status.code !== 0) throw new Error(`llama-simple exited with ${status.code}`);
    return stdout;
  } finally {
    clearTimeout(timer);
  }
}

describe('internal:llm — llama.cpp parity', () => {
  it(
    'greedy generation matches llama-simple',
    {
      skip: PARITY_MODEL
        ? false
        : 'set FINO_LOCAL_PARITY_MODEL to a GGUF file to compare with llama.cpp',
      timeout: 600_000,
    },
    async (t) => {
      await using file = await openGguf(PARITY_MODEL!);
      const vocab = ggufVocab(file.metadata);
      using model = await LlamaModel.load(file, new ReferenceBackend());
      using session = await Session.create(model, vocab, { contextSize: 128 });
      for (const prompt of PROMPTS) {
        const result = await session.generate(prompt, { temperature: 0, maxTokens: TOKENS });
        const expected = await llamaSimple(PARITY_MODEL!, prompt);
        t.ok(
          expected.trimEnd().endsWith(result.text.trimEnd()) && result.text.trim() !== '',
          `${JSON.stringify(prompt)}: fino ${JSON.stringify(result.text)}, llama.cpp ${JSON.stringify(expected)}`,
        );
      }
    },
  );
});
