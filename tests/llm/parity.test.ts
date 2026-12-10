/**
 * Live parity with llama.cpp on a real GGUF model and the `cpu-simd` device.
 *
 * `llama-simple` generates a greedy continuation; the engine then reads the
 * prompt and that continuation in one pass, and at every position the token
 * llama.cpp chose must be within {@link MARGIN} of the engine's best logit.
 * Both engines quantize activations and sum in different orders, so where
 * two tokens are that close they may each pick a different one, and a free
 * greedy run would diverge from there on; teacher-forcing checks every step.
 *
 * Set FINO_LOCAL_PARITY_MODEL to a llama, mistral, qwen2, qwen3, gemma, or phi3
 * GGUF file and put llama-simple on PATH (or name it with FINO_LLAMA_SIMPLE).
 * Skipped otherwise.
 */
import { describe, it } from 'fino:test/test';
import { openGguf } from 'fino:format/gguf';
import { env, Process } from 'fino:process';
import { Session } from 'internal:llm/generate';
import { DecoderModel as LlamaModel } from 'internal:llm/decoder';
import { ggufVocab } from 'internal:llm/vocab';
import { CpuSimdBackend } from 'internal:tensor/cpu-simd';

const PARITY_MODEL = env.FINO_LOCAL_PARITY_MODEL;
const PROMPTS = ['Once upon a time', 'The capital of France is'];
const TOKENS = 24;
// Logit units. llama.cpp's choices trailed by at most 0.08 on stories15M (Q4_0),
// SmolLM2-135M (Q2_K) and Qwen2.5-0.5B (Q8_0, Q4_K_M) at the time of writing.
const MARGIN = 0.25;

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
    "every token of llama-simple's greedy continuation is within the margin of the best",
    {
      skip: PARITY_MODEL
        ? false
        : 'set FINO_LOCAL_PARITY_MODEL to a GGUF file to compare with llama.cpp',
      timeout: 600_000,
    },
    async (t) => {
      await using file = await openGguf(PARITY_MODEL!);
      const vocab = ggufVocab(file.metadata);
      using model = await LlamaModel.load(file, new CpuSimdBackend());
      using session = await Session.create(model, vocab, { contextSize: 128 });
      for (const prompt of PROMPTS) {
        const printed = await llamaSimple(PARITY_MODEL!, prompt);
        const at = printed.indexOf(prompt);
        t.ok(at >= 0, `llama-simple printed the prompt: ${JSON.stringify(printed)}`);
        const continuation = printed.slice(at + prompt.length).trimEnd();
        const head = session.encode(prompt);
        const ids = session.encode(prompt + continuation);
        t.deepEqual(
          ids.slice(0, head.length),
          head,
          'the continuation leaves the prompt tokens alone',
        );
        using cache = await model.createCache(ids.length);
        const logits = await model.forward(cache, ids, { allLogits: true });
        const width = model.config.vocabSize;
        let worst = 0;
        for (let p = head.length - 1; p < ids.length - 1; p++) {
          const row = logits.subarray(p * width, (p + 1) * width);
          let best = -Infinity;
          for (const v of row) best = Math.max(best, v);
          worst = Math.max(worst, best - row[ids[p + 1]!]!);
        }
        t.ok(
          worst <= MARGIN,
          `${JSON.stringify(prompt)}: llama.cpp's ${JSON.stringify(continuation)} trails the best logit by up to ${worst}`,
        );
      }
    },
  );
});
