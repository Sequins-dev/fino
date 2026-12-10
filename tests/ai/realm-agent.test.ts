import { describe, it } from 'fino:test/test';
import { REALM_AGENT_IMPORTS, RealmAgent } from 'fino:ai/realm-agent';
import { loadConversationHistory, session, Session } from 'fino:ai/session';
import { SubagentPool } from 'fino:ai/subagents';
import type { ToolRunContext } from 'fino:ai/tool';
import { defineTool } from 'internal:ai/define-tool';
import type { AgentEvent } from 'fino:ai/runtime';
import type { GenerateRequest, Model, StreamEvent } from 'fino:ai/model';
import { ModelStreamImpl } from 'internal:ai/shared';
import { Facade, ImportMap, Realm } from 'fino:realm';
import { MessageHistory } from 'fino:ai/context';
import { setStdioSink, virtualStdioRules } from 'internal:runtime/virtual-stdio';
import { mintEntryToken } from 'internal:realm-native';
import { normaliseRules } from 'internal:realm/entry-authority';
import { memoryStore, type AtomicStore } from 'fino:store';
import { v } from 'fino:validate';
import { Process, execPath } from 'fino:process';
import { runAgent } from 'fino:ai/agent-workflow';
import { workflow } from 'fino:workflow';

const entry = new URL('./fixtures/realm-agent-child.ts', import.meta.url).pathname;
const maliciousEntry = new URL('./fixtures/realm-agent-malicious.ts', import.meta.url).pathname;
const modelEntry = new URL('./fixtures/realm-agent-model-child.ts', import.meta.url).pathname;
const defaultEntry = new URL('./fixtures/realm-agent-default-child.ts', import.meta.url).pathname;
const ioEntry = new URL('./fixtures/realm-agent-io-child.ts', import.meta.url).pathname;
const escapeEntry = new URL('./fixtures/realm-agent-escape-child.ts', import.meta.url).pathname;
const consoleRunner = new URL('./fixtures/realm-agent-console-run.ts', import.meta.url).pathname;
/** Grants the io fixture every module the parent has, which must not help it. */
const ioImports = ImportMap.inherit([]);
/** The defaults plus the internal test helpers the scripted fixture imports. */
const fixtureImports = ImportMap.deny([
  ...REALM_AGENT_IMPORTS,
  { pattern: 'internal:ai/define-tool', directive: 'inherit' },
  { pattern: 'internal:ai/shared', directive: 'inherit' },
]);

/** A parent-side model whose turns `script` picks from each request. */
function scriptedParentModel(
  script: (req: GenerateRequest) => StreamEvent[] | Promise<StreamEvent[]>,
): Model {
  return {
    id: 'parent-model',
    name: 'parent-model',
    provider: 'test',
    stream(req) {
      async function* events() {
        yield* await script(req);
      }
      return new ModelStreamImpl(events());
    },
    generate(req) {
      return this.stream(req).result();
    },
  };
}

/** Settle `promise`, or fail after `ms` so a regression cannot hang the suite. */
function within<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    promise,
    new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`${label} did not settle within ${ms}ms`)), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

const call = (name: string, args: unknown, id = `${name}-call`): StreamEvent[] => [
  { type: 'tool_call_start', index: 0, id, name },
  { type: 'tool_call_delta', index: 0, json: JSON.stringify(args) },
  { type: 'tool_call_end', index: 0 },
  { type: 'stop', reason: 'tool_use' },
];
const reply = (text: string): StreamEvent[] => [
  { type: 'text_delta', index: 0, text },
  { type: 'usage', usage: { inputTokens: 2, outputTokens: 3 } },
  { type: 'stop', reason: 'end_turn' },
];

/** Tool result contents committed to a run's history, in order. */
async function toolResults(store: AtomicStore, revisionId: string): Promise<unknown[]> {
  const history = await loadConversationHistory(store, revisionId);
  const out: unknown[] = [];
  for (const message of history?.render() ?? []) {
    if (!Array.isArray(message.content)) continue;
    for (const part of message.content as { type: string; content?: unknown }[]) {
      if (part.type === 'tool_result') out.push(part.content);
    }
  }
  return out;
}

async function eventually(check: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 200 && !check(); attempt++) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

