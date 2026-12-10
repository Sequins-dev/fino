/**
 * Public surface tests for fino:ml/sampling and backwards-compatible re-export identity.
 */
import { describe, it } from 'fino:test/test';
import { Sampler, argmax, resolveSampling, type SamplingOptions } from 'fino:ml/sampling';
import {
  Sampler as InternalSampler,
  argmax as internalArgmax,
  resolveSampling as internalResolveSampling,
} from 'internal:llm/sampling';

describe('fino:ml/sampling', () => {
  it('re-exports identical symbols from internal:llm/sampling', (t) => {
    t.equal(Sampler, InternalSampler);
    t.equal(argmax, internalArgmax);
    t.equal(resolveSampling, internalResolveSampling);
  });

  it('samples deterministically for a given seed and respects greedy/penalty controls', (t) => {
    const opts: SamplingOptions = { temperature: 0.7, topK: 3, topP: 0.9, minP: 0.05, seed: 42n };
    const resolved = resolveSampling(opts);
    t.equal(resolved.seed, 42n);
    t.equal(resolved.topK, 3);

    const a = new Sampler(5, opts);
    const b = new Sampler(5, opts);
    const logits = new Float32Array([0.2, 2.4, 2.1, -0.5, 1.3]);
    t.equal(argmax(logits), 1);

    const seqA = [a.sample(logits), a.sample(logits), a.sample(logits)];
    const seqB = [b.sample(logits), b.sample(logits), b.sample(logits)];
    t.deepEqual(seqA, seqB);
    t.equal(a.draws, 3);

    const greedy = new Sampler(3, { temperature: 0, presencePenalty: 2.0 });
    t.equal(greedy.sample([1.0, 2.0, 0.5]), 1);
    greedy.accept(1);
    t.equal(greedy.sample([1.0, 2.0, 0.5]), 0);
  });
});
