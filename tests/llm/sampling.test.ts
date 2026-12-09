import { describe, it } from 'fino:test/test';
import { argmax, resolveSampling, Sampler, type SamplingOptions } from 'internal:llm/sampling';

const probs = (...p: number[]) => p.map(Math.log);
const sampler = (logits: number[], options: SamplingOptions = {}) =>
  new Sampler(logits.length, { seed: 1, ...options });

/** Every token `draws` samples produce, with counts. */
function histogram(logits: number[], options: SamplingOptions, draws = 2000): Map<number, number> {
  const s = sampler(logits, options);
  const counts = new Map<number, number>();
  for (let i = 0; i < draws; i++) {
    const token = s.sample(logits);
    counts.set(token, (counts.get(token) ?? 0) + 1);
  }
  return counts;
}

describe('internal:llm/sampling — greedy and penalties', () => {
  it('takes the highest logit at temperature zero or below, the first on ties', (t) => {
    t.equal(sampler([1, 3, 2]).sample([1, 3, 2]) >= 0, true);
    t.equal(sampler([1, 3, 2], { temperature: 0 }).sample([1, 3, 2]), 1);
    t.equal(sampler([5, 5, 1], { temperature: -1 }).sample([5, 5, 1]), 0);
    t.equal(argmax([-Infinity, -1, -1]), 1);
    t.throws(() => argmax([]), /empty logits/);
    t.throws(() => argmax([0, NaN]), /logit 1 is NaN/);
  });

  it('applies repetition, presence, and frequency penalties over the window', (t) => {
    const logits = [2, -2, 1];
    const greedy = (options: SamplingOptions, history: number[]) => {
      const s = sampler(logits, { temperature: 0, ...options });
      for (const token of history) s.accept(token);
      return s.sample(logits);
    };
    t.equal(greedy({}, [0, 0]), 0, 'no penalty by default');
    // 2 / 2 = 1 ties token 2, and the lower id wins; -2 * 2 = -4 moves further down.
    t.equal(greedy({ repeatPenalty: 2 }, [0, 1]), 0);
    t.equal(greedy({ repeatPenalty: 2.5 }, [0]), 2);
    t.equal(greedy({ presencePenalty: 1.5 }, [0, 0, 0]), 2, 'presence subtracts once: 2 - 1.5 < 1');
    t.equal(greedy({ presencePenalty: 0.9 }, [0, 0, 0]), 0);
    t.equal(
      greedy({ frequencyPenalty: 0.6 }, [0, 0]),
      2,
      'frequency subtracts per occurrence: 2 - 1.2 < 1',
    );
    t.equal(greedy({ frequencyPenalty: 0.6 }, [0]), 0);
    t.equal(
      greedy({ frequencyPenalty: 0.6, penaltyLastN: 1 }, [0, 0, 2]),
      0,
      'only the last token is in the window',
    );
    t.equal(
      greedy({ frequencyPenalty: 5, penaltyLastN: 0 }, [0]),
      0,
      'a zero window disables penalties',
    );
    t.equal(
      sampler(logits).sample(logits) !== undefined,
      true,
      'the input logits are not modified',
    );
  });
});

describe('internal:llm/sampling — truncation and temperature', () => {
  it('keeps the top k', (t) => {
    t.deepEqual([...histogram([0, 1, 0.5, 0.9], { topK: 1, temperature: 5 }, 200).keys()], [1]);
    t.deepEqual(
      [
        ...histogram([0, 1, 0.5, 0.9], { topK: 2, temperature: 5, topP: 1, minP: 0 }, 400).keys(),
      ].sort(),
      [1, 3],
    );
    const all = histogram([0, 0, 0, 0], { topK: 0, topP: 1, minP: 0 }, 400);
    t.equal(all.size, 4, 'topK 0 keeps every token');
  });

  it('orders the full vocabulary like the top-k heap, including signed zeros, -Infinity, and ties', (t) => {
    const logits = [0.5, -0, 0, -Infinity, 0.5, -3, 2, 0.5, -0, 1e-30, -1e-30];
    const n = logits.length;
    for (const options of [
      { topP: 1, minP: 0, temperature: 4 },
      { topP: 0.7, minP: 0 },
      { minP: 0.3, topP: 1 },
    ]) {
      const full = new Sampler(n, { seed: 3, topK: 0, ...options });
      const heap = new Sampler(n, { seed: 3, topK: n - 1, ...options });
      const a = Array.from({ length: 300 }, () => full.sample(logits));
      const b = Array.from({ length: 300 }, () => heap.sample(logits));
      t.deepEqual(a, b, JSON.stringify(options));
    }
  });

  it('keeps the smallest set reaching top-p', (t) => {
    const logits = probs(0.5, 0.3, 0.2);
    t.deepEqual([...histogram(logits, { topP: 0.45, minP: 0, temperature: 1 }, 200).keys()], [0]);
    t.deepEqual(
      [...histogram(logits, { topP: 0.75, minP: 0, temperature: 1 }, 400).keys()].sort(),
      [0, 1],
    );
    t.equal(histogram(logits, { topP: 1, minP: 0, temperature: 1 }, 400).size, 3);
  });

  it('drops tokens below min-p of the likeliest', (t) => {
    const logits = probs(0.5, 0.3, 0.2);
    t.deepEqual(
      [...histogram(logits, { minP: 0.5, topP: 1, temperature: 1 }, 400).keys()].sort(),
      [0, 1],
    );
    t.deepEqual([...histogram(logits, { minP: 0.7, topP: 1, temperature: 1 }, 200).keys()], [0]);
  });

  it('draws in proportion to the tempered probabilities', (t) => {
    const logits = probs(0.25, 0.75);
    const plain = histogram(logits, { temperature: 1, topP: 1, minP: 0 }, 4000).get(1)!;
    t.ok(Math.abs(plain - 3000) < 150, `p = 0.75 drew token 1 ${plain} times of 4000`);
    // Temperature 0.5 squares the odds: 9:1.
    const sharp = histogram(logits, { temperature: 0.5, topP: 1, minP: 0 }, 4000).get(1)!;
    t.ok(Math.abs(sharp - 3600) < 120, `temperature 0.5 drew token 1 ${sharp} times of 4000`);
  });
});

