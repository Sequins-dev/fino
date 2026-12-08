/**
 * A Realm entry that registers the out-of-tree backend through the public
 * API, computes on it, and runs `fino:tensor/conformance` against it and
 * against a copy that holds only `f32`, `i32`, and `bool`. Loaded with
 * `internal:*` blocked.
 */
import { device, tensor } from 'fino:tensor';
import { registeredTypes } from 'fino:tensor/backend';
import { runConformance, type ConformanceReport } from 'fino:tensor/conformance';
import { registerDelegating } from './out-of-tree-backend.ts';

const summary = (report: ConformanceReport) => ({
  device: `${report.device.type}:${report.device.index}`,
  oracle: report.oracle,
  passed: report.passed,
  failed: report.failed,
  skipped: report.skipped,
  failures: report.results
    .filter((r) => r.status === 'failed')
    .map((r) => `${r.name}: ${r.detail}`),
  uncovered: [...report.uncovered],
});

export default async function () {
  const backend = registerDelegating('outoftree');
  registerDelegating('outoftreenarrow', ['f32', 'i32', 'bool']);
  using sum = tensor([1, 2, 3], { dtype: 'f32', device: 'outoftree' }).mul(2).sum();
  const value = await sum.item();
  const calls = Object.fromEntries(backend.calls);
  return {
    types: registeredTypes(),
    auto: (await device('auto')).type,
    value,
    calls,
    full: summary(await runConformance('outoftree')),
    narrow: summary(await runConformance('outoftreenarrow')),
    oracle: summary(await runConformance('cpu')),
  };
}
