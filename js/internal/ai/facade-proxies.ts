/**
 * internal:ai/facade-proxies — reusable cross-Realm `Model` and `Tool` Facade
 * marshaling and proxy builders.
 *
 * Separates generic cross-Realm `Model` streaming and `Tool` invocation
 * marshaling from agent-loop orchestration in `fino:ai/realm-agent`.
 *
 * - Parent side: `describeHostModel()` and `describeHostTool()` snapshot
 *   structured-cloneable metadata; `HostModelStreams` buffers live
 *   `Model.stream()` events per scoped token, strips child `signal` and
 *   `providerOptions`, propagates scope cancellation, and supports pull-based
 *   draining; `invokeHostTool()` invokes a parent `Tool` and marshals
 *   `SuspendSignal` across the boundary as `{ suspend }` rather than throwing.
 * - Child side: `createModelProxy()` builds a `Model` over a `ModelProxyBridge`
 *   (Facade methods `modelOpen`, `modelNext`, `modelClose`);
 *   `createToolProxy()` / `createToolProxies()` build Fino `Tool` instances
 *   over a `ToolProxyBridge` (`callTool`), reviving `{ suspend }` back into a
 *   `SuspendSignal`.
 *
 * @internal
 */
import type { GenerateRequest, Model, ModelCapabilities, StreamEvent } from 'fino:ai/model';
import { SuspendSignal, tool, type Tool, type ToolResult, type ToolRunContext } from 'fino:ai/tool';
import { ModelStreamImpl } from 'internal:ai/shared';
import { structuredClone as cloneValue } from 'internal:primordials';

/** Serialized parent-tool metadata transferred to a child Realm. */
export interface HostToolDescriptor {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
  requiresApproval: boolean;
  risk?: string;
  sideEffects: boolean;
}

/** Serialized parent-model metadata transferred to a child Realm. */
export interface HostModelDescriptor {
  id?: string;
  name: string;
  provider?: string;
  capabilities?: ModelCapabilities;
}

/** Result of invoking a parent-side tool over a Facade boundary. */
export type HostToolOutcome =
  | { result: ToolResult }
  | { suspend: { message: string; payload?: unknown } };

/** One pulled batch of events from a parent-hosted model stream. */
export interface ModelStreamBatch {
  events: StreamEvent[];
  done: boolean;
}

/** Facade bridge methods consumed by `createModelProxy()`. */
export interface ModelProxyBridge {
  modelOpen(scope: string, request: Omit<GenerateRequest, 'signal'>): Promise<number>;
  modelNext(scope: string, id: number): Promise<ModelStreamBatch>;
  modelClose(scope: string, id: number): Promise<void>;
}

/** Facade bridge method consumed by `createToolProxy()`. */
export interface ToolProxyBridge {
  callTool(
    scope: string,
    name: string,
    args: unknown,
    context: { toolCallId: string },
  ): Promise<HostToolOutcome>;
}

interface ActiveHostStream {
  scope: string;
  controller: AbortController;
  events: StreamEvent[];
  done: boolean;
  error: Error | undefined;
  wake: (() => void) | undefined;
}

function makeAbortError(reason: unknown): Error {
  if (reason instanceof Error) return reason;
  const error = new Error(reason === undefined ? 'Aborted' : String(reason));
  error.name = 'AbortError';
  return error;
}

/** Snapshot structured-cloneable descriptor metadata for a parent `Tool`. */
export function describeHostTool(hostTool: Tool<any, any>): HostToolDescriptor {
  return {
    name: hostTool.name,
    description: hostTool.description ?? '',
    parameters: cloneValue(hostTool.parameters),
    requiresApproval: hostTool.requiresApproval,
    ...(hostTool.risk !== undefined ? { risk: hostTool.risk } : {}),
    sideEffects: hostTool.sideEffects,
  };
}

/** Snapshot structured-cloneable descriptor metadata for a parent `Model`. */
export function describeHostModel(model: Model): HostModelDescriptor {
  return {
    ...(model.id !== undefined ? { id: model.id } : {}),
    name: model.name,
    ...(model.provider !== undefined ? { provider: model.provider } : {}),
    ...(model.capabilities !== undefined ? { capabilities: cloneValue(model.capabilities) } : {}),
  };
}

/**
 * Invoke a parent-side `Tool` and marshal `SuspendSignal` into a structured
 * `{ suspend }` wire outcome so suspension survives cross-Realm RPC.
 */
export async function invokeHostTool(
  hostTool: Tool<any, any>,
  args: unknown,
  ctx: ToolRunContext,
): Promise<HostToolOutcome> {
  try {
    const result = await hostTool.invoke(args, ctx);
    return { result };
  } catch (error) {
    if (error instanceof SuspendSignal) {
      return {
        suspend: {
          message: error.message,
          ...(error.payload !== undefined ? { payload: error.payload } : {}),
        },
      };
    }
    throw error;
  }
}

/**
 * Parent-side manager for pull-buffered `Model.stream()` sessions exposed over
 * a Realm `Facade`.
 *
 * Each stream is bound to a caller-supplied `scope` token (such as a step
 * token) and an `AbortSignal`. Child-supplied `signal` and `providerOptions`
 * are stripped before invoking the host model so credentials and provider
 * policy stay parent-owned.
 */
export class HostModelStreams {
  readonly #model: Model;
  readonly #streams = new Map<number, ActiveHostStream>();
  #nextStream = 0;