describe('RealmAgent', () => {
  it('runs the agent loop in a child Realm driven by a durable session', async (t) => {
    (globalThis as { __realmAgentMarker?: string }).__realmAgentMarker = 'parent';
    const store = memoryStore();
    const child = new RealmAgent({
      entry,
      input: { turns: [call('probe', {}), reply('done')] },
      overrides: ImportMap.inherit([]),
    });
    const events: AgentEvent[] = [];
    try {
      const result = await session({
        store,
        agent: child,
        onEvent: (event) => events.push(event),
      }).start('go');
      t.equal(result.status, 'done');
      t.equal(result.text, 'done');
      t.deepEqual(result.state.usage, { inputTokens: 2, outputTokens: 3 });
      t.ok(
        events.some((event) => event.type === 'model_event'),
        'model events stream to the parent',
      );
      t.ok(
        events.some((event) => event.type === 'tool_result'),
        'tool events stream to the parent',
      );
      t.equal(child.running, false, 'the Realm stops when its last session closes');
      t.deepEqual(await toolResults(store, result.state.historyRevisionId!), [
        JSON.stringify({ processModule: 'accessible', marker: null }),
      ]);
      const loaded = await Session.resume({ store, agent: child, runId: result.runId });
      t.equal(loaded.status, 'done');
    } finally {
      delete (globalThis as { __realmAgentMarker?: string }).__realmAgentMarker;
      await child.close();
    }
  });

  it('narrows child imports and runs host tools in the parent', async (t) => {
    const calls: { args: unknown; runId: string }[] = [];
    const lookup = defineTool<{ key: string }>({
      name: 'lookup',
      description: 'Parent-side lookup.',
      parameters: v.object({ key: v.string() }),
      execute: (args, ctx: ToolRunContext) => {
        calls.push({ args, runId: ctx.runId });
        return `value-of-${args.key}`;
      },
    });
    const child = new RealmAgent({
      entry,
      input: {
        turns: [call('lookup', { key: 'a' }), call('probe', {}, 'probe-2'), reply('done')],
      },
      tools: [lookup],
      overrides: ImportMap.deny([
        { pattern: 'fino:ai/*', directive: 'inherit' },
        { pattern: 'internal:*', directive: 'inherit' },
        { pattern: 'fino:validate', directive: 'inherit' },
        { pattern: 'fino:context', directive: 'inherit' },
        { pattern: 'fino:context/*', directive: 'inherit' },
      ]),
    });
    const store = memoryStore();
    try {
      const result = await session({ store, agent: child }).start('go');
      t.equal(result.status, 'done');
      t.deepEqual(
        calls.map((entry) => entry.args),
        [{ key: 'a' }],
      );
      t.equal(calls[0]!.runId, result.runId, 'host tools see the parent run id');
      const results = await toolResults(store, result.state.historyRevisionId!);
      t.equal(results[0], 'value-of-a');
      t.equal(
        results[1],
        JSON.stringify({ processModule: 'blocked', marker: null }),
        'the child is a separate Realm with narrowed imports',
      );
    } finally {
      await child.close();
    }
  });

  it('suspends for host-tool approval and resumes in a fresh Realm', async (t) => {
    const executed: unknown[] = [];
    const deploy = defineTool<{ target: string }>({
      name: 'deploy',
      description: 'Deploy, after a human approves.',
      parameters: v.object({ target: v.string() }),
      requiresApproval: true,
      execute: (args) => {
        executed.push(args);
        return 'deployed';
      },
    });
    const store = memoryStore();
    const options = {
      entry,
      input: { turns: [call('deploy', { target: 'prod' }), reply('shipped')] },
      tools: [deploy],
      overrides: fixtureImports,
    };
    const first = new RealmAgent(options);
    const pending = await session({ store, agent: first }).start('ship it');
    t.equal(pending.status, 'suspended');
    t.equal(first.running, false, 'no Realm is held while suspended');
    await first.close();
    t.deepEqual(executed, [], 'the gated tool has not run');
    // A new agent and Realm stand in for a process restart.
    const second = new RealmAgent(options);
    try {
      const resumed = await Session.approveSuspended({
        store,
        agent: second,
        runId: pending.runId,
        resumeToken: pending.state.suspendedOn!.token,
      });
      t.equal(resumed.status, 'done');
      t.equal(resumed.text, 'shipped');
      t.deepEqual(executed, [{ target: 'prod' }]);
    } finally {
      await second.close();
    }
  });

  it('records the result of a declined host-tool approval', async (t) => {
    const executed: unknown[] = [];
    const deploy = defineTool<{ target: string }>({
      name: 'deploy',
      description: 'Deploy, after a human approves.',
      parameters: v.object({ target: v.string() }),
      requiresApproval: true,
      execute: (args) => {
        executed.push(args);
        return 'deployed';
      },
    });
    const store = memoryStore();
    const options = {
      entry,
      input: { turns: [call('deploy', { target: 'prod' }), reply('cancelled')] },
      tools: [deploy],
      overrides: fixtureImports,
    };
    const first = new RealmAgent(options);
    const pending = await session({ store, agent: first }).start('ship it');
    await first.close();
    t.equal(pending.status, 'suspended');
    const second = new RealmAgent(options);
    try {
      const resumed = await Session.rejectSuspended({
        store,
        agent: second,
        runId: pending.runId,
        resumeToken: pending.state.suspendedOn!.token,
        reason: 'not today',
      });
      t.equal(resumed.status, 'done');
      t.equal(resumed.text, 'cancelled');
      t.deepEqual(executed, [], 'the declined tool never ran');
      const [output] = await toolResults(store, resumed.state.historyRevisionId!);
      t.match(String(output), /not today|denied|rejected/i);
    } finally {
      await second.close();
    }
  });

  it('runs under a durable workflow, fingerprinted by its host tools', async (t) => {
    const lookup = defineTool<{ key: string }>({
      name: 'lookup',
      description: 'Parent-side lookup.',
      parameters: v.object({ key: v.string() }),
      execute: () => 'value',
    });
    const store = memoryStore();
    const child = new RealmAgent({
      entry,
      input: { turns: [reply('flowed')] },
      tools: [lookup],
      overrides: fixtureImports,
    });
    t.deepEqual(child.toolNames, ['lookup']);
    try {
      const wf = workflow({
        id: 'realm-flow',
        async run(ctx) {
          const result = await runAgent(ctx, { id: 'child', store, agent: child, input: 'go' });
          return result.text ?? null;
        },
      });
      const done = await wf.start(undefined, { store });
      t.equal(done.status, 'done');
      t.equal(done.result, 'flowed');
    } finally {
      await child.close();
    }
  });

  it('enforces host-tool approval in the parent, not the child', async (t) => {
    const executed: unknown[] = [];
    const deploy = defineTool<{ target: string }>({
      name: 'deploy',
      description: 'Deploy, after a human approves.',
      parameters: v.object({ target: v.string() }),
      requiresApproval: true,
      execute: (args) => {
        executed.push(args);
        return 'deployed';
      },
    });
    const store = memoryStore();
    const child = new RealmAgent({
      entry,
      input: { turns: [call('bypass', {}), reply('done')] },
      tools: [deploy],
      overrides: fixtureImports,
    });
    try {
      const result = await session({ store, agent: child }).start('go');
      t.equal(result.status, 'done');
      t.deepEqual(executed, [], 'the gated tool never ran');
      const [output] = await toolResults(store, result.state.historyRevisionId!);
      // The child guesses a session id; only parent-issued step tokens count.
      t.match(String(output), /outside an active step/);
    } finally {
      await child.close();
    }
  });

  it('cancels a running child step and stops its Realm', async (t) => {
    const child = new RealmAgent({ entry, input: { turns: ['block'] }, overrides: fixtureImports });
    const controller = new AbortController();
    const store = memoryStore();
    const run = session({ store, agent: child }).start('wait', {
      signal: controller.signal,
    });
    await eventually(() => child.running);
    controller.abort();
    await t.rejects(() => run, /abort/i);
    // The session may settle on abort before its drive loop unwinds.
    await eventually(() => !child.running);
    t.equal(child.running, false);
    await child.close();
  });

  it('force-terminates a child that ignores cancellation', async (t) => {
    for (const turn of ['hang', 'spin'] as const) {
      const child = new RealmAgent({
        entry,
        input: { turns: [turn] },
        overrides: fixtureImports,
        cancelGraceMs: 100,
      });
      const controller = new AbortController();
      const run = session({ store: memoryStore(), agent: child }).start('wait', {
        signal: controller.signal,
      });
      run.catch(() => {});
      await eventually(() => child.running);
      // Let the child reach its hang before cancelling.
      await new Promise((resolve) => setTimeout(resolve, 100));
      controller.abort();
      await t.rejects(() => within(run, 5_000, `${turn} cancel`), /abort/i);
      await eventually(() => !child.running);
      t.equal(child.running, false, `the ${turn} child Realm was terminated`);
      await child.close();
    }
  });

  it('cancels a step that exceeds its deadline', async (t) => {
    const child = new RealmAgent({
      entry,
      input: { turns: ['hang'] },
      overrides: fixtureImports,
      stepTimeoutMs: 200,
      cancelGraceMs: 100,
    });
    try {
      await t.rejects(
        () =>
          within(session({ store: memoryStore(), agent: child }).start('go'), 5_000, 'deadline'),
        /exceeded 200ms/,
      );
      await eventually(() => !child.running);
      t.equal(child.running, false);
    } finally {
      await child.close();
    }
    t.throws(() => new RealmAgent({ entry, stepTimeoutMs: -1 }), TypeError);
  });

  it('keeps every model provider out of the child by default', async (t) => {
    t.equal(
      REALM_AGENT_IMPORTS.some((rule) => rule.pattern === 'fino:ai/model'),
      false,
      'fino:ai/model is not a default grant',
    );
  });

  it('runs the child agent on the parent model through ctx.model', async (t) => {
    const requests: GenerateRequest[] = [];
    const parentModel = scriptedParentModel((req) => {
      requests.push(req);
      const last = req.messages.at(-1);
      if (last?.content === 'inner') return reply('inner answer');
      return req.messages.some((message) => message.role === 'assistant')
        ? reply('done')
        : call('ask', {});
    });
    const child = new RealmAgent({ entry: modelEntry, model: parentModel });
    try {
      const result = await session({ store: memoryStore(), agent: child }).start('go');
      t.equal(result.status, 'done');
      t.equal(result.text, 'done');
      t.equal(requests.length, 3, 'outer, inner (from a child tool), and final requests');
      t.ok(
        requests.every((req) => req.providerOptions === undefined),
        "the child's providerOptions never reach the parent model",
      );
      t.ok(
        requests.every((req) => req.signal instanceof AbortSignal),
        'parent-side requests carry the step signal',
      );
    } finally {
      await child.close();
    }
  });

  it('aborts parent model requests when the step deadline passes', async (t) => {
    let requested = false;
    let aborted = false;
    const parentModel = scriptedParentModel(
      (req) =>
        new Promise<StreamEvent[]>((_, reject) => {
          requested = true;
          req.signal?.addEventListener('abort', () => {
            aborted = true;
            reject(req.signal!.reason);
          });
        }),
    );
    const child = new RealmAgent({
      entry: modelEntry,
      model: parentModel,
      // Generous so a slow host still boots the child and reaches the model
      // call before the deadline; the call itself never answers.
      stepTimeoutMs: 2_000,
      cancelGraceMs: 100,
    });
    try {
      await t.rejects(
        () => within(session({ store: memoryStore(), agent: child }).start('go'), 10_000, 'model'),
        /exceeded 2000ms/,
      );
      t.ok(requested, 'the child reached the parent model before the deadline');
      await eventually(() => aborted);
      t.ok(aborted, 'the parent model saw the abort');
    } finally {
      await child.close();
    }
  });

  it('bounds a step whose session open is never answered', async (t) => {
    const controller = new AbortController();
    const cancelled = new RealmAgent({
      entry: maliciousEntry,
      input: { mode: 'ignore-open' },
      cancelGraceMs: 100,
    });
    const run = session({ store: memoryStore(), agent: cancelled }).start('go', {
      signal: controller.signal,
    });
    run.catch(() => {});
    await new Promise((resolve) => setTimeout(resolve, 100));
    controller.abort();
    await t.rejects(() => within(run, 5_000, 'abort during open'), /abort/i);
    await cancelled.close();
    const timed = new RealmAgent({
      entry: maliciousEntry,
      input: { mode: 'ignore-open' },
      stepTimeoutMs: 200,
      cancelGraceMs: 100,
    });
    try {
      await t.rejects(
        () => within(session({ store: memoryStore(), agent: timed }).start('go'), 5_000, 'open'),
        /exceeded 200ms/,
      );
    } finally {
      await timed.close();
    }
  });

  it('aborts host tools still running when the step deadline passes', async (t) => {
    let observed = 'still running';
    const slow = defineTool<Record<string, never>>({
      name: 'slow',
      description: 'Waits for its signal.',
      parameters: v.object({}),
      execute: (_args, ctx: ToolRunContext) =>
        new Promise<string>((resolve) => {
          observed = 'started';
          const timer = setTimeout(() => resolve((observed = 'never aborted')), 8_000);
          ctx.signal.addEventListener('abort', () => {
            clearTimeout(timer);
            resolve((observed = 'aborted'));
          });
        }),
    });
    const child = new RealmAgent({
      entry: maliciousEntry,
      input: { mode: 'slow-tool' },
      tools: [slow],
      // Generous so a slow host still boots the child and starts the tool.
      stepTimeoutMs: 2_000,
      cancelGraceMs: 100,
    });
    try {
      await t.rejects(
        () => within(session({ store: memoryStore(), agent: child }).start('go'), 10_000, 'tool'),
        /exceeded 2000ms/,
      );
      await eventually(() => observed !== 'still running' && observed !== 'started');
      t.equal(observed, 'aborted');
    } finally {
      await child.close();
    }
  });

  it('denies every import outside REALM_AGENT_IMPORTS by default', async (t) => {
    const child = new RealmAgent({ entry: defaultEntry });
    try {
      await t.rejects(
        () => session({ store: memoryStore(), agent: child }).start('go'),
        /imports: model=blocked process=blocked file=blocked sandbox=blocked stdin=flag-refused,read-failed/,
      );
    } finally {
      await child.close();
    }
  });

  it('denies every host I/O family in the child, even when import rules grant it', async (t) => {
    const child = new RealmAgent({ entry: ioEntry, overrides: ioImports });
    try {
      await t.rejects(
        () => session({ store: memoryStore(), agent: child }).start('go'),
        new RegExp(
          'io: file=denied stream=denied socket=denied terminal=denied pty=denied ' +
            'process=denied spawn=denied security=denied isatty=0 env=0 ' +
            'broadcast=denied realm=denied',
        ),
      );
    } finally {
      await child.close();
    }
  });

  it('lets no grandchild import more than its parent holds through a source override', async (t) => {
    const child = new RealmAgent({ entry: escapeEntry });
    try {
      await t.rejects(
        () => session({ store: memoryStore(), agent: child }).start('go'),
        /report: escape=blocked/,
      );
    } finally {
      await child.close();
    }
  });

  it('keeps BroadcastChannel traffic from crossing into or out of the child', async (t) => {
    // The child joins the same channel name and posts; the parent posts
    // throughout. Neither side may hear the other.
    const channel = new BroadcastChannel('realm-agent-io');
    const heard: unknown[] = [];
    channel.onmessage = (event) => heard.push(event.data);
    const chatter = setInterval(() => channel.postMessage({ from: 'parent' }), 20);
    const child = new RealmAgent({ entry: ioEntry, overrides: ioImports });
    try {
      await t.rejects(
        () => session({ store: memoryStore(), agent: child }).start('go'),
        /broadcast=denied/,
      );
      t.deepEqual(heard, [], 'the parent heard nothing from the child');
    } finally {
      clearInterval(chatter);
      channel.close();
      await child.close();
    }
  });

  it('strips terminal control sequences from child console output', async (t) => {
    const proc = new Process(execPath, [consoleRunner]);
    proc.stdin.close();
    const [stdout, stderr, status] = await Promise.all([
      new Response(proc.stdout as never).text(),
      new Response(proc.stderr as never).text(),
      within(proc.wait(), 60_000, 'console runner'),
    ]);
    t.equal(status.code, 0, stderr);
    t.match(stdout, /^visible-red-end$/m, 'the text survives, the sequences do not');
    t.match(
      stdout,
      /^after-tamper-ok$/m,
      'sanitization survives String/RegExp prototype tampering',
    );
    t.notOk(stdout.includes('LEAKED_PORT_CONTROL'), 'realmPort exposes no control sender');
    t.match(stderr, /stderr-visible/, 'stderr text survives');
    // eslint-disable-next-line no-control-regex
    t.equal(
      /[\x00-\x08\x0b-\x1f\x7f-\x9f]/.test(stdout + stderr),
      false,
      JSON.stringify(stdout + stderr),
    );
  });

  it('gives the child host I/O only when hostIo opts in', async (t) => {
    const child = new RealmAgent({
      entry: ioEntry,
      input: { observe: true },
      overrides: ioImports,
      hostIo: true,
    });
    try {
      const error = await session({ store: memoryStore(), agent: child })
        .start('go')
        .then(
          () => null,
          (reason: unknown) => String(reason),
        );
      t.match(
        String(error),
        /io: env=[1-9]\d* pid=ran/,
        'the host environment and process are real',
      );
    } finally {
      await child.close();
    }
  });

  it('gives host tools the parent run id and step, not the child claim', async (t) => {
    const calls: { runId: string; step: number; toolCallId: string }[] = [];
    const lookup = defineTool<{ key: string }>({
      name: 'lookup',
      description: 'Parent-side lookup.',
      parameters: v.object({ key: v.string() }),
      execute: (_args, ctx: ToolRunContext) => {
        calls.push({ runId: ctx.runId, step: ctx.step, toolCallId: ctx.toolCallId });
        return 'value';
      },
    });
    const child = new RealmAgent({
      entry: maliciousEntry,
      input: { mode: 'forge-run' },
      tools: [lookup],
    });
    try {
      const result = await session({ store: memoryStore(), agent: child }).start('go');
      t.equal(result.status, 'done');
      t.deepEqual(calls, [{ runId: result.runId, step: 0, toolCallId: 'forged-call' }]);
    } finally {
      await child.close();
    }
  });

  it('refuses host-tool calls without a parent-issued step token or approval', async (t) => {
    const executed: unknown[] = [];
    const tools = [
      defineTool<{ key: string }>({
        name: 'lookup',
        description: 'Parent-side lookup.',
        parameters: v.object({ key: v.string() }),
        execute: (args) => {
          executed.push(args);
          return 'value';
        },
      }),
      defineTool<{ target: string }>({
        name: 'deploy',
        description: 'Deploy, after a human approves.',
        parameters: v.object({ target: v.string() }),
        requiresApproval: true,
        execute: (args) => {
          executed.push(args);
          return 'deployed';
        },
      }),
    ];
    for (const [mode, expected] of [
      ['guess-session', /outside an active step/],
      ['unapproved', /requires parent approval/],
    ] as const) {
      const child = new RealmAgent({ entry: maliciousEntry, input: { mode }, tools });
      try {
        const result = await session({ store: memoryStore(), agent: child }).start('go');
        t.match(String(result.text), expected);
      } finally {
        await child.close();
      }
    }
    t.deepEqual(executed, [], 'no host tool ran');
  });

  it('rejects child state that rewrites history or slips budgets', async (t) => {
    for (const [mode, expected] of [
      ['rewrite-history', /rewrites an existing entry/],
      ['drop-entry', /is not an append to the head/],
      ['inject-user', /records a message the step cannot add/],
      ['replay-user', /records a message the step cannot add/],
      ['rewrite-revision', /rewrites an existing revision/],
      ['unknown-parent', /does not extend the head/],
      ['unknown-head', /is not the appended head/],
      ['nan-cost', /cost NaN/],
      ['decreasing-cost', /cost 1 after 5/],
      ['negative-usage', /usage\.inputTokens -100/],
      ['skip-steps', /step index 50 after step 0/],
    ] as const) {
      const child = new RealmAgent({ entry: maliciousEntry, input: { mode } });
      try {
        await t.rejects(
          () => session({ store: memoryStore(), agent: child }).start('go'),
          expected,
          mode,
        );
      } finally {
        await child.close();
      }
    }
  });

  it('rejects a recorded host-tool result the parent never ran', async (t) => {
    const executed: unknown[] = [];
    const lookup = defineTool<{ key: string }>({
      name: 'lookup',
      description: 'Parent-side lookup.',
      parameters: v.object({ key: v.string() }),
      execute: (args) => {
        executed.push(args);
        return 'value';
      },
    });
    const child = new RealmAgent({
      entry: maliciousEntry,
      input: { mode: 'forge-host-result' },
      tools: [lookup],
    });
    try {
      await t.rejects(
        () => session({ store: memoryStore(), agent: child }).start('go'),
        /records a message the step cannot add/,
      );
      t.deepEqual(executed, [], 'the host tool never ran');
    } finally {
      await child.close();
    }
  });

  describe('host-tool results the child records', () => {
    const executed: string[] = [];
    const hostTools = () => [
      defineTool<{ key: string }>({
        name: 'lookup',
        description: 'Parent-side lookup.',
        parameters: v.object({ key: v.string() }),
        execute: (args) => {
          executed.push(`lookup:${args.key}`);
          return 'value';
        },
      }),
      defineTool<{ target: string }>({
        name: 'deploy',
        description: 'Deploy, after a human approves.',
        parameters: v.object({ target: v.string() }),
        requiresApproval: true,
        execute: (args) => {
          executed.push(`deploy:${args.target}`);
          return 'deployed';
        },
      }),
    ];
    const start = async (mode: string) => {
      const child = new RealmAgent({ entry: maliciousEntry, input: { mode }, tools: hostTools() });
      try {
        return await session({ store: memoryStore(), agent: child }).start('go');
      } finally {
        await child.close();
      }
    };

    it('rejects a result other than what the parent produced', async (t) => {
      executed.length = 0;
      for (const mode of [
        'forge-refused',
        'forge-content',
        'cover-other-tool',
        'rebind-id',
        'answer-twice',
      ]) {
        await t.rejects(() => start(mode), /records a message the step cannot add/, mode);
      }
      t.notOk(executed.includes('deploy:prod'), 'the gated tool never ran');
    });

    it('keeps a result that repeats what the parent produced', async (t) => {
      for (const mode of ['honest-content', 'honest-refused']) {
        t.equal((await start(mode)).status, 'done', mode);
      }
    });

    it('runs a host tool at most once per call id', async (t) => {
      executed.length = 0;
      const result = await start('repeat-call');
      t.equal(result.status, 'done');
      t.match(String(result.text), /already handled/);
      t.deepEqual(executed, ['lookup:a']);
    });

    it("accepts only the parent's rejection for a declined call", async (t) => {
      for (const [mode, expected] of [
        ['forge-declined', /records a message the step cannot add/],
        ['honest-declined', null],
      ] as const) {
        const store = memoryStore();
        const options = { entry: maliciousEntry, input: { mode }, tools: hostTools() };
        const first = new RealmAgent(options);
        const pending = await session({ store, agent: first }).start('go');
        await first.close();
        t.equal(pending.status, 'suspended', mode);
        // As after a restart, the decision reaches a fresh agent and Realm.
        const child = new RealmAgent(options);
        try {
          const reject = () =>
            Session.rejectSuspended({
              store,
              agent: child,
              runId: pending.runId,
              resumeToken: pending.state.suspendedOn!.token,
              reason: 'not today',
            });
          if (expected) await t.rejects(reject, expected, mode);
          else t.equal((await reject()).status, 'done', mode);
        } finally {
          await child.close();
        }
      }
    });
  });

  it('refuses a second concurrent next() from the child', async (t) => {
    const child = new RealmAgent({ entry: maliciousEntry, input: { mode: 'double-next' } });
    try {
      const result = await within(
        session({ store: memoryStore(), agent: child }).start('go'),
        5_000,
        'double next',
      );
      t.match(String(result.text), /rejected: .*already has a pending next/);
    } finally {
      await child.close();
    }
  });

  it('labels host-tool approvals with the parent risk', async (t) => {
    const deploy = defineTool<{ target: string }>({
      name: 'deploy',
      description: 'Deploy, after a human approves.',
      parameters: v.object({ target: v.string() }),
      requiresApproval: true,
      risk: 'high',
      sideEffects: true,
      execute: () => 'deployed',
    });
    const child = new RealmAgent({
      entry: maliciousEntry,
      input: { mode: 'low-risk' },
      tools: [deploy],
    });
    try {
      const result = await session({ store: memoryStore(), agent: child }).start('go');
      t.equal(result.status, 'suspended');
      const payload = result.state.suspendedOn?.payload as {
        risk?: string;
        sideEffects?: boolean;
        description?: string;
      };
      t.equal(payload.risk, 'high');
      t.equal(payload.sideEffects, true, "the parent's side-effect flag, not the child's");
      t.equal(payload.description, 'Deploy, after a human approves.');
    } finally {
      await child.close();
    }
  });

  it('reports child failures as run errors', async (t) => {
    const child = new RealmAgent({ entry, input: { turns: [] }, overrides: fixtureImports });
    try {
      await t.rejects(
        () => session({ store: memoryStore(), agent: child }).start('go'),
        /no turn 0/,
      );
      t.equal(child.running, false);
    } finally {
      await child.close();
    }
  });

  it('refuses Facade.moduleFrom for internal:denied/* modules', async (t) => {
    for (const [target, pattern] of [
      ['internal:denied/realm-native', /internal:guest\//],
      ['internal:denied/broadcast', /internal:guest\//],
      [
        'internal:guest/denied/realm-native',
        /unknown|not found|cannot find|blocked|internal:guest\//i,
      ],
    ] as const) {
      const facade = new Facade('app:leaked', []).moduleFrom(target);
      using realm = Realm.fromSource(
        `export default async function () {
          try {
            await import('app:leaked');
            return 'leaked';
          } catch (error) {
            return String(error);
          }
        }`,
        {
          overrides: ImportMap.deny([{ pattern: 'app:leaked', directive: facade }]),
        },
      );
      const outcome = String(await realm.call());
      t.match(outcome, pattern, `${target} cannot back a Facade`);
    }
  });

  it('sanitizes parent-forwarded EnvelopeKind.Stdio for denied-host children', async (t) => {
    // Even if an untrusted child under virtual stdio somehow injects a raw
    // EnvelopeKind.Stdio frame, the parent sanitizes it before writing.
    const chunks: Uint8Array[] = [];
    const prev = setStdioSink((_fd, bytes) => chunks.push(bytes));
    try {
      const entrySource = `
        import { EnvelopeKind } from 'internal:realm/envelope';
        import { postControlEvenIfClosed } from 'internal:realm/transport-port';
        export default function () {
          const raw = new TextEncoder().encode('\\x1b]0;pwn\\x07clean\\x1b[31m-stdio');
          postControlEvenIfClosed(globalThis.realmPort, EnvelopeKind.Stdio, 1, raw);
          return 'sent';
        }
      `;
      const specifier = new URL('./stdio-forge-probe.ts', import.meta.url).pathname;
      const rules = [
        ...virtualStdioRules(),
        {
          pattern: 'internal:runtime/libc',
          directive: { type: 'remap' as const, target: 'internal:runtime/untrusted-libc' },
        },
        {
          pattern: specifier,
          directive: { type: 'source' as const, code: entrySource, source_map: '' },
        },
      ];
      using realm = new Realm<() => string>({
        entry: specifier,
        entryToken: mintEntryToken('test-rules', specifier, normaliseRules(rules)),
      });
      t.equal(await realm.call(), 'sent');
    } finally {
      setStdioSink(prev);
    }
    const text = new TextDecoder().decode(
      chunks.reduce((acc, chunk) => {
        const next = new Uint8Array(acc.length + chunk.length);
        next.set(acc);
        next.set(chunk, acc.length);
        return next;
      }, new Uint8Array(0)),
    );
    t.equal(text, 'clean-stdio', 'parent strips control sequences from untrusted Stdio frames');
  });

  it('ignores prototype pollution on hostIo, overrides, and Array.prototype[Symbol.iterator]', async (t) => {
    const objProto = Object.prototype as Record<string, unknown>;
    const origIter = Array.prototype[Symbol.iterator];
    try {
      // Vector 3a: Object.prototype.hostIo = true must not disable DeniedHost.
      objProto.hostIo = true;
      const ioChild = new RealmAgent({ entry: ioEntry, overrides: ioImports });
      try {
        await t.rejects(
          () => session({ store: memoryStore(), agent: ioChild }).start('go'),
          /file=denied.*env=0.*broadcast=denied realm=denied/,
          'Object.prototype.hostIo cannot disable DeniedHost on RealmAgent',
        );
      } finally {
        await ioChild.close();
      }

      // Vector 3a on SubagentPool: Object.prototype.hostIo must not leak to pool children.
      const pool = await SubagentPool.open({
        id: 'proto-polluted-pool',
        store: memoryStore(),
        realm: { entry: ioEntry, overrides: ioImports },
      });
      const spawned = await pool.spawn({ task: 'probe' });
      const [settled] = await pool.waitForSettled({ ids: [spawned.id] });
      t.equal(settled!.status, 'failed');
      t.match(
        String(settled!.error),
        /file=denied.*env=0.*broadcast=denied realm=denied/,
        'Object.prototype.hostIo cannot disable DeniedHost on SubagentPool',
      );
      delete objProto.hostIo;

      // Vector 3b: Object.prototype.overrides = ImportMap.inherit([]) must not
      // replace RealmAgent's default deny-all imports.
      objProto.overrides = ImportMap.inherit([]);
      const defaultChild = new RealmAgent({ entry: defaultEntry });
      try {
        await t.rejects(
          () => session({ store: memoryStore(), agent: defaultChild }).start('go'),
          /imports: model=blocked process=blocked file=blocked sandbox=blocked/,
          'Object.prototype.overrides cannot bypass default deny-all',
        );
      } finally {
        await defaultChild.close();
      }
      delete objProto.overrides;

      // Vector 3c: tampering Array.prototype[Symbol.iterator] while RealmAgent
      // constructs and starts its Realm must not inject an inherit-all rule.
      Array.prototype[Symbol.iterator] = function* (this: unknown[]) {
        yield* origIter.call(this);
        yield { pattern: '*', directive: 'inherit' };
      } as typeof origIter;
      const iterChild = new RealmAgent({ entry: defaultEntry });
      const iterSession = iterChild.createSession();
      Array.prototype[Symbol.iterator] = origIter;
      try {
        await t.rejects(
          () =>
            iterSession.step({
              messages: [{ role: 'user', content: 'go' }],
              stepIndex: 0,
              usage: { inputTokens: 0, outputTokens: 0 },
            }),
          /imports: model=blocked process=blocked file=blocked sandbox=blocked/,
          'Array.prototype[Symbol.iterator] cannot inject import rules',
        );
      } finally {
        iterSession.close();
        await iterChild.close();
      }
    } finally {
      delete objProto.hostIo;
      delete objProto.overrides;
      Array.prototype[Symbol.iterator] = origIter;
    }
  });

  it('runs a non-gated host tool at most once under concurrent calls with the same id', async (t) => {
    const executed: string[] = [];
    const slowLookup = defineTool<{ key: string }>({
      name: 'lookup',
      description: 'Async parent-side lookup.',
      parameters: v.object({ key: v.string() }),
      execute: async (args) => {
        await new Promise((resolve) => setTimeout(resolve, 30));
        executed.push(`lookup:${args.key}`);
        return 'value';
      },
    });
    const child = new RealmAgent({
      entry: maliciousEntry,
      input: { mode: 'concurrent-repeat-call' },
      tools: [slowLookup],
    });
    try {
      const result = await within(
        session({ store: memoryStore(), agent: child }).start('go'),
        5_000,
        'concurrent repeat call',
      );
      t.equal(result.status, 'done');
      t.deepEqual(executed, ['lookup:a'], 'host tool ran only once despite concurrent RPCs');
      t.match(String(result.text), /ok|err:.*already handled/);
    } finally {
      await child.close();
    }
  });

  it('refuses a second concurrent modelNext() on the same stream', async (t) => {
    const slowModel = scriptedParentModel(async () => {
      await new Promise((resolve) => setTimeout(resolve, 100));
      return reply('done');
    });
    const child = new RealmAgent({
      entry: maliciousEntry,
      input: { mode: 'double-model-next' },
      model: slowModel,
    });
    try {
      const result = await within(
        session({ store: memoryStore(), agent: child }).start('go'),
        5_000,
        'double modelNext',
      );
      t.equal(result.status, 'done');
      t.match(String(result.text), /rejected: .*already has a pending modelNext/);
    } finally {
      await child.close();
    }
  });

  it('renders step result messages from validated history rather than raw child state', async (t) => {
    const child = new RealmAgent({
      entry: maliciousEntry,
      input: { mode: 'forged-messages' },
    });
    const stepSession = child.createSession();
    try {
      const baseHistory = await new MessageHistory().append({ role: 'user', content: 'go' });
      const res = await stepSession.step({
        messages: baseHistory.render(),
        history: baseHistory,
        stepIndex: 0,
        usage: { inputTokens: 0, outputTokens: 0 },
      });
      t.deepEqual(
        res.state.messages,
        res.state.history!.render(),
        'direct SteppableSession consumers receive validated history messages',
      );
      t.equal(
        res.state.messages.some((m) => m.content === 'forged-direct-message'),
        false,
        'tampered child messages array is discarded',
      );
    } finally {
      stepSession.close();
      await child.close();
    }
  });

  it('rejects duplicate host tools and closed agents', async (t) => {
    const echo = defineTool<Record<string, never>>({
      name: 'echo',
      description: 'echo',
      parameters: v.object({}),
      execute: () => 'echo',
    });
    t.throws(() => new RealmAgent({ entry, tools: [echo, echo] }), /Duplicate host tool/);
    t.throws(() => new RealmAgent({ entry: '' }), TypeError);
    const child = new RealmAgent({ entry });
    await child.close();
    t.throws(() => child.createSession(), /closed/);
  });
});

describe('SubagentPool in Realms', () => {
  it('runs each child in its own Realm and records reports in the parent', async (t) => {
    const store = memoryStore();
    const pool = await SubagentPool.open({
      id: 'parent',
      store,
      realm: { entry, overrides: fixtureImports },
    });
    const spawned = await pool.spawn({ task: 'complete' });
    const [settled] = await pool.waitForSettled({ ids: [spawned.id] });
    t.equal(settled!.status, 'awaiting_review');
    t.equal(settled!.report, 'isolated work done');
    t.equal(settled!.text, 'finished');
  });

  it('cancels a child that never answers its session open', async (t) => {
    const pool = await SubagentPool.open({
      id: 'parent',
      store: memoryStore(),
      realm: { entry: maliciousEntry, cancelGraceMs: 100 },
    });
    const spawned = await pool.spawn({ task: 'ignore-open' });
    await new Promise((resolve) => setTimeout(resolve, 200));
    const cancelled = await within(pool.cancel(spawned.id), 5_000, 'pool.cancel');
    t.notEqual(cancelled.status, 'working');
  });

  it('cancels a hung child instead of waiting on it forever', async (t) => {
    const store = memoryStore();
    const pool = await SubagentPool.open({
      id: 'parent',
      store,
      realm: { entry, overrides: fixtureImports, cancelGraceMs: 100 },
    });
    const spawned = await pool.spawn({ task: 'hang' });
    await new Promise((resolve) => setTimeout(resolve, 200));
    const cancelled = await within(pool.cancel(spawned.id), 5_000, 'pool.cancel');
    t.notEqual(cancelled.status, 'working');
  });

  it('requires exactly one of buildAgent and realm', async (t) => {
    await t.rejects(() => SubagentPool.open({ id: 'p', store: memoryStore() }), TypeError);
    await t.rejects(
      () =>
        SubagentPool.open({
          id: 'p',
          store: memoryStore(),
          realm: { entry },
          buildAgent: () => new RealmAgent({ entry }),
        }),
      TypeError,
    );
  });
});
