import { describe, it } from 'fino:test/test';
import {
  SubagentPool,
  deleteSubagentRecords,
  subagentTools,
  type SubagentState,
} from 'fino:ai/subagents';
import { loadConversationThread } from 'fino:ai/session';
import { agent } from 'fino:ai/agent';
import { tool, SuspendSignal, type Tool, type ToolRunContext } from 'fino:ai/tool';
import { ModelStreamImpl } from 'internal:ai/shared';
import { memoryStore, type AtomicStore } from 'fino:store';
import type { GenerateRequest, Model, ModelStream, StreamEvent } from 'fino:ai/model';

/** A scripted model turn: events, a thrown error, or a turn that blocks. */
type Turn = StreamEvent[] | Error | ((req: GenerateRequest) => Promise<StreamEvent[]>);

function queueModel(turns: Turn[]): Model {
  return {
    id: 'queue',
    name: 'queue',
    provider: 'test',
    stream(req: GenerateRequest): ModelStream {
      const next = turns.shift();
      if (next === undefined) throw new Error('queue model ran out of turns');
      const turn: Turn = next;
      async function* events() {
        if (turn instanceof Error) throw turn;
        yield* typeof turn === 'function' ? await turn(req) : turn;
      }
      return new ModelStreamImpl(events());
    },
    async generate() {
      throw new Error('use stream');
    },
  };
}

function reply(text: string): StreamEvent[] {
  return [
    { type: 'text_delta', index: 0, text },
    { type: 'usage', usage: { inputTokens: 2, outputTokens: 3 } },
    { type: 'stop', reason: 'end_turn' },
  ];
}

function call(name: string, args: unknown = {}, id = `${name}-call`): StreamEvent[] {
  return [
    { type: 'tool_call_start', index: 0, id, name },
    { type: 'tool_call_delta', index: 0, json: JSON.stringify(args) },
    { type: 'tool_call_end', index: 0 },
    { type: 'stop', reason: 'tool_use' },
  ];
}

/** A turn that waits until the request aborts (rejecting) or `release()` is called. */
function blocking(): {
  turn: Turn;
  release: (events: StreamEvent[]) => void;
  started: Promise<void>;
} {
  let release!: (events: StreamEvent[]) => void;
  let markStarted!: () => void;
  const started = new Promise<void>((resolve) => (markStarted = resolve));
  const turn = (req: GenerateRequest) =>
    new Promise<StreamEvent[]>((resolve, reject) => {
      markStarted();
      release = resolve;
      req.signal?.addEventListener('abort', () => {
        const error = new Error('aborted');
        error.name = 'AbortError';
        reject(error);
      });
    });
  return { turn, release: (events) => release(events), started };
}

function scripts(byTask: Record<string, Turn[]>, extraTools: Tool[] = []) {
  const built: string[] = [];
  return {
    built,
    buildAgent: (spec: { task: string }, ctx: { id: string; completeTool: Tool }) => {
      built.push(ctx.id);
      const turns = byTask[spec.task];
      if (!turns) throw new Error(`no script for ${spec.task}`);
      return agent({ model: queueModel(turns), tools: [ctx.completeTool, ...extraTools] });
    },
  };
}

const deploy = tool({
  name: 'deploy',
  description: 'Deploys',
  parameters: { type: 'object', properties: {} },
  requiresApproval: true,
  execute: () => {
    deployed++;
    return 'deployed';
  },
});
let deployed = 0;

const ask = tool({
  name: 'ask',
  description: 'Asks the parent',
  parameters: { type: 'object', properties: {} },
  execute: () => {
    throw new SuspendSignal('which branch?');
  },
});

const note = tool({
  name: 'note',
  description: 'Takes a note',
  parameters: { type: 'object', properties: {} },
  execute: () => 'noted',
});

async function settled(pool: SubagentPool, id: string): Promise<SubagentState> {
  await pool.waitForSettled({ ids: [id], includeApprovals: true });
  return pool.status(id);
}

function open(store: AtomicStore, byTask: Record<string, Turn[]>, id = 'parent') {
  const { buildAgent } = scripts(byTask, [deploy, ask, note]);
  return SubagentPool.open({ id, store, buildAgent });
}

