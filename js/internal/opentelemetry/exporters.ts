/**
 * internal:opentelemetry/exporters — OTLP/HTTP JSON exporter barrel.
 *
 * Re-exports the OTLP/HTTP transport helpers from `otlp-http.ts` and the JSON
 * wire encoder + `OTLPHttpJsonExporter` from `otlp-json.ts`.
 *
 * @see https://opentelemetry.io/docs/specs/otlp/
 * @internal
 */
export {
  normalizeOtlpOptions,
  postOtlp,
  signalUrl,
  type CompressionKind,
  type NormalizedOtlpOptions,
  type OtlpExporterOptions,
  type OtlpSignal,
  type OtlpTransportConfig,
} from './otlp-http.ts';
export {
  OTLPHttpJsonExporter,
  jsonLogsExport,
  jsonMetricsExport,
  jsonTraceExport,
} from './otlp-json.ts';