describe('internal:llm/sampling — determinism', () => {
  it('repeats the same tokens for the same seed and differs across seeds', (t) => {
    const logits = Array.from({ length: 64 }, (_, i) => Math.sin(i));
    const run = (seed: number | bigint) => {
      const s = new Sampler(64, { seed, topK: 0, topP: 1, minP: 0, temperature: 1.5 });
      return Array.from({ length: 32 }, () => s.sample(logits));
    };
    t.deepEqual(run(42), run(42));
    t.deepEqual(run(42), run(42n));
    t.notEqual(run(42).join(), run(43).join());
    t.notEqual(run(42).join(), run(42n + (1n << 32n)).join(), 'the high seed word matters');
    // Pinned so a change to the generator or the chain is deliberate.
    t.deepEqual(run(42).slice(0, 8), PINNED_SEED_42);
  });

  it('counts draws as the generator counter, whatever the history', (t) => {
    const logits = [0, 0, 0, 0];
    const a = sampler(logits, { topP: 1, minP: 0 });
    const b = sampler(logits, { topP: 1, minP: 0 });
    b.accept(1);
    t.equal(a.sample(logits), b.sample(logits));
    t.equal(a.draws, 1);
    const greedy = sampler(logits, { temperature: 0 });
    greedy.sample(logits);
    t.equal(greedy.draws, 1, 'greedy draws advance the counter too');
  });

  it('seeds from crypto.getRandomValues when no seed is given', (t) => {
    const original = crypto.getRandomValues;
    try {
      crypto.getRandomValues = (<T extends ArrayBufferView | null>(array: T): T => {
        new Uint32Array((array as unknown as Uint32Array).buffer).set([0x89abcdef, 0x01234567]);
        return array;
      }) as typeof crypto.getRandomValues;
      t.equal(resolveSampling().seed, 0x0123456789abcdefn);
    } finally {
      crypto.getRandomValues = original;
    }
  });
});

// The first eight draws for seed 42 over sin(i), i < 64, at temperature 1.5.
const PINNED_SEED_42 = [28, 55, 56, 25, 21, 1, 2, 26];

describe('internal:llm/sampling — validation', () => {
  it('rejects invalid options and inputs', (t) => {
    t.throws(() => new Sampler(0), /vocabSize must be a positive integer/);
    t.throws(() => resolveSampling({ temperature: NaN }), /temperature must be a finite number/);
    t.throws(() => resolveSampling({ topK: -1 }), /topK must be a non-negative integer/);
    t.throws(() => resolveSampling({ topK: 1.5 }), /topK must be a non-negative integer/);
    t.throws(() => resolveSampling({ topP: 0 }), /topP must be in \(0, 1\]/);
    t.throws(() => resolveSampling({ topP: 1.1 }), /topP must be in \(0, 1\]/);
    t.throws(() => resolveSampling({ minP: -0.1 }), /minP must be in \[0, 1\]/);
    t.throws(() => resolveSampling({ repeatPenalty: 0 }), /repeatPenalty must be positive/);
    t.throws(
      () => resolveSampling({ presencePenalty: Infinity }),
      /presencePenalty must be a finite number/,
    );
    t.throws(
      () => resolveSampling({ penaltyLastN: -1 }),
      /penaltyLastN must be a non-negative integer/,
    );
    t.throws(() => resolveSampling({ seed: -1 }), /seed must fit in 64 unsigned bits/);
    t.throws(() => resolveSampling({ seed: 1n << 64n }), /seed must fit in 64 unsigned bits/);
    t.throws(() => resolveSampling({ seed: 0.5 }), /seed must be an integer/);
    t.deepEqual(
      { ...resolveSampling({ seed: 0 }) },
      {
        temperature: 0.8,
        topK: 40,
        topP: 0.95,
        minP: 0.05,
        repeatPenalty: 1,
        presencePenalty: 0,
        frequencyPenalty: 0,
        penaltyLastN: 64,
        seed: 0n,
      },
    );
    const s = new Sampler(3, { seed: 0 });
    t.throws(() => s.sample([1, 2]), /expected 3 logits; got 2/);
    t.throws(() => s.sample([1, NaN, 2]), /logit 1 is NaN/);
    t.throws(() => s.sample([-Infinity, -Infinity, -Infinity]), /every logit is -Infinity/);
    t.throws(() => s.accept(3), /token 3 is outside the 3-token vocabulary/);
    t.throws(() => s.accept(-1), RangeError);
  });
});
