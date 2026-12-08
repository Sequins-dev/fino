/**
 * internal:opentelemetry/instrumentations/cluster — spans and metrics for
 * `fino:cluster` remote spawns and membership.
 *
 * | Topic | Span | Metrics |
 * |---|---|---|
 * | `cluster.spawn` (requesting node) | `client` span `cluster spawn` (`cluster.node.id`, `realm.entry`, `cluster.spawn.id`, `cluster.child_port.id`) | `fino.cluster.spawn.duration` |
 * | `cluster.accept` (hosting node) | `server` span `cluster accept` | `fino.cluster.accept.duration` |
 * | `cluster.peer.up` / `.down` (events) | instant `cluster peer up` / `down` | `fino.cluster.peer.changes` |
 * | `cluster.realm.exit` (event) | instant `cluster realm exit` (`ERROR` when it exited with an error) | `fino.cluster.realm.exits` |
 *
 * The spawn span's context travels on the `SPAWN` wire message (`trace`), so
 * the hosting node's `cluster accept` span is its child even though the
 * request crosses the seed. Nodes without telemetry send nothing extra.
 *
 * ```ts no_run
 * import { ClusterInstrumentation } from 'internal:opentelemetry/instrumentations/cluster';
 *
 * const handle = new ClusterInstrumentation().enable(sdk);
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

interface ClusterMessage {
  nodeId?: string;
  spawnReqId?: string;
  entry?: string;
  childPortId?: string;
  peerId?: string;
  realmId?: string;
  error?: unknown;
}

function spawnSpans(sdk: OtelSdkLike, operation: 'spawn' | 'accept'): Disposable {
  return instrumentSpans<ClusterMessage>(sdk, {
    scope: 'fino.cluster',
    topics: runtimeTopics('cluster', operation),
    kind: operation === 'spawn' ? 'client' : 'server',
    // An accepted spawn parents only on the requesting node's carrier.
    remoteParentOnly: operation === 'accept',
    name: () => `cluster ${operation}`,
    attributes: (start) =>
      definedAttributes({
        'cluster.node.id': start.nodeId,
        'cluster.spawn.id': start.spawnReqId,
        'realm.entry': start.entry,
      }),
    endAttributes: (end) => definedAttributes({ 'cluster.child_port.id': end.childPortId }),
    metrics: {
      duration: {
        name: `fino.cluster.${operation}.duration`,
        description:
          operation === 'spawn'
            ? 'Time from a remote spawn request to its acknowledgement'
            : 'Time a node spends creating a requested remote realm',
      },
      attributes: (_start, end, failed) => errorTypeAttributes(end, failed),
    },
  });
}

function peerEvents(sdk: OtelSdkLike, change: 'up' | 'down'): Disposable {
  return instrumentEvents<ClusterMessage>(sdk, {
    scope: 'fino.cluster',
    topic: runtimeTopicName('cluster', 'peer', change),
    span: {
      name: () => `cluster peer ${change}`,
      attributes: (event) =>
        definedAttributes({ 'cluster.node.id': event.nodeId, 'cluster.peer.id': event.peerId }),
    },
    metrics: {
      count: {
        name: 'fino.cluster.peer.changes',
        unit: '{peer}',
        description: 'Cluster membership changes observed',
      },
      attributes: () => ({ 'cluster.peer.change': change }),
    },
  });
}

/**
 * Instrumentation for `fino:cluster`. See the module overview for the mapping
 * and propagation behavior.
 *
 * ```ts no_run
 * import { ClusterInstrumentation } from 'internal:opentelemetry/instrumentations/cluster';
 *
 * const handle = new ClusterInstrumentation().enable(sdk);
 * handle.dispose();
 * ```
 *
 * @internal
 */
export class ClusterInstrumentation {
  /**
   * Subscribe to the cluster topics and start producing telemetry on `sdk`.
   * The returned disposable removes every subscription.
   *
   * ```ts no_run
   * import { ClusterInstrumentation } from 'internal:opentelemetry/instrumentations/cluster';
   *
   * const handle = new ClusterInstrumentation().enable(sdk);
   * handle.dispose();
   * ```
   *
   * @internal
   */
  enable(sdk: OtelSdkLike): Disposable {
    return disposeAll([
      spawnSpans(sdk, 'spawn'),
      spawnSpans(sdk, 'accept'),
      peerEvents(sdk, 'up'),
      peerEvents(sdk, 'down'),
      instrumentEvents<ClusterMessage>(sdk, {
        scope: 'fino.cluster',
        topic: runtimeTopicName('cluster', 'realm', 'exit'),
        span: {
          name: () => 'cluster realm exit',
          attributes: (event) =>
            definedAttributes({
              'cluster.node.id': event.nodeId,
              'cluster.realm.id': event.realmId,
              'error.message': event.error === undefined ? undefined : String(event.error),
            }),
          status: (event) =>
            event.error === undefined
              ? { code: 'OK' }
              : { code: 'ERROR', message: String(event.error) },
        },
        metrics: {
          count: {
            name: 'fino.cluster.realm.exits',
            unit: '{realm}',
            description: 'Remote realm exits observed',
          },
          attributes: (event) => ({ 'cluster.realm.failed': event.error !== undefined }),
        },
      }),
    ]);
  }
}
