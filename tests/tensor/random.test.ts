/**
 * Seeded random tensors: Philox and SplitMix64 against their published
 * vectors, the stream derived from them as the design specifies, pinned
 * golden values, counter and state semantics, splitting, the shape of each
 * distribution, and every refusal.
 */
import { describe, it } from 'fino:test/test';
import { Generator, realize, tensor, type Tensor } from 'fino:tensor';
import { mulhi32, philox4x32 } from 'internal:runtime/philox';
import { splitMix64 } from 'internal:runtime/random';

const values = async (t: Tensor) => Array.from(await t.data(), Number);
const hex = (words: Uint32Array) => Array.from(words, (w) => w.toString(16).padStart(8, '0'));

const mean = (xs: readonly number[]) => xs.reduce((s, x) => s + x, 0) / xs.length;
const variance = (xs: readonly number[]) => {
  const m = mean(xs);
  return mean(xs.map((x) => (x - m) ** 2));
};

describe('random: primitives', () => {
  it('computes Philox4x32-10 as the Random123 known-answer vectors', (t) => {
    const out = new Uint32Array(4);
    philox4x32(0, 0, 0, 0, 0, 0, out);
    t.deepEqual(hex(out), ['6627e8d5', 'e169c58d', 'bc57ac4c', '9b00dbd8']);
    const f = 0xffffffff;
    philox4x32(f, f, f, f, f, f, out);
    t.deepEqual(hex(out), ['408f276d', '41c83b0e', 'a20bc7c6', '6d5451fd']);
    const wide = new Uint32Array(8);
    philox4x32(0x243f6a88, 0x85a308d3, 0x13198a2e, 0x03707344, 0xa4093822, 0x299f31d0, wide, 4);
    t.deepEqual(hex(wide.subarray(4)), ['d16cfe09', '94fdcceb', '5001e420', '24126ea1']);
    t.deepEqual(Array.from(wide.subarray(0, 4)), [0, 0, 0, 0], 'writes only from the offset given');
  });

  it('takes the exact high word of a 32-bit product', (t) => {
    for (const [a, b] of [
      [0, 0],
      [0xffffffff, 0xffffffff],
      [0x80000000, 2],
      [0x12345678, 0x9abcdef0],
      [0xffff, 0x10001],
    ]) {
      t.equal(mulhi32(a!, b!), Number((BigInt(a!) * BigInt(b!)) >> 32n), `${a} * ${b}`);
    }
  });

  it('steps SplitMix64 as the reference does', (t) => {
    const first = splitMix64(0n);
    t.equal(first.value, 0xe220a8397b1dcdafn);
    t.equal(splitMix64(first.next).value, 0x6e789e6aa1b965f4n);
  });
});

