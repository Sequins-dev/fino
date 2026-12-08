/**
 * `fino:tensor/io`: tensors to safetensors bytes and files, and back.
 *
 * Every dtype round trips bit for bit, including the half formats' special
 * values; output is deterministic and aligned; files are written atomically
 * and read sequentially, with size changes during a read refused; and the
 * composition with `Module.loadStateDict` stays atomic: an unreadable file
 * fails before the module is touched, a file that does not fit the module is
 * refused by `StateDictError`, and a saved model loads into a fresh one with
 * identical outputs. Failures leave no buffer behind.
 */
import { describe, it } from 'fino:test/test';
import { DiskFileSystem } from 'fino:file';
import { MemoryFileSystem } from 'fino:file/memory';
import { Generator, fromBytes, tensor, tidy, type DType, type Tensor } from 'fino:tensor';
import { Linear, Module, StateDictError, mseLoss } from 'fino:tensor/nn';
import { AdamW } from 'fino:tensor/optim';
import {
  SafetensorsError,
  decodeSafetensors,
  encodeSafetensors,
  loadSafetensors,
  saveSafetensors,
} from 'fino:tensor/io';
import { backendFor } from 'internal:tensor/create';
import { poolFor } from 'internal:tensor/pool';

const live = () => poolFor(backendFor('cpu')).stats().live;

/** One tensor per dtype, holding values that test its storage form. */
function samples(): Record<string, Tensor> {
  const bits = (dtype: DType, values: number[]) =>
    fromBytes(new Uint8Array(new Uint16Array(values).buffer), [values.length], dtype, {
      device: 'cpu',
    });
  return {
    f64: tensor([0.1, -0, Infinity, -Infinity, NaN, 5e-324, 1.7976931348623157e308], {
      dtype: 'f64',
    }),
    f32: tensor([Math.fround(0.1), -1, NaN, 1e-45], { dtype: 'f32' }),
    // NaN with a payload, both infinities, -0, the smallest subnormal, and the largest finite value.
    f16: bits('f16', [0x7e01, 0x7c00, 0xfc00, 0x8000, 0x0001, 0x7bff]),
    bf16: bits('bf16', [0x7fc1, 0x7f80, 0xff80, 0x8000, 0x0001, 0x7f7f]),
    i64: tensor([-(2n ** 63n), -1n, 0n, 2n ** 63n - 1n], { dtype: 'i64' }),
    i32: tensor([-2147483648, 0, 2147483647], { dtype: 'i32' }),
    u8: tensor(
      [
        [0, 128],
        [255, 7],
      ],
      { dtype: 'u8' },
    ),
    bool: tensor([true, false, true]),
    scalar: tensor(3.5, { dtype: 'f32' }),
    empty: tensor([], { dtype: 'f32' }).reshape([0, 4]),
  };
}

async function sameBytes(
  t: { equal(a: unknown, b: unknown, m?: string): void },
  a: Tensor,
  b: Tensor,
  name: string,
) {
  t.equal(a.dtype, b.dtype, `${name} dtype`);
  t.equal(a.shape.join(), b.shape.join(), `${name} shape`);
  t.equal([...(await a.bytes())].join(), [...(await b.bytes())].join(), `${name} bytes`);
}

function dispose(state: Record<string, Tensor>): void {
  for (const value of Object.values(state)) value.dispose();
}

/** The error `promise` rejects with, or the one `fn` throws. */
async function caught(fn: () => unknown): Promise<unknown> {
  try {
    await fn();
  } catch (error) {
    return error;
  }
  throw new Error('nothing was thrown');
}

