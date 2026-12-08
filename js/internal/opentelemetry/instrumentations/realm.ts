/**
 * internal:opentelemetry/instrumentations/realm — spans and metrics for Realm
 * lifecycle, Realm calls, and Facade RPC, with cross-Realm trace propagation.
 *
 * `fino:realm` and the child-side Facade client publish these runtime topics
 * (see `internal:diagnostics`); this instrumentation maps them to telemetry:
 *
 * | Topic | Span | Metrics |
 * |---|---|---|
 * | `realm.spawn.start` (event) | instant `realm spawn` (`realm.kind`, `realm.entry`) | `fino.realm.spawns` |
 * | `realm.call` (parent) | `client` span `realm call` | `fino.realm.call.duration` |
 * | `realm.serve` (child) | `server` span `realm serve` | `fino.realm.serve.duration` |
 * | `facade.call` (child) | `client` span `facade <specifier>#<method>` | `fino.facade.call.duration` |
 * | `facade.serve` (parent) | `server` span `facade <specifier>#<method>` | `fino.facade.serve.duration` |
 *
 * The calling side injects its span context into the message `carrier`; the
 * producer sends it in the Call or RPC frame as `trace`, and the serving side
 * extracts it as the parent. A Realm whose telemetry is enabled therefore
 * continues its caller's trace across the isolate boundary, in every Realm
 * mode. Nothing is sent when the calling Realm has no telemetry subscriber.
 *
 * ```ts no_run
 * import { RealmInstrumentation } from 'internal:opentelemetry/instrumentations/realm';
 *
 * const handle = new RealmInstrumentation().enable(sdk);
 * handle.dispose();
 * ```
 *
 * @internal
 */
import type { Disposable, OtelSdkLike } from '../common.ts';
import { runtimeTopicName } from '../../diagnostics.ts';
import {
  definedAttributes,
  disposeAll,
  errorTypeAttributes,
  instrumentEvents,
  instrumentSpans,
  runtimeTopics,
} from './_topic-spans.ts';

interface RealmMessage {
  kind?: string;
  entry?: string;
  error?: unknown;
}

interface WorkloadMessage {
  id: string;
  kind?: string;
  status?: string;
}

interface FacadeMessage {
  specifier?: string;
  method?: string;
  mode?: string;
  error?: unknown;
}

function facadeSpans(sdk: OtelSdkLike, operation: 'call' | 'serve'): Disposable {
  return instrumentSpans<FacadeMessage>(sdk, {
    scope: 'fino.facade',
    topics: runtimeTopics('facade', operation),
    kind: operation === 'call' ? 'client' : 'server',
    // A handler span parents only on the child's carrier: the context active
    // when the port listener was installed is unrelated to this request.
    remoteParentOnly: operation === 'serve',
    name: (start) => `facade ${start.specifier}#${start.method}`,
    attributes: (start) =>
      definedAttributes({
        'rpc.system': 'fino.facade',
        'rpc.service': start.specifier,
        'rpc.method': start.method,
        'fino.facade.mode': start.mode,
      }),
    metrics: {
      duration: {
        name: `fino.facade.${operation}.duration`,
        description:
          operation === 'call'
            ? 'Duration of Facade calls made by a child Realm'
            : 'Duration of Facade handlers serving a child Realm',
      },
      attributes: (start, end, failed) =>
        definedAttributes({
          'rpc.service': start.specifier,
          'rpc.method': start.method,
          ...errorTypeAttributes(end, failed),
        }),
    },
  });
}

/**
 * Instrumentation for Realm lifecycle, Realm calls, and Facade RPC. See the
 * module overview for the topic-to-telemetry mapping.
 *
 * ```ts no_run
 * import { RealmInstrumentation } from 'internal:opentelemetry/instrumentations/realm';
 *
 * const handle = new RealmInstrumentation().enable(sdk);
 * handle.dispose();
 * ```
 *
 * @internal
 */
