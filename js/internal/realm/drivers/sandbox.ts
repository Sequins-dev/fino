/**
 * internal:realm/drivers/sandbox — `RealmDriver` and option validation for
 * dedicated-thread Linux sandbox Realms.
 *
 * @internal
 */
import {
  createSandboxContext,
  forceSandboxContext,
  getSandboxPortWakeReadFd,
} from 'internal:realm-native';
import { EnvelopeKind } from 'internal:realm/envelope';
import {
  createSandboxPort,
  postControlEvenIfClosed,
  type RealmPort,
} from 'internal:realm/transport-port';
import {
  validateSandboxRealmOptions,
  type RealmSandboxOptions,
} from 'internal:security/sandbox/validate';
import {
  awaitThreadChild,
  callPayload,
  callRealmPort,
  ChildChannelRouter,
  type RealmBootstrapData,
  type RealmDriver,
  type RealmDriverHooks,
} from './contract.ts';

export { validateSandboxRealmOptions, type RealmSandboxOptions };

/** Construction input for `SandboxRealmDriver`. @internal */
export interface SandboxDriverInit {
  entry: string;
  root: string;
  grant: string;
  serializedData: string | undefined;
  bootstrapData: RealmBootstrapData | undefined;
  stdioPolicy: 0 | 1 | 2;
  hooks: RealmDriverHooks;
}

/**
 * `RealmDriver` managing a dedicated-thread Linux sandbox Realm.
 *
 * @internal
 */
export class SandboxRealmDriver implements RealmDriver {
  readonly kind = 'sandbox' as const;
  readonly #handle: number;
  readonly #port: RealmPort;
  readonly #channels: ChildChannelRouter;
  readonly #hooks: RealmDriverHooks;
  #completion: Promise<void> | null = null;
  #exited = false;
  #exitObserved = false;

  constructor(init: SandboxDriverInit) {
    this.#hooks = init.hooks;
    this.#handle = createSandboxContext(
      init.root,
      init.entry,
      init.grant,
      init.serializedData,
      init.bootstrapData,
    ) as number;
    const wakeReadFd = getSandboxPortWakeReadFd(this.#handle) as number;
    this.#port = createSandboxPort(wakeReadFd, this.#handle);
    this.#channels = new ChildChannelRouter(init.stdioPolicy, init.bootstrapData?.coverage);
    this.#channels.attach(this.#port);
  }

  get port(): RealmPort {
    return this.#port;
  }

  get exited(): boolean {
    return this.#exited;
  }

  #exit(): Promise<void> {
    this.#port._acceptControlBeforeStart();
    this.#completion ??= new Promise<void>((resolve, reject) => {
      void awaitThreadChild(
        {
          handle: this.#handle,
          kind: 'sandbox',
          drainMessages: () => this.#port._drain(),
        },
        resolve,
        reject,
      );
    })
      .then(() => this.#channels.barrier())
      .finally(() => this.#port.close());

    if (!this.#exitObserved) {
      this.#exitObserved = true;
      this.#completion.then(
        () => {
          this.#exited = true;
          this.#hooks.onExit();
        },
        (error: unknown) => {
          this.#exited = true;
          this.#hooks.onExit(error);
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
      port: this.#port,
      payload: callPayload(args, traceCarrier),
      exit: this.#exit(),
      onResult: () => this.#hooks.onCallResult(),
    });
  }

  terminate(options: { force?: boolean }): void {
    if (options.force === true) {
      forceSandboxContext(this.#handle);
    } else if (!this.#exited) {
      postControlEvenIfClosed(this.#port, EnvelopeKind.Terminate, 0, null);
    }
    this.#port.close();
  }
}