  constructor(model: Model) {
    this.#model = model;
  }

  /** Number of currently open streams. */
  get size(): number {
    return this.#streams.size;
  }

  /** Open a new host model stream bound to `scope` and `signal`, returning its id. */
  open(scope: string, request: unknown, signal: AbortSignal): number {
    const {
      signal: _signal,
      providerOptions: _providerOptions,
      ...rest
    } = (request ?? {}) as GenerateRequest;
    const controller = new AbortController();
    const onAbort = () => controller.abort(signal.reason);
    if (signal.aborted) onAbort();
    else signal.addEventListener('abort', onAbort, { once: true });
    const stream: ActiveHostStream = {
      scope,
      controller,
      events: [],
      done: false,
      error: undefined,
      wake: undefined,
    };
    const id = this.#nextStream++;
    this.#streams.set(id, stream);
    const settle = (error?: Error) => {
      stream.done = true;
      stream.error ??= error;
      signal.removeEventListener('abort', onAbort);
      stream.wake?.();
    };
    void (async () => {
      try {
        for await (const event of this.#model.stream({ ...rest, signal: controller.signal })) {
          stream.events.push(event);
          stream.wake?.();
        }
        settle();
      } catch (error) {
        settle(error instanceof Error ? error : new Error(String(error)));
      }
    })();
    return id;
  }

  /** Pull the next buffered batch of events for stream `id` under `scope`. */
  async next(scope: string, id: number): Promise<ModelStreamBatch> {
    const stream = this.#streams.get(id);
    if (!stream || stream.scope !== scope) throw new Error('Unknown model stream');
    if (stream.wake !== undefined) {
      throw new Error('Model proxy already has a pending modelNext()');
    }
    while (stream.events.length === 0 && !stream.done) {
      await new Promise<void>((resolve) => (stream.wake = resolve));
      stream.wake = undefined;
    }
    const events = stream.events.splice(0);
    // Completion (or failure) is reported by the pull after the last events.
    if (events.length > 0) return { events, done: false };
    this.#streams.delete(id);
    if (stream.error) throw stream.error;
    return { events, done: true };
  }

  /** Close stream `id` if it belongs to `scope`. */
  close(scope: string, id: number): void {
    const stream = this.#streams.get(id);
    if (!stream || stream.scope !== scope) return;
    this.#closeStream(id, stream);
  }

  /** Close every open stream belonging to `scope`. */
  closeScope(scope: string): void {
    for (const [id, stream] of this.#streams) {
      if (stream.scope === scope) this.#closeStream(id, stream);
    }
  }

  /** Close every open stream regardless of scope. */
  closeAll(): void {
    for (const [id, stream] of this.#streams) {
      this.#closeStream(id, stream);
    }
  }

  #closeStream(id: number, stream: ActiveHostStream): void {
    this.#streams.delete(id);
    stream.controller.abort(new Error('Model stream closed'));
    stream.done = true;
    stream.error ??= makeAbortError('Model stream closed');
    stream.wake?.();
  }
}

/**
 * Child-side `Model` proxy that forwards every `stream()` and `generate()`
 * request through a parent-backed `ModelProxyBridge`.
 */
export function createModelProxy(
  bridge: ModelProxyBridge,
  descriptor: HostModelDescriptor,
  getScope: () => string = () => '',
): Model {
  async function* events(req: GenerateRequest): AsyncGenerator<StreamEvent> {
    const { signal, ...request } = req;
    signal?.throwIfAborted();
    const scope = getScope();
    const id = await bridge.modelOpen(scope, request);
    const close = () => void bridge.modelClose(scope, id).catch(() => {});
    signal?.addEventListener('abort', close, { once: true });
    try {
      while (true) {
        const batch = await bridge.modelNext(scope, id);
        signal?.throwIfAborted();
        yield* batch.events;
        if (batch.done) return;
      }
    } finally {
      signal?.removeEventListener('abort', close);
      close();
    }
  }
  return {
    ...descriptor,
    stream: (req) => new ModelStreamImpl(events(req)),
    generate(req) {
      return this.stream(req).result();
    },
  };
}

/**
 * Child-side `Tool` proxy that preserves metadata and forwards execution
 * through a parent-backed `ToolProxyBridge`, reviving `{ suspend }` into a
 * `SuspendSignal`.
 */
export function createToolProxy(
  bridge: ToolProxyBridge,
  descriptor: HostToolDescriptor,
  getScope: () => string = () => '',
): Tool {
  return tool<unknown>({
    name: descriptor.name,
    description: descriptor.description,
    parameters: descriptor.parameters,
    requiresApproval: descriptor.requiresApproval,
    ...(descriptor.risk !== undefined ? { risk: descriptor.risk } : {}),
    sideEffects: descriptor.sideEffects,
    execute: async (args, ctx) => {
      const outcome = await bridge.callTool(getScope(), descriptor.name, args, {
        toolCallId: ctx.toolCallId,
      });
      if ('suspend' in outcome) {
        throw new SuspendSignal(outcome.suspend.message, outcome.suspend.payload);
      }
      return outcome.result;
    },
  });
}

/** Build child-side `Tool` proxies for a list of host tool descriptors. */
export function createToolProxies(
  bridge: ToolProxyBridge,
  descriptors: readonly HostToolDescriptor[],
  getScope: () => string = () => '',
): Tool[] {
  return descriptors.map((descriptor) => createToolProxy(bridge, descriptor, getScope));
}
