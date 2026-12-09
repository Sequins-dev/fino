/**
 * A miniature decoder-only transformer and a task it can only learn by
 * attending: reversing a sequence of digits.
 *
 * Each example is `d0 d1 d2 d3 SEP d3 d2 d1 d0`. The model reads it causally
 * and is scored on the four digits after the separator. Every digit it must
 * emit sits at a different distance behind it, so neither a token nor a
 * position predicts it alone; the loss falls below chance only once attention
 * moves information between positions.
 *
 * Everything is drawn from seeded `Generator`s and composed on the device
 * under test, so a run repeats exactly on one device and follows the same
 * data on every device. Shared by the CPU test in `tests/tensor` and the GPU
 * test in `tests/vulkan`, which the lavapipe CI job runs.
 */
import {
  Generator,
  arange,
  autocast,
  concat,
  full,
  noGrad,
  tensor,
  tidy,
  type AutocastDType,
  type DeviceSpec,
  type Tensor,
} from 'fino:tensor';
import {
  Embedding,
  LayerNorm,
  Linear,
  Module,
  TransformerBlock,
  crossEntropy,
} from 'fino:tensor/nn';
import { AdamW, GradScaler, clipGradNorm } from 'fino:tensor/optim';
import type { Assert } from 'fino:test/assert';
import { backendFor } from 'internal:tensor/create';
import { poolFor } from 'internal:tensor/pool';

/** Digits `0..DIGITS-1`; the separator is the next id. */
export const DIGITS = 6;
export const SEP = DIGITS;
export const VOCAB = DIGITS + 1;
/** Digits per example. */
export const LENGTH = 4;
/** Tokens the model reads: the digits, the separator, and all but the last answer. */
export const CONTEXT = 2 * LENGTH;
export const WIDTH = 16;
export const HEADS = 2;
export const LAYERS = 2;
export const BATCH = 16;

/** Token and position embeddings, causal pre-norm blocks, a final norm, and a language-model head. */
export class TinyLanguageModel extends Module {
  #tokens: Embedding;
  #positions: Embedding;
  #blocks: TransformerBlock[] = [];
  #norm: LayerNorm;
  #head: Linear;

  constructor(generator: Generator, device: DeviceSpec) {
    super();
    this.#tokens = this.registerModule(
      'tokens',
      new Embedding(VOCAB, WIDTH, { generator, device }),
    );
    this.#positions = this.registerModule(
      'positions',
      new Embedding(CONTEXT, WIDTH, { generator, device }),
    );
    for (let i = 0; i < LAYERS; i++) {
      this.#blocks.push(
        this.registerModule(
          `block${i}`,
          new TransformerBlock(WIDTH, HEADS, { generator, device, causal: true, mlpRatio: 2 }),
        ),
      );
    }
    this.#norm = this.registerModule('norm', new LayerNorm(WIDTH, { device }));
    this.#head = this.registerModule('head', new Linear(WIDTH, VOCAB, { generator, device }));
  }

  /** Logits `[batch, tokens, VOCAB]` for ids `[batch, tokens]`, `tokens <= CONTEXT`. */
  forward(ids: Tensor): Tensor {
    this.checkInput(ids);
    const positions = arange(ids.shape[1]!, { device: ids.device });
    let hidden = this.#tokens.forward(ids).add(this.#positions.forward(positions));
    for (const block of this.#blocks) hidden = block.forward(hidden);
    return this.#head.forward(this.#norm.forward(hidden));
  }
}

/** A batch of examples: the digits, the model's input, and the reversed digits it must emit. */
export interface Batch extends Disposable {
  digits: Tensor;
  inputs: Tensor;
  targets: Tensor;
  dispose(): void;
}

/** `count` examples drawn from `generator`, composed on `device`. */
export function batch(generator: Generator, count: number, device: DeviceSpec): Batch {
  return tidy(() => {
    const digits = generator.randint(0, DIGITS, [count, LENGTH], { device });
    const reversed = digits.indexSelect(1, arange(LENGTH - 1, -1, -1, { dtype: 'i32', device }));
    const separator = full([count, 1], SEP, { dtype: 'i32', device });
    const inputs = concat([digits, separator, reversed], 1).slice([null, { end: CONTEXT }]);
    return {
      digits,
      inputs,
      targets: reversed,
      dispose() {
        digits.dispose();
        inputs.dispose();
        reversed.dispose();
      },
      [Symbol.dispose]() {
        this.dispose();
      },
    };
  });
}