export class RealmInstrumentation {
  /**
   * Subscribe to the Realm and Facade topics and start producing telemetry on
   * `sdk`. The returned disposable removes every subscription.
   *
   * ```ts no_run
   * import { RealmInstrumentation } from 'internal:opentelemetry/instrumentations/realm';
   *
   * const handle = new RealmInstrumentation().enable(sdk);
   * handle.dispose();
   * ```
   *
   * @internal
   */
  enable(sdk: OtelSdkLike): Disposable {
    return disposeAll([
      instrumentEvents<RealmMessage>(sdk, {
        scope: 'fino.realm',
        topic: runtimeTopicName('realm', 'spawn', 'start'),
        span: {
          name: () => 'realm spawn',
          attributes: (event) =>
            definedAttributes({ 'realm.kind': event.kind, 'realm.entry': event.entry }),
        },
        metrics: {
          count: { name: 'fino.realm.spawns', unit: '{realm}', description: 'Realms spawned' },
          attributes: (event) => definedAttributes({ 'realm.kind': event.kind }),
        },
      }),
      instrumentSpans<RealmMessage & { terminated?: boolean; forced?: boolean }>(sdk, {
        scope: 'fino.realm',
        topics: runtimeTopics('realm', 'lifetime'),
        name: () => 'realm',
        activate: false,
        root: true,
        attributes: (start) =>
          definedAttributes({ 'realm.kind': start.kind, 'realm.entry': start.entry }),
        endAttributes: (end) =>
          definedAttributes({
            'realm.terminated': end.terminated,
            'realm.terminate.forced': end.forced,
          }),
        recordException: true,
        metrics: {
          duration: { name: 'fino.realm.lifetime', description: 'Lifetime of Realms' },
          attributes: (start, end, failed) =>
            definedAttributes({
              'realm.kind': start.kind,
              'realm.terminated': end?.terminated,
              ...errorTypeAttributes(end, failed),
            }),
        },
      }),
      instrumentEvents<RealmMessage & { force?: boolean }>(sdk, {
        scope: 'fino.realm',
        topic: runtimeTopicName('realm', 'terminate', 'start'),
        span: {
          name: () => 'realm terminate',
          attributes: (event) =>
            definedAttributes({ 'realm.kind': event.kind, 'realm.terminate.forced': event.force }),
        },
        metrics: {
          count: {
            name: 'fino.realm.terminations',
            unit: '{realm}',
            description: 'Realms terminated by their owner',
          },
          attributes: (event) =>
            definedAttributes({ 'realm.kind': event.kind, 'realm.terminate.forced': event.force }),
        },
      }),
      instrumentSpans<RealmMessage>(sdk, {
        scope: 'fino.realm',
        topics: runtimeTopics('realm', 'call'),
        kind: 'client',
        name: () => 'realm call',
        // The parent trusts the child it calls, so baggage flows down.
        propagateBaggage: true,
        attributes: (start) => definedAttributes({ 'realm.kind': start.kind }),
        metrics: {
          duration: { name: 'fino.realm.call.duration', description: 'Duration of Realm calls' },
          attributes: (start, end, failed) =>
            definedAttributes({ 'realm.kind': start.kind, ...errorTypeAttributes(end, failed) }),
        },
      }),
      instrumentSpans<RealmMessage>(sdk, {
        scope: 'fino.realm',
        topics: runtimeTopics('realm', 'serve'),
        kind: 'server',
        name: () => 'realm serve',
        remoteParentOnly: true,
        metrics: {
          duration: {
            name: 'fino.realm.serve.duration',
            description: 'Duration of a child Realm answering a call',
          },
          attributes: (_start, end, failed) => errorTypeAttributes(end, failed),
        },
      }),
      facadeSpans(sdk, 'call'),
      facadeSpans(sdk, 'serve'),
      instrumentSpans<WorkloadMessage>(sdk, {
        scope: 'fino.orchestrator',
        topics: {
          start: runtimeTopicName('orchestrator', 'workload', 'start'),
          end: runtimeTopicName('orchestrator', 'workload', 'end'),
        },
        key: (event) => event.id,
        name: (start) => `workload ${start.kind}`,
        activate: false,
        attributes: (start) =>
          definedAttributes({ 'fino.workload.id': start.id, 'fino.workload.kind': start.kind }),
        endAttributes: (end) => definedAttributes({ 'fino.workload.status': end.status }),
        status: (end) => (end.status === 'error' ? { code: 'ERROR' } : { code: 'OK' }),
        metrics: {
          duration: {
            name: 'fino.workload.duration',
            description: 'Lifetime of orchestrator workloads (apps and job pools)',
          },
          attributes: (start, end) =>
            definedAttributes({
              'fino.workload.kind': start.kind,
              'fino.workload.status': end?.status,
            }),
        },
      }),
    ]);
  }
}
