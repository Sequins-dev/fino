---
weight: 145
---
# Saving and loading tensors

`fino:tensor/io` saves tensors to [safetensors](https://github.com/safetensors/safetensors)
files and loads them back. A safetensors file is an 8-byte header length, a
JSON header naming each tensor's dtype, shape, and byte range, and then the
tensors' raw bytes, little-endian and row-major. It is the format most
published model weights already use.

It suits tensors for three reasons:

- **It holds exactly what a tensor's storage does.** Loading is a copy, not a
  decode, so a value comes back bit for bit, NaN payloads and all.
- **It executes nothing.** A pickled PyTorch checkpoint can run arbitrary code
  when it is opened; a safetensors file is bytes and a JSON description of
  them.
- **It can be checked before it is trusted.** Every byte range is declared up
  front, so a reader can prove a file is consistent before allocating
  anything it describes. This module does exactly that.

## Saving and loading a model

```ts no_run
import { Generator } from 'fino:tensor';
import { Linear, Sequential } from 'fino:tensor/nn';
import { loadSafetensors, saveSafetensors } from 'fino:tensor/io';

const generator = new Generator(1);
using model = new Sequential(new Linear(4, 16, { generator }), new Linear(16, 2, { generator }));

await saveSafetensors('model.safetensors', model.stateDict(), {
  metadata: { step: '1000', task: 'demo' },
});

// Later, perhaps in another process:
using restored = new Sequential(new Linear(4, 16, { generator }), new Linear(16, 2, { generator }));
using loaded = await loadSafetensors('model.safetensors', { device: restored.device! });
await restored.loadStateDict(loaded.tensors);
console.log(loaded.metadata.step); // '1000'
```

`loadSafetensors` returns a `SafetensorsContents`: a `Map` of tensors by
name, in file order, and the header's metadata strings. It owns the tensors,
so dispose it, or declare it with `using`, once they are loaded. A module
keeps views of the loaded storage, not the tensors themselves, so disposing
the contents after `loadStateDict` resolves frees nothing the module needs.

Nothing is cast or moved when a module loads a state dictionary. Read the
file onto the module's device with the `device` option (it defaults to
`'auto'`). A file saved in another dtype is refused by `loadStateDict` with a
`StateDictError` naming each mismatched parameter.

The whole load is atomic. A file that cannot be read fails before the module
is touched, with no tensors left behind. A readable file that does not fit
the module is refused by `loadStateDict`, which checks every tensor first and
replaces no parameter unless all of them fit.

## Bytes in memory

`encodeSafetensors(state)` returns the bytes `saveSafetensors` would write,
and `decodeSafetensors(bytes, { device })` reads bytes already in memory,
synchronously, with the same checks a file gets. The bytes are copied, so you
may reuse them. Use these to send weights over a network, keep them in a
database, or move a checkpoint between devices:

```ts no_run
import { decodeSafetensors, encodeSafetensors } from 'fino:tensor/io';
import type { Module } from 'fino:tensor/nn';
declare const onGpu: Module;
declare const onCpu: Module;

const bytes = await encodeSafetensors(onGpu.stateDict());
using contents = decodeSafetensors(bytes, { device: 'cpu' });
await onCpu.loadStateDict(contents.tensors);
```

## Untrusted files

Every file and buffer is treated as hostile. Nothing is allocated from a size
the file states until that size has been checked against the file itself, and
a file that breaks any rule throws a `SafetensorsError` whose `code` names the
rule:

| `code` | Refused when |
|---|---|
| `limit` | The file exceeds `maxBytes` (unlimited by default) or its header exceeds `maxHeaderBytes` (100 MiB by default), both checked before anything else is read; or the header describes more than 2,097,152 tensors. |
| `truncated` | The file ends before its header length or header, or its size changes while it is read. |
| `syntax` | The header is shorter than `{}`, does not begin with `{`, is not UTF-8, or is not JSON, or a name or metadata string holds an unpaired surrogate (which JSON escapes can spell but UTF-8 cannot hold). |
| `duplicate` | Any object in the header names a member twice. |
| `structure` | The header nests deeper than an entry's arrays, puts an object or array inside an array, has an array of more than 64 values, or writes a number with a fraction or exponent (`1.0` and `1e0` included); or an entry is not an object, has a field other than `dtype`, `shape`, and `data_offsets` or lacks one, has an empty name, or `__metadata__` is not an object of strings. |
| `dtype` | A dtype is unknown, or one fino:tensor has no dtype for. |
| `shape` | A shape is not an array of non-negative safe integers, has a rank above 8, or describes more bytes than can be addressed. |
| `offsets` | A byte range is malformed or differs from its shape's size, or the ranges leave a gap, overlap, start after 0, or end anywhere but the end of the file. |
| `value` | A `BOOL` tensor holds a byte other than 0 or 1. |

