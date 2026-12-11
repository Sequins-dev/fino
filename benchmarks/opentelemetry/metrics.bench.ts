/**
 * Benchmarks for fino:opentelemetry/metrics
 *
 * Compares no-subscriber emission against an active `OtelSDK` +
 * `ManualMetricReader` subscriber recording steady-state counters, gauges, and
 * histograms across single-series and 100-series attribute sets.
 *
 * Run with: ./target/release/fino bench benchmarks/opentelemetry/metrics.bench.ts
 */
import { MeterProvider, attributesKey } from 'fino:opentelemetry/metrics';
import { ManualMetricReader, OtelSDK } from 'fino:opentelemetry/sdk';
import { bench } from 'fino:bench';

const provider = new MeterProvider();
const meter = provider.getMeter('bench.metrics');
const counter = meter.createCounter('requests', { unit: '1' });
const gauge = meter.createGauge('queue.depth', { unit: '1' });
const histogram = meter.createHistogram('latency.ms', { unit: 'ms' });

const SERIES_100 = Array.from({ length: 100 }, (_, i) => ({
  route: `/api/v1/resource-${i % 20}`,
  method: i % 2 === 0 ? 'GET' : 'POST',
  status: i % 5 === 0 ? 500 : 200,
}));

bench('opentelemetry/metrics (no subscriber)', (b) => {
  b.measure('MeterProvider construct', () => new MeterProvider());
  b.measure('getMeter', () => provider.getMeter('bench.metrics'));
  b.measure('attributesKey', () =>
    attributesKey({
      route: '/orders',
      status: 200,
    }),
  );
  b.measure('counter.add (no subscriber)', () => counter.add(1, { route: '/orders' }));
  b.measure('gauge.record (no subscriber)', () => gauge.record(12, { queue: 'default' }));
  b.measure('histogram.record (no subscriber)', () => histogram.record(42, { route: '/orders' }));
});

bench('opentelemetry/metrics (active SDK subscriber)', (b) => {
  b.measure('counter.add steady-state 1 series (active SDK)', {
    setup() {
      const reader = new ManualMetricReader();
      const sdk = new OtelSDK({ metricReaders: [reader] }).start();
      counter.add(1, { route: '/orders', status: 200 });
      return { sdk };
    },
    fn() {
      counter.add(1, { route: '/orders', status: 200 });
    },
    teardown: ({ sdk }) => sdk.shutdown(),
  });

  b.measure('histogram.record steady-state 1 series (active SDK)', {
    setup() {
      const reader = new ManualMetricReader();
      const sdk = new OtelSDK({ metricReaders: [reader] }).start();
      histogram.record(42, { route: '/orders', status: 200 });
      return { sdk };
    },
    fn() {
      histogram.record(42.5, { route: '/orders', status: 200 });
    },
    teardown: ({ sdk }) => sdk.shutdown(),
  });

  b.measure('histogram.record across 100 series (active SDK)', {
    setup() {
      const reader = new ManualMetricReader();
      const sdk = new OtelSDK({ metricReaders: [reader] }).start();
      for (const attrs of SERIES_100) histogram.record(10, attrs);
      return { sdk, idx: 0 };
    },
    fn(ctx) {
      const attrs = SERIES_100[ctx.idx++ % SERIES_100.length]!;
      histogram.record((ctx.idx % 500) + 0.5, attrs);
    },
    teardown: ({ sdk }) => sdk.shutdown(),
  });

  b.measure('counter.add across 100 series (active SDK)', {
    setup() {
      const reader = new ManualMetricReader();
      const sdk = new OtelSDK({ metricReaders: [reader] }).start();
      for (const attrs of SERIES_100) counter.add(1, attrs);
      return { sdk, idx: 0 };
    },
    fn(ctx) {
      const attrs = SERIES_100[ctx.idx++ % SERIES_100.length]!;
      counter.add(1, attrs);
    },
    teardown: ({ sdk }) => sdk.shutdown(),
  });
});