/** The loss on the answer positions: the separator and the first `LENGTH - 1` answers predict the next digit. */
export function loss(model: TinyLanguageModel, examples: Batch): Tensor {
  return tidy(() => {
    const logits = model.forward(examples.inputs).slice([null, { start: LENGTH }]);
    return crossEntropy(logits, examples.targets);
  });
}

/** Wait for work submitted to `device`, so the frees queued behind it have happened. */
export async function settle(device: DeviceSpec): Promise<void> {
  using probe = tensor([0], { dtype: 'f32', device });
  await probe.data();
}

/** The half precision `device` holds for autocast, preferring `f16`, or null for none. */
export function halfFor(device: DeviceSpec): AutocastDType | null {
  const { dtypes } = backendFor(device).caps;
  if (dtypes.includes('f16')) return 'f16';
  return dtypes.includes('bf16') ? 'bf16' : null;
}

/**
 * The buffers `device`'s pool has handed out and not had back by disposal,
 * once its queued frees have run: live ones plus those a finalizer reclaimed.
 * The pool may be shared with earlier tests, and the collector freeing one of
 * their leftovers moves a buffer from live to leaked, so the sum does not
 * depend on when garbage collection runs, while a buffer this run failed to
 * dispose counts whether or not it has been collected yet.
 */
export async function unreturnedBuffers(device: DeviceSpec): Promise<number> {
  await settle(device);
  const { live, leaked } = poolFor(backendFor(device)).stats();
  return live + leaked;
}

/** Options for {@link train}. */
export interface TrainOptions {
  steps: number;
  seed?: number;
  lr?: number;
  /**
   * Train with mixed precision: compose the forward pass under
   * `autocast(dtype)` over the f32 parameters, and scale the loss with a
   * `GradScaler`, which skips steps whose gradients overflow.
   */
  autocast?: AutocastDType;
}

/** A trained model with what its training did. */
export interface TrainResult {
  model: TinyLanguageModel;
  /** Each step's loss, before the update. */
  losses: number[];
  /** Each step's global gradient norm, before clipping. */
  norms: number[];
  /** The device's unreturned buffers after each step. */
  live: number[];
  /** Whether each step updated the parameters; a scaler skips steps whose gradients overflowed. */
  taken: boolean[];
  /** A generator for held-out examples, independent of the training stream. */
  heldOut: Generator;
}

/**
 * Train a model on `device` with AdamW and gradient clipping, one fresh
 * batch per step. The caller owns the returned model.
 */
export async function train(device: DeviceSpec, options: TrainOptions): Promise<TrainResult> {
  const [init, data, heldOut] = new Generator(options.seed ?? 3).split(3) as [
    Generator,
    Generator,
    Generator,
  ];
  const model = new TinyLanguageModel(init, device);
  using optimizer = new AdamW(model.parameters(), { lr: options.lr ?? 1e-2, weightDecay: 0 });
  const losses: number[] = [];
  const norms: number[] = [];
  const live: number[] = [];
  const taken: boolean[] = [];
  const scaler = options.autocast ? new GradScaler() : null;
  try {
    for (let step = 0; step < options.steps; step++) {
      const examples = batch(data, BATCH, device);
      const value = autocast(options.autocast ?? null, () => loss(model, examples));
      try {
        if (scaler) {
          using scaled = scaler.scale(value);
          scaled.backward();
          // Clipping must see the true gradients, so unscale first.
          await scaler.unscale(optimizer);
        } else {
          value.backward();
        }
        norms.push(await clipGradNorm(model.parameters(), 1));
        if (scaler) {
          taken.push(await scaler.step(optimizer, { with: [value] }));
          scaler.update();
        } else {
          await optimizer.step({ with: [value] });
          taken.push(true);
        }
        losses.push(await value.item());
      } finally {
        value.dispose();
        examples.dispose();
      }
      live.push(await unreturnedBuffers(device));
    }
  } catch (error) {
    model.dispose();
    throw error;
  }
  return { model, losses, norms, live, taken, heldOut };
}

/**
 * Greedy decoding: given each example's digits and the separator, emit
 * `LENGTH` tokens one at a time, each the most likely next token. Returns
 * the emitted tokens per example.
 */