The header's text is scanned before it is parsed, in one pass that keeps
only a few counters, and is refused at the first byte that no header could
hold. A header that passes describes a bounded number of objects and arrays,
so even a 100 MiB header cannot exhaust the heap while it is parsed.

The ranges must cover the data section exactly, so every byte belongs to
exactly one tensor. A small file therefore cannot describe many large
tensors over the same bytes, and nothing can hide after the data. A file
read from disk is streamed once, in order, through the file system's
asynchronous reader, so loading costs the file's size and no more.

Set the limits for files from sources you do not control:

```ts no_run
import { SafetensorsError, loadSafetensors } from 'fino:tensor/io';

try {
  using weights = await loadSafetensors('upload.safetensors', {
    device: 'cpu',
    maxBytes: 512 * 1024 * 1024,
    maxHeaderBytes: 1024 * 1024,
  });
  console.log([...weights.tensors.keys()]);
} catch (error) {
  if (error instanceof SafetensorsError) console.log(`refused (${error.code}): ${error.message}`);
  else throw error;
}
```

## What a save writes

A save realizes every tensor as one graph and reads it back. Names must be
non-empty, unique, and not `__metadata__`, and metadata values must be
strings; these are checked before anything is read back or written.

The output is deterministic and aligned:

- the same tensors always give the same bytes, whatever order they are given
  in;
- the header is padded with spaces so the data starts at a multiple of 8
  bytes; and
- tensors are laid out from the widest element size to the narrowest, and by
  name within a size, so every tensor starts at a multiple of its element
  size.

Reading accepts any valid file, including one written by another library
whose tensors are unaligned or in another order.

A save writes a partial file beside the target, syncs it, and only then
renames it over `path`, then syncs the directory so the rename itself is
durable where the file system allows opening a directory. A failure part way
removes the partial file and reports the first error, and any earlier file at
`path` is left intact. Names and metadata holding an unpaired surrogate are
refused with `invalid`, since UTF-8 cannot hold one.

The rename replaces whatever is at `path`. A symbolic link there is replaced
by a regular file, so the file it pointed to is left unchanged, and the new
file has the file system's default permissions rather than the old file's.
Save to the link's target, or set permissions after the save, when either
matters.

## File systems

`saveSafetensors` and `loadSafetensors` use a `DiskFileSystem` unless you pass
`fs`. Any `FileSystem` from `fino:file` works, including `MemoryFileSystem`
from `fino:file/memory` for tests, or a confined file system for a Realm that
should only see one directory.

## Optimizer checkpoints

An optimizer's `stateDict()` is plain data plus borrowed tensors. Save the
tensors here, named by parameter index and buffer, and the rest as JSON in
the metadata:

```ts no_run
import { decodeSafetensors, encodeSafetensors } from 'fino:tensor/io';
import type { Tensor } from 'fino:tensor';
import type { AdamW } from 'fino:tensor/optim';
declare const optimizer: AdamW;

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

// Restoring:
using contents = decodeSafetensors(bytes, { device: 'cpu' });
const { perParameter, ...saved } = JSON.parse(contents.metadata.optimizer!);
const restored: Record<string, { step: number; buffers: Record<string, Tensor> }> = {};
for (const [key, buffer] of contents.tensors) {
  const [index, name] = key.split('.') as [string, string];
  restored[index] ??= { step: perParameter[index], buffers: {} };
  restored[index].buffers[name] = buffer;
}
await optimizer.loadStateDict({ ...saved, state: restored });
```

## Not supported

- Reading only some of a file's tensors, sharded checkpoints, and memory
  mapping.
- The safetensors dtypes fino:tensor has no dtype for: `I8`, `I16`, `U16`,
  `U32`, `U64`, and the 8-, 6-, and 4-bit floats. A file holding one is
  refused with a `dtype` error naming it.
- Other formats. PyTorch's `.pt` files are pickles, which execute code when
  opened; convert them to safetensors instead.
