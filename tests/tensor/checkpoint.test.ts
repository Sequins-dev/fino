/**
 * `fino:tensor/io` random access: `openSafetensors` and sharded checkpoints.
 *
 * A file opens by reading only its header, and each tensor read touches only
 * that tensor's bytes. A checkpoint is one file, an index with shards, or a
 * directory holding either. Every way an index can disagree with its shards
 * is refused at open, and every shard opened is closed when the open fails or
 * the checkpoint closes.
 */
import { describe, it } from 'fino:test/test';
import { MemoryFileSystem } from 'fino:file/memory';
import { tensor, type Tensor } from 'fino:tensor';
import {
  SafetensorsError,
  encodeSafetensors,
  openSafetensors,
  openSafetensorsCheckpoint,
} from 'fino:tensor/io';
import type { FileHandle } from 'internal:file/provider';

/** A memory file system that counts open handles and the bytes read through `pread`. */
class CountingFileSystem extends MemoryFileSystem {
  handles = 0;
  preadBytes = 0;

  override async open(path: string, mode?: string): Promise<FileHandle> {
    const handle = await super.open(path, mode);
    this.handles++;
    const pread = handle.pread.bind(handle);
    const close = handle.close.bind(handle);
    let closed = false;
    handle.pread = async (pos, len) => {
      const bytes = await pread(pos, len);
      this.preadBytes += bytes.byteLength;
      return bytes;
    };
    handle.close = async () => {
      if (!closed) this.handles--;
      closed = true;
      return close();
    };
    return handle;
  }
}

async function caught(fn: () => Promise<unknown>): Promise<unknown> {
  try {
    await fn();
  } catch (error) {
    return error;
  }
  throw new Error('expected a rejection');
}

async function refusal(fn: () => Promise<unknown>): Promise<SafetensorsError> {
  const error = await caught(fn);
  if (!(error instanceof SafetensorsError)) throw error;
  return error;
}

const json = (value: unknown) => new TextEncoder().encode(JSON.stringify(value));

async function write(fs: MemoryFileSystem, path: string, tensors: Record<string, Tensor>) {
  await fs.writeFile(path, await encodeSafetensors(tensors));
}

async function values(t: Tensor): Promise<number[]> {
  return Array.from((await t.data()) as Float32Array);
}

/** Two shards and an index: `a` and `b` in the first, `c` in the second. */
async function sharded(fs: MemoryFileSystem, dir = '/m'): Promise<void> {
  await fs.mkdir(dir);
  using a = tensor([1, 2, 3, 4], { dtype: 'f32' });
  using b = tensor([5, 6], { dtype: 'f32' });
  using c = tensor([[7, 8, 9]], { dtype: 'f32' });
  await write(fs, `${dir}/model-00001-of-00002.safetensors`, { a, b });
  await write(fs, `${dir}/model-00002-of-00002.safetensors`, { c });
  await fs.writeFile(
    `${dir}/model.safetensors.index.json`,
    json({
      metadata: { total_size: 36 },
      weight_map: {
        a: 'model-00001-of-00002.safetensors',
        c: 'model-00002-of-00002.safetensors',
        b: 'model-00001-of-00002.safetensors',
      },
    }),
  );
}

