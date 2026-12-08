/**
 * Benchmarks for fino:tensor/graph
 *
 * Reading the graph of a small two-layer network's forward pass on the
 * reference CPU device: planning it (scheduling every unrealized node),
 * hashing the plan, and walking every node's view. Nothing is realized, so
 * each measurement times the inspection alone.
 *
 * Run with: cargo run -- bench benchmarks/tensor/graph.bench.ts
 */
import { bench } from 'fino:bench';
import { Generator, type Tensor } from 'fino:tensor';
import { nodeOf, planOf, type GraphNode } from 'fino:tensor/graph';

const DIM = 64;

/** An unrealized forward pass of `layers` dense layers with a softmax. */
function forward(layers: number): Tensor {
  const generator = new Generator(1);
  let x = generator.normal([8, DIM]);
  for (let i = 0; i < layers; i++) {
    x = x
      .matmul(generator.normal([DIM, DIM]))
      .add(generator.normal([DIM]))
      .relu();
  }
  return x.softmax();
}

bench('tensor graph', (b) => {
  for (const layers of [2, 16]) {
    b.measure(`planOf, ${layers} layers`, {
      setup: () => forward(layers),
      fn: (out) => {
        planOf(out);
      },
    });
    b.measure(`plan hash, ${layers} layers`, {
      setup: () => planOf(forward(layers)),
      fn: (plan) => {
        void plan.hash;
      },
    });
    b.measure(`walk every node view, ${layers} layers`, {
      setup: () => forward(layers),
      fn: (out) => {
        const stack: GraphNode[] = [nodeOf(out)];
        const seen = new Set<GraphNode>();
        while (stack.length > 0) {
          const node = stack.pop()!;
          if (seen.has(node)) continue;
          seen.add(node);
          for (const operand of node.operands) if (typeof operand !== 'number') stack.push(operand);
        }
      },
    });
  }
});
