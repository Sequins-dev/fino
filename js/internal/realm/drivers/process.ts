/**
 * internal:realm/drivers/process — `ProcessPort` and `ProcessRealmDriver` for
 * separate-OS-process child Realms.
 *
 * @internal
 */
import {
  createProcessContext,
  getProcessSocketFd,
  killProcessContext,
  processPortRecv,
  processPortSend,
} from 'internal:realm-native';
import { EnvelopeKind } from 'internal:realm/envelope';
import {
  postControlEvenIfClosed,
  RealmPort,
  type RealmFrame,
  type RealmLink,
} from 'internal:realm/transport-port';
import { registerShutdownHook } from 'internal:shutdown';
import {
  awaitThreadChild,
  callPayload,
  callRealmPort,
  ChildChannelRouter,
  type RealmBootstrapData,
  type RealmDriver,
  type RealmDriverHooks,
} from './contract.ts';

function recvProcessMessages(handle: number): RealmFrame[] {
  return (processPortRecv as (h: number) => unknown)(handle) as RealmFrame[];
}

function processRealmLink(handle: number, wakeFd: number): RealmLink {
  return {
    transport: 'process',
    wakeFd,
    supportsPortTransfer: false,
    send: (header, data, stores) =>
      (processPortSend as (h: number, hdr: Uint8Array, b: Uint8Array, s: Uint8Array[]) => void)(
        handle,
        header,
        data,
        stores,
      ),
    drain: () => recvProcessMessages(handle),
  };
}

/**
 * MessagePort-compatible endpoint for a realm running in a separate process.
 *
 * Process ports are created by `new Realm({ process: true })`; application code
 * reaches one through `realm.port` rather than constructing it directly.
 *
 * ```ts no_run
 * import { Realm } from 'fino:realm';
 *
 * const realm = new Realm({ entry: './worker.ts', process: true });
 * realm.port.postMessage({ job: 'start' });
 * ```
 */
export class ProcessPort extends RealmPort {
  constructor(wakeReadFd: number, handle: number) {
    super(processRealmLink(handle, wakeReadFd));
  }
}

/** Construction input for `ProcessRealmDriver`. @internal */
export interface ProcessDriverInit {
  entry: string;
  root: string;
  watch: boolean;
  grant: string;
  serializedData: string | undefined;
  bootstrapData: RealmBootstrapData | undefined;
  stdioPolicy: 0 | 1 | 2;
  hooks: RealmDriverHooks;
}

/**
 * `RealmDriver` managing a separate-process child Realm (including watch
 * reloads and on-first-use shutdown registration).
 *
 * @internal
 */
export class ProcessRealmDriver implements RealmDriver {
  readonly kind = 'process' as const;
  #handle: number;
  readonly #port: ProcessPort;
  #activeChildPort: ProcessPort | null = null;
  readonly #channels: ChildChannelRouter;
  readonly #init: ProcessDriverInit;
  #completion: Promise<void> | null = null;
  #exited = false;
  #exitObserved = false;
  #watchTerminated = false;
  #shutdownRegistration: { dispose(): void } | null = null;

  constructor(init: ProcessDriverInit) {
    this.#init = init;
    this.#handle = createProcessContext(
      init.root,
      init.entry,
      init.grant,
      init.watch,
      init.serializedData,
      init.bootstrapData,
    ) as number;
    const wakeReadFd = getProcessSocketFd(this.#handle) as number;
    this.#port = new ProcessPort(wakeReadFd, this.#handle);
    this.#channels = new ChildChannelRouter(init.stdioPolicy, init.bootstrapData?.coverage);
    this.#channels.attach(this.#port);
  }

  get port(): ProcessPort {
    return this.#port;
  }

  get exited(): boolean {
    return this.#exited;
  }

  #activePort(): ProcessPort {
    return this.#activeChildPort ?? this.#port;
  }

  #disposeShutdown(): void {
    this.#shutdownRegistration?.dispose();
    this.#shutdownRegistration = null;
  }

  #spawnReloadChild(): number {
    const { root, entry, grant, serializedData, bootstrapData } = this.#init;
    const handle = createProcessContext(
      root,
      entry,
      grant,
      true,
      serializedData,
      bootstrapData,
    ) as number;
    this.#activeChildPort = new ProcessPort(getProcessSocketFd(handle) as number, handle);
    this.#channels.attach(this.#activeChildPort);
    this.#activeChildPort._acceptControlBeforeStart();
    return handle;
  }

  #exit(): Promise<void> {
    this.#activePort()._acceptControlBeforeStart();
    if (this.#completion === null) {
      // Registered on first use rather than at construction so an un-run
      // process Realm remains collectable.
      this.#shutdownRegistration = registerShutdownHook(
        () => {
          if (this.#init.hooks.shouldForceShutdown(this.#init.watch)) {
            this.#init.hooks.forceTerminate();
          }
          return this.#exit().catch(() => {});
        },
        { onTimeout: () => this.#init.hooks.forceTerminate() },
      );
    }
    this.#completion ??= new Promise<void>((resolve, reject) => {
      void awaitThreadChild(
        {
          handle: this.#handle,
          kind: 'process',
          drainMessages: () => this.#activePort()._drain(),
          onReload: this.#init.watch
            ? (): number | null => {
                if (this.#watchTerminated) return null;
                const next = this.#spawnReloadChild();
                this.#handle = next;
                return next;
              }
            : undefined,
        },
        resolve,
        reject,
      );
    })
      .then(() => this.#channels.barrier())
      .finally(() => this.#activePort().close());

    if (!this.#exitObserved) {
      this.#exitObserved = true;
      this.#completion.then(
        () => {
          this.#exited = true;
          this.#disposeShutdown();
          this.#init.hooks.onExit();
        },
        (error: unknown) => {
          this.#exited = true;
          this.#disposeShutdown();
          this.#init.hooks.onExit(error);
        },
      );
    }
    return this.#completion;
  }

  run(): Promise<void> {
    return this.#exit();
  }

  call<R>(args: unknown[], traceCarrier: Record<string, string> | undefined): Promise<R> {
    return callRealmPort<R>({
      port: this.#activePort(),
      payload: callPayload(args, traceCarrier),
      exit: this.#exit(),
      onResult: () => this.#init.hooks.onCallResult(),
    });
  }

  terminate(options: { force?: boolean }): void {
    this.#watchTerminated = true;
    const activePort = this.#activePort();
    if (options.force === true) {
      killProcessContext(this.#handle);
    } else if (!this.#exited) {
      postControlEvenIfClosed(activePort, EnvelopeKind.Terminate, 0, null);
    }
    activePort.close();
  }
}
