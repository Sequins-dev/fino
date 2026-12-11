/**
 * Benchmarks for fino:opentelemetry/logs
 *
 * Compares no-subscriber emission against an active `OtelSDK` +
 * `BatchLogRecordProcessor` subscriber.
 *
 * Run with: ./target/release/fino bench benchmarks/opentelemetry/logs.bench.ts
 */
import {
  LogRecordBuilder,
  LoggerProvider,
  SeverityNumber,
  type LogRecord,
} from 'fino:opentelemetry/logs';
import {
  BatchLogRecordProcessor,
  OtelSDK,
  type ExportResult,
  type OtelExporter,
} from 'fino:opentelemetry/sdk';
import { bench } from 'fino:bench';

class NoopLogExporter implements OtelExporter {
  async exportSpans(): Promise<ExportResult> {
    return { code: 'success' };
  }
  async exportLogs(_logs: LogRecord[]): Promise<ExportResult> {
    return { code: 'success' };
  }
  async exportMetrics(): Promise<ExportResult> {
    return { code: 'success' };
  }
}

const provider = new LoggerProvider();
const logger = provider.getLogger('bench.logs');

bench('opentelemetry/logs (no subscriber)', (b) => {
  b.measure('LoggerProvider construct', () => new LoggerProvider());
  b.measure('getLogger', () => provider.getLogger('bench.logs'));
  b.measure('LogRecordBuilder chain', () =>
    new LogRecordBuilder()
      .setSeverity('WARN', SeverityNumber.WARN)
      .setTextBody('slow path')
      .setAttributes({ route: '/orders' }),
  );
  b.measure('emitRecord (no subscriber)', () =>
    logger.emitRecord({
      body: 'created order',
      severityText: 'INFO',
      severityNumber: SeverityNumber.INFO,
      attributes: { tenant: 'acme' },
    }),
  );
});

bench('opentelemetry/logs (active SDK subscriber)', (b) => {
  b.measure('emitRecord with 5 attributes (active SDK)', {
    setup() {
      const processor = new BatchLogRecordProcessor(new NoopLogExporter(), {
        maxQueueSize: 4096,
        maxExportBatchSize: 512,
        scheduledDelayMillis: 5000,
      });
      const sdk = new OtelSDK({ logRecordProcessors: [processor] }).start();
      return { sdk };
    },
    fn() {
      logger.emitRecord({
        body: 'created order successfully',
        severityText: 'INFO',
        severityNumber: SeverityNumber.INFO,
        attributes: {
          tenant: 'acme',
          route: '/orders',
          method: 'POST',
          status: 201,
          latencyMs: 4.2,
        },
      });
    },
    teardown: ({ sdk }) => sdk.shutdown(),
  });
});