describe('SubagentPool lifecycle', () => {
  it('reviews, finalizes, and revives a child on its own thread', async (t) => {
    const store = memoryStore();
    const pool = await open(store, {
      audit: [
        call('subagent_complete', { summary: 'found 2 issues' }),
        reply('audit done'),
        reply('rechecked'),
      ],
    });
    const spawned = await pool.spawn({ task: 'audit' });
    t.equal(spawned.status, 'working');
    t.equal(spawned.name, 'agent-1');
    t.equal(spawned.threadId, 'parent:sa_1');
    const reviewed = await settled(pool, 'sa_1');
    t.equal(reviewed.status, 'awaiting_review');
    t.equal(reviewed.report, 'found 2 issues');
    t.equal(reviewed.text, 'audit done');
    t.equal((await loadConversationThread(store, 'parent:sa_1'))!.runId, reviewed.runId);

    t.equal((await pool.finalize('sa_1')).status, 'done');
    await t.rejects(() => pool.finalize('sa_1'), /only awaiting_review/);

    pool.send('sa_1', 'check again');
    const revived = await settled(pool, 'sa_1');
    t.equal(revived.status, 'awaiting_review', 'a new run reopens a finalized child');
    t.notEqual(revived.runId, reviewed.runId);
    t.equal(revived.report, undefined, "the old run's report does not carry over");
    t.equal(revived.text, 'rechecked');
    const users = (await pool.history('sa_1')).filter(
      (m) => m.role === 'user' && typeof m.content === 'string',
    );
    t.deepEqual(
      users.map((m) => m.content),
      ['audit', 'check again'],
      'the parent plays the user role',
    );
  });

  it('passes tool approvals through and blocks parent sends meanwhile', async (t) => {
    deployed = 0;
    const store = memoryStore();
    const pool = await open(store, {
      approve: [call('deploy'), reply('shipped')],
      reject: [call('deploy'), reply('skipped')],
    });
    await pool.spawn({ task: 'approve' });
    await pool.spawn({ task: 'reject' });
    const waiting = await settled(pool, 'sa_1');
    t.equal(waiting.status, 'awaiting_approval');
    t.equal(waiting.approval!.request.toolName, 'deploy');
    t.equal(pool.active, true, 'a pending approval keeps the pool active');
    const early = await pool
      .waitForSettled({ ids: ['sa_1'], mode: 'any', signal: AbortSignal.timeout(50) })
      .catch((error: Error) => error);
    t.ok(early instanceof Error, 'an approval is not settled for the parent');
    t.throws(() => pool.send('sa_1', 'hurry'), /tool approval/);

    pool.approve('sa_1');
    t.equal((await settled(pool, 'sa_1')).text, 'shipped');
    t.equal(deployed, 1, 'approved tool executed once');
    await settled(pool, 'sa_2');
    pool.reject('sa_2', 'not today');
    t.equal((await settled(pool, 'sa_2')).text, 'skipped');
    t.equal(deployed, 1, 'rejected tool never executed');
    t.throws(() => pool.approve('sa_2'), /no pending approval/);
    t.equal(pool.active, false);
  });

  it('answers a suspended child with send()', async (t) => {
    const store = memoryStore();
    const pool = await open(store, { question: [call('ask'), reply('using main')] });
    await pool.spawn({ task: 'question' });
    const asking = await settled(pool, 'sa_1');
    t.equal(asking.status, 'awaiting_input');
    t.equal(asking.input!.reason, 'which branch?');
    pool.send('sa_1', 'main');
    const answered = await settled(pool, 'sa_1');
    t.equal(answered.status, 'awaiting_review');
    t.equal(answered.runId, asking.runId, 'the suspended run continues');
    t.equal(answered.text, 'using main');
  });

  it('reports failures with and without a checkpoint and revives them', async (t) => {
    const store = memoryStore();
    const pool = await open(store, { flaky: [new Error('model offline'), reply('recovered')] });
    await pool.spawn({ task: 'flaky' });
    const failed = await settled(pool, 'sa_1');
    t.equal(failed.status, 'failed');
    t.equal(failed.error, 'model offline');
    pool.send('sa_1', 'try again');
    t.equal((await settled(pool, 'sa_1')).status, 'awaiting_review');

    await pool.spawn({ task: 'unscripted' });
    const unbuilt = await settled(pool, 'sa_2');
    t.equal(unbuilt.status, 'failed');
    t.equal(unbuilt.error, 'no script for unscripted', 'build failures surface without a run');
    t.equal(unbuilt.runId, undefined);
  });

  it('cancels working and waiting children and refuses mid-run sends', async (t) => {
    const store = memoryStore();
    const hang = blocking();
    const pool = await open(store, { slow: [hang.turn, reply('restarted')], quick: [reply('ok')] });
    await pool.spawn({ task: 'slow' });
    await hang.started;
    t.equal(pool.status('sa_1').status, 'working');
    t.throws(() => pool.send('sa_1', 'faster'), /is working/);
    const cancelled = await pool.cancel('sa_1');
    t.equal(cancelled.status, 'cancelled', 'an aborted run commits a cancelled checkpoint');
    pool.send('sa_1', 'resume');
    t.equal((await settled(pool, 'sa_1')).text, 'restarted');

    await pool.spawn({ task: 'quick' });
    await settled(pool, 'sa_2');
    t.equal(
      (await pool.cancel('sa_2')).status,
      'cancelled',
      'a reviewed child closes as cancelled',
    );
    t.equal((await pool.cancel('sa_2')).status, 'cancelled', 'cancelling twice is harmless');
  });

  it('validates input and unknown ids', async (t) => {
    const pool = await open(memoryStore(), {});
    await t.rejects(() => pool.spawn({ task: ' ' }), /non-empty string/);
    await t.rejects(() => pool.spawn({ task: 'x', name: 3 as never }), /name must be a string/);
    t.throws(() => pool.status('sa_9'), /Unknown subagent: sa_9/);
    t.throws(() => pool.send('sa_9', 'x'), /Unknown subagent/);
    await t.rejects(() => pool.waitForSettled({ ids: ['sa_9'] }), /Unknown subagent/);
    t.deepEqual(await pool.waitForSettled(), [], 'no children resolves at once');
    await t.rejects(
      () => SubagentPool.open({ id: '', store: memoryStore(), buildAgent: () => null as never }),
      /pool id/,
    );
  });

  it('publishes every transition through watch()', async (t) => {
    const pool = await open(memoryStore(), { watched: [call('note'), reply('done')] });
    const seen: string[] = [];
    const unsubscribe = pool.watch().subscribe((children) => {
      const status = children[0]?.status;
      if (status && seen[seen.length - 1] !== status) seen.push(status);
    });
    await pool.spawn({ task: 'watched' });
    await settled(pool, 'sa_1');
    unsubscribe();
    t.deepEqual(seen, ['working', 'awaiting_review']);
  });
});

