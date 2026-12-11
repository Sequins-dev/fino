/**
 * Benchmarks for fino:ml/sampling
 *
 * Covers `argmax` and `Sampler.sample()` across 32K and 152K vocabularies
 * with greedy (`temperature: 0`), `topK: 40`, `topK: 0` (full sort), and
 * repeat/frequency penalties.
 *
 * Run with: ./target/release/fino bench benchmarks/ml/sampling.bench.ts
 */
import { Sampler, argmax } from 'fino:ml/sampling';
import { bench } from 'fino:bench';

function makeLogits(vocabSize: number): Float32Array {
  const out = new Float32Array(vocabSize);
  let x = 0x12345678;
  for (let i = 0; i < vocabSize; i++) {
    x = (Math.imul(x, 1664525) + 1013904223) | 0;
    out[i] = ((x >>> 0) / 0xffffffff) * 16 - 8;
  }
  out[42] = 11.5;
  out[1337] = 11.2;
  out[2048] = 10.9;
  return out;
}

const LOGITS_32K = makeLogits(32_000);
const LOGITS_152K = makeLogits(152_064);

bench('ml/sampling (32K vocab)', (b) => {
  const greedy = new Sampler(LOGITS_32K.length, { temperature: 0, seed: 1n });
  const topK40 = new Sampler(LOGITS_32K.length, {
    temperature: 0.8,
    topK: 40,
    topP: 0.95,
    seed: 2n,
  });
  const penalized = new Sampler(LOGITS_32K.length, {
    temperature: 0.8,
    topK: 40,
    topP: 0.95,
    repeatPenalty: 1.15,
    frequencyPenalty: 0.1,
    penaltyLastN: 64,
    seed: 3n,
  });
  for (let i = 0; i < 64; i++) penalized.accept((i * 17) % LOGITS_32K.length);
  const fullSort = new Sampler(LOGITS_32K.length, {
    temperature: 0.8,
    topK: 0,
    topP: 0.95,
    seed: 4n,
  });

  b.measure('argmax 32K', () => argmax(LOGITS_32K));
  b.measure('Sampler greedy (temp=0) 32K', () => greedy.sample(LOGITS_32K));
  b.measure('Sampler topK=40 + topP=0.95 32K', () => topK40.sample(LOGITS_32K));
  b.measure('Sampler topK=40 + penalties(64) 32K', () => penalized.sample(LOGITS_32K));
  b.measure('Sampler topK=0 full sort 32K', () => fullSort.sample(LOGITS_32K));
});

bench('ml/sampling (152K vocab)', (b) => {
  const topK40 = new Sampler(LOGITS_152K.length, {
    temperature: 0.8,
    topK: 40,
    topP: 0.95,
    seed: 5n,
  });
  const fullSort = new Sampler(LOGITS_152K.length, {
    temperature: 0.8,
    topK: 0,
    topP: 0.95,
    seed: 6n,
  });

  b.measure('argmax 152K', () => argmax(LOGITS_152K));
  b.measure('Sampler topK=40 + topP=0.95 152K', () => topK40.sample(LOGITS_152K));
  b.measure('Sampler topK=0 full sort 152K', () => fullSort.sample(LOGITS_152K));
});
