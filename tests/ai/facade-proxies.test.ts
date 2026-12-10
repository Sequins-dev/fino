import { describe, it } from 'fino:test/test';
import type { GenerateRequest, Model, StreamEvent } from 'fino:ai/model';
import { SuspendSignal, tool } from 'fino:ai/tool';
import { ModelStreamImpl } from 'internal:ai/shared';
import {
  HostModelStreams,
  createModelProxy,
  createToolProxies,
  createToolProxy,
  describeHostModel,
  describeHostTool,
  invokeHostTool,
} from 'internal:ai/facade-proxies';
import { v } from 'fino:validate';

function fakeModel(handler: (req: GenerateRequest) => AsyncGenerator<StreamEvent>): Model {
  return {
    id: 'fake-1',
    name: 'fake-model',
    provider: 'test',
    capabilities: { streaming: true, toolCalling: true },
    stream: (req) => new ModelStreamImpl(handler(req)),
    generate(req) {
      return this.stream(req).result();
    },
  };
}

describe('internal:ai/facade-proxies — Model and Tool cross-Realm proxies', () => {
  it('snapshots descriptors cleanly without sharing mutable references', (t) => {
    const sampleTool = tool({
      name: 'lookup',
      description: 'Look up a record.',
      parameters: v.object({ id: v.string() }),
      requiresApproval: true,
      risk: 'medium',
      sideEffects: true,
      execute: ({ id }: { id: string }) => id,
    });
    const td = describeHostTool(sampleTool);
    t.equal(td.name, 'lookup');
    t.equal(td.description, 'Look up a record.');
    t.equal(td.requiresApproval, true);
    t.equal(td.risk, 'medium');
    t.equal(td.sideEffects, true);
    (td.parameters as Record<string, unknown>).mutated = true;
    t.equal((sampleTool.parameters as Record<string, unknown>).mutated, undefined);

    const model = fakeModel(async function* () {
      yield { type: 'stop', reason: 'end_turn' };
    });
    const md = describeHostModel(model);
    t.equal(md.id, 'fake-1');
    t.equal(md.name, 'fake-model');
    t.equal(md.provider, 'test');
    t.equal(md.capabilities?.streaming, true);
  });

  it('streams and generates across HostModelStreams and createModelProxy, stripping providerOptions', async (t) => {
    let seenRequest: GenerateRequest | undefined;
    const model = fakeModel(async function* (req) {
      seenRequest = req;
      yield { type: 'text_delta', index: 0, text: 'hello ' };
      yield { type: 'text_delta', index: 0, text: 'world' };
      yield { type: 'usage', usage: { inputTokens: 3, outputTokens: 2 } };
      yield { type: 'stop', reason: 'end_turn' };
    });

    const hostStreams = new HostModelStreams(model);
    const scopeController = new AbortController();
    const proxy = createModelProxy(
      {
        modelOpen: async (scope, req) => hostStreams.open(scope, req, scopeController.signal),
        modelNext: (scope, id) => hostStreams.next(scope, id),
        modelClose: async (scope, id) => hostStreams.close(scope, id),
      },
      describeHostModel(model),
      () => 'step-1',
    );

    const result = await proxy.generate({
      messages: [{ role: 'user', content: 'hi' }],
      providerOptions: { secretKey: 'must-be-stripped' },
    });
    t.equal(result.text, 'hello world');
    t.deepEqual(result.usage, { inputTokens: 3, outputTokens: 2 });
    t.equal(seenRequest?.providerOptions, undefined, 'child providerOptions are stripped');
    t.equal(hostStreams.size, 0, 'completed stream is removed from host table');
  });

  it('enforces scope boundaries, propagates errors, and aborts on closeScope/child cancel', async (t) => {
    let abortedInHost = false;
    const model = fakeModel(async function* (req) {
      req.signal?.addEventListener('abort', () => {
        abortedInHost = true;
      });
      yield { type: 'text_delta', index: 0, text: 'first' };
      await new Promise((_resolve, reject) => {
        req.signal?.addEventListener('abort', () =>
          reject(req.signal?.reason ?? new Error('aborted')),
        );
      });
    });

    const hostStreams = new HostModelStreams(model);
    const scope = new AbortController();
    const id = hostStreams.open('scope-a', { messages: [] }, scope.signal);
    await t.rejects(() => hostStreams.next('scope-b', id), /Unknown model stream/);
    const first = await hostStreams.next('scope-a', id);
    t.equal(first.events.length, 1);
    t.equal(first.done, false);

    hostStreams.closeScope('scope-a');
    t.ok(abortedInHost, 'closeScope aborts the underlying host model stream');
    t.equal(hostStreams.size, 0);

    // Host stream error propagation
    const failing = fakeModel(async function* () {
      yield { type: 'text_delta', index: 0, text: 'partial' };
      throw new Error('upstream boom');
    });
    const failStreams = new HostModelStreams(failing);
    const failProxy = createModelProxy(
      {
        modelOpen: async (s, req) => failStreams.open(s, req, new AbortController().signal),
        modelNext: (s, streamId) => failStreams.next(s, streamId),
        modelClose: async (s, streamId) => failStreams.close(s, streamId),
      },
      describeHostModel(failing),
      () => 's1',
    );
    await t.rejects(
      () => failProxy.generate({ messages: [{ role: 'user', content: 'go' }] }),
      /upstream boom/,
    );
  });

  it('marshals tool invocations, errors, and SuspendSignal across invokeHostTool and createToolProxies', async (t) => {
    const echoTool = tool({
      name: 'echo',
      description: 'Echo input.',
      parameters: v.object({ text: v.string() }),
      execute: ({ text }: { text: string }) => `echo:${text}`,
    });
    const approveTool = tool({
      name: 'deploy',
      description: 'Deploy app.',
      parameters: v.object({ target: v.string() }),
      requiresApproval: true,
      risk: 'high',
      sideEffects: true,
      execute: ({ target }: { target: string }, ctx) => {
        return ctx.suspend({ reason: 'approval needed', payload: { target } });
      },
    });
    const hostMap = new Map<string, ReturnType<typeof tool<any, any>>>([
      [echoTool.name, echoTool],
      [approveTool.name, approveTool],
    ]);

    const descriptors = [describeHostTool(echoTool), describeHostTool(approveTool)];
    const proxies = createToolProxies(
      {
        callTool: async (_scope, name, args, context) => {
          const target = hostMap.get(name)!;
          return invokeHostTool(target, args, {
            signal: new AbortController().signal,
            toolCallId: context.toolCallId,
            step: 0,
            runId: 'r1',
            messages: [],
            suspend(opts = {}): never {
              throw new SuspendSignal(opts.reason, opts.payload);
            },
          });
        },
      },
      descriptors,
      () => 'scope-1',
    );

    const [echoProxy, deployProxy] = proxies;
    t.equal(deployProxy!.requiresApproval, true);
    t.equal(deployProxy!.risk, 'high');
    t.equal(deployProxy!.sideEffects, true);

    const invokeCtx = {
      signal: new AbortController().signal,
      toolCallId: 'call-1',
      step: 0,
      runId: 'r1',
      messages: [],
      suspend(): never {
        throw new Error('not used');
      },
    };
    t.deepEqual(await echoProxy!.invoke({ text: 'ok' }, invokeCtx), { content: 'echo:ok' });

    try {
      await deployProxy!.invoke({ target: 'prod' }, invokeCtx);
      t.ok(false, 'expected SuspendSignal');
    } catch (error) {
      t.ok(error instanceof SuspendSignal, 'revived error is a SuspendSignal');
      t.equal((error as SuspendSignal).message, 'approval needed');
      t.deepEqual((error as SuspendSignal).payload, { target: 'prod' });
    }

    // Also cover single createToolProxy directly
    const single = createToolProxy(
      {
        callTool: async () => ({ result: { content: 'bad', isError: true } }),
      },
      describeHostTool(echoTool),
    );
    t.deepEqual(await single.invoke({ text: 'x' }, invokeCtx), { content: 'bad', isError: true });
  });

  it('round-trips Model and Tool across a structured-clone RPC boundary', async (t) => {
    const parentModel = fakeModel(async function* () {
      yield { type: 'text_delta', index: 0, text: 'from-parent' };
      yield { type: 'stop', reason: 'end_turn' };
    });
    const parentTool = tool({
      name: 'add',
      description: 'Add two numbers.',
      parameters: v.object({ a: v.number(), b: v.number() }),
      execute: ({ a, b }: { a: number; b: number }) => String(a + b),
    });

    const hostStreams = new HostModelStreams(parentModel);
    const stepController = new AbortController();
    // Simulate cross-Realm Facade RPC by structured-cloning every argument and return value.
    const rpc = <A extends unknown[], R>(fn: (...args: A) => R | Promise<R>) => {
      return async (...args: A): Promise<R> => structuredClone(await fn(...structuredClone(args)));
    };
    const bridge = {
      modelOpen: rpc((scope: string, req: unknown) =>
        hostStreams.open(scope, req, stepController.signal),
      ),
      modelNext: rpc((scope: string, id: number) => hostStreams.next(scope, id)),
      modelClose: rpc((scope: string, id: number) => hostStreams.close(scope, id)),
      callTool: rpc((_scope: string, _name: string, args: unknown, ctx: { toolCallId: string }) =>
        invokeHostTool(parentTool, args, {
          signal: stepController.signal,
          toolCallId: ctx.toolCallId,
          step: 0,
          runId: 'realm-test',
          messages: [],
          suspend(opts = {}): never {
            throw new SuspendSignal(opts.reason, opts.payload);
          },
        }),
      ),
    };

    try {
      const model = createModelProxy(
        bridge,
        structuredClone(describeHostModel(parentModel)),
        () => 'tok',
      );
      const add = createToolProxy(
        bridge,
        structuredClone(describeHostTool(parentTool)),
        () => 'tok',
      );
      const gen = await model.generate({ messages: [{ role: 'user', content: 'hi' }] });
      const sum = await add.run({ a: 19, b: 23 });
      t.deepEqual({ text: gen.text, sum }, { text: 'from-parent', sum: { content: '42' } });
    } finally {
      hostStreams.closeAll();
    }
  });
});
