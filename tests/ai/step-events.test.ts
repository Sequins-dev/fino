/** Agent events from durable, step-at-a-time execution: `step()`, approvals, and `Session`. */
import { describe, it } from 'fino:test/test';
import { agent } from 'fino:ai/agent';
import { tool } from 'fino:ai/tool';
import type { AgentEvent } from 'fino:ai/runtime';
import { Session, loadAgentRun, session } from 'fino:ai/session';
import { SubagentPool } from 'fino:ai/subagents';
import { memoryStore } from 'fino:store';
import { ModelStreamImpl } from 'internal:ai/shared';
import type { Model, ModelStream, StreamEvent } from 'fino:ai/model';

function queueModel(turns: StreamEvent[][]): Model {
  return {
    id: 'queue',
    name: 'queue',
    provider: 'test',
    stream(): ModelStream {
      const turn = turns.shift();
      if (!turn) throw new Error('queue model ran out of turns');
      return new ModelStreamImpl(
        (async function* () {
          yield* turn;
        })(),
      );
    },
    async generate() {
      throw new Error('use stream');
    },
  };
}

function reply(...chunks: string[]): StreamEvent[] {
  return [
    ...chunks.map((text) => ({ type: 'text_delta' as const, index: 0, text })),
    { type: 'usage', usage: { inputTokens: 1, outputTokens: 1 } },
    { type: 'stop', reason: 'end_turn' },
  ];
}

function call(name: string, id = `${name}-1`): StreamEvent[] {
  return [
    { type: 'tool_call_start', index: 0, id, name },
    { type: 'tool_call_delta', index: 0, json: '{}' },
    { type: 'tool_call_end', index: 0 },
    { type: 'stop', reason: 'tool_use' },
  ];
}

const lookup = tool({
  name: 'lookup',
  description: 'Looks something up',
  parameters: { type: 'object', properties: {} },
  execute: () => 'found',
});

const deploy = tool({
  name: 'deploy',
  description: 'Deploys',
  parameters: { type: 'object', properties: {} },
  requiresApproval: true,
  execute: () => 'deployed',
});

/** Compact event trace: text is joined, tool events keep name and outcome. */
function trace(events: AgentEvent[]): string[] {
  const out: string[] = [];
  for (const event of events) {
    if (event.type === 'model_event' && event.event.type === 'text_delta') {
      const last = out[out.length - 1];
      if (last?.startsWith('text:')) out[out.length - 1] = last + event.event.text;
      else out.push(`text:${event.event.text}`);
    } else if (event.type === 'tool_start') {
      out.push(`start:${event.name}${event.awaitingApproval ? ' (approval)' : ''}`);
    } else if (event.type === 'tool_result') {
      out.push(`result:${event.name}=${String(event.result)}${event.isError ? ' (error)' : ''}`);
    }
  }
  return out;
}

describe('step() agent events', () => {
  it('reports streamed text and tool activity to state.onEvent', async (t) => {
    const events: AgentEvent[] = [];
    const bot = agent({
      model: queueModel([call('lookup'), reply('it ', 'is found')]),
      tools: [lookup],
    });
    let r = await bot.step({
      messages: [{ role: 'user', content: 'look it up' }],
      stepIndex: 0,
      usage: { inputTokens: 0, outputTokens: 0 },
      onEvent: (event) => events.push(event),
    });
    t.equal(typeof r.state.onEvent, 'function', 'the observer carries into the next state');
    r = await bot.step(r.state);
    t.equal(r.done, true);
    t.deepEqual(trace(events), ['start:lookup', 'result:lookup=found', 'text:it is found']);
    t.ok(
      events.some((event) => event.type === 'step_start') &&
        events.some((event) => event.type === 'step_end'),
      'step boundaries are reported',
    );
  });

  it('stays silent without an observer', async (t) => {
    const bot = agent({ model: queueModel([reply('quiet')]) });
    const r = await bot.step({
      messages: [{ role: 'user', content: 'hi' }],
      stepIndex: 0,
      usage: { inputTokens: 0, outputTokens: 0 },
    });
    t.equal(r.done, true);
    t.equal(r.state.onEvent, undefined);
  });
});

describe('Session onEvent', () => {
  it('reports a run through suspension, approval, and rejection', async (t) => {
    const store = memoryStore();
    const events: AgentEvent[] = [];
    const sess = session({
      store,
      agent: agent({
        model: queueModel([
          call('deploy'),
          reply('shipped'),
          call('deploy', 'deploy-2'),
          reply('held'),
        ]),
        tools: [deploy],
      }),
      onEvent: (event) => events.push(event),
    });
    const first = await sess.start('ship it');
    t.equal(first.status, 'suspended');
    t.deepEqual(trace(events), ['start:deploy (approval)'], 'the gated call is announced');
    await sess.approveTool(first.state.suspendedOn!.token);
    t.deepEqual(trace(events), [
      'start:deploy (approval)',
      'start:deploy',
      'result:deploy=deployed',
      'text:shipped',
    ]);
    events.length = 0;
    const second = await sess.start('again');
    await sess.rejectTool(second.state.suspendedOn!.token, 'not now');
    t.deepEqual(trace(events), [
      'start:deploy (approval)',
      'result:deploy=Tool call rejected: not now (error)',
      'text:held',
    ]);
    const stored = await loadAgentRun(store, second.runId);
    t.equal('onEvent' in (stored as object), false, 'events never reach the checkpoint');
  });

  it('reports only live events for a run resumed after a restart', async (t) => {
    const store = memoryStore();
    const model = queueModel([call('deploy'), reply('after restart')]);
    const first = await session({ store, agent: agent({ model, tools: [deploy] }) }).start('go');
    const events: AgentEvent[] = [];
    await Session.approveSuspended({
      store,
      agent: agent({ model, tools: [deploy] }),
      runId: first.runId,
      resumeToken: first.state.suspendedOn!.token,
      onEvent: (event) => events.push(event),
    });
    t.deepEqual(trace(events), ['start:deploy', 'result:deploy=deployed', 'text:after restart']);
  });
});

describe('SubagentPool onEvent', () => {
  it('tags each child event with the child id', async (t) => {
    const seen: string[] = [];
    const scripts: Record<string, StreamEvent[][]> = {
      a: [reply('from a')],
      b: [call('lookup'), reply('from b')],
    };
    const pool = await SubagentPool.open({
      id: 'events',
      store: memoryStore(),
      buildAgent: (spec, ctx) =>
        agent({ model: queueModel(scripts[spec.task]!), tools: [ctx.completeTool, lookup] }),
      onEvent: (id, event) => {
        if (event.type === 'tool_start') seen.push(`${id}:start:${event.name}`);
        if (event.type === 'model_event' && event.event.type === 'text_delta') {
          seen.push(`${id}:text:${event.event.text}`);
        }
      },
    });
    await pool.spawn({ task: 'a' });
    await pool.spawn({ task: 'b' });
    await pool.waitForSettled();
    t.deepEqual(
      seen.filter((entry) => entry.startsWith('sa_1')),
      ['sa_1:text:from a'],
    );
    t.deepEqual(
      seen.filter((entry) => entry.startsWith('sa_2')),
      ['sa_2:start:lookup', 'sa_2:text:from b'],
    );
  });
});