describe('SubagentPool.open restore', () => {
  it('restores settled children with their tokens, reports, and close markers', async (t) => {
    deployed = 0;
    const store = memoryStore();
    const first = await open(store, {
      gated: [call('deploy'), reply('deployed it')],
      finished: [call('subagent_complete', { summary: 'all clear' }), reply('done')],
      closed: [reply('closed')],
    });
    await first.spawn({ task: 'gated', name: 'gate' });
    await first.spawn({ task: 'finished' });
    await first.spawn({ task: 'closed' });
    await first.waitForSettled({ includeApprovals: true });
    await first.finalize('sa_3');
    const before = first.status();

    const { buildAgent, built } = scripts(
      { gated: [reply('deployed it')], finished: [], closed: [], next: [reply('fourth')] },
      [deploy],
    );
    const reopened = await SubagentPool.open({ id: 'parent', store, buildAgent });
    t.deepEqual(reopened.status(), before, 'state survives a restart unchanged');
    t.deepEqual(built, [], 'settled children are not re-driven');
    t.equal(reopened.status('sa_1').approval!.token, before[0]!.approval!.token);
    t.equal(reopened.status('sa_2').report, 'all clear');
    t.equal(reopened.status('sa_3').status, 'done');

    reopened.approve('sa_1');
    t.equal((await settled(reopened, 'sa_1')).text, 'deployed it');
    t.equal(deployed, 1);
    t.equal((await reopened.spawn({ task: 'next' })).id, 'sa_4', 'ids continue after restore');
  });

  it('re-drives interrupted runs and restarts children with no checkpoint', async (t) => {
    const store = memoryStore();
    const midRun = blocking();
    const beforeStart = blocking();
    const crashed = await open(store, {
      interrupted: [call('note'), midRun.turn],
      unstarted: [beforeStart.turn],
    });
    await crashed.spawn({ task: 'interrupted' });
    await crashed.spawn({ task: 'unstarted' });
    await Promise.all([midRun.started, beforeStart.started]);
    // The first pool is abandoned mid-run, as if its process had exited.
    const reopened = await open(store, {
      interrupted: [reply('resumed after note')],
      unstarted: [reply('started over')],
    });
    const [interrupted, unstarted] = await reopened.waitForSettled();
    t.equal(interrupted!.status, 'awaiting_review');
    t.equal(interrupted!.text, 'resumed after note');
    t.equal(unstarted!.text, 'started over');
    const users = (await reopened.history('sa_2')).filter(
      (m) => m.role === 'user' && typeof m.content === 'string',
    );
    t.equal(users.length, 1, 'the task is delivered once on restart');
    const history = await reopened.history('sa_1');
    t.ok(
      history.some(
        (m) => Array.isArray(m.content) && m.content.some((part) => part.type === 'tool_result'),
      ),
      'the re-driven run keeps the step committed before the crash',
    );
  });

  it('keeps pools with different ids apart', async (t) => {
    const store = memoryStore();
    const a = await open(store, { x: [reply('a')] }, 'thread/a');
    const b = await open(store, { x: [reply('b')] }, 'thread/ab');
    await a.spawn({ task: 'x' });
    await a.waitForSettled();
    t.equal(b.status().length, 0);
    const again = await open(store, {}, 'thread/ab');
    t.equal(again.status().length, 0);
    t.equal((await open(store, {}, 'thread/a')).status().length, 1);
  });
});