export async function greedy(model: TinyLanguageModel, digits: Tensor): Promise<number[][]> {
  const count = digits.shape[0]!;
  const device = digits.device;
  model.eval();
  try {
    let context = concat([digits, full([count, 1], SEP, { dtype: 'i32', device })], 1);
    for (let i = 0; i < LENGTH; i++) {
      const next = noGrad(() =>
        tidy(() => {
          const logits = model.forward(context);
          const last = logits.slice([null, { start: logits.shape[1]! - 1 }]);
          return concat([context, last.argmax({ axes: -1 })], 1);
        }),
      );
      context.dispose();
      context = next;
    }
    using emitted = context.slice([null, { start: LENGTH + 1 }]);
    const flat = Array.from(await emitted.data(), Number);
    context.dispose();
    return Array.from({ length: count }, (_, i) => flat.slice(i * LENGTH, (i + 1) * LENGTH));
  } finally {
    model.train();
  }
}

/** Each row of `digits`, reversed: what {@link greedy} should emit. */
export async function reversedRows(digits: Tensor): Promise<number[][]> {
  const flat = Array.from(await digits.data(), Number);
  return Array.from({ length: digits.shape[0]! }, (_, i) =>
    flat.slice(i * LENGTH, (i + 1) * LENGTH).reverse(),
  );
}

/** Steps the convergence check trains for. */
export const STEPS = 100;
/** Held-out examples greedy decoding is checked on. */
export const HELD_OUT = 64;
/** The loss of a uniform guess over the vocabulary, which an untrained model is near. */
export const CHANCE = Math.log(VOCAB);

/** How many rows of `got` equal `want` exactly. */
export function exact(got: number[][], want: number[][]): number {
  return got.filter((row, i) => row.join() === want[i]!.join()).length;
}

/**
 * How converged a run must be. The CPU kernels are bit-reproducible and are
 * held to an exact bar; GPU reductions sum in a different order, which can
 * flip a near-tie on a held-out row, so GPU runs get a stated margin.
 */
export interface ConvergenceBar {
  /** Held-out rows greedy decoding must reverse exactly. */
  minExact: number;
  /** The most the last five losses may average. */
  maxLoss: number;
}

/** The exact bar for the deterministic CPU run. */
export const CPU_BAR: ConvergenceBar = { minExact: HELD_OUT, maxLoss: 0.05 };
/** The bar for GPU runs: at least 60 of 64 rows and a looser loss. */
export const GPU_BAR: ConvergenceBar = { minExact: 60, maxLoss: 0.2 };

/** Train on `device` and check everything a converged, leak-free run should show. */
export async function trainsToConvergence(
  t: Assert,
  device: string,
  bar: ConvergenceBar = CPU_BAR,
  options: Pick<TrainOptions, 'autocast'> = {},
): Promise<TinyLanguageModel> {
  const baseline = await unreturnedBuffers(device);
  const run = await train(device, { steps: STEPS, ...options });
  const { model, losses, norms, live, taken } = run;
  const label = options.autocast ? `${device} under autocast('${options.autocast}')` : device;

  t.ok(
    losses[0]! > CHANCE * 0.75,
    `${label} starts near chance: ${losses[0]!.toFixed(3)} (chance ${CHANCE.toFixed(3)})`,
  );
  const final = losses.slice(-5).reduce((a, b) => a + b, 0) / 5;
  t.ok(
    final < bar.maxLoss,
    `${label} converges: the last five losses average ${final.toFixed(4)} (bar ${bar.maxLoss})`,
  );
  t.ok(
    norms.every((norm, i) => !taken[i] || Number.isFinite(norm)),
    `${label} gradient norms are finite on every step taken`,
  );
  t.ok(
    taken.filter(Boolean).length >= STEPS * 0.9,
    `${label} takes at least 90% of its steps: ${taken.filter(Boolean).length} of ${STEPS}`,
  );
  t.ok(
    live.every((count) => count === live[0]),
    `${label} live buffers stay level across steps: ${[...new Set(live)]}`,
  );

  const held = batch(run.heldOut, HELD_OUT, device);
  try {
    const got = await greedy(model, held.digits);
    const want = await reversedRows(held.digits);
    const right = exact(got, want);
    t.ok(
      right >= bar.minExact,
      `${label} reverses ${right} of ${HELD_OUT} held-out sequences (bar ${bar.minExact})`,
    );
  } finally {
    held.dispose();
  }

  // The caller disposes the model; everything else from the run is gone.
  const parameters = model.parameters().length;
  t.ok(
    (await unreturnedBuffers(device)) <= baseline + parameters,
    `${label} keeps only the parameters once training ends, leaving nothing to the collector`,
  );
  return model;
}