describe('safetensors bytes', () => {
  it('round trips every dtype bit for bit', async (t) => {
    const state = samples();
    const bytes = await encodeSafetensors(state);
    using contents = decodeSafetensors(bytes, { device: 'cpu' });
    t.deepEqual([...contents.tensors.keys()].sort(), Object.keys(state).sort());
    for (const [name, value] of Object.entries(state)) {
      await sameBytes(t, contents.tensors.get(name)!, value, name);
    }
    dispose(state);
  });

  it('is deterministic whatever order the tensors are given in', async (t) => {
    const state = samples();
    const forward = await encodeSafetensors(state, { metadata: { a: '1', b: '2' } });
    const backward = await encodeSafetensors(new Map(Object.entries(state).reverse()), {
      metadata: { a: '1', b: '2' },
    });
    t.equal(forward.join(), backward.join());
    dispose(state);
  });

  it('aligns the data and every tensor to its element size', async (t) => {
    const state = samples();
    const bytes = await encodeSafetensors(state);
    const length = Number(new DataView(bytes.buffer).getBigUint64(0, true));
    t.equal((8 + length) % 8, 0, 'the data starts at a multiple of 8');
    const header = JSON.parse(new TextDecoder().decode(bytes.subarray(8, 8 + length)));
    const widths: Record<string, number> = {
      F64: 8,
      I64: 8,
      F32: 4,
      I32: 4,
      F16: 2,
      BF16: 2,
      U8: 1,
      BOOL: 1,
    };
    for (const [name, entry] of Object.entries(header) as [
      string,
      { dtype: string; data_offsets: number[] },
    ][]) {
      t.equal(entry.data_offsets[0]! % widths[entry.dtype]!, 0, `${name} is aligned`);
    }
    dispose(state);
  });

  it('stores metadata and reads it back frozen', async (t) => {
    using a = tensor([1], { dtype: 'u8' });
    const bytes = await encodeSafetensors({ a }, { metadata: { format: 'pt', step: '12' } });
    using contents = decodeSafetensors(bytes, { device: 'cpu' });
    t.deepEqual(contents.metadata, { format: 'pt', step: '12' });
    t.ok(Object.isFrozen(contents.metadata));
    const empty = await encodeSafetensors({ a }, { metadata: {} });
    t.ok(!new TextDecoder().decode(empty).includes('__metadata__'), 'empty metadata is omitted');
  });

  it('realizes unrealized tensors and writes views as their values', async (t) => {
    using base = tensor(
      [
        [1, 2, 3],
        [4, 5, 6],
      ],
      { dtype: 'f32' },
    );
    using transposed = base.transpose();
    using doubled = base.mul(2);
    using contents = decodeSafetensors(await encodeSafetensors({ transposed, doubled }), {
      device: 'cpu',
    });
    t.deepEqual([...(await contents.tensors.get('transposed')!.data())], [1, 4, 2, 5, 3, 6]);
    t.deepEqual([...(await contents.tensors.get('doubled')!.data())], [2, 4, 6, 8, 10, 12]);
  });

  it('refuses what it cannot write before reading anything back', async (t) => {
    using a = tensor([1], { dtype: 'f32' });
    const disposed = tensor([1], { dtype: 'f32' });
    disposed.dispose();
    const code = async (fn: () => unknown) => ((await caught(fn)) as SafetensorsError).code;
    t.equal(await code(() => encodeSafetensors({ '': a })), 'invalid');
    t.equal(await code(() => encodeSafetensors({ __metadata__: a })), 'invalid');
    t.equal(await code(() => encodeSafetensors({ a: 5 as unknown as Tensor })), 'invalid');
    t.equal(
      await code(() => encodeSafetensors({ a }, { metadata: { n: 1 as unknown as string } })),
      'invalid',
    );
    // UTF-8 cannot encode a lone surrogate, so a reader could not decode the name.
    t.equal(await code(() => encodeSafetensors({ 'w\ud800': a })), 'invalid');
    t.equal(await code(() => encodeSafetensors({ '\udc00': a })), 'invalid');
    t.equal(await code(() => encodeSafetensors({ a }, { metadata: { k: 'v\ud800' } })), 'invalid');
    t.equal(await code(() => encodeSafetensors({ a }, { metadata: { '\udfff': 'v' } })), 'invalid');
    using pair = decodeSafetensors(
      await encodeSafetensors({ 'w😀': a }, { metadata: { '😀': 'ok' } }),
      { device: 'cpu' },
    );
    t.deepEqual([...pair.tensors.keys()], ['w😀'], 'a surrogate pair is fine');
    t.match(String(await caught(() => encodeSafetensors({ disposed }))), /disposed/);
    t.ok((await caught(() => encodeSafetensors(null as never))) instanceof TypeError);
  });

  it('writes a tensor named __proto__ as an ordinary name', async (t) => {
    using a = tensor([9], { dtype: 'u8' });
    const state = new Map([['__proto__', a]]);
    using contents = decodeSafetensors(await encodeSafetensors(state), { device: 'cpu' });
    t.deepEqual([...(await contents.tensors.get('__proto__')!.data())], [9]);
  });

  it('owns the decoded tensors until it is disposed', async (t) => {
    using a = tensor([1, 2], { dtype: 'f32' });
    const bytes = await encodeSafetensors({ a });
    const before = live();
    const contents = decodeSafetensors(bytes, { device: 'cpu' });
    await contents.tensors.get('a')!.data();
    t.equal(live(), before + 1);
    contents.dispose();
    contents.dispose();
    t.equal(live(), before);
    t.ok(contents.tensors.get('a')!.disposed);
  });
});