describe('openSafetensors', () => {
  it('reads only the header to open and only a tensor’s bytes to read it', async (t) => {
    const fs = new CountingFileSystem();
    using big = tensor(new Array(4096).fill(1), { dtype: 'f32' });
    using small = tensor([3, 4], { dtype: 'f32' });
    await write(fs, '/m.safetensors', { big, small });
    const size = (await fs.stat('/m.safetensors')).size;

    await using file = await openSafetensors('/m.safetensors', { fs });
    const headerBytes = fs.preadBytes;
    t.ok(headerBytes < 200, `opening read ${headerBytes} bytes of ${size}`);
    t.deepEqual(
      file.tensors.map((info) => [info.name, info.dtype, info.shape, info.byteLength]),
      [
        ['big', 'f32', [4096], 16384],
        ['small', 'f32', [2], 8],
      ],
    );
    t.equal(file.size, size);

    using loaded = await file.loadTensor('small', { device: 'cpu' });
    t.deepEqual(await values(loaded), [3, 4]);
    t.equal(fs.preadBytes - headerBytes, 8, 'reading small touched its 8 bytes only');
  });

  it('reads into a caller buffer and checks its length', async (t) => {
    const fs = new MemoryFileSystem();
    using a = tensor([1, 2], { dtype: 'f32' });
    await write(fs, '/m.safetensors', { a });
    await using file = await openSafetensors('/m.safetensors', { fs });
    const into = new Uint8Array(12).fill(0xee);
    t.equal(await file.readTensor('a', into), into);
    t.deepEqual(Array.from(new Float32Array(into.buffer, 0, 2)), [1, 2]);
    t.equal(into[8], 0xee, 'bytes past the tensor are untouched');
    t.ok((await caught(() => file.readTensor('a', new Uint8Array(7)))) instanceof RangeError);
    t.ok((await caught(() => file.readTensor('nope'))) instanceof RangeError);
    t.equal(file.tensor('nope'), undefined);
  });

  it('checks bool values on read', async (t) => {
    const fs = new MemoryFileSystem();
    using flags = tensor([true, false]);
    const bytes = await encodeSafetensors({ flags });
    bytes[bytes.byteLength - 1] = 2;
    await fs.writeFile('/m.safetensors', bytes);
    await using file = await openSafetensors('/m.safetensors', { fs });
    t.equal((await refusal(() => file.readTensor('flags'))).code, 'value');
  });

  it('refuses a file that shrank after opening, and reads after closing', async (t) => {
    const fs = new MemoryFileSystem();
    using a = tensor([1, 2, 3, 4], { dtype: 'f32' });
    const bytes = await encodeSafetensors({ a });
    await fs.writeFile('/m.safetensors', bytes);
    const file = await openSafetensors('/m.safetensors', { fs });
    await fs.writeFile('/m.safetensors', bytes.subarray(0, bytes.byteLength - 4));
    t.equal((await refusal(() => file.readTensor('a'))).code, 'truncated');
    await file.close();
    await file.close();
    t.ok(file.closed);
    t.match(String(await caught(() => file.readTensor('a'))), /closed/);
  });

  it('refuses bad headers and closes the file', async (t) => {
    const fs = new CountingFileSystem();
    await fs.writeFile('/short.safetensors', new Uint8Array(4));
    t.equal((await refusal(() => openSafetensors('/short.safetensors', { fs }))).code, 'truncated');
    using a = tensor([1], { dtype: 'f32' });
    const bytes = await encodeSafetensors({ a });
    await fs.writeFile('/big.safetensors', bytes);
    t.equal(
      (await refusal(() => openSafetensors('/big.safetensors', { fs, maxBytes: 8 }))).code,
      'limit',
    );
    const garbled = bytes.slice();
    garbled[8] = 0x5b; // '[' where the header's '{' belongs
    await fs.writeFile('/bad.safetensors', garbled);
    t.equal((await refusal(() => openSafetensors('/bad.safetensors', { fs }))).code, 'syntax');
    t.equal(fs.handles, 0, 'every refused file was closed');
  });
});

