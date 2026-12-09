/**
 * Benchmarks for fino:tensor/io
 *
 * A one-million-parameter state dictionary (two `f32` matrices, an `f16`
 * matrix, and small biases) on the reference CPU device: encoding it to
 * safetensors bytes, decoding those bytes with full validation, and saving
 * and loading it through an in-memory file system, so each measurement
 * times the codec and the tensor work rather than a disk. The header alone
 * is measured too, for a file of many small tensors, where validation
 * dominates. Opening the same dictionary as a two-shard checkpoint and
 * reading it tensor by tensor measures the random-access path.
 *
 * Run with: cargo run -- bench benchmarks/tensor/io.bench.ts
 */
import { bench } from 'fino:bench';
import { MemoryFileSystem } from 'fino:file/memory';
import { Generator, realize, type Tensor } from 'fino:tensor';
import {
  decodeSafetensors,
  encodeSafetensors,
  loadSafetensors,
  openSafetensorsCheckpoint,
  saveSafetensors,
} from 'fino:tensor/io';
import { headerLength, parseHeader } from 'internal:tensor/safetensors';

async function state(): Promise<Map<string, Tensor>> {
  const generator = new Generator(1);
  const tensors = new Map<string, Tensor>([
    ['layer0.weight', generator.normal([512, 512])],
    ['layer0.bias', generator.normal([512])],
    ['layer1.weight', generator.normal([512, 1024])],
    ['layer1.bias', generator.normal([1024])],
    ['head.weight', generator.normal([256, 1024], { dtype: 'f16' })],
  ]);
  await realize(...tensors.values());
  return tensors;
}

function release(tensors: Map<string, Tensor>): void {
  for (const tensor of tensors.values()) tensor.dispose();
}

bench('tensor io', (b) => {
  b.measure('encode a 1M-parameter state dictionary', {
    setup: state,
    fn: async (tensors) => {
      await encodeSafetensors(tensors);
    },
    teardown: release,
  });

  b.measure('decode a 1M-parameter state dictionary', {
    setup: async () => {
      const tensors = await state();
      const bytes = await encodeSafetensors(tensors);
      release(tensors);
      return bytes;
    },
    fn: async (bytes) => {
      using contents = decodeSafetensors(bytes, { device: 'cpu' });
      await realize(...contents.tensors.values());
    },
  });

  b.measure('save and load a 1M-parameter state dictionary in memory', {
    setup: async () => ({ tensors: await state(), fs: new MemoryFileSystem() }),
    fn: async ({ tensors, fs }) => {
      await saveSafetensors('/model.safetensors', tensors, { fs });
      using contents = await loadSafetensors('/model.safetensors', { fs, device: 'cpu' });
      await realize(...contents.tensors.values());
    },
    teardown: ({ tensors }) => release(tensors),
  });

  b.measure('open a two-shard checkpoint and read every tensor', {
    setup: async () => {
      const tensors = await state();
      const fs = new MemoryFileSystem();
      const names = [...tensors.keys()];
      const halves = [names.slice(0, 2), names.slice(2)];
      const weightMap: Record<string, string> = {};
      for (const [i, half] of halves.entries()) {
        const shard = `model-0000${i + 1}-of-00002.safetensors`;
        await fs.writeFile(
          `/${shard}`,
          await encodeSafetensors(new Map(half.map((name) => [name, tensors.get(name)!]))),
        );
        for (const name of half) weightMap[name] = shard;
      }
      await fs.writeFile(
        '/model.safetensors.index.json',
        new TextEncoder().encode(JSON.stringify({ weight_map: weightMap })),
      );
      release(tensors);
      return fs;
    },
    fn: async (fs) => {
      await using checkpoint = await openSafetensorsCheckpoint('/model.safetensors.index.json', {
        fs,
      });
      for (const info of checkpoint.tensors) await checkpoint.readTensor(info.name);
    },
  });

  b.measure('validate a header of 2000 tensors', {
    setup: async () => {
      const generator = new Generator(2);
      const tensors = new Map<string, Tensor>();
      for (let i = 0; i < 2000; i++) tensors.set(`blocks.${i}.scale`, generator.normal([4]));
      const bytes = await encodeSafetensors(tensors);
      release(tensors);
      return bytes;
    },
    fn: (bytes) => {
      const length = headerLength(bytes.subarray(0, 8), bytes.byteLength);
      parseHeader(bytes.subarray(8, 8 + length), bytes.byteLength);
    },
  });
});