describe('random: the stream', () => {
  it('derives uniform values from Philox words as specified', async (t) => {
    const key = splitMix64(0n).value;
    const k0 = Number(key & 0xffffffffn);
    const k1 = Number(key >> 32n);
    const words = new Uint32Array(8);
    philox4x32(0, 0, 0, 0, k0, k1, words, 0);
    philox4x32(1, 0, 0, 0, k0, k1, words, 4);
    const want = Array.from(words.subarray(0, 6), (w) => (w >>> 8) * 2 ** -24);
    t.deepEqual(await values(new Generator(0).uniform([6])), want);
  });

  it('keeps its golden values', async (t) => {
    const g = new Generator(0);
    const [u, n, r] = [g.uniform([6]), g.normal([6]), g.randint(0, 10, [8])];
    await realize(u, n, r);
    t.deepEqual(
      await values(u),
      [
        0.6636289358139038, 0.14373505115509033, 0.4897271990776062, 0.253673791885376,
        0.25219547748565674, 0.6766487956047058,
      ],
    );
    t.deepEqual(
      await values(n),
      [
        -0.8710587024688721, 0.12887264788150787, 1.356429934501648, -1.3353023529052734,
        0.47589799761772156, -1.8498635292053223,
      ],
    );
    t.deepEqual(await values(r), [2, 0, 1, 6, 6, 3, 0, 9]);
    t.deepEqual(g.state, { seed: 0n, offset: 6n });
  });

  it('pairs normal lanes so each pair shares one radius', async (t) => {
    const z = await values(new Generator(9).normal([8], { dtype: 'f64' }));
    const key = splitMix64(9n).value;
    const words = new Uint32Array(8);
    philox4x32(0, 0, 0, 0, Number(key & 0xffffffffn), Number(key >> 32n), words);
    philox4x32(1, 0, 0, 0, Number(key & 0xffffffffn), Number(key >> 32n), words, 4);
    for (let pair = 0; pair < 8; pair += 2) {
      const u1 = (words[pair]! >>> 8) * 2 ** -24;
      const radius = Math.sqrt(-2 * Math.log(u1));
      t.ok(Math.abs(Math.hypot(z[pair]!, z[pair + 1]!) - radius) < 1e-12, `pair ${pair}`);
    }
  });

  it('advances the counter by whole blocks of four, at composition', async (t) => {
    const g = new Generator(42);
    const first = g.uniform([5]);
    t.equal(g.state.offset, 2n, 'five elements take two blocks, before anything is realized');
    const second = g.uniform([3]);
    t.equal(g.state.offset, 3n);
    g.uniform([0]);
    t.equal(g.state.offset, 3n, 'an empty tensor takes no counter');
    // Realizing out of order changes nothing: each tensor owns its counters.
    const later = await values(second);
    const whole = await values(new Generator(42).uniform([11]));
    t.deepEqual(await values(first), whole.slice(0, 5));
    t.deepEqual(later, whole.slice(8, 11));
  });

  it('crosses a 32-bit counter boundary into the high word', async (t) => {
    const g = Generator.fromState({ seed: 3n, offset: 2n ** 32n - 1n });
    const straddling = await values(g.uniform([8]));
    const before = await values(
      Generator.fromState({ seed: 3n, offset: 2n ** 32n - 1n }).uniform([4]),
    );
    const after = await values(Generator.fromState({ seed: 3n, offset: 2n ** 32n }).uniform([4]));
    t.deepEqual(straddling, [...before, ...after]);
    t.notEqual(
      String(after),
      String(await values(new Generator(3).uniform([4]))),
      'the high word reaches Philox',
    );
  });

  it('is the same stream on every device and for every equal state', async (t) => {
    const a = new Generator(7);
    a.uniform([3]);
    const b = Generator.fromState(a.state);
    t.deepEqual(await values(a.normal([9], { device: 'cpu' })), await values(b.normal([9])));
    t.deepEqual(
      await values(new Generator(7n).uniform([4])),
      await values(new Generator(7).uniform([4])),
    );
    t.notEqual(
      String(await values(new Generator(8).uniform([4]))),
      String(await values(new Generator(7).uniform([4]))),
    );
  });

  it('records its key and counter, which are all a value depends on', (t) => {
    const g = new Generator(1);
    g.uniform([4]);
    const x = g.normal([2], { mean: 3, std: 0.5 });
    t.equal(x.node.op, 'random');
    const key = splitMix64(1n).value;
    t.deepEqual(x.node.attrs, {
      distribution: 'normal',
      key: [Number(key & 0xffffffffn), Number(key >> 32n)],
      counter: [1, 0],
      a: 3,
      b: 0.5,
    });
  });
});

