import { describe, it } from 'fino:test/test';
import {
  commitConversationThread,
  deleteConversationThread,
  loadAgentRun,
  loadConversationThread,
  session,
  type RunState,
  type ThreadState,
} from 'fino:ai/session';
import {
  ThreadRegistry,
  deleteThreadInfo,
  listThreadSummaries,
  loadThreadInfo,
  loadThreadSummary,
  markThreadSeen,
  summarizeAttention,
  threadAttention,
  threadMarker,
  updateThreadInfo,
  type ThreadInfo,
} from 'fino:ai/threads';
import { memoryStore, sqliteStore, type AtomicStore } from 'fino:store';
import { agent } from 'fino:ai/agent';
import { tool } from 'fino:ai/tool';
import { MessageHistory } from 'fino:ai/context';
import { ModelStreamImpl } from 'internal:ai/shared';
import { DiskFileSystem } from 'fino:file';
import type { Model, ModelStream, StreamEvent } from 'fino:ai/model';

type Turn = StreamEvent[] | Error;

/** Model that plays `turns` in order and throws for `Error` entries. */
function queueModel(turns: Turn[]): Model {
  return {
    id: 'queue',
    name: 'queue',
    provider: 'test',
    stream(): ModelStream {
      const next = turns.shift();
      if (next === undefined) throw new Error('queue model ran out of turns');
      const turn: Turn = next;
      async function* events() {
        if (turn instanceof Error) throw turn;
        yield* turn;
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
    { type: 'usage', usage: { inputTokens: 1, outputTokens: 1 } },
    { type: 'stop', reason: 'end_turn' },
  ];
}

function approvalCall(): StreamEvent[] {
  return [
    { type: 'tool_call_start', index: 0, id: 'c1', name: 'deploy' },
    { type: 'tool_call_delta', index: 0, json: '{}' },
    { type: 'tool_call_end', index: 0 },
    { type: 'stop', reason: 'tool_use' },
  ];
}

const deploy = tool({
  name: 'deploy',
  description: 'Deploys the service',
  parameters: { type: 'object', properties: {} },
  requiresApproval: true,
  execute: () => 'deployed',
});

function threadSession(store: AtomicStore, threadId: string, turns: Turn[]) {
  return session({ store, threadId, agent: agent({ model: queueModel(turns), tools: [deploy] }) });
}

async function attentionOf(store: AtomicStore, threadId: string) {
  return (await loadThreadSummary(store, threadId))!.attention;
}

function head(fields: Partial<ThreadState>): ThreadState {
  return { threadId: 't', createdAt: 0, updatedAt: 0, ...fields };
}

function run(runId: string, status: RunState['status']): RunState {
  return {
    runId,
    threadId: 't',
    status,
    stepIndex: 0,
    usage: { inputTokens: 0, outputTokens: 0 },
    scratch: {},
  };
}

describe('fino:ai/session thread run identity', () => {
  it('records the run that committed each head, including forks', async (t) => {
    const store = memoryStore();
    const sess = threadSession(store, 'a', [reply('one'), reply('two'), reply('forked')]);
    const first = await sess.start('first');
    t.equal((await loadConversationThread(store, 'a'))!.runId, first.state.runId);
    const second = await sess.start('second');
    const thread = (await loadConversationThread(store, 'a'))!;
    t.equal(thread.runId, second.state.runId, 'the latest run replaces the head run');
    t.equal(first.state.historyRevisionId === thread.historyRevisionId, false);
    const fork = await sess.fork('branch');
    const forked = (await loadConversationThread(store, fork.state.threadId))!;
    t.equal(forked.runId, fork.state.runId, 'a fork records its own run');
    t.equal((await loadConversationThread(store, 'a'))!.runId, second.state.runId);
  });

  it('omits the run for heads committed without one', async (t) => {
    const store = memoryStore();
    const history = await new MessageHistory().append({ role: 'user', content: 'hi' });
    const saved = await commitConversationThread(store, {
      thread: {
        threadId: 'acp',
        historyRevisionId: history.revisionId,
        createdAt: 1,
        updatedAt: 1,
      },
      history,
      expectedStoreVersion: null,
    });
    t.equal(saved.runId, undefined);
    t.equal((await loadThreadSummary(store, 'acp'))!.attention, 'idle');
  });
});

describe('threadAttention', () => {
  const unseen: ThreadInfo = { threadId: 't', archived: false };

  it('maps the latest run status and seen marker to attention', (t) => {
    const thread = head({ runId: 'r', historyRevisionId: 'h' });
    const seen: ThreadInfo = { ...unseen, seen: { runId: 'r', historyRevisionId: 'h' } };
    t.equal(threadAttention(thread, run('r', 'running'), seen), 'running', 'running ignores seen');
    t.equal(threadAttention(thread, run('r', 'suspended'), seen), 'input', 'input ignores seen');
    t.equal(threadAttention(thread, run('r', 'done'), unseen), 'unread');
    t.equal(threadAttention(thread, run('r', 'cancelled'), unseen), 'unread');
    t.equal(threadAttention(thread, run('r', 'error'), unseen), 'error');
    for (const status of ['done', 'cancelled', 'error'] as const) {
      t.equal(threadAttention(thread, run('r', status), seen), 'idle', `seen ${status} is idle`);
    }
  });

  it('treats a new run on an unchanged revision as unseen', (t) => {
    // A run that fails before appending anything shares its predecessor's revision.
    const info: ThreadInfo = { ...unseen, seen: { runId: 'r1', historyRevisionId: 'h' } };
    const thread = head({ runId: 'r2', historyRevisionId: 'h' });
    t.equal(threadAttention(thread, run('r2', 'error'), info), 'error');
  });

  it('is idle without a run or with a run that does not own the head', (t) => {
    t.equal(threadAttention(head({ historyRevisionId: 'h' }), null, unseen), 'idle');
    t.equal(threadAttention(head({ historyRevisionId: 'h' }), run('r', 'running'), unseen), 'idle');
    t.equal(threadAttention(head({ runId: 'r2' }), run('r1', 'suspended'), unseen), 'idle');
  });
});

describe('summarizeAttention', () => {
  it('folds non-idle attention and skips the excluded thread', (t) => {
    const entry = (
      threadId: string,
      attention: 'running' | 'input' | 'error' | 'unread' | 'idle',
    ) => ({
      thread: head({ threadId }),
      attention,
    });
    const all = [
      entry('a', 'input'),
      entry('b', 'unread'),
      entry('c', 'idle'),
      entry('d', 'error'),
    ];
    t.deepEqual(summarizeAttention(all), {
      running: false,
      input: true,
      error: true,
      unread: true,
    });
    t.deepEqual(summarizeAttention(all, { exclude: 'a' }), {
      running: false,
      input: false,
      error: true,
      unread: true,
    });
    t.deepEqual(summarizeAttention([]), {
      running: false,
      input: false,
      error: false,
      unread: false,
    });
  });
});

describe('fino:ai/threads attention over real sessions', () => {
  it('follows finished, suspended, cancelled, and failed runs', async (t) => {
    const store = memoryStore();
    const sess = threadSession(store, 'a', [
      reply('done'),
      approvalCall(),
      reply('after approval'),
      approvalCall(),
      new Error('model offline'),
    ]);
    await sess.start('hello');
    t.equal(await attentionOf(store, 'a'), 'unread', 'a finished run is unread');
    await markThreadSeen(store, 'a');
    t.equal(await attentionOf(store, 'a'), 'idle', 'seen clears it');

    const suspended = await sess.start('deploy');
    t.equal(suspended.status, 'suspended');
    t.equal(await attentionOf(store, 'a'), 'input');
    await markThreadSeen(store, 'a');
    t.equal(await attentionOf(store, 'a'), 'input', 'seen does not answer a suspension');
    await sess.approveTool(suspended.state.suspendedOn!.token);
    t.equal(await attentionOf(store, 'a'), 'unread', 'the resumed run finished unseen');

    await sess.start('deploy again');
    await sess.cancel();
    t.equal(await attentionOf(store, 'a'), 'unread', 'a cancelled run is unread');
    await markThreadSeen(store, 'a');

    await t.rejects(() => sess.start('fail'), /model offline/);
    const failed = (await loadThreadSummary(store, 'a'))!;
    t.equal(failed.attention, 'error');
    t.equal(failed.run!.status, 'error');
    await markThreadSeen(store, 'a', threadMarker(failed.thread));
    t.equal(await attentionOf(store, 'a'), 'idle');
  });

  it('keeps a commit that lands after display unread', async (t) => {
    const store = memoryStore();
    const sess = threadSession(store, 'a', [reply('one'), reply('two')]);
    await sess.start('one');
    const displayed = (await loadThreadSummary(store, 'a'))!;
    await sess.start('two');
    await markThreadSeen(store, 'a', threadMarker(displayed.thread));
    t.equal(await attentionOf(store, 'a'), 'unread');
    await updateThreadInfo(store, 'a', { seen: null });
    t.equal((await loadThreadInfo(store, 'a')).seen, undefined, 'null clears the marker');
  });

  it('restores identical attention from a reopened store', async (t) => {
    const path = `/tmp/fino-threads-test-${Math.floor(Math.random() * 1e9)}.db`;
    const fs = new DiskFileSystem();
    try {
      let store = await sqliteStore({ path });
      await threadSession(store, 'done', [reply('ok')]).start('x');
      await threadSession(store, 'waiting', [approvalCall()]).start('deploy');
      await threadSession(store, 'seen', [reply('ok')]).start('x');
      await markThreadSeen(store, 'seen');
      await updateThreadInfo(store, 'seen', { title: 'Seen', archived: true });
      const before = await listThreadSummaries(store, { archived: 'all' });
      await store.close();
      store = await sqliteStore({ path });
      try {
        const after = await listThreadSummaries(store, { archived: 'all' });
        t.deepEqual(
          after.map((s) => [s.thread.threadId, s.attention, s.info]),
          before.map((s) => [s.thread.threadId, s.attention, s.info]),
        );
        const byId = Object.fromEntries(after.map((s) => [s.thread.threadId, s.attention]));
        t.deepEqual(byId, { done: 'unread', waiting: 'input', seen: 'idle' });
      } finally {
        await store.close();
      }
    } finally {
      await fs.unlink(path).catch(() => {});
    }
  });
});

describe('fino:ai/threads metadata records', () => {
  async function seeded(...ids: string[]) {
    const store = memoryStore();
    for (const id of ids) {
      await threadSession(store, id, [reply(id)]).start(id);
      // Distinct millisecond timestamps keep the newest-first order independent of ids.
      await new Promise((resolve) => setTimeout(resolve, 2));
    }
    return store;
  }

  it('defaults, sets, clears, and validates fields', async (t) => {
    const store = await seeded('a');
    t.deepEqual(await loadThreadInfo(store, 'a'), { threadId: 'a', archived: false });
    t.deepEqual(await updateThreadInfo(store, 'a', { title: 'Loader flake' }), {
      threadId: 'a',
      title: 'Loader flake',
      archived: false,
    });
    await updateThreadInfo(store, 'a', { archived: true });
    t.deepEqual(await loadThreadInfo(store, 'a'), {
      threadId: 'a',
      title: 'Loader flake',
      archived: true,
    });
    await updateThreadInfo(store, 'a', { title: null });
    t.equal((await loadThreadInfo(store, 'a')).title, undefined);
    const invalid: [unknown, RegExp][] = [
      [null, /must be an object/],
      [{ title: '' }, /non-empty string/],
      [{ title: 3 }, /non-empty string/],
      [{ archived: 'yes' }, /boolean/],
      [{ seen: 'h' }, /seen marker must be an object/],
      [{ seen: { runId: 1 } }, /runId must be a string/],
    ];
    for (const [change, pattern] of invalid) {
      await t.rejects(() => updateThreadInfo(store, 'a', change as never), pattern);
    }
    await t.rejects(() => updateThreadInfo(store, 'missing', { title: 'x' }), /not found/);
    await t.rejects(() => markThreadSeen(store, 'missing'), /not found/);
    t.equal(await loadThreadSummary(store, 'missing'), null);
  });

  it('keeps concurrent changes to different fields', async (t) => {
    const store = await seeded('a');
    await Promise.all([
      updateThreadInfo(store, 'a', { title: 'Concurrent' }),
      updateThreadInfo(store, 'a', { archived: true }),
      markThreadSeen(store, 'a'),
    ]);
    const info = await loadThreadInfo(store, 'a');
    t.equal(info.title, 'Concurrent');
    t.equal(info.archived, true);
    t.ok(info.seen?.runId, 'seen marker persisted');
  });

  it('does not touch the thread head or its store version', async (t) => {
    const store = await seeded('a');
    const before = (await loadConversationThread(store, 'a'))!;
    await updateThreadInfo(store, 'a', { title: 'Renamed', archived: true });
    await markThreadSeen(store, 'a');
    const after = (await loadConversationThread(store, 'a'))!;
    t.deepEqual(after, before, 'an adapter holding the old version can still commit');
  });

  it('lists active, archived, or all threads newest first and ignores orphans', async (t) => {
    const store = await seeded('old', 'mid', 'new');
    await updateThreadInfo(store, 'mid', { archived: true });
    const ids = async (archived?: boolean | 'all') =>
      (await listThreadSummaries(store, archived === undefined ? {} : { archived })).map(
        (s) => s.thread.threadId,
      );
    t.deepEqual(await ids(), ['new', 'old']);
    t.deepEqual(await ids(true), ['mid']);
    t.deepEqual(await ids('all'), ['new', 'mid', 'old']);
    const summary = (await listThreadSummaries(store))[0]!;
    t.equal(summary.run?.runId, summary.thread.runId, 'summaries carry the head run');
    t.equal((await loadAgentRun(store, summary.thread.runId!))!.status, 'done');

    await deleteConversationThread(store, 'mid');
    t.deepEqual(await ids('all'), ['new', 'old'], 'orphaned info is ignored');
    t.equal(await deleteThreadInfo(store, 'mid'), true);
    t.equal(await deleteThreadInfo(store, 'mid'), false);
  });

  it('collocates store-bound thread operations on ThreadRegistry', async (t) => {
    const store = await seeded('alpha', 'beta');
    const registry = new ThreadRegistry(store);
    const updated = await registry.updateInfo('alpha', { title: 'Alpha thread' });
    t.equal(updated.title, 'Alpha thread');
    t.equal((await registry.loadInfo('alpha')).title, 'Alpha thread');

    const beforeSeen = await registry.loadSummary('alpha');
    t.equal(beforeSeen?.attention, 'unread');
    t.deepEqual(await registry.summarizeAttention({ exclude: 'beta' }), {
      running: false,
      input: false,
      error: false,
      unread: true,
    });

    await registry.markSeen('alpha');
    const afterSeen = await registry.loadSummary('alpha');
    t.equal(afterSeen?.attention, 'idle');
    t.deepEqual(await registry.summarizeAttention({ exclude: 'beta' }), {
      running: false,
      input: false,
      error: false,
      unread: false,
    });

    await registry.updateInfo('beta', { archived: true });
    t.deepEqual(
      (await registry.listSummaries()).map((s) => s.thread.threadId),
      ['alpha'],
    );
    t.deepEqual(
      (await registry.listSummaries({ archived: true })).map((s) => s.thread.threadId),
      ['beta'],
    );
    t.equal(await registry.deleteInfo('beta'), true);
    t.equal(await registry.deleteInfo('beta'), false);
  });
});
