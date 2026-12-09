import { describe, it } from 'fino:test/test';
import { agent } from 'fino:ai/agent';
import { Session } from 'fino:ai/session';
import type { GenerateRequest, Model, ModelStream, StreamEvent } from 'fino:ai/model';
import {
  agentSignalName,
  agentStateKey,
  resolveAgent,
  runAgent,
  type PendingAgentSuspension,
} from 'fino:ai/agent-workflow';
import { defineTool } from 'internal:ai/define-tool';
import { ModelStreamImpl } from 'internal:ai/shared';
import { memoryStore, type AtomicStore } from 'fino:store';
import { v } from 'fino:validate';
import { workflow } from 'fino:workflow';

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
function program(store: AtomicStore, turns: StreamEvent[][], executed: unknown[]) {
  return programParts(store, turns, executed).wf;
}

function programParts(store: AtomicStore, turns: StreamEvent[][], executed: unknown[]) {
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
  const bot = agent({ model: scriptedModel(turns), tools: [deploy, ask] });
  const wf = workflow({
    id: 'release',
    async run(ctx, input: { goal: string }) {
      const result = await runAgent(ctx, { id: 'deployer', store, agent: bot, input: input.goal });
      return result.text ?? null;
    },
  });
  return { wf, bot };
}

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
      agentSignalName('deployer'),
    );
    const pending = first.state.state[agentStateKey('deployer')] as PendingAgentSuspension;
    t.equal((pending.payload as { toolName?: string }).toolName, 'deploy');
    t.ok(pending.token && pending.runId, 'the pending suspension is visible in the state bag');
    t.deepEqual(executed, []);

    // A new program instance stands in for a restarted process.
    const restarted = program(store, turns, executed);
    await restarted.signal(
      resolveAgent({ store, runId: first.runId, id: 'deployer', approved: true }),
    );
    const done = await restarted.resume({ store, runId: first.runId });
    t.equal(done.status, 'done');
    t.match(String(done.result), /deployed prod/);
    t.deepEqual(executed, [{ target: 'prod' }]);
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
    const pending = first.state.state[agentStateKey('deployer')] as PendingAgentSuspension;
    t.equal(pending.reason, 'need a version');
    t.deepEqual(pending.payload, { field: 'version' });
    await wf.signal(resolveAgent({ store, runId: first.runId, id: 'deployer', value: '1.2.0' }));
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
    await wf.signal(resolveAgent({ store, runId: first.runId, id: 'deployer', approved: true }));
    const done = await wf.resume({ store, runId: first.runId });
    t.equal(done.status, 'done');
    t.match(String(done.result), /deployed prod/);
    t.deepEqual(outOfBand, [{ target: 'prod' }]);
    t.deepEqual(executed, [], 'the workflow did not re-run the approved tool');
  });

  it('fails the workflow on a decision of the wrong kind', async (t) => {
    const store = memoryStore();
    const wf = program(store, [call('deploy', { target: 'prod' })], []);
    const first = await wf.start({ goal: 'ship' }, { store });
    await wf.signal(resolveAgent({ store, runId: first.runId, id: 'deployer', value: 'oops' }));
    const result = await wf.resume({ store, runId: first.runId }).catch((error) => error);
    t.match(String(result?.state?.error?.message ?? result), /tool approval decision/);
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
