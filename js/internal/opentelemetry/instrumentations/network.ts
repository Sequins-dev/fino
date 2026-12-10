/**
 * internal:opentelemetry/instrumentations/network — client spans and duration
 * metrics for DNS lookups, outbound socket connects, and TLS handshakes.
 *
 * Consolidates the three transport-level network instrumentations:
 * - `DnsInstrumentation`: subscribes to `otel:runtime:dns:lookup:*` and records
 *   `DNS <hostname>` client spans + `dns.lookup.duration`.
 * - `SocketInstrumentation`: subscribes to `otel:runtime:socket:connect:*` and
 *   records `CONNECT <host>:<port>` client spans + `fino.socket.connect.duration`.
 * - `TlsInstrumentation`: subscribes to `otel:runtime:tls:handshake:*` and
 *   records `TLS <hostname>:<port>` client spans + `fino.tls.handshake.duration`.
 *
 * Each instrumentation correlates phases by its operation ID, tags originating
 * `runtime.request_id` / `runtime.request_hop` attributes when triggered inside
 * an instrumented request, and records spans only while tracer-provider context
 * recording is enabled.
 *
 * ```ts no_run
 * import {
 *   DnsInstrumentation,
 *   SocketInstrumentation,
 *   TlsInstrumentation,
 * } from 'internal:opentelemetry/instrumentations/network';
 *
 * const handles = [
 *   new DnsInstrumentation().enable(sdk),
 *   new SocketInstrumentation().enable(sdk),
 *   new TlsInstrumentation().enable(sdk),
 * ];
 * for (const handle of handles) handle.dispose();
 * ```
 *
 * @internal
 */
import type {
  Disposable,
  OtelSdkLike,
  RuntimeDnsEvent,
  RuntimeSocketEvent,
  RuntimeTlsEvent,
} from '../common.ts';
import {
  errorMessage,
  errorTypeAttributes,
  instrumentSpans,
  requestAttributes,
  runtimeTopics,
} from './_topic-spans.ts';

/**
 * Turns runtime DNS lookup events into `DNS <hostname>` client spans and
 * `dns.lookup.duration` histogram points.
 *
 * @internal
 */
export class DnsInstrumentation {
  /** Subscribes to DNS lookup topics and streams completed spans to `sdk`. */
  enable(sdk: OtelSdkLike): Disposable {
    const resolved = (event: RuntimeDnsEvent) => ({
      ...(event.address ? { 'dns.answer.address': event.address } : {}),
      ...(event.family ? { 'net.sock.family': event.family } : {}),
    });
    return instrumentSpans<RuntimeDnsEvent>(sdk, {
      scope: 'dns',
      topics: runtimeTopics('dns', 'lookup'),
      key: (event) => event.lookupId,
      kind: 'client',
      name: (start) => `DNS ${start.hostname}`,
      attributes: (start) => ({
        'dns.question.name': start.hostname,
        ...requestAttributes(start),
      }),
      endAttributes: resolved,
      errorAttributes: (event) => ({
        ...resolved(event),
        'error.message': errorMessage(event.error),
      }),
      metrics: {
        duration: { name: 'dns.lookup.duration', description: 'Duration of DNS lookups' },
        attributes: (_start, end, failed) => errorTypeAttributes(end, failed),
      },
    });
  }
}

/**
 * Turns runtime socket-connect events into `CONNECT <host>:<port>` client spans
 * and `fino.socket.connect.duration` histogram points.
 *
 * @internal
 */
export class SocketInstrumentation {
  /** Subscribes to socket connect topics and streams completed spans to `sdk`. */
  enable(sdk: OtelSdkLike): Disposable {
    return instrumentSpans<RuntimeSocketEvent>(sdk, {
      scope: 'socket',
      topics: runtimeTopics('socket', 'connect'),
      key: (event) => event.connectId,
      kind: 'client',
      name: (start) => `CONNECT ${start.host}:${start.port}`,
      attributes: (start) => ({
        'net.transport': start.transport || 'tcp',
        'net.peer.name': start.host,
        'net.peer.port': start.port,
        ...requestAttributes(start),
      }),
      metrics: {
        duration: {
          name: 'fino.socket.connect.duration',
          description: 'Duration of outbound socket connects',
        },
        attributes: (start, end, failed) => ({
          'net.transport': start.transport || 'tcp',
          ...errorTypeAttributes(end, failed),
        }),
      },
    });
  }
}

/**
 * Turns runtime TLS handshake events into `TLS <hostname>:<port>` client spans
 * and `fino.tls.handshake.duration` histogram points.
 *
 * @internal
 */
export class TlsInstrumentation {
  /** Subscribes to TLS handshake topics and streams completed spans to `sdk`. */
  enable(sdk: OtelSdkLike): Disposable {
    const protocol = (event: RuntimeTlsEvent) =>
      event.protocol ? { 'tls.protocol.name': event.protocol } : {};
    return instrumentSpans<RuntimeTlsEvent>(sdk, {
      scope: 'tls',
      topics: runtimeTopics('tls', 'handshake'),
      key: (event) => event.handshakeId,
      kind: 'client',
      name: (start) => `TLS ${start.hostname}:${start.port}`,
      attributes: (start) => ({
        'server.address': start.hostname,
        'server.port': start.port,
        ...requestAttributes(start),
      }),
      endAttributes: protocol,
      errorAttributes: (event) => ({
        ...protocol(event),
        'error.message': errorMessage(event.error),
      }),
      metrics: {
        duration: {
          name: 'fino.tls.handshake.duration',
          description: 'Duration of TLS client handshakes',
        },
        attributes: (_start, end, failed) => errorTypeAttributes(end, failed),
      },
    });
  }
}
