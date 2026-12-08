/**
 * Benchmarks for fino:tensor/optim
 *
 * A small two-layer network on the reference CPU device: one SGD-with-
 * momentum step and one AdamW step over precomputed gradients, a
 * `clipGradNorm` over the same gradients, and an optimizer
 * `loadStateDict`, and a `GradScaler` unscale and step, which adds the
 * finiteness check and the division mixed precision needs to an AdamW step. Gradients are realized in setup and refreshed by
 * assignment, so each measurement times the optimizer's work alone.
 *
 * Run with: cargo run -- bench benchmarks/tensor/optim.bench.ts
 */
import { bench } from 'fino:bench';
import { Generator, realize, type Tensor } from 'fino:tensor';
import { Linear, Sequential, type Parameter } from 'fino:tensor/nn';
import { AdamW, GradScaler, SGD, clipGradNorm, type Optimizer } from 'fino:tensor/optim';

const DIM = 64;

interface Fixture {
  model: Sequential;
  parameters: Parameter[];
  grads: Tensor[];
  optimizer: Optimizer<never>;
}

async function fixture(make: (parameters: Parameter[]) => Optimizer<never>): Promise<Fixture> {
  const generator = new Generator(1);
  const model = new Sequential(
    new Linear(DIM, DIM, { generator }),
    new Linear(DIM, DIM, { generator }),
  );
  const parameters = model.parameters();
  const grads = parameters.map((parameter) =>
    generator.normal(parameter.shape, { dtype: parameter.dtype }),
  );
  await realize(...grads, ...parameters.map((parameter) => parameter.value));
  const optimizer = make(parameters);
  return { model, parameters, grads, optimizer };
}

function assignGrads({ parameters, grads }: Fixture): void {
  // A detached view of a realized gradient is realized at once and frees
  // nothing of the original when the step consumes it.
  parameters.forEach((parameter, i) => {
    parameter.grad = grads[i]!.detach();
  });
}

function release({ model, grads, optimizer }: Fixture): void {
  optimizer.dispose();
  model.dispose();
  for (const grad of grads) grad.dispose();
}

async function step(state: Fixture): Promise<void> {
  assignGrads(state);
  await state.optimizer.step();
}

const sgd = (parameters: Parameter[]) =>
  new SGD(parameters, { lr: 0.01, momentum: 0.9 }) as unknown as Optimizer<never>;
const adamW = (parameters: Parameter[]) =>
  new AdamW(parameters, { lr: 1e-3 }) as unknown as Optimizer<never>;

bench('tensor optim', (b) => {
  b.measure(`cpu SGD momentum step, two ${DIM}x${DIM} layers`, {
    setup: () => fixture(sgd),
    fn: step,
    teardown: release,
  });
  b.measure(`cpu AdamW step, two ${DIM}x${DIM} layers`, {
    setup: () => fixture(adamW),
    fn: step,
    teardown: release,
  });
  b.measure(`cpu clipGradNorm, two ${DIM}x${DIM} layers`, {
    setup: () => fixture(adamW),
    fn: async (state) => {
      assignGrads(state);
      await clipGradNorm(state.parameters, 1e-3);
    },
    teardown: release,
  });
  b.measure(`cpu GradScaler unscale and AdamW step, two ${DIM}x${DIM} layers`, {
    setup: async () => ({ ...(await fixture(adamW)), scaler: new GradScaler({ initScale: 1 }) }),
    fn: async (state) => {
      assignGrads(state);
      await state.scaler.step(state.optimizer);
      state.scaler.update();
    },
    teardown: release,
  });
  b.measure('cpu AdamW loadStateDict', {
    // Loaded into a second optimizer, so the source state stays valid.
    setup: async () => {
      const state = await fixture(adamW);
      await step(state);
      const target = adamW(state.parameters);
      return { ...state, target, saved: state.optimizer.stateDict() };
    },
    fn: ({ target, saved }) => target.loadStateDict(saved as never),
    teardown: (state) => {
      state.target.dispose();
      release(state);
    },
  });
});
