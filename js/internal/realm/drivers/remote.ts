/**
 * internal:realm/drivers/remote — `RealmDriver` for clustered remote child
 * Realms routed over `fino:cluster`.
 *
 * @internal
 */
import { ObjectCreate } from 'internal:primordials';
import { ClusterPort, getCluster } from 'fino:cluster';
import type { ClusterClient } from 'internal:cluster/client';
import { EnvelopeKind } from 'internal:realm/envelope';
import { postControl } from 'internal:realm/transport-port';
import {
  callPayload,
  callRealmPort,
  type RealmBootstrapData,
  type RealmDriver,
  type RealmDriverHooks,
} from './contract.ts';

let _nextPortHandle = 0;

/** Construction input for `RemoteRealmDriver`. @internal */
export interface RemoteDriverInit {
  entry: string;
  root: string;
  wireRules: readonly object[];
  bootstrapData: RealmBootstrapData | undefined;
  hooks: RealmDriverHooks;
}

/**
 * `RealmDriver` managing a Realm spawned on another cluster node.
 *
 * @internal
 */
export class RemoteRealmDriver implements RealmDriver {
  readonly kind = 'remote' as const;
  readonly #cluster: ClusterClient;
  readonly #port: ClusterPort;
  readonly #spawnPromise: Promise<string>;
  readonly #hooks: RealmDriverHooks;
  #exitPromise: Promise<void> | null = null;
  #exited = false;

  constructor(init: RemoteDriverInit) {
    const cluster = getCluster();
    if (!cluster) {
      throw new Error(
        'fino:realm — remote: true requires an active cluster; call startCluster() or joinCluster() first',
      );
    }
    this.#cluster = cluster;
    this.#hooks = init.hooks;
    const portId = `${cluster.nodeId}/p-${_nextPortHandle++}`;
    this.#port = new ClusterPort(portId, cluster);
    // Only forward the explicit remote bootstrap subset (`cliOtel`); local-only
    // metadata such as `inheritedRules`, `coverage`, `sandbox`, or
    // `deterministic` must never cross the cluster boundary.
    let remoteBootstrapData: { cliOtel?: { endpoint?: string } } | undefined;
    if (init.bootstrapData?.cliOtel !== undefined) {
      const cliOtel = ObjectCreate(null) as { endpoint?: string };
      if (init.bootstrapData.cliOtel.endpoint !== undefined) {
        cliOtel.endpoint = init.bootstrapData.cliOtel.endpoint;
      }
      remoteBootstrapData = ObjectCreate(null) as { cliOtel?: { endpoint?: string } };
      remoteBootstrapData.cliOtel = cliOtel;
    }
    const config = {
      entry: init.entry,
      root: init.root,
      rules: init.wireRules as object[],
      ...(remoteBootstrapData === undefined ? {} : { bootstrapData: remoteBootstrapData }),
    };
    this.#spawnPromise = cluster.spawnRemote(portId, config).then((childPortId: string) => {
      this.#port._setChildPortId(childPortId);
      return childPortId;
    });
  }

  get port(): ClusterPort {
    return this.#port;
  }

  get exited(): boolean {
    return this.#exited;
  }

  #exit(): Promise<void> {
    this.#exitPromise ??= this.#spawnPromise.then(
      (childPortId) =>
        new Promise<void>((resolve, reject) => {
          this.#cluster.onRealmExit(childPortId, (error?: string) => {
            this.#exited = true;
            if (error) {
              const failure = new Error(error);
              this.#hooks.onExit(failure);
              reject(failure);
            } else {
              this.#hooks.onExit();
              resolve();
            }
          });
        }),
    );
    return this.#exitPromise;
  }

  run(): Promise<void> {
    return this.#exit();
  }

  call<R>(args: unknown[], traceCarrier: Record<string, string> | undefined): Promise<R> {
    return this.#spawnPromise.then(() =>
      callRealmPort<R>({
        port: this.#port,
        payload: callPayload(args, traceCarrier),
        exit: this.#exit(),
        acceptMessageFallback: true,
        closeOnResult: true,
        onResult: () => this.#hooks.onCallResult(),
      }),
    );
  }

  terminate(_options: { force?: boolean }): void {
    postControl(this.#port, EnvelopeKind.Terminate, 0, null);
    this.#port.close();
  }
}
