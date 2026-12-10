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
import { RegExpPrototypeExec } from 'internal:primordials';
import { os } from 'internal:process';
import { EnvelopeKind } from 'internal:realm/envelope';
import {
  createSandboxPort,
  postControlEvenIfClosed,
  type RealmPort,
} from 'internal:realm/transport-port';
import type {
  ProcessSandboxNetworkRule,
  ProcessSandboxOptions,
  ProcessSandboxResources,
} from '../../../process.ts';
import {
  awaitThreadChild,
  callPayload,
  callRealmPort,
  ChildChannelRouter,
  type RealmBootstrapData,
  type RealmDriver,
  type RealmDriverHooks,
} from './contract.ts';

/**
 * Strict Linux policy installed on a dedicated sandbox Realm thread.
 *
 * Uses cgroup v2 threaded controllers for CPU/cpuset/pids, Landlock for
 * filesystem rules, and seccomp for coarse syscall/network/process policy.
 */
export type RealmSandboxOptions = Omit<
  ProcessSandboxOptions,
  'mode' | 'resources' | 'network' | 'process'
> & {
  /** Sandbox Realm policy is always strict and fails closed. */
  mode: 'strict';
  /** Thread-compatible cgroup v2 resource controls. */
  resources?: Omit<ProcessSandboxResources, 'memoryBytes'> & {
    /** Memory is a cgroup domain controller and cannot govern one thread. */
    memoryBytes?: never;
    /** Linux CPU list assigned through cgroup v2 cpuset, for example `0-3,6`. */
    cpus?: string;
  };
  /** Coarse seccomp network policy without destination, port, or protocol filters. */
  network?: {
    outbound?: Array<Pick<ProcessSandboxNetworkRule, 'action'>>;
    inbound?: Array<Pick<ProcessSandboxNetworkRule, 'action'>>;
  };
  /** Process creation is always disabled for an in-process sandbox Realm. */
  process?: {
    allowFork?: false;
    allowExec?: false;
    allowedBinaries?: [];
  };
};

/** Validate sandbox Realm options before authorizing or creating the thread. @internal */
export function validateSandboxRealmOptions(opts: {
  sandbox?: RealmSandboxOptions;
  watch?: boolean;
  repl?: boolean;
  otlpEndpoint?: string | false;
}): void {
  const sandbox = opts.sandbox;
  if (sandbox === undefined) return;
  if (sandbox.mode !== 'strict') {
    throw new Error('fino:realm — sandbox Realms require sandbox.mode: strict');
  }
  if (opts.watch) {
    throw new Error('fino:realm — watch is not supported with sandbox Realms');
  }
  if (opts.repl) {
    throw new Error('fino:realm — repl is not supported with sandbox Realms');
  }
  if (typeof opts.otlpEndpoint === 'string') {
    throw new Error(
      'fino:realm — otlpEndpoint is not supported with sandbox Realms because telemetry background work is process-global',
    );
  }
  if (sandbox.resources?.memoryBytes !== undefined) {
    throw new Error(
      'fino:realm — sandbox.resources.memoryBytes is process-wide and cannot be isolated to a Realm thread',
    );
  }
  if (
    sandbox.resources?.cpus !== undefined &&
    (typeof sandbox.resources.cpus !== 'string' ||
      RegExpPrototypeExec(/^\d+(?:-\d+)?(?:,\d+(?:-\d+)?)*$/, sandbox.resources.cpus) === null)
  ) {
    throw new Error(
      'fino:realm — sandbox.resources.cpus must use the Linux CPU list format, for example 0-3,6',
    );
  }
  const processPolicy = sandbox.process as
    | { allowExec?: boolean; allowFork?: boolean; allowedBinaries?: unknown[] }
    | undefined;
  if (processPolicy?.allowExec === true) {
    throw new Error(
      'fino:realm — sandbox.process.allowExec must be false because exec replaces the host process',
    );
  }
  if ((processPolicy?.allowedBinaries?.length ?? 0) > 0) {
    throw new Error(
      'fino:realm — sandbox.process.allowedBinaries is unavailable because sandbox Realm exec is always denied',
    );
  }
  if (processPolicy?.allowFork === true) {
    throw new Error(
      'fino:realm — sandbox.process.allowFork must be false because fork copies the host process',
    );
  }
  for (const [direction, rules] of [
    ['outbound', sandbox.network?.outbound],
    ['inbound', sandbox.network?.inbound],
  ] as const) {
    for (let index = 0; index < (rules?.length ?? 0); index++) {
      const rule = rules![index] as ProcessSandboxNetworkRule;
      if (
        (rule.destination !== undefined && rule.destination !== '*') ||
        rule.port !== undefined ||
        rule.protocol !== undefined
      ) {
        throw new Error(
          `fino:realm — sandbox.network.${direction}[${index}] requires filtered networking; sandbox Realms currently enforce only coarse allow/deny`,
        );
      }
    }
  }
  if (os !== 'linux') {
    throw new Error('fino:realm — sandbox Realms require Linux');
  }
}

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
