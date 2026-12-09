# Tensor engine: contract, research findings, and landing plan

Status: landing. The contract below is normative for the implementation as it
lands. `fino:tensor` is on `main` with the reference CPU device, and
`fino:tensor/nn` (D1), `fino:tensor/optim` (D2), `fino:tensor/io` with
the end-to-end transformer test (D3), and mixed precision with the
experimental `fino:tensor/graph`, `fino:tensor/backend`, and
`fino:tensor/conformance` (D4) with it; what the
[landing plan](#landing-plan) has not reached yet (public GPU devices, and
`partition`) is not.

## Decision

Fino will provide lazily composed tensors, realized as graphs, and reverse-mode
automatic differentiation in TypeScript over a thin device-backend interface. The CPU
reference backend is the numerical oracle, and every accelerated backend is
tested differentially against it.

The first implementation was built as one branch (#29, head `b63d8469`). It
works, but it crossed too many boundaries to review as one change. It is being
landed instead as a sequence of small PRs (see [Landing plan](#landing-plan)),
each with its own tests. #29 stays open as a draft for reference until that
sequence is done.

This document records three things:

- the contract the engine follows, moved from #29's `specs/tensor-contract.md`;
- what #29's experiments and measurements established, so later work neither
  repeats them nor builds on assumptions they already disproved; and
- the plan for landing the engine on `main`.

The spikes, fixture generators, and binary SPIR-V fixtures from #29 do not
land. Their findings are recorded here instead.

## What already exists on `main`

The layers below the tensor engine have already landed from #29:

- `internal:spirv`: a SPIR-V module writer and disassembler.
- `internal:kernel/ir`: a dialect-neutral kernel IR with typing and
  validation, plus lowerings to MSL and SPIR-V.
- `internal:objc`: an Objective-C runtime bridge built on `fino:ffi`, plus
  block-based completion handlers.
- `internal:metal`: Metal device memory, pipeline compilation, and command
  submission.

All of it is TypeScript over FFI, with no new Rust. The tensor engine keeps to
that rule: a GPU driver is reached through `fino:ffi` and the existing bridges.

## Contract

`fino:tensor` is the stable user surface. `fino:tensor/graph` and
`fino:tensor/backend` are **experimental**. They are public because
out-of-tree backends, graph consumers, and fixed-function accelerator lowering
all need them, not because their shape is settled.

Every rule in this section has an acceptance-test shape, listed in
[Acceptance tests](#acceptance-tests). A rule without a test will drift.

### Stability

These two modules stop being experimental only when **two in-tree backends and
one out-of-tree backend** pass the conformance suite.

What counts as additive or breaking for this interface:

- Adding an `EwOp`, `RedOp`, or node-kind enum member is **additive**.
- Adding a required `DeviceBackend` method is **breaking**, because an
  out-of-tree implementation fails at call time, not at type-check time. Prefer
  a new capability flag plus an optional method.
- Widening the dtypes an existing operation accepts is additive. Narrowing them
  is breaking.

### Dtypes

```
'f64' | 'f32' | 'f16' | 'bf16' | 'i64' | 'i32' | 'u8' | 'bool'
```

| dtype | bytes | host array | notes |
|---|---|---|---|
| `f64` | 8 | `Float64Array` | Reference/oracle, gradcheck, linalg. **CPU only**: no GPU this engine targets supports it. |
| `f32` | 4 | `Float32Array` | The default float dtype. |
| `f16` | 2 | `Uint16Array` (bits) | IEEE binary16. |
| `bf16` | 2 | `Uint16Array` (bits) | Truncated binary32: 8-bit exponent, 7-bit mantissa. |
| `i64` | 8 | `BigInt64Array` | Indices and interop only. **CPU only.** |
| `i32` | 4 | `Int32Array` | The default integer dtype. |
| `u8` | 1 | `Uint8Array` | |
| `bool` | 1 | `Uint8Array` | One byte per element, never bit-packed. Values are exactly 0 or 1. |

A backend declares the subset it supports in `caps.dtypes`. Requesting an
unsupported dtype throws when the tensor is created, not at its first
operation. A device that cannot represent a dtype should say so as soon as it
is asked to hold one, and must never silently narrow a deliberate choice.

`f16` and `bf16` are **storage** dtypes. Operations compute in `f32` and round
to the storage dtype on store. This is observable: a chain of `f16` operations
equals the same chain in `f32` rounded after each step, not a computation done
entirely in `f16`.

#### Promotion lattice

Rank order, lowest first:

```
bool  <  u8  <  i32  <  i64  <  {f16, bf16}  <  f32  <  f64
```

For two tensor operands, `promote(a, b)` is:

1. If `a === b`, the result is `a`.
2. If both are floating, the higher-ranked one wins. The **exception** is
   `promote(f16, bf16) === 'f32'`: neither can represent the other's range, so
   promoting to either would silently lose information.
3. If exactly one is floating, that dtype wins. An integer operand never widens
   a float operand: `i64 + f16 → f16`.
4. Otherwise the higher-ranked one wins.

`promote` is commutative and associative. Operations with more than two
operands fold it left to right.

#### Weak scalars

A JS `number` operand is *weak*: it adopts the tensor's dtype rather than
promoting it. Given a tensor of dtype `T` and a number `v`:

- If `T` is floating, the result is `T`: `f16Tensor.mul(2.0)` stays `f16`.
- If `T` is integral and `Number.isInteger(v)`, the result is `T`.
- If `T` is integral and `v` is fractional, the result is `f32`.
- If `T === 'bool'`, an integral `v` gives `i32` and a fractional one `f32`.

A number outside the resulting dtype's range throws rather than wrapping.

#### Fixed result dtypes

- Comparisons and `logicalNot` always return `bool`.
- `argmax` and `argmin` return `i32`.
- `any` and `all` return `bool`.
- `div` on two integral operands returns `f32`. There is no integer division
  operator. Floor division is written `a.div(b).floor()`, which makes its cost
  explicit.
- `mean` of an integral input returns `f32`. `sum` and `prod` keep the input
  dtype and may overflow; that is the caller's choice. The exception is `bool`,
  which counts in `i32`.
- `cast(dtype)` is the only way to change dtype without an arithmetic reason.
  A float cast to an integer truncates toward zero and saturates at the
  integer's range, with NaN becoming 0; an integer cast to a narrower integer
  wraps. GPU cast kernels need explicit guards to match, since C leaves the
  float case undefined.
- `softmax`, `logSoftmax`, `layerNorm`, and `rmsNorm` need a float input and
  keep its dtype. The normalisation epsilon is rounded to `f32` before any
  backend sees it, because that is what a kernel parameter holds.

### Shapes and broadcasting

Shapes are `readonly number[]` of non-negative integers.

- Rank 0 (`[]`, one element) is legal, and is what a full reduction returns.
- Rank is capped at 8.
- Any dimension may be 0. Operations on empty tensors produce empty outputs
  without dispatching a kernel.

Broadcasting follows NumPy and PyTorch:

1. Right-align the two shapes and pad the shorter one with leading 1s.
2. On each axis, the sizes must be equal or one of them must be 1; the result
   takes the other operand's size. A size-1 axis against a size-0 axis
   therefore gives 0, so the result stays empty rather than becoming 1.

A size-1 axis is stretched by re-reading the same element; no data is copied.
Mismatched axes throw synchronously, naming both shapes and the axis index.

`matmul` is not elementwise. The last two axes form the matrix, and all
leading axes broadcast. 1-D operands are promoted as in PyTorch, and the
promoted axis is removed from the result.

### Layout, views, and copies

**Strides are not public.** A `Tensor` exposes only a logical shape. Layout is
owned by the backend and appears only in `TensorDesc`.

User code *can* depend on these consequences:

- `reshape` of contiguous storage realizes as a view that shares the storage,
  with no copy and no kernel; of strided storage, as a copy. Storage is
  reference-counted: an aliasing array keeps it alive, and a collected one
  releases exactly one reference.
- `transpose`, `permute`, `slice`, and `expand` realize as views, and launch
  nothing; `concat` copies. All are graph operations like any other, never
  pointer arithmetic done by the caller.
- No operation mutates its inputs. There is no in-place arithmetic, so there
  are no version counters and no aliasing hazards.
- `detach()` shares storage and drops the gradient edge. `clone()` copies.

### Devices

```ts
interface Device { readonly type: string; readonly index: number }
```

`type` names the **backend** (`'cpu'`, `'metal'`, `'vulkan'`, …), not a vendor.
Devices are discovered through the registry, never assumed to exist.

`device('auto')` walks the registered providers from highest priority down and
takes the first that yields a device, so an accelerator is preferred when one
is present. The CPU reference provider always succeeds, so `device('auto')`
cannot fail. `FINO_TENSOR_DEVICE` overrides the choice.

The synchronous and asynchronous paths must resolve the same default.
Synchronous constructors, such as `nn` layers and initialisers, must pick the
device that `await device()` returns. Otherwise a model's weights and its inputs
would land on different devices.

Every tensor in one operation must be on the same device; mixing throws.
`to(device)` is the only way to move between devices. Like every operation it is
composed synchronously; the copy happens when the result is realized.

A GPU is a host effect with no simulated stand-in. Inside `simulate()`, GPU
providers are denied and only the deterministic CPU reference backend is
available, so a simulated Realm's tensor results are repeatable.

### Execution and synchronisation

A `Tensor` describes a value; it does not hold one. Creating a tensor or
applying an operation is **synchronous** and **lazy**. It checks everything that
can be checked without running anything (shapes, dtypes, devices, attributes,
and whether the device supports the dtype an operation computes in) and throws a
programmer error at the call that made it. It allocates no device memory and
launches nothing.

Work reaches a device when a tensor is **realized**:

- `await realize(a, b, …)` realizes several tensors as one graph, so work they
  share runs once. This is how a training step goes to the device as a unit.
- `await t.data()`, `await t.item()`, and `await t.bytes()` realize `t`
  implicitly and then read it back.

Those are the only asynchronous operations. `realize` resolves once the work is
submitted and every error the device can detect at submission has been
reported; readback additionally waits for the result. A worker waits on a device
fence while the event loop keeps running.

Realizing runs every unrealized node a target needs, each once, in dependency
order. A result only an intermediate needs is freed as soon as its last consumer
has run. Each result is checked against the shape and dtype composing inferred.
If any operation fails, everything that realization produced is freed and no
target is realized. Some errors can only be found by running, such as an index
out of range in the data; they surface from `realize` or readback.

A realized tensor holds its device array and lets go of the operands that made
it, so the graph behind it can be collected. An unrealized tensor holds only its
description.

Ordering: realizations on one device observe each other's effects in the order
they were submitted. A backend whose kernels compile asynchronously must still
keep this order. Submission order is program order, not the order in which
compilations happen to finish.

`data()` returns the dtype's host array. For `f16` and `bf16` it returns a
newly converted `Float32Array`, which is a copy, because JavaScript has no host
half-float array type.

### Numerical accuracy

The reference backend is the **oracle**. It accumulates every floating-point
reduction in `f64`, whatever the storage dtype, and rounds to the storage
precision on each store. That makes it a faithful model of half precision, not
an approximation of it.

Accelerated backends are compared against it as
`|got - want| <= atol + rtol * |want|`:

| dtype | rtol | atol |
|---|---|---|
| `f64` | 1e-12 | 1e-15 |
| `f32` | 1e-5 | 1e-7 |
| `f16` | 1e-2 | 1e-4 |
| `bf16` | 8e-2 | 1e-3 |

For reductions and `matmul`, `atol` is scaled by `sqrt(reductionLength)`.
Integer and `bool` results must match exactly.

Not promised:

- bit-identical results across backends;
- a fixed reduction order;
- reproducible reductions across engine versions.

Promised:

- results within tolerance;
- determinism for a fixed backend, version, shape, and dtype;
- NaN and infinity are never silently replaced. Fast-math relaxations that
  would change either are disabled.

On Vulkan, disabling them takes more than leaving them out. A driver may
assume no float is NaN or infinite unless the module's entry point asks
otherwise, so every kernel declares the `SignedZeroInfNanPreserve` execution
mode (`SPV_KHR_float_controls`) for 32-bit floats, and for 16-bit floats where
it uses them. A device that cannot honour it for 32-bit floats is refused, and
`f16` is offered only where it can for 16-bit floats too. MoltenVK before 1.4
reports the property but compiles with Metal's fast math regardless, so it is
refused by version (see the research below).

### Randomness

All randomness flows through an explicit, seeded `Generator`. There is no
implicit global state.

A `Generator` holds a 64-bit seed and a 64-bit offset. **splitmix64** advances
and mixes the seed, and `split(n)` derives an independent substream.

Sampling is **counter-based**, not sequential. Element `i` of an operation
with counter base `c` comes from `philox4x32_10(key, counter = c + (i >> 2))`,
lane `i & 3`. Dispatching a random operation advances the offset by
`ceil(numel / 4)`.

That is what makes the scheme portable. Any thread on any device can compute
element `i` independently, so a GPU kernel and the reference implementation
produce the *same* stream, not just streams with the same distribution.

Derivations from a `u32` word `x`:

- Uniform in `[0, 1)`: `(x >>> 8) * 2**-24` for `f32` and `f64`; `f16` and
  `bf16` keep only their significand width, `(x >>> 21) * 2**-11` and
  `(x >>> 24) * 2**-8`, so the value is exact in its dtype and cannot round
  up to 1.
- Normal: Box–Muller over the lane pairs (0, 1) and (2, 3) of a block, with
  the first uniform clamped to at least `2**-24`; the even lane takes the
  cosine and the odd lane the sine.
- `bernoulli(p)`: `uniform < p`.
- `randint` in `[lo, hi)`: the high word of `x * (hi - lo)`, so there is no
  modulo bias.

Random operations record `{ key, counter }` as node attributes, so replaying a
recording reproduces the same values. The key is the generator's seed mixed by
splitmix64, low word first; the counter's high word reaches Philox's second
counter word, and the third and fourth are 0. Composing reserves the counters,
so realization order cannot change a value, and a refused composition reserves
none. Scaling to `[low, high)`, a mean and deviation, or an integer range is
done in `f64` and rounded once to the dtype.

### The graph and its plans

The graph tensors compose *is* the recording: there is no separate tape. Each
node has these stable fields:

- `op`, naming a registered operation;
- its `operands`: other nodes, or weak scalars;
- `attrs`, which must be plain data and are checked to be when the node is
  composed;
- the output `shape` and `dtype`;
- its device.

Every operation is registered once, with an `infer` half that runs when a tensor
is composed and a `run` half that runs when it is realized. Composition,
scheduling, and execution are therefore generic, and graph consumers see one
shape of node for every operation.

A realized node keeps its value and drops its operands, so the graph never
keeps device memory or earlier steps alive. Only user handles and the tensors
autodiff saves do that.

What one realization runs is a **plan**: the unrealized nodes its targets need,
each after its operands, and the targets themselves. A plan's `hash` is a
64-bit FNV-1a content hash of its structure. It covers each node's operation,
attributes, device, shape, and dtype, and each operand as the position of the
node in the plan that produces it, an already realized value of some shape and
dtype from outside the plan, or a scalar; then which nodes are targets. Values
and their ids are never hashed, so two steps of a loop that do the same work on
new inputs hash equal, and a weight realized once and used every step is an
external input to each. That is what lets a backend reuse what it prepared for
an earlier, identical plan.

#### Elementwise fusion

A backend may provide `fusion`, which accepts and runs a `FusedProgram`: a
list of elementwise steps, each reading inputs, earlier steps, and weak
scalars, as plain data. Realizing groups the schedule first
(`internal:tensor/fusion`). An elementwise node joins its consumer's region
when that consumer is its only reader, it is not a target, both are elementwise
on the same fusing backend with one shape, and the backend accepts the grown
program. Otherwise it runs alone.

Fusion must not change a value. A fused program stores, bit for bit, what its
steps would store one at a time. That rules out two things:

- An interior value whose dtype the kernel type cannot hold exactly. The GPU
  backend keeps `f16` and `bf16` interiors in memory.
- Floating-point contraction. Metal fuses `a * b + c` into one `fma` unless the
  source says `#pragma METAL fp contract(off)`, which the MSL lowering
  emits. The SPIR-V lowering decorates every float add, subtract, multiply,
  divide, remainder, and negation `NoContraction` instead; MoltenVK 1.4.2
  contracts without it, lavapipe does not. Both lowerings drop these
  guarantees only for a kernel cache built with `fastMath`.

The GPU backend fuses unary, binary, and compare operations that share a kernel
type. Each step is a named value computed once, so a step read twice is not
repeated.

#### Device classes and partitioning

There are two device classes:

- `caps.class === 'kernel'`: the device takes work one operation at a time and
  compiles our kernels.
- `caps.class === 'graph'`: the device takes a whole subgraph and compiles it
  ahead of execution. It supports only a subset of operations, shapes, and
  dtypes.

Every backend must implement `supportsOp(op, operands)`. For a fully general
backend it simply returns `true`; making it required means the partitioner
never has to handle its absence.

`partition(graph, targets)` works like this:

1. Walk the graph in topological order.
2. Assign each node to the highest-priority target that accepts it, falling
   back to the reference backend.
3. Merge adjacent nodes that share a target.
4. Report each partition's crossing values; that is where transfers go.

v1 has no cost model; placement is driven by correctness. A region is never
given to a target that cannot run every node in it.

#### Capture and replay

Capture and replay are defined at the driver, not the tensor layer.
`queue.capture(commands)` checks a submission as `submit` would and returns a
`GpuRecording` without running anything; `queue.replay(recording)` runs it
again, ordered, faulted, and resolved exactly like a `submit` of the same
commands. A recording binds buffers, not their contents: each replay runs over
whatever they hold then, while each `write`'s bytes and each dispatch's
parameters are copied at capture. It keeps its queue, buffers, and pipelines
alive until it is closed, `usage().recordings` counts it, and replaying one
that names a buffer or pipeline closed since throws. `dispose()` drains
replays in flight with everything else, then closes recordings before queues.

A driver whose native layer cannot record runs a replay as a fresh submission
of the captured commands. Vulkan records one command buffer for simultaneous
use, with a host staging buffer of its own for the writes' bytes and the reads,
so a replay is one queue submission with nothing encoded or checked on the
host. Because a recording's reads share that staging, a replay of one with reads
is issued only after the previous replay's reads have been copied out, and work
submitted behind it on the queue waits for it in turn, keeping submission order.

The tensor layer does not use it yet. Replaying a realization needs the plan
hash above plus the same buffers on every step, which means pinning the pool
allocations a captured plan used and rebinding its external inputs. That, and
when a captured plan is evicted, remain open.

### Memory and disposal

The garbage collector cannot see device memory, so explicit disposal is the
documented norm. Only a realized tensor holds device memory. An unrealized one
is a description the collector reclaims as usual, and the executor frees
intermediates itself. Tensors are released in four ways:

1. `using t = ...` or `t.dispose()`: deterministic, and preferred.
2. `tidy(fn)`: disposes every tensor composed inside it except those it returns
   or marks with `keep()`. Scopes track tensors, not device arrays, so
   realizing inside a scope never frees an array a surviving tensor holds. A
   gradient assigned to a leaf survives the scope, because the leaf it is
   attached to does.
3. Autodiff releases each gradient node's saved tensors as backward consumes
   them.
4. A `FinalizationRegistry` backstop releases **exactly one** reference for a
   device array that was dropped without disposal, and counts it so leaks can
   be measured. Exactly one matters: storage is shared by aliasing arrays, so
   freeing it outright would be a use-after-free that appears only when the
   collector happens to run.

Freeing is stream-ordered. A buffer released on a stream can be reused by later
work on that stream without a fence, because the release is ordered after its
last reader.

Using a disposed tensor throws. Disposing an unrealized tensor leaves its
description usable by tensors already composed from it. Disposing a realized
one frees its value, and tensors composed from it that are not yet realized
then fail when they are realized, since the operands that made it are gone.

### Errors

Programmer errors throw **synchronously**, with a JS stack pointing at the
offending call:

- shape mismatch;
- dtype mismatch;
- wrong device;
- a disposed tensor;
- `item()` on a non-scalar;
- an unsupported dtype.

The one exception is an **out-of-range index** in a gather or scatter.
Detecting it means reading the index values, which on an accelerated backend is
a synchronisation point. So the kernel records the offending index, and the
next synchronisation point raises it. The reference backend executes inline and
still throws at dispatch.

Device errors surface **lazily**, at the next synchronisation point. That is
the price of non-blocking dispatch: by the time the device reports a failure,
the launch call has long since returned.

Two diagnostic switches make errors precise again:

- `FINO_TENSOR_SYNC=1` synchronises after every launch, so an error is
  attributed to the exact operation.
- `FINO_TENSOR_DEBUG=1` enables backend validation layers.

### Acceptance tests

| Area | Test shape |
|---|---|
| Promotion and fixed result dtypes | Every dtype pair through `promote`, asserting commutativity and the `f16`+`bf16` case; every fixed-result operation asserted. |
| Dtype support | An unsupported dtype is refused at creation, naming the device and the dtypes it does support. |
| Weak scalars | Each tensor dtype × {integral, fractional}, plus out-of-range throws. |
| Broadcasting | A table of shape pairs covering rank padding, size-1 stretch, 0-sized axes, the rank-8 limit, and mismatch throws; `matmul` including 1-D promotion and batch broadcast. |
| Views | `reshape` shares storage (pool stats show no allocation); a collected alias leaves the original usable. |
| Devices | `device('auto')` prefers an accelerator and cannot fail; the synchronous and asynchronous paths agree; cross-device operations throw; GPU providers are denied inside `simulate()`. |
| Synchronisation | `data()` and `item()` are correct; `item()` on a non-scalar throws; a timer fires while a device fence is outstanding. |
| Accuracy | Every operation × dtype × shape compared against the oracle using the tolerance table; NaN and infinity preserved. |
| Randomness | The same seed gives the same trajectory on every backend, element for element; `split` substreams are decorrelated. |
| Graph | Composed nodes carry the documented fields; identical steps hash equal, and any structural difference (shape, dtype, attribute, device, data flow, targets) hashes differently; realized nodes drop their operands; `partition` places every node and reports crossings. |
| Memory | `tidy` disposes everything but what it returns; pool stats return to baseline across a training step; the leak counter observes a deliberate leak. |
| Errors | Each programmer error throws synchronously; an out-of-range index is refused at dispatch on the reference backend and at the next synchronisation point on a GPU. |

Gradients have their own oracle, independent of kernels. `gradCheck` compares
`backward()` cotangents against `f64` central finite differences on the
reference backend. Every operation with a gradient rule must be covered by
gradcheck, and the harness fails if one is not. It runs on the CPU by
construction, since `f64` is where a difference quotient is meaningful and no
GPU targeted here provides it.

## Research findings

These findings come from experiments and benchmarks on #29. They were measured
on an Apple M5 Max unless stated otherwise. Each figure is the best of several
repetitions, measured as described in
[Measuring correctly](#measuring-correctly). The source spikes and benchmarks
are in #29 at `b63d8469`.

### Measuring correctly

Several early conclusions on #29 were wrong because of how they were measured.
These rules come from those mistakes:

- **Don't time readback.** Dispatch is non-blocking, so a timing loop has to
  synchronise somewhere. Reading the whole result back is the obvious way, and
  it is wrong: for a sixteen-million-element tensor it adds sixty-four megabytes
  of transfer to every timing. The first elementwise figures were three times
  too low for this reason, and made the generated code look slow when it was
  not. Drain the queue by reading a single element, and run enough iterations
  that fixed costs stop mattering.
- **Compare alternatives in one process, alternating pass by pass.** Comparing
  separate runs gave differences of up to 40% on identical builds. A sweep that
  measures six configurations one after another drifts with the GPU clock enough
  to reverse a result, and once did.
- **Discard the first shape in a process.** It reads about 20% low while a
  kernel compiles and the clock comes up.
- **Compare like submission models.** Fino dispatches without blocking, while
  ggml's `graph_compute` and CoreML's `predictionFromFeatures:` block. Measure
  each side both synchronised per call and pipelined, with one wait at the end,
  so neither is credited with the other's submission model.
- **Check that both sides computed the same thing.** `ggml_mul_mat(a, b)`
  contracts both operands along their fastest axis, so it computes `a·bᵀ` where
  this engine computes `a·b`. The FLOP count is the same but the matrix is
  different. Symmetric inputs make the two products coincide, which makes the
  comparison verifiable at no cost.
- **Benchmarks do not run on a software driver.** Lavapipe runs on the CPU, so
  a rate measured there says nothing about a GPU.

### Matrix multiply tiling

The scalar matrix multiply stages tiles of both operands into threadgroup
memory, and each thread computes a small block of the result. Both shipped
tilings launch 256 threads. The larger tiling gives each thread sixteen outputs
instead of four, so it reads a quarter as much staged memory per multiply, but
it only pays off once there is enough work to keep the device busy.

GFLOP/s:

| n | 32×32 tiles | 64×64 tiles |
|---|---|---|
| 256 | 2084 | 1607 |
| 384 | 3945 | 3006 |
| 448 | 4004 | 4144 |
| 512 | 4690 | 5513 |

The two cross between 384 and 448, and the engine switches at 512, which is on
the conservative side. Both output extents must clear the threshold, not the
element count: a tall, narrow multiply has plenty of elements but covers only a
few tiles across, so it wants the smaller tile.

Overall rates through the shipped kernels:

| | Metal | Vulkan (MoltenVK) |
|---|---|---|
| GEMM 1024³ | ~7100 GFLOP/s | ~6900 GFLOP/s |
| GEMM 512³ | ~4750 GFLOP/s | ~4550 GFLOP/s |
| GEMM 256³ | ~1000 GFLOP/s | ~1000 GFLOP/s |

### Matrix units (MMA) only pay off in half precision

Metal's `simdgroup_matrix` instructions were measured with hand-written MSL
outside the IR before any IR support was built.

- **In `f32`** the MMA kernel reached 890 GFLOP/s, against 7528 for the scalar
  kernel. That is eight and a half times *slower*, from a kernel verified to
  compute the same product. Quadrupling occupancy and tile size changed nothing,
  so the limit is the instruction path itself, not staging.
- **In `f16`**, accumulating in `float`, it reached 9745 GFLOP/s against the
  scalar `f16` kernel's 7588 (1.28x). Two ordinary changes took it there from
  an initial 6974: stepping K by thirty-two instead of eight, which amortises
  the two staging barriers, and staging through `half4`.

So the instructions are 16-bit units. `f16` MMA is eleven times faster than
`f32` MMA on otherwise identical code.

This matters because the scalar `f16` and `f32` kernels run at the same rate:
both accumulate in `f32`, and neither is limited by bandwidth. Without MMA, half
precision saves memory but not time.

The win depends on the amount of work, not the shape. Alternating the two
kernels across non-square shapes in one process:

| shape | work | MMA vs scalar |
|---|---|---|
| 256³ | 17M | 0.81x |
| 384³ | 57M | 0.94x |
| 512³ | 134M | 1.18x |
| 128×1024×1024 | 134M | 1.20x |
| 256×768×768 | 151M | 1.05–1.15x |
| 256×1024×1024 | 268M | 1.43x |
| 768³ | 453M | 1.35x |

A square sweep cannot tell long sides apart from total work, and an earlier rule
that required both output extents to reach 1024 turned away ordinary
transformer shapes. The kernel should therefore be selected only when all of
these hold:

- the device can compile it;
- the operands are `f16`;
- the multiply is neither batched nor transposed;
- every extent divides the tile, since the kernel has no edge handling; and
- `m * n * k` is at least 2²⁷.

Below 2²⁷ the two kernels trade places depending on shape, so the threshold is
drawn where the answer stops depending on shape.

**Portability.** SPIR-V has cooperative matrices, but neither Vulkan
implementation available here offers them. MoltenVK does not list
`VK_KHR_cooperative_matrix`, and neither does lavapipe on Mesa 25.0.7. An MMA
path is therefore Metal-only for now. It needs an IR concept behind a
capability gate, with the scalar kernel kept as the fallback. That is why it is
deferred in the landing plan rather than included in the first matrix-multiply
slice.

### Against ggml

ggml's Metal backend ran in the same process, on the same GPU and the same
inputs. f32 matrix multiply, GFLOP/s:

| size | fino sync | ggml sync | ratio | fino pipelined | ggml pipelined | ratio |
|---|---|---|---|---|---|---|
| 256³ | 134 | 202 | 0.66x | 680 | 1132 | 0.60x |
| 512³ | 982 | 1486 | 0.66x | 3789 | 7233 | 0.52x |
| 1024³ | 4441 | 6845 | 0.65x | 7308 | 11747 | 0.62x |

That is about two thirds of ggml's rate per call, and a little over half when
pipelined. A single run of any of these varies by a third between invocations,
which is more than the gap being reported. So only best-of-N figures from one
process are meaningful.

ggml is the reference point for kernel quality. Any future performance claim
should be stated against it, not only against this engine's own history.

### CoreML and the Neural Engine are not worth a backend

#29 checked whether a graph-class backend through CoreML would pay off. It got
four answers:

1. **It is reachable.** `MLModel` compilation, loading, and prediction all work
   through the same `objc_msgSend` bindings built for Metal, with no custom
   native code.
2. **Placement is observable.** `MLComputePlan` reports where each operation
   runs. It is block-based, and a hand-assembled Objective-C block literal is
   enough to read it. `coremltools` reported identical placement for the same
   compiled models, which shows the negative results were not a broken binding.
3. **Size decides placement.** A single matrix multiply or convolution runs
   entirely on the CPU. Eight matrix multiplies at a realistic layer size go
   entirely to the Neural Engine, activations included, and stay there when the
   weights arrive as runtime inputs rather than baked-in constants. Typing the
   model as float16 is not enough on its own to move work there.
4. **It is not faster.** Eight half-precision matrix multiplies with a ReLU
   between each, weights as inputs, GFLOP/s:

   | size | CoreML/ANE | fino per call | fino pipelined |
   |---|---|---|---|
   | 256×768 | 3125 | 1600–2650 | 4260 |
   | 1024 | 7900 | 7800–8120 | 9570–10420 |

   Per call, CoreML wins at the smaller size and is level at the larger one. An
   arithmetic advantage would not disappear as the problem grows, so the gap is
   submission overhead, not arithmetic. Issuing iterations without waiting
   between them removes 39% of the per-call time at 256×768 and 23% at 1024.
   This engine submits sixteen dispatches per iteration, where CoreML submits
   one graph. Compiling and loading costs 26–46 ms per region on top, which
   never amortises at 1024.

   One caveat: the pipelined column is not like-for-like, because CoreML's
   `predictionsFromBatch:` was not measured. The narrow claim survives that
   caveat: at 1024, per call, the two are level.

**Conclusion:** the Neural Engine offers no arithmetic headroom worth a MIL
emitter, an `.mlpackage` writer, and a backend limited to a few operations.
What the comparison did find is that submitting a whole graph at once is worth
a quarter to a third at these sizes. Capture/replay and the graph plane can
deliver that with no CoreML involved. The graph device class stays in the
contract for accelerators that genuinely need it.

### Elementwise kernels are limited by instruction width, not bandwidth

Three elementwise operations take about the same time per element: a
write-only fill, a unary operation that reads and writes, and a binary
operation that reads twice. They move one, two, and three words per element, so
the cost tracks elements, not bytes. A bytes-per-second figure on its own would
suggest a memory limit that is not the limit being hit.

Giving each thread more elements changed nothing, which rules out scheduling.
The generated kernels matched hand-written Metal doing the same work. What
remained was the width of a single operation.

Four lanes per thread on contiguous launches is worth about a fifth on Metal
(Gelem/s):

| | fill | unary | binary |
|---|---|---|---|
| one lane | 61 | 59 | 61 |
| four lanes | 71 | 70 | 74 |

Width is chosen per launch, not baked into the template, and only some launches
qualify:

- Only contiguous operands are vectorised. A vectorised buffer is indexed in
  vector units, which equal element units only when an operand walks the output
  one element at a time.
- A scalar operand would read four elements where it wants one broadcast, so it
  stays scalar.
- Broadcast layouts divide and take modulos by a block size counted in
  elements, so they stay scalar.
- One-byte storage is excluded, so comparisons keep the scalar kernel.

Vectorising required two lowering fixes, both of which appear only once vectors
are involved:

- **MSL.** A select over vectors cannot be a ternary. MSL rejects `?:` when the
  condition and the result have different element widths, which `bool4` and
  `float4` always do, so it must be `select(onFalse, onTrue, cond)`.
- **SPIR-V.** The condition must have as many components as the result. A
  scalar boolean choosing between vectors is only legal from SPIR-V 1.4, above
  what these modules target, so a scalar condition is splatted first.

### Vulkan's elementwise bimodality is unexplained

On MoltenVK the same elementwise code measures either about 60 or about 15
Gelem/s, depending on how the process reached that point. Metal shows no such
split, and measured alternately with it, Vulkan reaches 60 against Metal's 63.

These causes were ruled out:

- the kernel itself (the SPIR-V for a fused chain is the same size as for the
  equivalent single operation);
- dispatch count and launch routing;
- descriptor-set exhaustion and accumulated command state;
- prior matrix-multiply work, fusion, and buffer churn.

The remaining suspect is device clock state. Vulkan measures fast whenever Metal
work is interleaved with it and slow when it runs alone. That is a hypothesis,
not a finding. Quote the slow figure as pessimistic, not as the kernel's
capability.

### MoltenVK before 1.4 ignores float controls

MoltenVK 1.2.5, from the 1.3.261 SDK, reports
`shaderSignedZeroInfNanPreserveFloat32`, accepts modules that declare
`SignedZeroInfNanPreserve`, and still computes `max(NaN, 2)` as 2: it compiles
every shader with Metal's fast math. `MVK_CONFIG_FAST_MATH_ENABLED=0` restores
NaN, confirming the cause. MoltenVK 1.4.2 honours the execution mode, and
removing it from the lowering makes the same tensor conformance case fail
there. MoltenVK's release notes add SPIR-V fast-math execution modes in 1.4.0,
so the Vulkan adapter refuses MoltenVK (`VK_DRIVER_ID_MOLTENVK`) below that
`driverVersion`, with the reason. A property a driver reports is a claim, and
the conformance suite is what tests it.

### A second Vulkan implementation is required

On a Mac, the SPIR-V emitter's output is only ever executed by MoltenVK. Three
defects reached #29 that way. MoltenVK accepted all three, a stricter driver
rejected them, and `spirv-val` would have named one of them directly. Mesa's
lavapipe has an entirely separate SPIR-V compiler and needs no GPU. The whole
conformance, differential, gradient, kernel, and optimizer suites passed on it,
and the miniature transformer trained to convergence.

Two of those defects are general lessons:

- **A scalar standing in for a vector.** The IR lets a binary operation or math
  call mix a vector and a scalar, as MSL does. SPIR-V comparison and
  `GLSL.std.450` instructions require every operand to match the result type.
  The SPIR-V lowering must broadcast the scalar side, and the typing rule must
  report the expression at the *wider* operand's type. Once kernels were
  vectorised, `x.pow(2)` emitted `OpFOrdEqual %bool %float %v4float`. Metal
  compiled it. Lavapipe refused the pipeline with `VK_ERROR_UNKNOWN`, which
  names nothing. Only `spirv-val` explained it.
- **Undefined is not the same as unspecified.** SPIR-V leaves `pow` undefined
  for a negative base. MoltenVK returns a usable number and lavapipe returns
  NaN, and both conform. So `pow` is computed from the magnitude, with the sign
  IEEE gives it, which matches `Math.pow` for even, odd, fractional, and
  negative exponents on every backend. An operation a specification leaves
  undefined will work on the driver it was written against and cannot be relied
  on anywhere else.

The landing plan therefore keeps a lavapipe job in Linux CI with
`FINO_REQUIRE_VULKAN=1`. Without the requirement, a driver that fails to install
makes every device test skip, which looks exactly like passing. `spirv-val` is
already used by the SPIR-V tests on `main`. Real non-Apple GPU hardware remains
untested.

### Advertised capability is not a reason to use it

Scatter-add accumulates concurrently, so it needs a float atomic. Vulkan has one
behind `VK_EXT_shader_atomic_float`. Using it properly means:

1. probing for the extension;
2. querying the `shaderBufferFloat32AtomicAdd` feature through
   `vkGetPhysicalDeviceFeatures2`; and
3. requesting that feature at device creation. An extension enabled without its
   feature is a validation error at the first atomic, not a fallback.

MoltenVK offers the extension and is slower with it. A scatter-add of 8192 rows
into 64 colliding ones took 0.24 ms through `OpAtomicFAddEXT`, against 0.12 ms
through a compare-and-swap loop, with identical results on both paths. Metal has
no float atomic to translate to, so the extension adds a translation layer on
top of an emulated loop.

So the native atomic is used where the driver implements it natively, and
declined where the driver advertises `VK_KHR_portability_subset`. That
measurement shows only that the emulated path loses. It says nothing about the
instruction on hardware that implements it.

### Two ways to index an axis

`indexSelect` and `gather` look alike but are not interchangeable:

- `indexSelect` takes whole slices at a list of positions, so its index tensor
  is a list, and the selected axis takes that list's shape. An embedding lookup
  is an example.
- `gather` takes one element per output position, so its index tensor has the
  output's shape and every position chooses independently. Picking the correct
  class's score out of a batch of logits is an example.

Each has its own adjoint:

- `scatterAdd` is the adjoint of `indexSelect`.
- `scatterAddAt`, which accumulates one element per source position, is the
  adjoint of `gather`.

Both accumulate where an index repeats, which is why a device needs an atomic
add for them rather than a store.

A third mode, `put`, stores instead of adding: each source slice or element
replaces the indexed one, and the rest of the output keeps its value. It needs
no atomic, since which source lands where an index repeats is unspecified.
`sliceUpdate` writes only the new region, at offsets that are a runtime
`i32` tensor, so appending to a key/value cache copies nothing else and every
position runs the same plan. A backend with the optional `copyAt` does it as
one copy into the window, reading the offsets on the device; on any other,
`sliceUpdate` composes `put` with a row index computed on the device from the
offsets, about eight operations more per update.

## Landing plan

Each slice is one PR with focused tests, building on what has already merged.
The tracks can run in parallel where noted.

**Track 0: independent prerequisites**

1. Fail loudly on unresolved imports and on `throw undefined`, in the loader,
   CLI bootstrap, and test runner.
2. Async `setup` and `teardown` in `fino:test/bench`.
3. This document.

**Track A: kernel templates in `internal:kernel/templates`**

The templates only compose IR, so they live beside it, not in the tensor
engine.

1. Cache-key and layout helpers.
2. Elementwise and structural templates. Each cache key is derived from the IR
   rather than written by hand, so a cached kernel can never be stale.
3. Reduction templates, with typed min and max initial values.
4. The scalar tiled matrix multiply, with the tile selection above.

**Track B: tensor core (`internal:tensor` until B4 makes it public)**

1. Dtype and shape: pure tables, including correct `f16` rounding.
2. The backend contract, registry, and buffer pool, tested against a fake
   backend. No optimizer step, graph plane, or capture plane yet.
3. Tensor lifecycle, dispatch, the reference backend, readback, and elementwise
   and reduction operations. Tensors compose lazily and realize as one graph.
   NaN handling and nested `keep` are fixed here.
4. Movement, indexing, and linalg operations; a trimmed public `fino:tensor`;
   and the conformance runner. The trimmed surface is creation, realizing,
   disposal, and a method per operation. `detach()` waits for autograd (B5),
   and `to(device)` for a second device (Track C). `clone()` waits until
   something can observe it: no operation mutates storage, so a copy cannot
   yet be told from the original.
5. Autograd and gradcheck. The coverage gate is derived from the cases that
   actually ran. Gradients are first order: the backward pass composes
   without recording, so higher-order derivatives wait until something needs
   them.
6. `Generator` and random operations, with a 64-bit counter and golden vectors.
7. Platform BLAS as an optional fast path. It is checked against the pure
   reference implementation; it is not the oracle itself. It is a separate,
   opt-in `blas` device that extends the reference and replaces only `f32`
   and `f64` `matmul`, so `'auto'` keeps resolving to the exact oracle.

**Track C: GPU (after A and B2)**

1. A `GpuDriver` contract that takes a dialect plus source or SPIR-V words
   rather than IR, with promise-based completion and explicit ordering. It ships
   with a fake driver and the kernel cache.
2. A Metal adapter onto the existing `internal:metal` layer.
3. `GpuBackend`, tested differentially against the reference backend, with
   fusion.
4. Vulkan, in three steps:
   1. device lifetime, with a draining dispose, bounded waits, and the lavapipe
      CI job;
   2. pipelines compiled off the reactor thread, plus dispatch;
   3. the driver adapter and capture/replay. The adapter keeps every tensor
      buffer in device-local memory and runs each submission as one command
      buffer, writes and reads included, staging through a few host buffers
      pooled per queue. It needs SPIR-V 1.3, 8-bit storage, and 32-bit NaN
      preservation. Subgroup operations and float atomics stay off (see
      below). Capture/replay is the driver-level mechanism above.

**Track D: public layers**

1. `nn`, with atomic state-dict loads and device checks.
2. `optim`, with `clipGradNorm` and checkpointable optimizer state.
3. The end-to-end transformer test, and hardened model I/O.
4. Mixed precision, and the experimental `/graph`, `/backend`, and
   `/conformance` subpaths.

The shortest path to training a transformer on the CPU is Track 0, B1–B6,
`nn`, and `optim`. GPU work can proceed in parallel once B2 lands.

### Deferred or dropped

- **CUDA: deferred** until there is a GPU runner in CI. #29's implementation
  created a context per call, and that must be fixed first.
- **MMA kernels: deferred.** They are Metal-only, and each needs an IR concept
  behind a capability gate (see above).
- **A CoreML backend: dropped**, for the reasons above.
- **#29's deferred-callback Rust change: dropped.** Nothing in production uses
  it.
- **#29's crash-backtrace signal handler: dropped.**

## Settled questions

- **Tensor creation is synchronous.** A tensor is a description, so creating one
  (`tensor`, `zeros`, `full`, `arange`, the `*Like` functions) composes a leaf
  and returns at once, like any other operation. Only realizing and reading back
  are asynchronous. A separate eager handle type, as in TensorFlow 1's
  sessions, was rejected: one lazy type, realized explicitly or by readback, is
  the model tinygrad and MLX use.
- **`arange` takes PyTorch's `(start, end, step)`**, with `arange(end)` as the
  one-argument form.
- **A parameter is a slot, not a tensor.** Tensors are immutable, so
  `fino:tensor/nn`'s `Parameter` holds a float leaf that requires gradients,
  and loading a checkpoint or an optimizer step replaces it with another of the
  same shape, dtype, and device. Layers read `parameter.value` on every
  forward pass. A parameter never adopts the tensor it is given: it holds a
  private `detach()` of it, made at once when the tensor is realized, so a
  tensor assigned to two parameters, a parameter rolled back to a value it
  held, or another module's `stateDict()` handle cannot be disposed out from
  under it. A replaced value may still be read by the current one, so it is
  disposed only once the current value has been realized. `optim` (D2)
  builds on exactly this: it reads `parameter.grad`, composes the new value
  inside `noGrad`, assigns it, and realizes the new values as one graph.
  **It must realize `parameter.value` as a target of every step**: a value
  that is only read by later work is never settled, so each step's value
  would be composed from the previous one and the chain, with the replaced
  values it keeps alive, would grow every step.
- **Layers with random initial values require a `Generator`.** There is no
  default seed: defaulting every layer to one seed would give two layers of
  one shape identical weights, and a hidden global stream is the implicit
  state the [Randomness](#randomness) contract rules out. A model built twice
  from one seed, in one order, starts from the same values on every device.
- **`loadStateDict` is atomic.** It checks every entry first, synchronously
  (missing and unexpected keys under `strict`, then liveness, dtype, shape,
  and device), and throws one `StateDictError` listing every problem from the
  call, as the [Errors](#errors) contract requires of programmer errors. It
  then returns a promise that realizes the new values as one graph, each a
  `detach()` sharing its source's storage, and replaces the parameters only if
  that succeeded and no parameter was replaced or disposed while it ran;
  otherwise it rejects, as the later of two overlapping loads does. Nothing
  is cast or moved on load; a checkpoint is created on the module's device
  and in its dtype. `stateDict()` returns borrowed handles, so disposing one
  frees nothing.
- **A module tree lives on one device.** Registration checks it, and layers
  refuse an input on another device with an error naming both. There is no
  `Module.to()` until tensors can move between devices.
- **An optimizer step realizes, then assigns.** `fino:tensor/optim` composes
  every update inside `noGrad` and a `tidy`, realizes the new values and
  the optimizer's state as one graph, and only then assigns each parameter
  its realized value. Assigning a realized value realizes `parameter.value`
  at once (the slot's view launches nothing), which satisfies the rule above
  and disposes the replaced value and its gradient in the same step, so a
  step consumes the gradients. Realizing before assigning also makes a step
  atomic: a failure leaves every parameter and every buffer as it was. A step
  that overlaps another step or a load, or a parameter replaced directly
  while it runs, is detected by a generation counter and the identity of
  each parameter's value, and the later one rejects, as overlapping
  `loadStateDict` calls do.
- **Optimizer state is per parameter and keyed by position.** Each
  parameter keeps its own step count (so Adam's bias correction counts the
  steps that parameter took) and named buffers in its own shape, dtype, and
  device. `stateDict()` names parameters by index across the groups, as
  PyTorch does, with hyperparameters and step counts as plain data and the
  buffers as borrowed tensors. `loadStateDict` checks it all synchronously
  and throws nn's `StateDictError`, then realizes and swaps as nn does.
  Buffers must be all or none of what the update rule keeps, so a parameter
  that stepped before momentum was switched on still round trips. A rule
  never sees a partial set: when the kept state lacks any buffer it needs,
  its next update is passed no state and restarts the step count at 1, so
  Adam's bias correction never pairs a late step with fresh moments.
- **`clipGradNorm` never scales by a non-finite norm.** PyTorch multiplies
  by `maxNorm / norm` regardless, which turns every gradient into NaN or
  zero. Here a NaN or infinite norm leaves the gradients alone and is
  returned (or rejected with `errorIfNonfinite`), so the loop can skip the
  step. Each gradient is reduced on its device to its largest magnitude and
  the sum of squares of itself divided by that, so no square overflows its
  dtype (`f16` and `bf16` widen to `f32`), and the host combines them in
  `f64`. A gradient reached through two holders counts once.
- **`Linear` stores its weight as `[out, in]`**, as PyTorch does, so a
  checkpoint's layout carries over; the forward pass multiplies by a
  transposed view.
- **Model files are safetensors, read as hostile input.** `fino:tensor/io`
  reads and writes safetensors, which #29 chose too: it is what published
  weights use, it holds exactly the bytes a tensor's storage does, and it
  executes nothing. A reader checks the header length against a limit
  (100 MiB by default) and the file before reading it, refuses duplicate
  JSON member names at any depth (which `JSON.parse` silently resolves),
  unknown fields, dtypes fino has no dtype for, and shapes whose byte size
  is not a safe integer, and requires the byte ranges to tile the data
  section exactly. That last rule, the reference implementation's, rules
  out overlapping ranges, gaps, and trailing bytes at once, so nothing is
  allocated beyond the file's size. `JSON.parse` also builds whatever a
  header describes, and tens of millions of containers in 100 MiB exhaust
  the heap, which ends the process; so the header text is first scanned
  against the format's shape (depth, no containers in arrays, short
  arrays, at most 2^21 tensors, integer literals only) by a reusable
  `internal:value/json` scanner, and a header that passes builds a bounded
  number of objects. Misaligned offsets are accepted, since
  each tensor is copied; writers align every tensor to its element size and
  are deterministic. A file is streamed once, in order, through the file
  system's asynchronous reader. A save is a partial file renamed into place,
  followed by a best-effort directory sync.
  #29's `.npy` support does not land: nothing needs it.
- **The miniature transformer trains on lavapipe from `tests/vulkan`.** The
  lavapipe CI job runs that directory only, so the GPU half of the D3 test
  lives there, sharing its model and task with the CPU half through
  `tests/tensor/fixtures/transformer.ts`. The task is sequence reversal,
  which no model can learn without attending, checked by exact greedy
  decoding of held-out sequences rather than a loss threshold alone. The
  deterministic CPU run must reverse all 64 held-out rows; GPU reductions
  sum in another order, so GPU runs must reverse at least 60 with a looser
  loss bound.
- **Mixed precision is a composition-time policy plus loss scaling.**
  `autocast(dtype, fn)` in `fino:tensor` applies a two-list policy as
  operations are composed, since composition is synchronous: `matmul` has
  its `f32` operands cast to `f16` or `bf16` (unless an operand is `f64`),
  and `sum`, `mean`, `prod`, `softmax`, `logSoftmax`, `layerNorm`,
  `rmsNorm`, and nn's `mseLoss` and `nllLoss` (so `crossEntropy`) have
  half-precision operands cast to `f32`; everything else promotes as usual, so a biased
  `Linear` returns `f32`. Each entry is a claim about numerics, so the lists
  grow with evidence rather than by analogy with other frameworks. The casts
  are ordinary graph operations, so parameters stay `f32` master weights
  and receive `f32` gradients; `backward()` composes with the policy off.
  A device that cannot hold the dtype is refused when a product is composed.
  `GradScaler` in `fino:tensor/optim` follows PyTorch's `GradScaler`:
  `scale(loss)`, `unscale(optimizer)` (before `clipGradNorm`), `step`, then
  `update()`, with growth, backoff, and an interval. Unscaling realizes the
  quotients and one finiteness flag per device, so it is a synchronisation
  point like clipping; a step with non-finite gradients clears them and
  never reaches the optimizer, and one whose optimizer step rejected is
  not counted as clean. Parameters sharing a gradient tensor are unscaled
  once and each keeps a handle. The scale stays a normal, finite `f32`
  value, since it is a weak scalar of an `f32` loss and `1 / scale` must
  be finite too. Its state is plain
  data, and `loadStateDict` is synchronous (there is nothing to realize)
  and atomic, throwing nn's `StateDictError`.
- **The experimental subpaths are curated, not the internals.**
  `fino:tensor/backend` exports the `DeviceBackend` contract and its types,
  device helpers, `requireDType`, the dtype facts and half-precision bit
  conversions a backend needs to round as the reference does, the operation
  lists, `ReferenceBackend` to delegate to, and `registerProvider`,
  `registeredTypes`, and `probeFailures` over the Realm's registry;
  `registerProvider` never replaces a built-in type or a type whose devices
  were resolved.
  `fino:tensor/graph` exports read-only `GraphNode` and `GraphPlan` views
  (`nodeOf`, `planOf`, `opNames`), never the mutable `Node` or the
  executor, and node attributes are frozen at every depth; `partition` is not implemented yet. `fino:tensor/conformance`
  exports the suite, `gradCheck`, and the tolerance helpers. A delegating
  backend in `tests/tensor/fixtures`, loaded in a Realm with `internal:*`
  blocked, passes the suite through the public surface alone; the
  [Stability](#stability) gate still needs one maintained outside this
  repository.
