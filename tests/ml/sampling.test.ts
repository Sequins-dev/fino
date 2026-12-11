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

  it('reuses full-vocab sort scratch across calls and evicts penalty ring buffer accurately', (t) => {
    const fullSort = new Sampler(128, {
      temperature: 0.9,
      topK: 0,
      topP: 0.9,
      minP: 0.01,
      seed: 7n,
    });
    const logitsA = Float32Array.from({ length: 128 }, (_, i) => Math.sin(i * 0.7));
    const logitsB = Float32Array.from({ length: 128 }, (_, i) => Math.cos(i * 0.3));
    const freshA = new Sampler(128, { temperature: 0.9, topK: 0, topP: 0.9, minP: 0.01, seed: 7n });
    const seq1 = [fullSort.sample(logitsA), fullSort.sample(logitsB), fullSort.sample(logitsA)];
    const seq2 = [freshA.sample(logitsA), freshA.sample(logitsB), freshA.sample(logitsA)];
    t.deepEqual(seq1, seq2, 'reused #keys scratch produces identical deterministic draws');

    // Ring buffer of length 2: accepting 0, 1, 2 evicts 0 so token 0 is no longer penalized.
    const ring = new Sampler(4, {
      temperature: 0,
      penaltyLastN: 2,
      presencePenalty: 1.0,
      frequencyPenalty: 0.5,
    });
    const base = new Float32Array([2.0, 1.9, 1.8, 0.5]);
    t.equal(ring.sample(base), 0);
    ring.accept(0);
    // Token 0 penalized to 2.0 - 1.5 = 0.5; token 1 wins.
    t.equal(ring.sample(base), 1);
    ring.accept(1);
    // Tokens 0 and 1 penalized; token 2 wins.
    t.equal(ring.sample(base), 2);
    ring.accept(2);
    // Window is now [1, 2]; token 0 evicted so token 0 is unpenalized and wins again.
    t.equal(ring.sample(base), 0);
  });
});
