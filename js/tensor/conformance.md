---
weight: 147
---
# Checking a tensor backend

`fino:tensor/conformance` is how a device proves it computes what the
reference CPU device does. It is **experimental**, like
[`fino:tensor/backend`](./backend.md): those surfaces settle once two
in-tree backends and one out-of-tree backend pass it.

## Running the suite

```ts no_run
import { registerProvider } from 'fino:tensor/backend';
import { formatReport, runConformance } from 'fino:tensor/conformance';

declare const myProvider: import('fino:tensor/backend').BackendProvider;
registerProvider(myProvider); // serves type 'mine'

const report = await runConformance('mine');
console.log(formatReport(report));
if (report.failed > 0) throw new Error('the device does not conform');
```

Each case is an ordinary program over `fino:tensor`. The runner feeds it the
same reproducible inputs on the device under test and on the reference
device, realizes both, and compares every element:

- floats within the dtype's tolerance, `|got - want| <= atol + rtol * |want|`,
  with `atol` scaled by the square root of the terms a reduction sums
  (`toleranceFor` gives the numbers);
- integers and `bool` exactly;
- NaN and infinities only with themselves.

Some cases instead require realizing to fail, as an index out of range must
on every device.

## Reading a report

A report counts cases `passed`, `failed`, and `skipped`, with a detail line
for each that did not pass. A case is **skipped**, not failed, when the
device does not hold one of its dtypes: a backend declares the dtypes it
supports. `uncovered` lists the registered operations no case that ran
exercised, so a partial run says what it did not check.

Run on the reference device itself, the suite only proves that every case
executes, and the report's `oracle` flag says so.

`runConformance` takes a `filter` to run only the cases whose name contains
it, and `cases` to run cases of your own, written as `ConformanceCase`s.

## Checking gradients

`gradCheck(fn, inputs)` compares the gradients `backward()` composes for `fn`
with `f64` central finite differences on the reference CPU. It checks the
gradient rules a function uses, not a device, since `f64` is where a
difference quotient is meaningful and the GPUs Fino targets do not provide
it.

```ts no_run
import { tensor } from 'fino:tensor';
import { gradCheck } from 'fino:tensor/conformance';

const result = await gradCheck((x) => x.mul(x).softmax().sum(), [tensor([0.5, -1, 2])]);
if (!result.ok) console.log(result.mismatches.join('\n'));
```
