/**
 * Tests for the shared Embedder contract helpers in fino:ai/model.
 */
import { describe, it } from 'fino:test/test';
import { embedAll, type Embedder, type EmbedOptions } from 'fino:ai/model';

function counting(maxBatchSize?: number) {
  const batches: string[][] = [];
  const signals: Array<AbortSignal | undefined> = [];
  const embedder: Embedder = {
    dimensions: 1,
    ...(maxBatchSize !== undefined ? { maxBatchSize } : {}),
    async embed(texts: string[], options?: EmbedOptions) {
      batches.push(texts);
      signals.push(options?.signal);
      return texts.map((text) => new Float32Array([text.length]));
    },
  };
  return { embedder, batches, signals };
}

describe('embedAll', () => {
  it('splits input by maxBatchSize and keeps order', async (t) => {
    const { embedder, batches } = counting(2);
    const vectors = await embedAll(embedder, ['a', 'bb', 'ccc', 'dddd', 'eeeee']);
    t.deepEqual(batches, [['a', 'bb'], ['ccc', 'dddd'], ['eeeee']]);
    t.deepEqual(
      vectors.map((v) => v[0]),
      [1, 2, 3, 4, 5],
    );
  });

  it('sends everything at once without a limit and nothing for no input', async (t) => {
    const { embedder, batches } = counting();
    await embedAll(embedder, ['a', 'b', 'c']);
    t.deepEqual(batches, [['a', 'b', 'c']]);
    t.deepEqual(await embedAll(embedder, []), []);
    t.equal(batches.length, 1);
  });

  it('forwards the signal and stops between batches once aborted', async (t) => {
    const { embedder, batches, signals } = counting(1);
    const controller = new AbortController();
    const original = embedder.embed.bind(embedder);
    embedder.embed = async (texts, options) => {
      const out = await original(texts, options);
      controller.abort(new Error('stop'));
      return out;
    };
    await t.rejects(() => embedAll(embedder, ['a', 'b'], { signal: controller.signal }), /stop/);
    t.equal(batches.length, 1, 'no batch starts after the abort');
    t.equal(signals[0], controller.signal);
  });

  it('rejects a batch that returns the wrong number of vectors', async (t) => {
    const embedder: Embedder = {
      dimensions: 1,
      async embed() {
        return [];
      },
    };
    await t.rejects(() => embedAll(embedder, ['a']), RangeError);
  });
});