describe('openSafetensorsCheckpoint', () => {
  it('joins shards through the index', async (t) => {
    const fs = new CountingFileSystem();
    await sharded(fs);
    const checkpoint = await openSafetensorsCheckpoint('/m/model.safetensors.index.json', { fs });
    t.equal(checkpoint.index, '/m/model.safetensors.index.json');
    t.deepEqual(checkpoint.metadata, { total_size: 36 });
    t.deepEqual(
      checkpoint.shards.map((shard) => shard.path),
      ['/m/model-00001-of-00002.safetensors', '/m/model-00002-of-00002.safetensors'],
      'shards in first-mention order',
    );
    t.deepEqual(
      checkpoint.tensors.map((info) => [info.name, info.file]),
      [
        ['a', 'model-00001-of-00002.safetensors'],
        ['b', 'model-00001-of-00002.safetensors'],
        ['c', 'model-00002-of-00002.safetensors'],
      ],
    );
    using c = await checkpoint.loadTensor('c', { device: 'cpu' });
    t.deepEqual(c.shape, [1, 3]);
    t.deepEqual(await values(c), [7, 8, 9]);
    t.deepEqual(Array.from(new Float32Array((await checkpoint.readTensor('b')).buffer)), [5, 6]);
    t.equal(checkpoint.tensor('a')?.byteLength, 16);
    t.ok((await caught(() => checkpoint.readTensor('z'))) instanceof RangeError);
    t.equal(fs.handles, 2);
    await checkpoint.close();
    await checkpoint.close();
    t.equal(fs.handles, 0, 'closing closes every shard');
    t.match(String(await caught(() => checkpoint.readTensor('a'))), /closed/);
  });

  it('resolves a directory as transformers does', async (t) => {
    const fs = new MemoryFileSystem();
    await sharded(fs);
    {
      await using checkpoint = await openSafetensorsCheckpoint('/m', { fs });
      t.equal(checkpoint.shards.length, 2, 'the index, with no single file');
    }
    using x = tensor([1], { dtype: 'f32' });
    await write(fs, '/m/model.safetensors', { x });
    {
      await using checkpoint = await openSafetensorsCheckpoint('/m', { fs });
      t.equal(checkpoint.index, null, 'model.safetensors is preferred');
      t.deepEqual(
        checkpoint.tensors.map((info) => info.name),
        ['x'],
      );
    }
    await fs.mkdir('/empty');
    const error = await refusal(() => openSafetensorsCheckpoint('/empty', { fs }));
    t.equal(error.code, 'structure');
    t.match(error.message, /neither model\.safetensors nor model\.safetensors\.index\.json/);
  });

  it('opens a single file as a one-shard checkpoint', async (t) => {
    const fs = new MemoryFileSystem();
    using w = tensor([2, 4], { dtype: 'f32' });
    await fs.writeFile('/w.safetensors', await encodeSafetensors({ w }, { metadata: { k: 'v' } }));
    await using checkpoint = await openSafetensorsCheckpoint('/w.safetensors', { fs });
    t.equal(checkpoint.index, null);
    t.deepEqual(checkpoint.metadata, { k: 'v' });
    t.equal(checkpoint.tensors[0]!.file, 'w.safetensors');
  });

  it('locates shards through locateShard when given', async (t) => {
    const fs = new MemoryFileSystem();
    await sharded(fs, '/src');
    await fs.mkdir('/index');
    await fs.rename('/src/model.safetensors.index.json', '/index/model.safetensors.index.json');
    const asked: string[] = [];
    await using checkpoint = await openSafetensorsCheckpoint(
      '/index/model.safetensors.index.json',
      {
        fs,
        locateShard: async (shard) => {
          asked.push(shard);
          return `/src/${shard}`;
        },
      },
    );
    t.deepEqual(asked, ['model-00001-of-00002.safetensors', 'model-00002-of-00002.safetensors']);
    t.deepEqual(
      checkpoint.shards.map((shard) => shard.path),
      ['/src/model-00001-of-00002.safetensors', '/src/model-00002-of-00002.safetensors'],
    );
    t.deepEqual(
      checkpoint.tensors.map((info) => info.file),
      [
        'model-00001-of-00002.safetensors',
        'model-00001-of-00002.safetensors',
        'model-00002-of-00002.safetensors',
      ],
      'tensors still name the shard as the index does',
    );
    const failing = await caught(() =>
      openSafetensorsCheckpoint('/index/model.safetensors.index.json', {
        fs,
        locateShard: (shard) => {
          throw new Error(`cannot fetch ${shard}`);
        },
      }),
    );
    t.match(String(failing), /cannot fetch model-00001/);
  });

  it('opens a path whose name does not say its kind when told the kind', async (t) => {
    const fs = new MemoryFileSystem();
    await sharded(fs, '/src');
    await fs.mkdir('/blobs');
    await fs.rename('/src/model.safetensors.index.json', '/blobs/0f1e');
    await fs.rename('/src/model-00001-of-00002.safetensors', '/blobs/2d3c');
    const locateShard = (shard: string) => `/src/${shard}`;
    const guessed = await refusal(() =>
      openSafetensorsCheckpoint('/blobs/0f1e', { fs, locateShard }),
    );
    t.match(guessed.message, /header claims/, 'auto reads an extensionless index as a single file');
    {
      await using checkpoint = await openSafetensorsCheckpoint('/blobs/0f1e', {
        fs,
        kind: 'index',
        locateShard: (shard) =>
          shard === 'model-00001-of-00002.safetensors' ? '/blobs/2d3c' : locateShard(shard),
      });
      t.equal(checkpoint.shards.length, 2);
      t.deepEqual(
        Array.from(new Float32Array((await checkpoint.readTensor('c')).buffer)),
        [7, 8, 9],
      );
    }
    {
      await using checkpoint = await openSafetensorsCheckpoint('/blobs/2d3c', { fs, kind: 'file' });
      t.equal(checkpoint.index, null);
      t.deepEqual(
        checkpoint.tensors.map((info) => info.name),
        ['a', 'b'],
      );
    }
    using x = tensor([1], { dtype: 'f32' });
    await write(fs, '/src/model.safetensors', { x });
    const notAnIndex = await refusal(() =>
      openSafetensorsCheckpoint('/src/model.safetensors', { fs, kind: 'index' }),
    );
    t.equal(notAnIndex.code, 'syntax', 'kind is not second-guessed');
    const notADir = await caught(() => openSafetensorsCheckpoint('/src', { fs, kind: 'file' }));
    t.ok(notADir instanceof Error, 'an explicit kind does not look inside a directory');
  });

  it('reports a missing path as the file system does', async (t) => {
    const error = await caught(() =>
      openSafetensorsCheckpoint('/none', { fs: new MemoryFileSystem() }),
    );
    t.equal((error as { code?: string }).code, 'ENOENT');
  });

  it('refuses every disagreement between an index and its shards, closing what it opened', async (t) => {
    const cases: [string, (fs: MemoryFileSystem) => Promise<void>, string, RegExp][] = [
      [
        'a tensor the index does not map',
        async (fs) => {
          using extra = tensor([0], { dtype: 'f32' });
          using c = tensor([[7, 8, 9]], { dtype: 'f32' });
          await write(fs, '/m/model-00002-of-00002.safetensors', { c, extra });
        },
        'structure',
        /holds tensor "extra", which model\.safetensors\.index\.json does not map/,
      ],
      [
        'a mapped tensor the shard lacks',
        async (fs) => {
          using a = tensor([1, 2, 3, 4], { dtype: 'f32' });
          await write(fs, '/m/model-00001-of-00002.safetensors', { a });
        },
        'structure',
        /maps tensor "b" to shard model-00001-of-00002\.safetensors, which does not hold it/,
      ],
      [
        'a tensor in the wrong shard',
        async (fs) => {
          using a = tensor([1, 2, 3, 4], { dtype: 'f32' });
          using b = tensor([5, 6], { dtype: 'f32' });
          using c = tensor([[7, 8, 9]], { dtype: 'f32' });
          await write(fs, '/m/model-00001-of-00002.safetensors', { a, c });
          await write(fs, '/m/model-00002-of-00002.safetensors', { b });
        },
        'structure',
        /holds tensor "c"/,
      ],
      [
        'a missing shard',
        (fs) => fs.unlink('/m/model-00002-of-00002.safetensors'),
        'structure',
        /names shard model-00002-of-00002\.safetensors, which is missing/,
      ],
      [
        'a corrupt shard',
        (fs) => fs.writeFile('/m/model-00002-of-00002.safetensors', new Uint8Array(3)),
        'truncated',
        /shorter than the 8-byte header length/,
      ],
    ];
    for (const [name, damage, code, pattern] of cases) {
      const fs = new CountingFileSystem();
      await sharded(fs);
      await damage(fs);
      const error = await refusal(() => openSafetensorsCheckpoint('/m', { fs }));
      t.equal(error.code, code, name);
      t.match(error.message, pattern, name);
      t.equal(fs.handles, 0, `${name}: every shard opened was closed`);
    }
  });

  it('treats the index as hostile input', async (t) => {
    const shard = 'model-00001-of-00001.safetensors';
    const cases: [string, string, string, RegExp][] = [
      ['not JSON', '{', 'syntax', /not a valid index/],
      ['a duplicate member', `{"weight_map":{"a":"${shard}","a":"${shard}"}}`, 'duplicate', /a/],
      ['not an object', '[]', 'structure', /not a JSON object/],
      ['no weight_map', '{"metadata":{}}', 'structure', /no weight_map/],
      [
        'metadata not an object',
        `{"metadata":1,"weight_map":{"a":"${shard}"}}`,
        'structure',
        /metadata/,
      ],
      ['an empty map', '{"weight_map":{}}', 'structure', /maps no tensors/],
      ['a non-string shard', '{"weight_map":{"a":1}}', 'structure', /not a file name/],
      [
        'a path in a shard',
        '{"weight_map":{"a":"../x.safetensors"}}',
        'structure',
        /beside the index/,
      ],
      [
        'a subdirectory',
        '{"weight_map":{"a":"sub/x.safetensors"}}',
        'structure',
        /beside the index/,
      ],
      ['a hidden file', '{"weight_map":{"a":".x.safetensors"}}', 'structure', /beside the index/],
      ['another extension', '{"weight_map":{"a":"x.bin"}}', 'structure', /beside the index/],
    ];
    for (const [name, text, code, pattern] of cases) {
      const fs = new CountingFileSystem();
      await fs.mkdir('/m');
      await fs.writeFile('/m/model.safetensors.index.json', new TextEncoder().encode(text));
      const error = await refusal(() => openSafetensorsCheckpoint('/m', { fs }));
      t.equal(error.code, code, name);
      t.match(error.message, pattern, name);
      t.equal(fs.handles, 0, `${name}: the index was closed`);
    }
    const fs = new MemoryFileSystem();
    await fs.mkdir('/m');
    await fs.writeFile('/m/model.safetensors.index.json', new Uint8Array([0x7b, 0xff, 0x7d]));
    t.equal((await refusal(() => openSafetensorsCheckpoint('/m', { fs }))).code, 'syntax');
  });
});