describe('random: state and splitting', () => {
  it('exposes a frozen state that rebuilds the generator', (t) => {
    const g = new Generator(2n ** 64n - 1n);
    g.uniform([9]);
    const state = g.state;
    t.ok(Object.isFrozen(state));
    t.deepEqual(state, { seed: 2n ** 64n - 1n, offset: 3n });
    t.deepEqual(Generator.fromState(state).state, state);
  });

  it('splits into reproducible, distinct, decorrelated children', async (t) => {
    const g = new Generator(11);
    const before = g.state.seed;
    const [a, b] = g.split(2);
    t.notEqual(g.state.seed, before, 'splitting advances the parent');
    const [c] = g.split(1);
    const [again] = new Generator(11).split(1);
    t.deepEqual(
      await values(again!.uniform([4])),
      await values(new Generator(11).split(2)[0]!.uniform([4])),
    );
    const xs = await values(a!.normal([4096], { dtype: 'f64' }));
    const ys = await values(b!.normal([4096], { dtype: 'f64' }));
    const zs = await values(c!.normal([4096], { dtype: 'f64' }));
    const correlation = (p: number[], q: number[]) =>
      mean(p.map((x, i) => (x - mean(p)) * (q[i]! - mean(q)))) /
      Math.sqrt(variance(p) * variance(q));
    t.ok(Math.abs(correlation(xs, ys)) < 0.06, `a with b: ${correlation(xs, ys)}`);
    t.ok(Math.abs(correlation(xs, zs)) < 0.06, `a with a later split: ${correlation(xs, zs)}`);
    const parent = await values(g.normal([4096], { dtype: 'f64' }));
    t.ok(Math.abs(correlation(xs, parent)) < 0.06, 'and with the parent');
    t.deepEqual(new Generator(1).split(0), []);
  });

  it('keeps a split parent consistent with its state, on a new stream', async (t) => {
    const g = new Generator(12);
    g.uniform([4]);
    g.split(3);
    const rebuilt = Generator.fromState(g.state);
    const next = await values(g.uniform([8]));
    t.deepEqual(next, await values(rebuilt.uniform([8])));
    const unsplit = new Generator(12);
    unsplit.uniform([4]);
    t.notEqual(String(next), String(await values(unsplit.uniform([8]))));
  });

  it('refuses seeds, offsets, and split counts out of range', (t) => {
    for (const seed of [-1, 1.5, 2 ** 53, Number.NaN, -1n, 2n ** 64n]) {
      t.throws(() => new Generator(seed), /a generator seed must be an integer in \[0, 2\*\*64\)/);
    }
    t.throws(() => Generator.fromState({ seed: 0n, offset: -1n }), /a generator offset must be/);
    t.throws(() => new Generator(0).split(-1), /split count must be a non-negative integer/);
    t.throws(() => new Generator(0).split(1.5), /split count/);
  });

  it('refuses to reuse a counter once every one is used', (t) => {
    const g = Generator.fromState({ seed: 0n, offset: 2n ** 64n - 2n });
    g.uniform([4]);
    t.throws(() => g.uniform([1]), /this generator has used every counter/);
    t.equal(g.state.offset, 2n ** 64n - 1n, 'a refused draw takes nothing');
    g.uniform([0]);
  });
});

describe('random: distributions', () => {
  it('draws uniform values in [0, 1), exact in every float dtype', async (t) => {
    const g = new Generator(5);
    for (const [dtype, bits] of [
      ['f32', 24],
      ['f64', 24],
      ['f16', 11],
      ['bf16', 8],
    ] as const) {
      const xs = await values(g.uniform([4000], { dtype }));
      t.ok(
        xs.every((x) => x >= 0 && x < 1 && Number.isInteger(x * 2 ** bits)),
        `${dtype} values are multiples of 2**-${bits} below 1`,
      );
      t.ok(Math.abs(mean(xs) - 0.5) < 0.02, `${dtype} mean ${mean(xs)}`);
    }
  });

  it('scales a uniform draw to [low, high)', async (t) => {
    const xs = await values(new Generator(6).uniform([4000], { low: -3, high: 5 }));
    t.ok(xs.every((x) => x >= -3 && x < 5));
    t.ok(Math.abs(mean(xs) - 1) < 0.15);
    t.ok(Math.abs(variance(xs) - 64 / 12) < 0.3);
  });

  it('draws normal values with the mean and std asked for', async (t) => {
    const xs = await values(new Generator(7).normal([8000], { mean: -2, std: 3, dtype: 'f64' }));
    t.ok(Math.abs(mean(xs) + 2) < 0.1, `mean ${mean(xs)}`);
    t.ok(Math.abs(Math.sqrt(variance(xs)) - 3) < 0.1, `std ${Math.sqrt(variance(xs))}`);
    t.ok(
      xs.every((x) => Math.abs(x + 2) <= 3 * Math.sqrt(48 * Math.LN2)),
      'within the reach of Box–Muller',
    );
    t.deepEqual(await values(new Generator(7).normal([3], { mean: 4, std: 0 })), [4, 4, 4]);
  });

  it('draws every integer in a range evenly, without modulo bias', async (t) => {
    const xs = await values(new Generator(8).randint(-3, 4, [7000]));
    const counts = new Map<number, number>();
    for (const x of xs) counts.set(x, (counts.get(x) ?? 0) + 1);
    t.deepEqual(
      [...counts.keys()].sort((a, b) => a - b),
      [-3, -2, -1, 0, 1, 2, 3],
    );
    t.ok(
      [...counts.values()].every((n) => Math.abs(n - 1000) < 120),
      JSON.stringify([...counts]),
    );
  });

  it('draws whole words for a range of 2**32, and other integer and float dtypes', async (t) => {
    const g = Generator.fromState({ seed: 4n, offset: 0n });
    const words = await values(g.randint(0, 2 ** 32, [8], { dtype: 'i64' }));
    const key = splitMix64(4n).value;
    const raw = new Uint32Array(8);
    philox4x32(0, 0, 0, 0, Number(key & 0xffffffffn), Number(key >> 32n), raw);
    philox4x32(1, 0, 0, 0, Number(key & 0xffffffffn), Number(key >> 32n), raw, 4);
    t.deepEqual(words, Array.from(raw));
    const bytes = await values(g.randint(250, 256, [50], { dtype: 'u8' }));
    t.ok(bytes.every((x) => x >= 250 && x <= 255));
    const floats = g.randint(0, 3, [4], { dtype: 'f32' });
    t.equal(floats.dtype, 'f32');
    t.ok((await values(floats)).every((x) => [0, 1, 2].includes(x)));
  });

  it('draws bernoulli trials from a scalar or a tensor of probabilities', async (t) => {
    const g = new Generator(9);
    const coin = g.bernoulli(0.25, [8000]);
    t.equal(coin.dtype, 'bool');
    t.ok(Math.abs(mean(await values(coin)) - 0.25) < 0.02);
    const p = tensor([0, 1, 0, 1, 0.5], { dtype: 'f16' });
    const trials = await Promise.all(Array.from({ length: 4 }, async () => values(g.bernoulli(p))));
    t.ok(
      trials.every((trial) => trial[0] === 0 && trial[1] === 1 && trial[2] === 0 && trial[3] === 1),
    );
    t.deepEqual(await values(g.bernoulli(0, [3])), [0, 0, 0]);
    t.deepEqual(await values(g.bernoulli(1, [3])), [1, 1, 1]);
  });

  it('makes leaves that can require gradients', (t) => {
    const g = new Generator(1);
    const w = g.normal([2, 2], { requiresGrad: true });
    t.ok(w.requiresGrad && w.isLeaf);
    t.notOk(g.uniform([2]).requiresGrad);
  });
});

