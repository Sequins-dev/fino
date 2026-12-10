/**
 * internal:load/format — plain-text report formatting for `fino:load`.
 *
 * Formats numeric summaries, binary byte units, histogram latency quantiles,
 * key-count distributions, and complete HTTP and scripted scenario load
 * reports into stable plain text.
 *
 * @internal
 */
import type { LoadHistogramSnapshot, LoadResult, LoadScenarioResult } from '../../load.ts';

/** Format a finite number with fixed decimal digits, falling back to `0.00`. */
export function decimal(value: number, digits = 2): string {
  return Number.isFinite(value) ? value.toFixed(digits) : '0.00';
}

/** Format a byte count using binary IEC units (`B`, `KiB`, `MiB`, `GiB`, `TiB`). */
export function bytes(value: number): string {
  const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB'];
  let scaled = value;
  let unit = 0;
  while (scaled >= 1024 && unit < units.length - 1) {
    scaled /= 1024;
    unit++;
  }
  return `${decimal(scaled)} ${units[unit]}`;
}

/** Format one histogram snapshot as a two-line latency summary. */
export function latencyLine(name: string, histogram: LoadHistogramSnapshot): string {
  if (histogram.count === 0) return `${name.padEnd(10)} no observations`;
  return [
    `${name.padEnd(10)} min ${decimal(histogram.min!)} ms  avg ${decimal(histogram.mean!)} ms  stdev ${decimal(histogram.stddev!)} ms  max ${decimal(histogram.max!)} ms`,
    `${''.padEnd(10)} p50 ${decimal(histogram.p50!)} ms  p75 ${decimal(histogram.p75!)} ms  p90 ${decimal(histogram.p90!)} ms  p95 ${decimal(histogram.p95!)} ms  p99 ${decimal(histogram.p99!)} ms  p99.9 ${decimal(histogram.p999!)} ms`,
  ].join('\n');
}

/** Format a labeled key-to-count map as `Name: k=v ...` or `Name: none`. */
export function distribution(name: string, values: Readonly<Record<string, number>>): string {
  const entries = Object.entries(values);
  return `${name}: ${entries.length === 0 ? 'none' : entries.map(([key, value]) => `${key}=${value}`).join(' ')}`;
}

/** Render the public result as stable plain text. @internal */
export function formatLoadResultText(result: LoadResult): string {
  const lines: string[] = [];
  if (result.title !== null) lines.push(result.title);
  lines.push(`fino load ${result.config.method} ${result.config.url}`);
  lines.push(
    `${result.config.protocol}, ${result.config.connections} connections x ${result.config.streams} streams = ${result.config.concurrency} concurrency, ${result.config.rate === null ? 'closed-loop' : 'open-loop'}, response=${result.config.responsePolicy}`,
  );
  lines.push(
    `${decimal(result.durationMs / 1000)} s measured, ${decimal(result.requestsPerSecond)} completed req/s, ${bytes(result.bytesPerSecond)}/s`,
  );
  lines.push(
    `Requests: offered=${result.counters.offered} started=${result.counters.started} completed=${result.counters.completed} successful=${result.counters.successful}`,
  );
  lines.push(
    `Failures: status=${result.counters.statusFailed} body=${result.counters.bodyFailed} timeout=${result.counters.timedOut} cancelled=${result.counters.cancelled} transport=${result.counters.transportFailed} dropped=${result.counters.schedulerDropped}`,
  );
  lines.push(
    `Responses: bytes=${bytes(result.counters.responseBytes)} headers-only=${result.counters.headersOnly}`,
  );
  lines.push(
    `Connections: unique=${result.connections.unique} reused-responses=${result.connections.reusedResponses} reconnects=${result.connections.reconnects} max-active=${result.connections.maxActiveOperations}`,
  );
  lines.push(distribution('Status', result.statusCodes));
  lines.push(distribution('Protocols', result.protocols));
  lines.push(distribution('Errors', result.errors));
  if (result.bailout !== null) lines.push(`Bailout: ${result.bailout}`);
  lines.push('Latency:');
  lines.push(latencyLine('queue', result.latency.queue));
  lines.push(latencyLine('ttfb', result.latency.ttfb));
  lines.push(latencyLine('download', result.latency.download));
  lines.push(latencyLine('total', result.latency.total));
  if (result.latency.connect.count > 0) lines.push(latencyLine('connect', result.latency.connect));
  if (result.latency.tls.count > 0) lines.push(latencyLine('tls', result.latency.tls));
  return lines.join('\n') + '\n';
}

/** Render a scripted scenario result as stable plain text. @internal */
export function formatLoadScenarioResultText(result: LoadScenarioResult): string {
  const seconds = result.durationMs / 1000;
  const lines = [
    `fino load scenario (${result.protocol})`,
    `${decimal(seconds)} s measured, ${decimal(seconds === 0 ? 0 : result.completed / seconds)} completed sessions/s`,
    `Sessions: offered=${result.offered} started=${result.started} completed=${result.completed} failed=${result.failed} dropped=${result.dropped} max-active=${result.maxActive}`,
    `Traffic: sent=${bytes(result.bytes.sent)} received=${bytes(result.bytes.received)} messages-sent=${result.messages.sent} messages-received=${result.messages.received}`,
    distribution('Errors', result.errors),
    `Logs: accepted=${result.logs.accepted} dropped=${result.logs.dropped}`,
  ];
  for (const [name, metric] of Object.entries(result.metrics)) {
    lines.push(latencyLine(name, metric));
  }
  return lines.join('\n') + '\n';
}