/** A step of a save that {@link FaultyFiles} can make fail. */
type Fault = 'sync' | 'close' | 'rename';

/**
 * A file system that fails chosen steps of a save: writes after `writes`
 * succeed, and any step in `faults`. It logs each open, sync, and rename so a
 * test can see what a save attempted.
 */
class FaultyFiles extends MemoryFileSystem {
  writes = Infinity;
  faults = new Set<Fault>();
  log: string[] = [];
  override async rename(from: string, to: string) {
    this.log.push(`rename ${to}`);
    if (this.faults.has('rename')) throw new Error('rename refused');
    return super.rename(from, to);
  }
  override async open(path: string, mode = 'r') {
    this.log.push(`open ${path} ${mode}`);
    const handle = await super.open(path, mode);
    const owner = this;
    return new Proxy(handle, {
      get(target, key, receiver) {
        if (key === 'pwrite') {
          return async (position: number, data: Uint8Array) => {
            if (owner.writes-- <= 0) throw new Error('disk full');
            return target.pwrite(position, data);
          };
        }
        if (key === 'sync') {
          return async () => {
            owner.log.push(`sync ${path}`);
            if (owner.faults.has('sync')) throw new Error('sync failed');
            return target.sync();
          };
        }
        if (key === 'close') {
          return async () => {
            await target.close();
            if (owner.faults.has('close')) throw new Error('close failed');
          };
        }
        const value = Reflect.get(target, key, receiver);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
  }
}

/** A disk file system that logs which paths it synced. */
class SyncLog extends DiskFileSystem {
  synced: string[] = [];
  override async open(path: string, mode = 'r') {
    const handle = await super.open(path, mode);
    const owner = this;
    return new Proxy(handle, {
      get(target, key, receiver) {
        if (key === 'sync') {
          return async () => {
            owner.synced.push(String(path));
            return target.sync();
          };
        }
        const value = Reflect.get(target, key, receiver);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
  }
}

/** A file system that reports `size` for every file but streams its real bytes. */
class MisreportedSize extends MemoryFileSystem {
  size: bigint;
  reads = 0;
  constructor(size: bigint) {
    super();
    this.size = size;
  }
  override async open(path: string, mode = 'r') {
    const handle = await super.open(path, mode);
    const owner = this;
    return new Proxy(handle, {
      get(target, key, receiver) {
        if (key === 'size') return async () => owner.size;
        if (key === 'reader') {
          return () => {
            owner.reads++;
            return target.reader();
          };
        }
        const value = Reflect.get(target, key, receiver);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
  }
}

async function names(fs: { dir(path: string): Promise<unknown> }, dir = '/'): Promise<string[]> {
  const entries = await (
    (await fs.dir(dir)) as { entries(): Promise<{ name: string }[]> }
  ).entries();
  return entries.map((entry) => entry.name).sort();
}

describe('safetensors files', () => {
  it('saves and loads every dtype through a file system', async (t) => {
    const fs = new MemoryFileSystem();
    const state = samples();
    await saveSafetensors('/model.safetensors', state, { fs, metadata: { step: '3' } });
    t.deepEqual(await names(fs), ['model.safetensors'], 'no partial file is left');
    t.equal(
      [...(await fs.readFile('/model.safetensors'))].join(),
      [...(await encodeSafetensors(state, { metadata: { step: '3' } }))].join(),
      'the file holds exactly the encoded bytes',
    );
    using contents = await loadSafetensors('/model.safetensors', { fs, device: 'cpu' });
    t.deepEqual(contents.metadata, { step: '3' });
    for (const [name, value] of Object.entries(state)) {
      await sameBytes(t, contents.tensors.get(name)!, value, name);
    }
    dispose(state);
  });

  it('saves and loads on disk', async (t) => {
    const fs = new DiskFileSystem();
    const dir = `/tmp/fino-tensor-io-${crypto.randomUUID()}`;
    await fs.mkdir(dir);
    try {
      using a = tensor(
        [
          [1, 2],
          [3, 4],
        ],
        { dtype: 'bf16' },
      );
      await saveSafetensors(`${dir}/a.safetensors`, { a });
      using contents = await loadSafetensors(`${dir}/a.safetensors`, { device: 'cpu' });
      await sameBytes(t, contents.tensors.get('a')!, a, 'a');
      t.deepEqual(await names(fs, dir), ['a.safetensors']);
    } finally {
      for (const name of await names(fs, dir)) await fs.unlink(`${dir}/${name}`);
      await fs.rmdir(dir);
    }
  });

  it('replaces a file only once the new one is complete', async (t) => {
    const fs = new FaultyFiles();
    using a = tensor([1, 2, 3], { dtype: 'f32' });
    using b = tensor([4, 5, 6], { dtype: 'f32' });
    await saveSafetensors('/m.safetensors', { a }, { fs });
    const before = await fs.readFile('/m.safetensors');
    fs.writes = 1;
    const error = await caught(() => saveSafetensors('/m.safetensors', { b }, { fs }));
    t.match(String(error), /disk full/);
    t.equal((await fs.readFile('/m.safetensors')).join(), before.join(), 'the old file is intact');
    t.deepEqual(await names(fs), ['m.safetensors'], 'the partial file was removed');
    fs.writes = Infinity;
    await saveSafetensors('/m.safetensors', { b }, { fs });
    using contents = await loadSafetensors('/m.safetensors', { fs, device: 'cpu' });
    t.deepEqual([...contents.tensors.keys()], ['b']);
  });

  for (const fault of ['sync', 'close', 'rename'] as const) {
    it(`keeps the old file when the ${fault} fails`, async (t) => {
      const fs = new FaultyFiles();
      using a = tensor([1, 2, 3], { dtype: 'f32' });
      using b = tensor([4, 5, 6], { dtype: 'f32' });
      await saveSafetensors('/m.safetensors', { a }, { fs });
      const before = await fs.readFile('/m.safetensors');
      fs.faults.add(fault);
      const error = await caught(() => saveSafetensors('/m.safetensors', { b }, { fs }));
      t.match(String(error), new RegExp(`${fault} (failed|refused)`));
      fs.faults.clear();
      t.equal(
        (await fs.readFile('/m.safetensors')).join(),
        before.join(),
        'the old file is intact',
      );
      t.deepEqual(await names(fs), ['m.safetensors'], 'the partial file was removed');
    });
  }

  it('reports the write that failed rather than a close that then fails', async (t) => {
    const fs = new FaultyFiles();
    using a = tensor([1, 2, 3], { dtype: 'f32' });
    fs.writes = 0;
    fs.faults.add('close');
    const error = await caught(() => saveSafetensors('/m.safetensors', { a }, { fs }));
    t.match(String(error), /disk full/);
    t.deepEqual(await names(fs), [], 'the partial file was removed');
  });

  it('syncs the directory after the rename where it can be opened', async (t) => {
    const fs = new FaultyFiles();
    await fs.mkdir('/models');
    using a = tensor([1], { dtype: 'f32' });
    await saveSafetensors('/models/m.safetensors', { a }, { fs });
    const renamed = fs.log.indexOf('rename /models/m.safetensors');
    t.ok(renamed > 0, fs.log.join('; '));
    t.equal(fs.log[renamed + 1], 'open /models r', 'the directory is opened after the rename');
    // The memory file system cannot open a directory, so the save still succeeds.
    using contents = await loadSafetensors('/models/m.safetensors', { fs, device: 'cpu' });
    t.deepEqual([...contents.tensors.keys()], ['a']);

    const disk = new SyncLog();
    const dir = `/tmp/fino-tensor-io-${crypto.randomUUID()}`;
    await disk.mkdir(dir);
    try {
      await saveSafetensors(`${dir}/m.safetensors`, { a }, { fs: disk });
      t.equal(disk.synced.length, 2, disk.synced.join('; '));
      t.match(disk.synced[0]!, /\.partial$/, 'the file is synced before the rename');
      t.equal(disk.synced[1], dir, 'then its directory');
    } finally {
      for (const name of await names(disk, dir)) await disk.unlink(`${dir}/${name}`);
      await disk.rmdir(dir);
    }
  });

  it('checks the size limit before reading the file', async (t) => {
    const fs = new MisreportedSize(1n << 40n);
    using a = tensor([1], { dtype: 'f32' });
    await saveSafetensors('/m.safetensors', { a }, { fs });
    const error = (await caught(() =>
      loadSafetensors('/m.safetensors', { fs, maxBytes: 1 << 30 }),
    )) as SafetensorsError;
    t.equal(error.code, 'limit');
    t.equal(fs.reads, 0, 'nothing was read');
    fs.size = 2n ** 60n;
    t.equal(
      ((await caught(() => loadSafetensors('/m.safetensors', { fs }))) as SafetensorsError).code,
      'limit',
    );
  });

  it('refuses a file that is shorter or longer than its size said', async (t) => {
    using a = tensor([1, 2, 3, 4], { dtype: 'f32' });
    const bytes = await encodeSafetensors({ a });
    const before = live();
    for (const [size, pattern] of [
      [bytes.byteLength + 4, /ended while reading/],
      [bytes.byteLength - 4, /grew while it was read/],
    ] as const) {
      const fs = new MisreportedSize(BigInt(size));
      await fs.writeFile('/m.safetensors', bytes);
      const error = await caught(() => loadSafetensors('/m.safetensors', { fs, device: 'cpu' }));
      // A smaller stated size makes the header disagree with the file, which is also refused.
      t.ok(error instanceof SafetensorsError, String(error));
      if ((error as SafetensorsError).code === 'truncated') t.match(String(error), pattern);
    }
    t.equal(live(), before, 'no buffer is left behind');
  });

  it('refuses a truncated file on disk', async (t) => {
    const fs = new MemoryFileSystem();
    using a = tensor([1, 2, 3, 4], { dtype: 'f32' });
    const bytes = await encodeSafetensors({ a });
    await fs.writeFile('/m.safetensors', bytes.subarray(0, bytes.byteLength - 1));
    const error = (await caught(() =>
      loadSafetensors('/m.safetensors', { fs }),
    )) as SafetensorsError;
    t.equal(error.code, 'offsets');
    await fs.writeFile('/short.safetensors', bytes.subarray(0, 4));
    t.equal(
      ((await caught(() => loadSafetensors('/short.safetensors', { fs }))) as SafetensorsError)
        .code,
      'truncated',
    );
  });

  it('reports a missing file as the file system does', async (t) => {
    const error = await caught(() => loadSafetensors('/none', { fs: new MemoryFileSystem() }));
    t.ok(!(error instanceof SafetensorsError));
    t.match(String(error), /ENOENT|no such/i);
  });
});

class Mlp extends Module {
  #hidden: Linear;
  #out: Linear;
  constructor(seed: number, dtype: DType = 'f32') {
    super();
    const generator = new Generator(seed);
    this.#hidden = this.registerModule(
      'hidden',
      new Linear(3, 5, { generator, device: 'cpu', dtype }),
    );
    this.#out = this.registerModule('out', new Linear(5, 2, { generator, device: 'cpu', dtype }));
  }
  forward(x: Tensor): Tensor {
    return this.#out.forward(this.#hidden.forward(x).tanh());
  }
}

describe('safetensors with Module.loadStateDict', () => {
  it('loads a saved model into a fresh one with identical outputs', async (t) => {
    const fs = new MemoryFileSystem();
    using saved = new Mlp(1);
    using fresh = new Mlp(2);
    using x = tensor(
      [
        [0.5, -1, 2],
        [1, 0, -0.5],
      ],
      { dtype: 'f32' },
    );
    await saveSafetensors('/mlp.safetensors', saved.stateDict(), { fs });
    {
      using loaded = await loadSafetensors('/mlp.safetensors', { fs, device: fresh.device! });
      await fresh.loadStateDict(loaded.tensors);
    }
    using want = saved.forward(x);
    using got = fresh.forward(x);
    t.equal([...(await got.bytes())].join(), [...(await want.bytes())].join());
  });

  it('refuses a file in another dtype, leaving the module unchanged', async (t) => {
    using f64 = new Mlp(1, 'f64');
    using model = new Mlp(2);
    const before = model.stateDict();
    using loaded = decodeSafetensors(await encodeSafetensors(f64.stateDict()), { device: 'cpu' });
    const error = await caught(() => model.loadStateDict(loaded.tensors));
    t.ok(error instanceof StateDictError);
    t.ok((error as StateDictError).problems.every((problem) => problem.kind === 'dtype'));
    for (const [path, parameter] of model.namedParameters()) {
      t.equal(parameter.value.node, before.get(path)!.node, `${path} unchanged`);
    }
  });

  it('refuses a file with missing tensors, leaving the module unchanged', async (t) => {
    using source = new Mlp(1);
    using model = new Mlp(2);
    const state = source.stateDict();
    state.delete('out.bias');
    using loaded = decodeSafetensors(await encodeSafetensors(state), { device: 'cpu' });
    const before = model.stateDict();
    const error = (await caught(() => model.loadStateDict(loaded.tensors))) as StateDictError;
    t.deepEqual(
      error.problems.map((problem) => [problem.key, problem.kind]),
      [['out.bias', 'missing']],
    );
    for (const [path, parameter] of model.namedParameters()) {
      t.equal(parameter.value.node, before.get(path)!.node);
    }
    await model.loadStateDict(loaded.tensors, { strict: false });
    t.equal(
      [...(await model.stateDict().get('out.weight')!.bytes())].join(),
      [...(await source.stateDict().get('out.weight')!.bytes())].join(),
    );
  });

  it('fails on a corrupt file before the module is touched', async (t) => {
    const fs = new MemoryFileSystem();
    using source = new Mlp(1);
    using model = new Mlp(2);
    const bytes = await encodeSafetensors(source.stateDict());
    bytes[bytes.byteLength - 1] = 0; // still a valid f32 value
    bytes[9] = 0x5b; // the header's first member name now starts with [
    await fs.writeFile('/bad.safetensors', bytes);
    const before = model.stateDict();
    const baseline = live();
    const error = await caught(async () => {
      using loaded = await loadSafetensors('/bad.safetensors', { fs, device: 'cpu' });
      await model.loadStateDict(loaded.tensors);
    });
    t.ok(error instanceof SafetensorsError, String(error));
    t.equal(live(), baseline);
    for (const [path, parameter] of model.namedParameters()) {
      t.equal(parameter.value.node, before.get(path)!.node);
    }
  });
});

describe('safetensors with an optimizer checkpoint', () => {
  it('resumes training exactly through tensors and JSON metadata, as the guide shows', async (t) => {
    using x = tensor(
      [
        [0.5, -1, 2],
        [1, 0, -0.5],
      ],
      { dtype: 'f32' },
    );
    using y = tensor(
      [
        [1, 0],
        [0, 1],
      ],
      { dtype: 'f32' },
    );
    const stepOnce = async (model: Mlp, optimizer: AdamW) => {
      using value = tidy(() => mseLoss(model.forward(x), y));
      value.backward();
      await optimizer.step({ with: [value] });
    };

    using model = new Mlp(1);
    using optimizer = new AdamW(model.parameters(), { lr: 0.05 });
    for (let i = 0; i < 3; i++) await stepOnce(model, optimizer);

    // Save, as in the guide.
    const modelBytes = await encodeSafetensors(model.stateDict());
    const { state, ...plain } = optimizer.stateDict();
    const tensors = new Map<string, Tensor>();
    const steps: Record<string, number> = {};
    for (const [index, { step, buffers }] of Object.entries(state)) {
      steps[index] = step;
      for (const [name, buffer] of Object.entries(buffers)) tensors.set(`${index}.${name}`, buffer);
    }
    const bytes = await encodeSafetensors(tensors, {
      metadata: { optimizer: JSON.stringify({ ...plain, perParameter: steps }) },
    });

    // Restore into a fresh model and optimizer.
    using resumed = new Mlp(9);
    using resumedOptimizer = new AdamW(resumed.parameters(), { lr: 0.001 });
    {
      using weights = decodeSafetensors(modelBytes, { device: 'cpu' });
      await resumed.loadStateDict(weights.tensors);
    }
    {
      using contents = decodeSafetensors(bytes, { device: 'cpu' });
      const { perParameter, ...saved } = JSON.parse(contents.metadata.optimizer!);
      const restored: Record<string, { step: number; buffers: Record<string, Tensor> }> = {};
      for (const [key, buffer] of contents.tensors) {
        const [index, name] = key.split('.') as [string, string];
        restored[index] ??= { step: perParameter[index], buffers: {} };
        restored[index].buffers[name] = buffer;
      }
      await resumedOptimizer.loadStateDict({ ...saved, state: restored });
    }
    t.equal(resumedOptimizer.groups[0]!.lr, 0.05);

    await stepOnce(model, optimizer);
    await stepOnce(resumed, resumedOptimizer);
    for (const [path, value] of model.stateDict()) {
      t.equal(
        [...(await resumed.stateDict().get(path)!.bytes())].join(),
        [...(await value.bytes())].join(),
        `${path} matches an uninterrupted run`,
      );
    }
  });
});
