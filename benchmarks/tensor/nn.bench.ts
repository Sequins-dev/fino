/**
 * Benchmarks for fino:tensor/nn
 *
 * A small causal language model (embedding, one pre-norm transformer block,
 * and a vocabulary head) on the reference CPU device: one training step,
 * composing the loss and its gradients and realizing them together, and one
 * atomic state-dictionary load of the whole model into another. The models
 * are built in setup, so each measurement times the step or the load alone.
 *
 * Run with: cargo run -- bench benchmarks/tensor/nn.bench.ts
 */
import { bench } from 'fino:bench';
import { Generator, realize, tidy, type Tensor } from 'fino:tensor';
import { Embedding, Linear, Module, TransformerBlock, crossEntropy } from 'fino:tensor/nn';

const VOCAB = 64;
const DIM = 32;
const TOKENS = 16;

class LanguageModel extends Module {
  #embed: Embedding;
  #block: TransformerBlock;
  #head: Linear;
  constructor(seed: number) {
    super();
    const generator = new Generator(seed);
    this.#embed = this.registerModule('embed', new Embedding(VOCAB, DIM, { generator }));
    this.#block = this.registerModule(
      'block',
      new TransformerBlock(DIM, 4, { generator, causal: true }),
    );
    this.#head = this.registerModule('head', new Linear(DIM, VOCAB, { generator }));
  }
  forward(ids: Tensor): Tensor {
    return this.#head.forward(this.#block.forward(this.#embed.forward(ids)));
  }
}

interface Fixture {
  model: LanguageModel;
  ids: Tensor;
  targets: Tensor;
}

async function fixture(): Promise<Fixture> {
  const model = new LanguageModel(1);
  const rng = new Generator(2);
  const ids = rng.randint(0, VOCAB, [2, TOKENS]);
  const targets = rng.randint(0, VOCAB, [2, TOKENS]);
  await realize(ids, targets, ...model.parameters().map((parameter) => parameter.value));
  return { model, ids, targets };
}

function release({ model, ids, targets }: Fixture): void {
  model.dispose();
  ids.dispose();
  targets.dispose();
}

async function trainingStep({ model, ids, targets }: Fixture): Promise<void> {
  using loss = tidy(() => crossEntropy(model.forward(ids), targets));
  loss.backward();
  const parameters = model.parameters();
  await realize(loss, ...parameters.map((parameter) => parameter.grad!));
  model.zeroGrad();
}

bench('tensor nn', (b) => {
  b.measure(`cpu training step, ${DIM} channels, ${TOKENS} tokens`, {
    setup: fixture,
    fn: trainingStep,
    teardown: release,
  });
  b.measure('cpu loadStateDict, whole model', {
    setup: async () => {
      const source = await fixture();
      const target = new LanguageModel(3);
      return { source, target, state: source.model.stateDict() };
    },
    fn: ({ target, state }) => target.loadStateDict(state),
    teardown: ({ source, target }) => {
      release(source);
      target.dispose();
    },
  });
});