describe('deleteSubagentRecords', () => {
  it('forgets one pool and returns its child threads, leaving others alone', async (t) => {
    const store = memoryStore();
    const parent = await open(store, { a: [reply('a')], b: [reply('b')] });
    await parent.spawn({ task: 'a' });
    await parent.spawn({ task: 'b' });
    await parent.waitForSettled();
    const other = await open(store, { c: [reply('c')] }, 'other');
    await other.spawn({ task: 'c' });
    await other.waitForSettled();

    const threads = await deleteSubagentRecords(store, 'parent');
    t.deepEqual(threads, ['parent:sa_1', 'parent:sa_2'], 'oldest first');
    t.ok(await loadConversationThread(store, 'parent:sa_1'), 'threads are left to the caller');
    const { buildAgent, built } = scripts({});
    const reopened = await SubagentPool.open({ id: 'parent', store, buildAgent });
    t.deepEqual(reopened.status(), [], 'a reopened pool starts empty');
    t.deepEqual(built, [], 'nothing is re-driven');
    t.equal((await open(store, {}, 'other')).status().length, 1, 'other pools keep their records');
    t.deepEqual(await deleteSubagentRecords(store, 'parent'), [], 'deleting again is a no-op');
  });

  it('refuses an empty pool id', async (t) => {
    await t.rejects(() => deleteSubagentRecords(memoryStore(), ''), /non-empty string/);
  });
});

describe('subagentTools', () => {
  function ctx(signal = new AbortController().signal): ToolRunContext {
    return {
      signal,
      toolCallId: 'c',
      step: 0,
      runId: 'parent-run',
      messages: [],
    } as unknown as ToolRunContext;
  }

  it('drives a pool and returns recoverable errors', async (t) => {
    const pool = await open(memoryStore(), {
      research: [call('subagent_complete', { summary: 'three options' }), reply('done')],
    });
    const tools = Object.fromEntries(subagentTools(pool).map((x) => [x.name, x]));
    t.deepEqual(Object.keys(tools).sort(), [
      'subagent_cancel',
      'subagent_finalize',
      'subagent_send',
      'subagent_spawn',
      'subagent_status',
      'subagent_wait',
    ]);
    const spawned = await tools.subagent_spawn!.invoke({ task: 'research', name: 'r' }, ctx());
    t.deepEqual(spawned, { content: 'sa_1' });
    const waited = await tools.subagent_wait!.invoke({}, ctx());
    t.equal(waited.content, 'sa_1 (r) [awaiting_review] | report: three options');
    const sendWhileReview = await tools.subagent_finalize!.invoke({ id: 'sa_1' }, ctx());
    t.equal(sendWhileReview.content, 'Finalized sa_1.');
    t.equal(
      (await tools.subagent_status!.invoke({}, ctx())).content,
      'sa_1 (r) [done] | report: three options',
    );
    const unknown = await tools.subagent_send!.invoke({ id: 'sa_7', message: 'hi' }, ctx());
    t.deepEqual(unknown, { content: 'Unknown subagent: sa_7', isError: true });
    const again = await tools.subagent_finalize!.invoke({ id: 'sa_1' }, ctx());
    t.equal(again.isError, true);
  });

  it('stops waiting when the parent call aborts', async (t) => {
    const hang = blocking();
    const pool = await open(memoryStore(), { slow: [hang.turn] });
    const [, , , wait] = subagentTools(pool);
    await pool.spawn({ task: 'slow' });
    const result = await wait!.invoke({}, ctx(AbortSignal.timeout(30)));
    t.equal(result.isError, true);
    await pool.cancel('sa_1');
  });
});
