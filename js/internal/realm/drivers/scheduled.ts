/**
 * internal:realm/drivers/scheduled — `RealmDriver` for movable reactor-pooled
 * child Realms.
 *
 * @internal
 */
import { EnvelopeKind } from 'internal:realm/envelope';
import {
  createScheduledPort,
  postControlEvenIfClosed,
  type RealmPort,
} from 'internal:realm/transport-port';
import { readable, removeRead } from 'internal:runtime/loop';
import {
  createScheduledRealm,
  forceScheduledRealm,
  registerReactorWake,
  takeScheduledRealmStatus,
  usesProcessReadiness,
} from 'internal:scheduler-native';
import { registerShutdownHook } from 'internal:shutdown';
import { Facade } from '../facade.ts';
import type { ImportRule } from '../import-map.ts';
import {
  callPayload,
  callRealmPort,
  ChildChannelRouter,
  type RealmBootstrapData,
  type RealmDriver,
  type RealmDriverHooks,
} from './contract.ts';

/** Construction input for `ScheduledRealmDriver`. @internal */
export interface ScheduledDriverInit {
  entry: string;
  root: string;
  watch: boolean;
  repl: boolean;
  grant: string;
  serializedData: string | undefined;
  bootstrapData: RealmBootstrapData | undefined;
  rules: ImportRule[];
  stdioPolicy: 0 | 1 | 2;
  hooks: RealmDriverHooks;
}

/**
 * `RealmDriver` managing a reactor-pooled child isolate (including watch
 * reloads and shutdown-stack coordination).
 *
 * @internal
 */
export class ScheduledRealmDriver implements RealmDriver {
  readonly kind = 'scheduled' as const;
  #handle = -1;
  #port!: RealmPort;
  #exited = false;
  #watchTerminated = false;
  readonly #completion: Promise<void>;
  readonly #channels: ChildChannelRouter;
  readonly #init: ScheduledDriverInit;
  #shutdownRegistration: { dispose(): void } | null = null;

  constructor(init: ScheduledDriverInit) {
    if (!usesProcessReadiness()) {
      throw new Error(
        'fino:realm — realms can only be created from a realm scheduled on the process reactor',
      );
    }
    this.#init = init;
    this.#channels = new ChildChannelRouter(init.stdioPolicy, init.bootstrapData?.coverage);
    this.#completion = this.#start(false);
    this.#shutdownRegistration = registerShutdownHook(
      () => {
        if (init.hooks.shouldForceShutdown(init.watch)) {
          init.hooks.forceTerminate();
        }
        return this.#completion.catch(() => {});
      },
      { onTimeout: () => init.hooks.forceTerminate() },
    );
    this.#completion.then(
      () => {
        this.#exited = true;
        this.#disposeShutdown();
        init.hooks.onExit();
      },
      (error: unknown) => {
        this.#exited = true;
        this.#disposeShutdown();
        init.hooks.onExit(error);
      },
    );
  }

  get port(): RealmPort {
    return this.#port;
  }

  get exited(): boolean {
    return this.#exited;
  }

  #disposeShutdown(): void {
    this.#shutdownRegistration?.dispose();
    this.#shutdownRegistration = null;
  }

  #start(reloading: boolean): Promise<void> {
    const { entry, root, watch, repl, grant, serializedData, bootstrapData, rules } = this.#init;
    const scheduled = createScheduledRealm(
      root,
      entry,
      grant,
      watch,
      serializedData,
      bootstrapData,
      repl,
    );
    this.#handle = scheduled.handle;
    const port = createScheduledPort(scheduled.portWakeFd, scheduled.handle);
    this.#port = port;
    this.#channels.attach(port);
    // Scheduled Realms run immediately from construction, so forwarded output
    // and coverage must be read even if application code never starts the port.
    port._acceptControlBeforeStart();
    registerReactorWake(scheduled.owner, scheduled.wakeFd);
    if (reloading) {
      for (const rule of rules) {
        if (rule.directive instanceof Facade) rule.directive._bind(port);
      }
    }
    return (async () => {
      let status: ReturnType<typeof takeScheduledRealmStatus>;
      do {
        await readable(scheduled.completionFd);
        status = takeScheduledRealmStatus(scheduled.handle);
      } while (status.kind === 'pending');
      port._drain();
      removeRead(scheduled.completionFd);
      // Release, not just close: terminate() and Facade replies deliver control
      // frames past close, and must stop before the native handle is freed.
      port._release();
      await this.#channels.barrier();
      if (status.kind === 'error') {
        const message = status.error ?? 'scheduled realm failed';
        const error = new Error(message.replace(/^Error:\s*/, '').split('\n', 1)[0]);
        error.stack = message;
        throw error;
      }
      if (status.kind === 'reload' && !this.#watchTerminated && watch) {
        return this.#start(true);
      }
    })();
  }

  run(): Promise<void> {
    return this.#completion;
  }

  call<R>(args: unknown[], traceCarrier: Record<string, string> | undefined): Promise<R> {
    return callRealmPort<R>({
      port: this.#port,
      payload: callPayload(args, traceCarrier),
      exit: this.#completion,
      onResult: () => this.#init.hooks.onCallResult(),
    });
  }

  terminate(options: { force?: boolean }): void {
    this.#watchTerminated = true;
    if (!this.#exited) {
      postControlEvenIfClosed(this.#port, EnvelopeKind.Terminate, 0, null);
    }
    // A realm spinning in synchronous JavaScript never returns to its loop to
    // observe the cooperative request above; forcing interrupts V8 execution.
    if (options.force === true) forceScheduledRealm(this.#handle);
  }
}