describe('random: refusals', () => {
  it('refuses bad ranges and dtypes, consuming no counter', (t) => {
    const g = new Generator(0);
    t.throws(
      () => g.uniform([2], { low: 1, high: 1 }),
      /uniform needs finite low < high, not \[1, 1\)/,
    );
    t.throws(() => g.uniform([2], { high: Infinity }), /uniform needs finite low < high/);
    t.throws(() => g.uniform([2], { dtype: 'i32' }), /uniform makes floats, not i32; use randint/);
    t.throws(() => g.uniform([2], { high: 1e6, dtype: 'f16' }), /uniform: .*f16/);
    t.throws(
      () => g.normal([2], { std: -1 }),
      /normal needs a finite mean and a finite std of at least 0/,
    );
    t.throws(() => g.normal([2], { std: 2e4, dtype: 'f16' }), /normal: .*f16/);
    t.throws(() => g.normal([2], { dtype: 'bool' }), /normal makes floats, not bool/);
    t.throws(() => g.randint(3, 3, [2]), /randint needs integers low < high, not \[3, 3\)/);
    t.throws(() => g.randint(0.5, 3, [2]), /randint needs integers/);
    t.throws(
      () => g.randint(0, 2 ** 32 + 1, [2], { dtype: 'i64' }),
      /at most 2\*\*32 values, not 4294967297/,
    );
    t.throws(
      () => g.randint(0, 2, [2], { dtype: 'bool' }),
      /randint cannot make bool; use bernoulli/,
    );
    t.throws(() => g.randint(0, 300, [2], { dtype: 'u8' }), /randint: .*u8/);
    t.throws(
      () => g.randint(0, 2, [2], { requiresGrad: true }),
      /only a float tensor can require gradients/,
    );
    t.throws(() => g.uniform([-1]), /shape/);
    t.throws(() => g.bernoulli(1.5, [2]), /bernoulli needs a probability in \[0, 1\], not 1.5/);
    t.throws(() => g.bernoulli(Number.NaN, [2]), /not NaN/);
    t.throws(
      () => (g.bernoulli as unknown as (p: number) => Tensor)(0.5),
      /bernoulli with a scalar probability needs a shape/,
    );
    t.throws(() => g.bernoulli(tensor([0, 1])), /bernoulli needs float probabilities, not i32/);
    const gone = tensor([0.5]);
    gone.dispose();
    t.throws(() => g.bernoulli(gone), /was disposed/);
    t.equal(g.state.offset, 0n, 'no refused draw took a counter');
  });
});
