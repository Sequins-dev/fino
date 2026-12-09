---
weight: 146
---
# Writing a tensor backend

`fino:tensor/backend` is the interface a tensor device implements. It is
**experimental**: public so that devices can be built outside Fino, for
hardware nobody here owns, but not yet settled. It stops being experimental
when two in-tree backends and one out-of-tree backend pass
[`fino:tensor/conformance`](./conformance.md).

Until then, a new operation name or a wider set of accepted dtypes may arrive
in any release. A new capability arrives as a flag in `caps` plus an
optional method, never as a new required method, because an out-of-tree
backend would only find out at call time.

## What a backend does

Very little, deliberately. Promotion, broadcasting, gradients, the lazy
graph, the buffer pool, and fusion planning all live above the interface, in
backend-neutral TypeScript. A `DeviceBackend` supplies:

- **memory**: `alloc`, `free`, `write`, `copy`, and `read`;
- **ordering**: a default `Stream`, more streams, and events to order them;
  every method that enqueues work takes the stream it is ordered on and
  returns at once, and only `read` and `sync` return promises;
- **primitive operations** over `TensorDesc`s, the only place strides
  appear: `fill`, `copyStrided`, `elementwise`, `reduce`, `softmax`,
  `normalize`, `indexAxis`, and `matmul`, plus the optional `copyAt`,
  which writes a window at starts read on the device and which the engine
  otherwise composes from the others (as it also does past the backend's
  optional `maxCopyAtRank`);
- **facts**: its `device`, its `caps` (the dtypes it can hold, whether it
  shares memory with the host, and its class), and `supportsOp`, which a
  general backend answers with `true`.

A backend that runs inline keeps inert streams and events; there is one
dispatch path for every device.

Each method's comment in `DeviceBackend` is its contract. Two rules matter
everywhere:

- Elementwise inputs are converted to the compute dtype, computed, and
  rounded to the output's dtype on store. `f16` and `bf16` are storage
  formats; `roundToDType` and the bit conversions here define the rounding.
- NaN and infinity are never silently replaced. Fast-math relaxations that
  would change them must be off.

## Starting from the reference

`ReferenceBackend` is the CPU oracle every device is compared with. A new
backend can start by delegating every method to one, register, pass
conformance, and then replace operations one at a time with its own:

```ts no_run
import {
  ReferenceBackend,
  makeDevice,
  registerProvider,
  type DeviceBackend,
  type Stream,
  type TensorDesc,
} from 'fino:tensor/backend';

class MyBackend implements DeviceBackend {
  readonly device = makeDevice('mine', 0);
  #inner = new ReferenceBackend();
  readonly caps = this.#inner.caps;
  get defaultStream() {
    return this.#inner.defaultStream;
  }
  matmul(a: TensorDesc, b: TensorDesc, out: TensorDesc, stream: Stream): void {
    // A native kernel goes here; until then, the reference's.
    this.#inner.matmul(a, b, out, stream);
  }
  // …every other method, delegating the same way.
}

const backend = new MyBackend() as unknown as DeviceBackend;
registerProvider({
  type: 'mine',
  priority: -1,
  probe: async () => [backend],
  probeSync: () => [backend],
});
```

## Providers and the registry

A `BackendProvider` names a device type, a `priority`, and a `probe()` that
discovers its devices, resolving to an empty list when there are none.
`registerProvider` adds it to the current Realm's registry, replacing any
provider of the same type. Each Realm has its own registry, holding only the
reference `cpu` provider until something registers another.

- `device('mine')` and `device('mine:1')` resolve its devices by type.
- `device('auto')` takes the first device of the highest-priority provider
  that has one. The reference CPU provider has priority 0, so a negative
  priority leaves `'auto'` alone and a positive one makes the device the
  default.
- Give a provider `probeSync()` where discovery can be synchronous.
  Synchronous constructors, such as `nn` layers, resolve the default device
  that way, and must reach the same answer as `await device()`.
- A probe that throws counts as finding no devices; `probeFailures()` keeps
  the error.
- Registering a type that is already registered replaces its provider only
  while nothing has probed it. The built-in `cpu` (the oracle, which keeps
  `'auto'` from failing) and `blas` types are never replaced, and neither is
  a type whose devices were resolved, since tensors may already live on
  them.

A device that cannot hold a dtype is refused when a tensor of it is created,
with `requireDType`'s error naming the device and the dtypes it holds.

## Fusion

A backend may also offer `fusion`, which accepts and runs a `FusedProgram`:
a chain of elementwise steps as plain data. The engine groups the work it
realizes and offers each program to `accepts`; a backend says yes only to
what it can run, and must store exactly what the steps would store one at a
time, every intermediate rounded to its dtype.
