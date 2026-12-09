import { describe, it } from 'fino:test/test';
import { agent } from 'fino:ai/agent';
import { Session, loadAgentRun } from 'fino:ai/session';
import type { GenerateRequest, Model, ModelStream, StreamEvent } from 'fino:ai/model';
import {
  AgentDecisionTimeoutError,
  AgentWorkflowVersionError,
  agentSignalName,
  agentStateKey,
  pendingAgent,
  resolveAgent,
  runAgent,
  type PendingAgentSuspension,
  type RunAgentOptions,
} from 'fino:ai/agent-workflow';
import { defineTool } from 'internal:ai/define-tool';
import { ModelStreamImpl } from 'internal:ai/shared';
import { memoryStore, type AtomicStore } from 'fino:store';
import { v } from 'fino:validate';
import { loadWorkflowRun, saveWorkflowRun, workflow } from 'fino:workflow';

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

/**
 * Replays turns by counting assistant messages, so a fresh model instance
 * (as after a restart) continues where the conversation left off. The final
 * turn echoes the last tool result so tests can observe what the tool saw.
 */
function scriptedModel(turns: StreamEvent[][]): Model {
  return {
    id: 'scripted',
    name: 'scripted',
    provider: 'test',
    stream(req: GenerateRequest): ModelStream {
      const index = req.messages.filter((message) => message.role === 'assistant').length;
      let turn = turns[index];
      if (turn === undefined) {
        turn = reply(`final:${JSON.stringify(req.messages.at(-1)?.content ?? null)}`);
      }
      async function* events() {
        yield* turn!;
      }
      return new ModelStreamImpl(events());
    },
    async generate() {
      throw new Error('use stream');
    },
  };
}

/** Build the agent and workflow the way a freshly started process would. */
interface ProgramOptions extends Partial<Pick<RunAgentOptions, 'timeout' | 'version'>> {
  tools?: Array<'deploy' | 'ask'>;
  twice?: boolean;
}

function program(
  store: AtomicStore,
  turns: StreamEvent[][],
  executed: unknown[],
  options: ProgramOptions = {},
) {
  return programParts(store, turns, executed, options).wf;
}

function programParts(
  store: AtomicStore,
  turns: StreamEvent[][],
  executed: unknown[],
  options: ProgramOptions = {},
) {
  const deploy = defineTool<{ target: string }>({
    name: 'deploy',
    description: 'Deploy after approval.',
    parameters: v.object({ target: v.string() }),
    requiresApproval: true,
    execute: (args) => {
      executed.push(args);
      return `deployed ${args.target}`;
    },
  });
  const ask = defineTool<Record<string, never>>({
    name: 'ask',
    description: 'Ask a human for input.',
    parameters: v.object({}),
    execute: (_args, ctx) =>
      ctx.suspend({ reason: 'need a version', payload: { field: 'version' } }),
  });
  const byName = { deploy, ask };
  const tools = (options.tools ?? ['deploy', 'ask']).map((name) => byName[name]);
  const bot = agent({ model: scriptedModel(turns), tools });
  const wf = workflow({
    id: 'release',
    async run(ctx, input: { goal: string }) {
      const opts = {
        id: 'deployer',
        store,
        agent: bot,
        input: input.goal,
        ...(options.timeout !== undefined ? { timeout: options.timeout } : {}),
        ...(options.version !== undefined ? { version: options.version } : {}),
      };
      const result = await runAgent(ctx, opts);
      if (options.twice) await runAgent(ctx, opts);
      return result.text ?? null;
    },
  });
  return { wf, bot };
}

function pendingOf(run: { state: { state: Record<string, unknown> } }) {
  return run.state.state[agentStateKey('deployer')] as PendingAgentSuspension;
}

const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe('runAgent', () => {
  it('parks the workflow on an approval and resumes it after a restart', async (t) => {
    const store = memoryStore();
    const executed: unknown[] = [];
    const turns = [call('deploy', { target: 'prod' })];
    const first = await program(store, turns, executed).start({ goal: 'ship' }, { store });
    t.equal(first.status, 'waiting');
    t.equal(first.waitingOn?.type, 'signal');
    t.equal(
      first.waitingOn?.type === 'signal' && first.waitingOn.name,
      agentSignalName('deployer', pendingOf(first).token),
    );
    const pending = (await pendingAgent({ store, runId: first.runId, id: 'deployer' }))!;
    t.equal((pending.payload as { toolName?: string }).toolName, 'deploy');
    t.equal(pending.kind, 'approval');
    t.ok(pending.token && pending.runId, 'the pending suspension is visible in the state bag');
    t.ok(pending.deadline! > Date.now(), 'the default deadline lies in the future');
    t.deepEqual(executed, []);

    // A new program instance stands in for a restarted process.
    const restarted = program(store, turns, executed);
    await restarted.signal(
      resolveAgent({
        store,
        runId: first.runId,
        id: 'deployer',
        token: pending.token,
        approved: true,
      }),
    );
    const done = await restarted.resume({ store, runId: first.runId });
    t.equal(done.status, 'done');
    t.match(String(done.result), /deployed prod/);
    t.deepEqual(executed, [{ target: 'prod' }]);
    t.equal(await pendingAgent({ store, runId: first.runId, id: 'deployer' }), null);
    t.equal(done.state.state[agentStateKey('deployer')], undefined, 'the pending record clears');
  });

  it('rejects a gated tool without running it', async (t) => {
    const store = memoryStore();
    const executed: unknown[] = [];
    const wf = program(store, [call('deploy', { target: 'prod' })], executed);
    const first = await wf.start({ goal: 'ship' }, { store });
    await wf.signal(
      resolveAgent({
        store,
        runId: first.runId,
        id: 'deployer',
        token: pendingOf(first).token,
        approved: false,
        reason: 'denied-by-ops',
      }),
    );
    const done = await wf.resume({ store, runId: first.runId });
    t.equal(done.status, 'done');
    t.match(String(done.result), /denied-by-ops/);
    t.ok(!String(done.result).includes('deployed'));
    t.deepEqual(executed, []);
  });

  it('delivers an input value to a tool that suspended itself', async (t) => {
    const store = memoryStore();
    const wf = program(store, [call('ask', {})], []);
    const first = await wf.start({ goal: 'ask' }, { store });
    const pending = pendingOf(first);
    t.equal(pending.reason, 'need a version');
    t.equal(pending.kind, 'input');
    t.deepEqual(pending.payload, { field: 'version' });
    await wf.signal(
      resolveAgent({
        store,
        runId: first.runId,
        id: 'deployer',
        token: pending.token,
        value: '1.2.0',
      }),
    );
    const done = await wf.resume({ store, runId: first.runId });
    t.equal(done.status, 'done');
    t.match(String(done.result), /1.2.0/);
  });

  it('does not apply a decision twice when the agent already moved on', async (t) => {
    const store = memoryStore();
    const executed: unknown[] = [];
    const turns = [call('deploy', { target: 'prod' })];
    const wf = program(store, turns, executed);
    const first = await wf.start({ goal: 'ship' }, { store });
    const pending = first.state.state[agentStateKey('deployer')] as PendingAgentSuspension;
    // The decision reached the agent, then the process died before the
    // workflow checkpointed the advance.
    const outOfBand: unknown[] = [];
    const applied = await Session.approveSuspended({
      store,
      agent: programParts(store, turns, outOfBand).bot,
      threadId: `${first.runId}:deployer`,
      runId: pending.runId,
      resumeToken: pending.token,
    });
    t.equal(applied.status, 'done');
    await wf.signal(
      resolveAgent({
        store,
        runId: first.runId,
        id: 'deployer',
        token: pending.token,
        approved: true,
      }),
    );
    const done = await wf.resume({ store, runId: first.runId });
    t.equal(done.status, 'done');
    t.match(String(done.result), /deployed prod/);
    t.deepEqual(outOfBand, [{ target: 'prod' }]);
    t.deepEqual(executed, [], 'the workflow did not re-run the approved tool');
  });

  it('refuses a stale approval for an earlier suspension', async (t) => {
    const store = memoryStore();
    const executed: unknown[] = [];
    const turns = [
      call('deploy', { target: 'staging' }, 'a'),
      call('deploy', { target: 'prod' }, 'b'),
    ];
    const wf = program(store, turns, executed);
    const first = await wf.start({ goal: 'ship' }, { store });
    const stale = pendingOf(first).token;
    const approve = (token: string) =>
      resolveAgent({ store, runId: first.runId, id: 'deployer', token, approved: true });
    await wf.signal(approve(stale));
    const second = await wf.resume({ store, runId: first.runId });
    t.equal(second.status, 'waiting');
    t.deepEqual(executed, [{ target: 'staging' }]);
    const next = pendingOf(second).token;
    t.notEqual(next, stale);
    // A duplicate or late delivery of the first approval names the old
    // suspension, so it cannot approve the production deploy.
    await t.rejects(() => wf.signal(approve(stale)), /waiting|signal/i);
    const still = await wf.resume({ store, runId: first.runId });
    t.equal(still.status, 'waiting');
    t.deepEqual(executed, [{ target: 'staging' }]);
    await wf.signal(approve(next));
    const done = await wf.resume({ store, runId: first.runId });
    t.equal(done.status, 'done');
    t.deepEqual(executed, [{ target: 'staging' }, { target: 'prod' }]);
  });

  it('validates decisions before sending them', (t) => {
    const store = memoryStore();
    const base = { store, runId: 'r', id: 'deployer' };
    t.throws(
      () => resolveAgent({ ...base, token: 'x', approved: 'no' } as never),
      /boolean approved/,
    );
    t.throws(() => resolveAgent({ ...base, approved: true } as never), /token/);
    t.throws(
      () => resolveAgent({ ...base, token: 'x', approved: false, reason: 3 } as never),
      /reason/,
    );
    t.throws(() => resolveAgent({ ...base, token: 'x' } as never), /boolean approved/);
    t.equal(
      resolveAgent({ ...base, token: 'x', value: undefined }).name,
      agentSignalName('deployer', 'x'),
    );
  });

  it('ignores a malformed or wrong-kind decision and keeps waiting', async (t) => {
    const store = memoryStore();
    const executed: unknown[] = [];
    const wf = program(store, [call('deploy', { target: 'prod' })], executed);
    const first = await wf.start({ goal: 'ship' }, { store });
    const token = pendingOf(first).token;
    const name = agentSignalName('deployer', token);
    await wf.signal({ store, runId: first.runId, name, payload: { token, approved: 'no' } });
    const malformed = await wf.resume({ store, runId: first.runId });
    t.equal(malformed.status, 'waiting');
    t.match(String(pendingOf(malformed).ignored), /boolean approved/);
    t.deepEqual(executed, [], 'a truthy non-boolean never approves the tool');

    await wf.signal({ store, runId: first.runId, name, payload: { token, value: 'oops' } });
    const wrongKind = await wf.resume({ store, runId: first.runId });
    t.equal(wrongKind.status, 'waiting');
    t.match(String(pendingOf(wrongKind).ignored), /boolean approved/);
    t.deepEqual(executed, []);

    await wf.signal(
      resolveAgent({ store, runId: first.runId, id: 'deployer', token, approved: true }),
    );
    const done = await wf.resume({ store, runId: first.runId });
    t.equal(done.status, 'done');
    t.deepEqual(executed, [{ target: 'prod' }]);
  });

  it('rejects an approval whose deadline passed', async (t) => {
    const store = memoryStore();
    const executed: unknown[] = [];
    const wf = program(store, [call('deploy', { target: 'prod' })], executed, { timeout: 30 });
    const first = await wf.start({ goal: 'ship' }, { store });
    t.equal(first.status, 'waiting');
    const pending = pendingOf(first);
    t.ok(pending.deadline! - Date.now() <= 30);
    await delay(60);
    const done = await wf.resume({ store, runId: first.runId });
    t.equal(done.status, 'done');
    t.match(String(done.result), /approval timed out/);
    t.deepEqual(executed, []);
    await t.rejects(
      () =>
        wf.signal(
          resolveAgent({
            store,
            runId: first.runId,
            id: 'deployer',
            token: pending.token,
            approved: true,
          }),
        ),
      /./,
    );
    t.deepEqual(executed, []);
  });

  it('refuses an approval sent after its deadline, before any resume', async (t) => {
    const store = memoryStore();
    const executed: unknown[] = [];
    const wf = program(store, [call('deploy', { target: 'prod' })], executed, { timeout: 30 });
    const first = await wf.start({ goal: 'ship' }, { store });
    const pending = pendingOf(first);
    await delay(60);
    await t.rejects(
      () =>
        wf.signal(
          resolveAgent({
            store,
            runId: first.runId,
            id: 'deployer',
            token: pending.token,
            approved: true,
          }),
        ),
      /timed out/,
    );
    const done = await wf.resume({ store, runId: first.runId });
    t.match(String(done.result), /approval timed out/);
    t.deepEqual(executed, [], 'the late approval did not run the tool');
    t.equal(done.state.waitingOn, undefined);
  });

  it('keeps checkpoint positions when timeout switches between bounded and unbounded', async (t) => {
    for (const [before, after] of [
      ['1h', 'unbounded'],
      ['unbounded', '1h'],
    ] as const) {
      const store = memoryStore();
      const executed: unknown[] = [];
      const turns = [call('deploy', { target: 'prod' }), reply('shipped')];
      const first = await program(store, turns, executed, { timeout: before }).start(
        { goal: 'ship' },
        { store },
      );
      const token = pendingOf(first).token;
      const redeployed = program(store, turns, executed, { timeout: after });
      await redeployed.signal(
        resolveAgent({ store, runId: first.runId, id: 'deployer', token, approved: true }),
      );
      const done = await redeployed.resume({ store, runId: first.runId });
      t.equal(done.status, 'done', `${before} -> ${after}`);
      t.equal(done.result, 'shipped');
      t.deepEqual(executed, [{ target: 'prod' }]);
    }
  });

  it('cancels the agent run when an input request times out', async (t) => {
    const store = memoryStore();
    const wf = program(store, [call('ask', {})], [], { timeout: '30ms' });
    const first = await wf.start({ goal: 'ask' }, { store });
    const pending = pendingOf(first);
    await delay(60);
    const result = await wf.resume({ store, runId: first.runId }).catch((error) => error);
    t.equal(result?.state?.error?.name ?? result?.name, AgentDecisionTimeoutError.name);
    const run = await loadAgentRun(store, pending.runId);
    t.equal(run?.status, 'cancelled');
  });

  it('waits without a deadline when unbounded', async (t) => {
    const store = memoryStore();
    const wf = program(store, [call('ask', {})], [], { timeout: 'unbounded' });
    const first = await wf.start({ goal: 'ask' }, { store });
    t.equal(pendingOf(first).deadline, undefined);
  });

  it('rejects an invalid timeout', async (t) => {
    const store = memoryStore();
    const wf = program(store, [call('ask', {})], [], { timeout: -5 });
    const result = await wf.start({ goal: 'ask' }, { store }).catch((error) => error);
    t.match(String(result?.state?.error?.message ?? result), /positive duration/);
  });

  it('detects a changed tool set when resuming after a deploy', async (t) => {
    const store = memoryStore();
    const executed: unknown[] = [];
    const turns = [call('deploy', { target: 'prod' })];
    const first = await program(store, turns, executed).start({ goal: 'ship' }, { store });
    const token = pendingOf(first).token;
    const redeployed = program(store, turns, executed, { tools: ['ask'] });
    await redeployed.signal(
      resolveAgent({ store, runId: first.runId, id: 'deployer', token, approved: true }),
    );
    const result = await redeployed.resume({ store, runId: first.runId }).catch((error) => error);
    t.equal(result?.state?.error?.name ?? result?.name, AgentWorkflowVersionError.name);
    t.match(String(result?.state?.error?.message ?? result), /changed since/);
    t.deepEqual(executed, []);
  });

  it('detects a changed application version', async (t) => {
    const store = memoryStore();
    const turns = [call('deploy', { target: 'prod' })];
    const first = await program(store, turns, [], { version: '1' }).start(
      { goal: 'ship' },
      { store },
    );
    const result = await program(store, turns, [], { version: '2' })
      .resume({ store, runId: first.runId })
      .catch((error) => error);
    t.match(String(result?.state?.error?.message ?? result), /changed since/);
  });

  it('replays a finished agent after its fingerprint changed', async (t) => {
    const store = memoryStore();
    const build = (firstVersion: string) => {
      const ask = defineTool<Record<string, never>>({
        name: 'ask',
        description: 'Ask a human for input.',
        parameters: v.object({}),
        execute: (_args, ctx) => ctx.suspend({ reason: 'need input' }),
      });
      const done = agent({ model: scriptedModel([reply('first done')]) });
      const asking = agent({
        model: scriptedModel([call('ask', {}), reply('second done')]),
        tools: [ask],
      });
      return workflow({
        id: 'pair',
        async run(ctx) {
          const a = await runAgent(ctx, {
            id: 'first',
            store,
            agent: done,
            input: 'go',
            version: firstVersion,
          });
          const b = await runAgent(ctx, { id: 'second', store, agent: asking, input: 'go' });
          return `${a.text}|${b.text}`;
        },
      });
    };
    const started = await build('1').start(undefined, { store });
    t.equal(started.status, 'waiting');
    const pending = (await pendingAgent({ store, runId: started.runId, id: 'second' }))!;
    const redeployed = build('2');
    await redeployed.signal(
      resolveAgent({ store, runId: started.runId, id: 'second', token: pending.token, value: 'v' }),
    );
    const done = await redeployed.resume({ store, runId: started.runId });
    t.equal(done.status, 'done', 'the finished agent needs no new work, so it is not checked');
    t.equal(done.result, 'first done|second done');
  });

  it('checks the checkpoint format before replaying any other checkpoint', async (t) => {
    const store = memoryStore();
    const first = await program(store, [call('deploy', { target: 'prod' })], []).start(
      { goal: 'ship' },
      { store },
    );
    const state = (await loadWorkflowRun(store, first.runId))!;
    const formatStep = state.steps[0]!;
    t.equal(formatStep.id, `${agentStateKey('deployer')}#format`);
    // An older runtime's run: its later checkpoints use other names.
    await saveWorkflowRun(store, {
      ...state,
      steps: [
        { ...formatStep, result: 0 },
        ...state.steps.slice(1).map((step) => ({ ...step, id: `legacy:${step.id}` })),
      ],
    });
    const result = await program(store, [], [])
      .resume({ store, runId: first.runId })
      .catch((error) => error);
    t.equal(result?.state?.error?.name ?? result?.name, AgentWorkflowVersionError.name);
    t.match(String(result?.state?.error?.message ?? result), /format 0/);
  });

  it('throws when one workflow run drives the same agent id twice', async (t) => {
    const store = memoryStore();
    const wf = program(store, [], [], { twice: true });
    const result = await wf.start({ goal: 'hi' }, { store }).catch((error) => error);
    t.match(String(result?.state?.error?.message ?? result), /already used/);
  });

  it('requires an agent id', async (t) => {
    const store = memoryStore();
    const wf = workflow({
      id: 'bad',
      run: (ctx) =>
        runAgent(ctx, {
          id: '',
          store,
          agent: agent({ model: scriptedModel([]) }),
          input: 'x',
        }),
    });
    const result = await wf.start(undefined, { store }).catch((error) => error);
    t.match(String(result?.state?.error?.message ?? result), /non-empty/);
  });
});
