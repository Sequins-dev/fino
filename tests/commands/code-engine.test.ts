/** `fino code` engine: turns, approvals, modes, sub-agent settlement, and recovery. */
import { describe, it } from 'fino:test/test';
import type { GenerateRequest, Model, ModelMessage, ModelStream, StreamEvent } from 'fino:ai/model';
import { loadConversationThread, loadAgentRun } from 'fino:ai/session';
import { loadThreadSummary } from 'fino:ai/threads';
import { DiskFileSystem } from 'fino:file';
import { Process, pid } from 'fino:process';
import { memoryStore } from 'fino:store';
import { ModelStreamImpl } from 'internal:ai/shared';
import { PRICING } from 'fino:ai/context';
import { fakeOpenAI, textChunks } from './code-test-helpers.ts';
import {
  CodeEngine,
  CodeSessionStore,
  MAX_SETTLEMENT_RUNS,
  createCodeModel,
  createCodeModelCatalog,
  archiveCodeSession,
  deleteCodeSession,
  renameCodeSession,
  createCostBudget,
  isCodeThread,
  requirePricedModel,
  listCodeSessions,
  listSubagentThreads,
  loadCodeHistory,
  type CodeEngineOptions,
} from 'internal:commands/code/engine';

const fs = new DiskFileSystem();
const decoder = new TextDecoder();

type Seat = 'parent' | 'child';

interface Seen {
  seat: Seat;
  tools: string[];
  messages: ModelMessage[];
}

type Script = (request: GenerateRequest, call: number) => StreamEvent[] | Promise<StreamEvent[]>;

function systemText(request: GenerateRequest): string {
  const system = request.system;
  if (typeof system === 'string') return system;
  return (system ?? []).map((part) => part.text).join('');
}

/** A model that answers parent and sub-agent requests from separate scripts. */
function routedModel(scripts: { parent: Script; child?: Script }): { model: Model; seen: Seen[] } {
  const seen: Seen[] = [];
  const calls = { parent: 0, child: 0 };
  const model: Model = {
    id: 'scripted',
    name: 'scripted',
    provider: 'test',
    stream(request: GenerateRequest): ModelStream {
      const seat: Seat = systemText(request).includes('You are a sub-agent') ? 'child' : 'parent';
      seen.push({
        seat,
        tools: (request.tools ?? []).map((tool) => tool.name).sort(),
        messages: structuredClone(request.messages),
      });
      const script = seat === 'child' ? scripts.child : scripts.parent;
      if (!script) throw new Error(`no ${seat} script`);
      const turn = script(request, calls[seat]++);
      return new ModelStreamImpl(
        (async function* () {
          yield* await turn;
        })(),
      );
    },
    async generate() {
      throw new Error('use stream');
    },
  };
  return { model, seen };
}

function reply(text: string): StreamEvent[] {
  return [
    { type: 'text_delta', index: 0, text },
    { type: 'usage', usage: { inputTokens: 1, outputTokens: 1 } },
    { type: 'stop', reason: 'end_turn' },
  ];
}

function call(name: string, args: unknown, id = `${name}-call`): StreamEvent[] {
  return [
    { type: 'tool_call_start', index: 0, id, name },
    { type: 'tool_call_delta', index: 0, json: JSON.stringify(args) },
    { type: 'tool_call_end', index: 0 },
    { type: 'stop', reason: 'tool_use' },
  ];
}

/** Steps through `turns` in order, then fails loudly. */
function sequence(...turns: StreamEvent[][]): Script {
  return (_request, index) => {
    const turn = turns[index];
    if (!turn) throw new Error(`script ran out of turns at ${index}`);
    return turn;
  };
}

function lastUserText(messages: ModelMessage[]): string {
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i]!;
    if (message.role !== 'user') continue;
    if (typeof message.content === 'string') return message.content;
    return JSON.stringify(message.content);
  }
  return '';
}

async function workspace(): Promise<{ root: string; done: () => Promise<void> }> {
  const base = await fs.realpath('/tmp');
  const root = `${base}/fino-code-engine-${pid}-${Math.floor(Math.random() * 1e9)}`;
  await fs.mkdir(root);
  return {
    root,
    done: async () => {
      const rm = new Process('/bin/rm', ['-rf', root]);
      rm.stdin.close();
      await rm.wait();
    },
  };
}

async function exists(path: string): Promise<boolean> {
  return fs
    .stat(path)
    .then(() => true)
    .catch(() => false);
}

async function withEngine(
  options: Omit<CodeEngineOptions, 'cwd' | 'store'> & Partial<CodeEngineOptions>,
  check: (engine: CodeEngine, root: string) => Promise<void>,
): Promise<void> {
  const ws = await workspace();
  try {
    const engine = await CodeEngine.open({ cwd: ws.root, store: memoryStore(), ...options });
    await check(engine, ws.root);
  } finally {
    await ws.done();
  }
}

describe('createCodeModel', () => {
  it('chooses the provider from the id, then from credentials', (t) => {
    const both = { ANTHROPIC_API_KEY: 'a', OPENAI_API_KEY: 'o' };
    t.equal(createCodeModel({ model: 'claude-sonnet-4-5', env: both }).provider, 'anthropic');
    t.equal(createCodeModel({ model: 'gpt-4o-mini', env: both }).provider, 'openai');
    t.equal(createCodeModel({ env: both }).provider, 'anthropic', 'Anthropic is preferred');
    t.equal(createCodeModel({ env: { OPENAI_API_KEY: 'o' } }).provider, 'openai');
    t.equal(
      createCodeModel({ env: { ...both, FINO_CODE_MODEL: 'gpt-4o' } }).name,
      'gpt-4o',
      'FINO_CODE_MODEL supplies the id',
    );
    t.equal(
      createCodeModel({ model: 'local-coder', env: { OPENAI_BASE_URL: 'http://127.0.0.1:1/v1' } })
        .provider,
      'openai',
      'a base URL alone is an OpenAI-compatible server',
    );
    t.equal(
      createCodeModel({ model: 'claude-x', provider: 'openai', env: both }).provider,
      'openai',
      'an explicit provider wins',
    );
  });

  it('refuses unknown providers and missing credentials', (t) => {
    t.throws(() => createCodeModel({ env: {} }), /no model provider configured/);
    t.throws(
      () => createCodeModel({ provider: 'gemini', env: { OPENAI_API_KEY: 'o' } }),
      /unknown provider/,
    );
    t.throws(
      () => createCodeModel({ model: 'claude-x', env: { OPENAI_API_KEY: 'o' } }),
      /ANTHROPIC_API_KEY is not set/,
    );
    t.throws(
      () => createCodeModel({ model: 'gpt-4o', env: { ANTHROPIC_API_KEY: 'a' } }),
      /OPENAI_API_KEY or OPENAI_BASE_URL is not set/,
    );
  });
});

describe('CodeEngine turns', () => {
  it('runs a turn on a new titled thread and marks it seen', async (t) => {
    const store = memoryStore();
    const { model } = routedModel({ parent: sequence(reply('All good.')) });
    await withEngine({ model, store }, async (engine) => {
      t.ok(isCodeThread(engine.threadId), engine.threadId);
      const turn = await engine.runTurn('Check the build\nand report back');
      t.deepEqual(turn, { status: 'done', approvals: [], text: 'All good.' });
      const summary = await loadThreadSummary(store, engine.threadId);
      t.equal(summary?.info.title, 'Check the build');
      t.equal(summary?.attention, 'idle', 'the person saw the answer');
      t.deepEqual(
        (await listCodeSessions(store)).map((s) => s.thread.threadId),
        [engine.threadId],
      );
    });
  });

  it('truncates long titles and keeps the first one', async (t) => {
    const store = memoryStore();
    const { model } = routedModel({ parent: sequence(reply('one'), reply('two')) });
    await withEngine({ model, store }, async (engine) => {
      await engine.runTurn('x'.repeat(100));
      await engine.runTurn('a later question');
      const title = (await loadThreadSummary(store, engine.threadId))?.info.title ?? '';
      t.equal(title.length, 60);
      t.ok(title.endsWith('…'));
    });
  });

  it('refuses a thread id that is not a fino code session', async (t) => {
    const { model } = routedModel({ parent: sequence() });
    await t.rejects(
      () => CodeEngine.open({ cwd: '/tmp', store: memoryStore(), model, threadId: 'other' }),
      /not a fino code session id/,
    );
    await t.rejects(
      () => CodeEngine.open({ cwd: '/tmp', store: memoryStore(), model, threadId: 'code-a:sa_1' }),
      /not a fino code session id/,
    );
  });

  it('reports a failed parent run as an error turn', async (t) => {
    const { model } = routedModel({
      parent: () => {
        throw new Error('provider exploded');
      },
    });
    await withEngine({ model }, async (engine) => {
      const turn = await engine.runTurn('hello');
      t.equal(turn.status, 'error');
      t.ok(turn.error?.includes('provider exploded'), turn.error);
    });
  });
});

describe('CodeEngine cancellation', () => {
  it('ends an aborted turn as cancelled', async (t) => {
    const { model } = routedModel({
      parent: (request) =>
        new Promise<StreamEvent[]>((_resolve, reject) => {
          request.signal?.addEventListener('abort', () => reject(request.signal!.reason), {
            once: true,
          });
        }),
    });
    await withEngine({ model }, async (engine) => {
      const abortSoon = (): AbortSignal => {
        const controller = new AbortController();
        setTimeout(() => controller.abort(), 10);
        return controller.signal;
      };
      const turn = await engine.runTurn('wait forever', { signal: abortSoon() });
      t.deepEqual(turn, { status: 'cancelled', approvals: [] });
      const next = await engine.runTurn('next', { signal: abortSoon() });
      t.equal(next.status, 'cancelled', 'a cancelled turn does not block the next one');
    });
  });
});

describe('CodeEngine modes and approvals', () => {
  it('offers read-only tools in plan mode', async (t) => {
    const { model, seen } = routedModel({ parent: sequence(reply('plan')) });
    await withEngine({ model, mode: 'plan' }, async (engine) => {
      await engine.runTurn('plan it');
      t.deepEqual(seen[0]!.tools, [
        'docs_search',
        'docs_show',
        'fino_lint',
        'list_files',
        'read_file',
        'search_files',
        'subagent_cancel',
        'subagent_finalize',
        'subagent_send',
        'subagent_spawn',
        'subagent_status',
        'subagent_wait',
      ]);
    });
  });

  it('suspends a build-mode write for approval and applies it once approved', async (t) => {
    const { model } = routedModel({
      parent: sequence(call('write_file', { path: 'a.txt', content: 'alpha' }), reply('wrote it')),
    });
    await withEngine({ model }, async (engine, root) => {
      const turn = await engine.runTurn('write a');
      t.equal(turn.status, 'suspended');
      t.equal(turn.approvals.length, 1);
      t.equal(turn.approvals[0]!.agent, 'main');
      t.equal(turn.approvals[0]!.request.toolName, 'write_file');
      t.notOk(await exists(`${root}/a.txt`), 'nothing is written before approval');
      await t.rejects(() => engine.runTurn('another'), /waiting on an approval/);
      const done = await engine.decide(turn.approvals[0]!, { approved: true });
      t.deepEqual(done, { status: 'done', approvals: [], text: 'wrote it' });
      t.equal(decoder.decode(await fs.readFile(`${root}/a.txt`)), 'alpha');
      await t.rejects(
        () => engine.decide(turn.approvals[0]!, { approved: true }),
        /no parent approval/,
      );
    });
  });

  it('tells the model why a rejected call did not run', async (t) => {
    const { model, seen } = routedModel({
      parent: sequence(call('write_file', { path: 'b.txt', content: 'beta' }), reply('skipped')),
    });
    await withEngine({ model }, async (engine, root) => {
      const turn = await engine.runTurn('write b');
      const done = await engine.decide(turn.approvals[0]!, {
        approved: false,
        reason: 'not today',
      });
      t.equal(done.status, 'done');
      t.notOk(await exists(`${root}/b.txt`));
      t.ok(lastUserText(seen[1]!.messages).includes('not today'));
    });
  });

  it('runs writes without asking in auto mode', async (t) => {
    const { model } = routedModel({
      parent: sequence(call('write_file', { path: 'c.txt', content: 'gamma' }), reply('done')),
    });
    await withEngine({ model, mode: 'auto' }, async (engine, root) => {
      const turn = await engine.runTurn('write c');
      t.equal(turn.status, 'done');
      t.equal(decoder.decode(await fs.readFile(`${root}/c.txt`)), 'gamma');
    });
  });

  it('streams parent events to the turn hooks', async (t) => {
    const { model } = routedModel({
      parent: sequence(call('list_files', {}), reply('listed')),
    });
    await withEngine({ model, mode: 'auto' }, async (engine) => {
      const names: string[] = [];
      let text = '';
      await engine.runTurn('list', {
        onEvent: (event) => {
          if (event.type === 'tool_start') names.push(event.name);
          if (event.type === 'model_event' && event.event.type === 'text_delta') {
            text += event.event.text;
          }
        },
      });
      t.deepEqual(names, ['list_files']);
      t.equal(text, 'listed');
    });
  });
});

describe('CodeEngine sub-agent settlement', () => {
  it('waits for sub-agents and continues the parent with their reports', async (t) => {
    const store = memoryStore();
    const childEvents: string[] = [];
    const { model, seen } = routedModel({
      parent: sequence(
        call('subagent_spawn', { task: 'survey the tests', name: 'surveyor' }),
        reply('Spawned a surveyor.'),
        call('subagent_finalize', { id: 'sa_1' }),
        reply('The survey is in.'),
      ),
      child: sequence(call('subagent_complete', { summary: 'found 3 suites' }), reply('reported')),
    });
    await withEngine(
      {
        model,
        store,
        onSubagentEvent: (id, event) => {
          if (event.type === 'tool_start') childEvents.push(`${id}:${event.name}`);
        },
      },
      async (engine) => {
        const turn = await engine.runTurn('survey');
        t.deepEqual(turn, { status: 'done', approvals: [], text: 'The survey is in.' });
        const settlement = seen.filter((s) => s.seat === 'parent')[2]!;
        const message = lastUserText(settlement.messages);
        t.ok(message.startsWith('[subagent settlement]'), message);
        t.ok(message.includes('sa_1 (surveyor) [awaiting_review] found 3 suites'), message);
        t.deepEqual(
          engine.subagents().map((s) => s.status),
          ['done'],
        );
        t.deepEqual(childEvents, ['sa_1:subagent_complete']);
        t.deepEqual(
          (await listCodeSessions(store)).map((s) => s.thread.threadId),
          [engine.threadId],
          'sub-agent threads are not sessions',
        );
        const children = await listSubagentThreads(store, engine.threadId);
        t.deepEqual(children, [`${engine.threadId}:sa_1`], 'the sub-agent thread is found');
        const childHistory = JSON.stringify(await loadCodeHistory(store, children[0]!));
        t.ok(childHistory.includes('survey the tests'), childHistory);
        t.deepEqual(await listSubagentThreads(store, 'code-unknown'), []);
        t.deepEqual(await loadCodeHistory(store, 'code-unknown'), []);
      },
    );
  });

  it('does not prompt again for a review the parent declined to act on', async (t) => {
    const { model, seen } = routedModel({
      parent: sequence(
        call('subagent_spawn', { task: 't' }),
        reply('spawned'),
        reply('ignoring it'),
      ),
      child: sequence(call('subagent_complete', { summary: 's' }), reply('ok')),
    });
    await withEngine({ model }, async (engine) => {
      const turn = await engine.runTurn('go');
      t.equal(turn.text, 'ignoring it');
      t.equal(seen.filter((s) => s.seat === 'parent').length, 3);
      t.deepEqual(
        engine.subagents().map((s) => s.status),
        ['awaiting_review'],
      );
    });
  });

  it('surfaces a sub-agent approval and resumes settlement after the decision', async (t) => {
    const { model, seen } = routedModel({
      parent: sequence(
        call('subagent_spawn', { task: 'write d' }),
        reply('delegated'),
        call('subagent_finalize', { id: 'sa_1' }),
        reply('d is written'),
      ),
      child: sequence(
        call('write_file', { path: 'd.txt', content: 'delta' }),
        call('subagent_complete', { summary: 'wrote d' }),
        reply('ok'),
      ),
    });
    await withEngine({ model }, async (engine, root) => {
      const turn = await engine.runTurn('delegate d');
      t.equal(turn.status, 'suspended');
      t.deepEqual(
        turn.approvals.map((a) => [a.agent, a.request.toolName]),
        [['sa_1', 'write_file']],
      );
      const childTools = seen.find((s) => s.seat === 'child')!.tools;
      t.ok(childTools.includes('write_file') && childTools.includes('subagent_complete'));
      t.ok(!childTools.includes('subagent_spawn'), 'sub-agents cannot spawn sub-agents');
      const done = await engine.decide(turn.approvals[0]!, { approved: true });
      t.deepEqual(done, { status: 'done', approvals: [], text: 'd is written' });
      t.equal(decoder.decode(await fs.readFile(`${root}/d.txt`)), 'delta');
    });
  });

  it('keeps sub-agents read-only in plan mode whatever they ask for', async (t) => {
    const { model, seen } = routedModel({
      parent: sequence(
        call('subagent_spawn', { task: 'look', readOnly: false }),
        reply('spawned'),
        reply('fine'),
      ),
      child: sequence(call('subagent_complete', { summary: 'looked' }), reply('ok')),
    });
    await withEngine({ model, mode: 'plan' }, async (engine) => {
      await engine.runTurn('plan');
      const childTools = seen.find((s) => s.seat === 'child')!.tools;
      t.deepEqual(childTools, [
        'docs_search',
        'docs_show',
        'fino_lint',
        'list_files',
        'read_file',
        'search_files',
        'subagent_complete',
      ]);
    });
  });

  it('resolves a sub-agent model through resolveModel and reports failures', async (t) => {
    const asked: string[] = [];
    const child = routedModel({
      parent: sequence(),
      child: sequence(call('subagent_complete', { summary: 'via other model' }), reply('ok')),
    });
    const { model, seen } = routedModel({
      parent: sequence(
        call('subagent_spawn', { task: 'a', model: 'other' }),
        call('subagent_spawn', { task: 'b', model: 'missing' }, 'spawn-2'),
        reply('spawned two'),
        reply('reviewed'),
      ),
    });
    await withEngine(
      {
        model,
        resolveModel: (id) => {
          asked.push(id);
          if (id === 'missing') throw new Error('no such model');
          return child.model;
        },
      },
      async (engine) => {
        const turn = await engine.runTurn('two');
        t.equal(turn.status, 'done');
        t.deepEqual(asked.sort(), ['missing', 'other']);
        const message = lastUserText(seen.filter((s) => s.seat === 'parent')[3]!.messages);
        t.ok(message.includes('sa_1 (agent-1) [awaiting_review] via other model'), message);
        t.ok(message.includes('sa_2 (agent-2) [failed] no such model'), message);
      },
    );
  });

  it('fails a named sub-agent model when no resolver is configured', async (t) => {
    const { model } = routedModel({
      parent: sequence(call('subagent_spawn', { task: 'a', model: 'x' }), reply('s'), reply('r')),
    });
    await withEngine({ model }, async (engine) => {
      await engine.runTurn('go');
      t.equal(engine.subagents()[0]!.status, 'failed');
      t.ok(engine.subagents()[0]!.error?.includes('cannot resolve sub-agent model "x"'));
    });
  });

  it(`stops continuing after ${MAX_SETTLEMENT_RUNS} settlement runs`, async (t) => {
    // The parent keeps sending the sub-agent back to work, so every settlement
    // run produces another report to review.
    const { model, seen } = routedModel({
      parent: (_request, index) => {
        if (index === 0) return call('subagent_spawn', { task: 'loop' });
        if (index % 2 === 0)
          return call('subagent_send', { id: 'sa_1', message: 'again' }, `send-${index}`);
        return reply(index === 1 ? 'spawned' : 'sent');
      },
      child: (_request, index) =>
        index % 2 === 0
          ? call('subagent_complete', { summary: `round ${index / 2}` }, `done-${index}`)
          : reply('ok'),
    });
    await withEngine({ model }, async (engine) => {
      const turn = await engine.runTurn('loop');
      t.equal(turn.status, 'done');
      t.equal(
        seen.filter((s) => s.seat === 'parent').length,
        2 + MAX_SETTLEMENT_RUNS * 2,
        'the first run plus the capped settlement runs, two steps each',
      );
      t.equal(engine.subagents()[0]!.status, 'awaiting_review');
    });
  });
});

describe('CodeEngine recovery', () => {
  it('returns null when the thread has nothing unfinished', async (t) => {
    const store = memoryStore();
    const { model } = routedModel({ parent: sequence(reply('done')) });
    await withEngine({ model, store }, async (engine, root) => {
      t.equal(await engine.recover(), null, 'a new thread');
      await engine.runTurn('hi');
      const again = await CodeEngine.open({ cwd: root, store, model, threadId: engine.threadId });
      t.equal(await again.recover(), null, 'a finished thread');
    });
  });

  it('re-surfaces a pending approval in a new process', async (t) => {
    const store = memoryStore();
    const first = routedModel({
      parent: sequence(call('write_file', { path: 'e.txt', content: 'epsilon' })),
    });
    const second = routedModel({ parent: sequence(reply('finished after restart')) });
    await withEngine({ model: first.model, store }, async (engine, root) => {
      const turn = await engine.runTurn('write e');
      t.equal(turn.status, 'suspended');
      const reopened = await CodeEngine.open({
        cwd: root,
        store,
        model: second.model,
        threadId: engine.threadId,
      });
      const recovered = await reopened.recover();
      t.equal(recovered?.status, 'suspended');
      t.equal(recovered?.approvals[0]?.token, turn.approvals[0]!.token);
      const done = await reopened.decide(recovered!.approvals[0]!, { approved: true });
      t.equal(done.text, 'finished after restart');
      t.equal(decoder.decode(await fs.readFile(`${root}/e.txt`)), 'epsilon');
    });
  });

  it('re-drives a parent run interrupted mid-turn', async (t) => {
    const store = memoryStore();
    const hung = routedModel({
      parent: (_request, index) =>
        index === 0 ? call('list_files', {}) : new Promise<StreamEvent[]>(() => {}),
    });
    const resumed = routedModel({ parent: sequence(reply('recovered')) });
    await withEngine({ model: hung.model, store, mode: 'auto' }, async (engine, root) => {
      void engine.runTurn('list then answer');
      for (let i = 0; i < 100; i++) {
        const thread = await loadConversationThread(store, engine.threadId);
        const run = thread?.runId ? await loadAgentRun(store, thread.runId) : null;
        if (run?.status === 'running' && run.stepIndex > 0) break;
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      const reopened = await CodeEngine.open({
        cwd: root,
        store,
        model: resumed.model,
        mode: 'auto',
        threadId: engine.threadId,
      });
      const turn = await reopened.recover();
      t.deepEqual(turn, { status: 'done', approvals: [], text: 'recovered' });
      t.ok(
        JSON.stringify(resumed.seen[0]!.messages).includes('list_files'),
        'the re-driven run continues from the committed tool step',
      );
    });
  });

  it('resumes settlement for sub-agents left awaiting review', async (t) => {
    const store = memoryStore();
    const first = routedModel({
      parent: sequence(call('subagent_spawn', { task: 'x' }), reply('spawned'), reply('later')),
      child: sequence(call('subagent_complete', { summary: 'x done' }), reply('ok')),
    });
    await withEngine({ model: first.model, store }, async (engine, root) => {
      await engine.runTurn('spawn');
      t.equal(engine.subagents()[0]!.status, 'awaiting_review');
      const second = routedModel({
        parent: sequence(call('subagent_finalize', { id: 'sa_1' }), reply('accepted')),
      });
      const reopened = await CodeEngine.open({
        cwd: root,
        store,
        model: second.model,
        threadId: engine.threadId,
      });
      const turn = await reopened.recover();
      t.equal(turn?.text, 'accepted');
      t.ok(lastUserText(second.seen[0]!.messages).includes('x done'));
      t.equal(reopened.subagents()[0]!.status, 'done');
    });
  });
});

describe('CodeEngine spend limit', () => {
  const PRICED = 'claude-haiku-4-5';
  /** `events` reporting `inputTokens` of usage, which `PRICED` bills at $1 per million. */
  function costing(inputTokens: number, events: StreamEvent[]): StreamEvent[] {
    const usage: StreamEvent = { type: 'usage', usage: { inputTokens, outputTokens: 0 } };
    return [
      ...events.filter((event) => event.type !== 'usage' && event.type !== 'stop'),
      usage,
      events.at(-1)!,
    ];
  }
  function priced(model: Model): Model {
    return { ...model, name: PRICED };
  }

  it('validates the limit and refuses a model it cannot price', (t) => {
    const { model } = routedModel({ parent: sequence() });
    for (const bad of [0, -1, Number.NaN, Number.POSITIVE_INFINITY, '1' as never]) {
      t.throws(() => createCostBudget(bad, priced(model)), /positive number/, String(bad));
    }
    t.throws(() => createCostBudget(1, model), /cannot price model "scripted"/);
    t.throws(() => requirePricedModel(model), /claude-haiku-4-5/, 'names the priced models');
    t.equal(requirePricedModel(priced(model)).name, PRICED);
    const selfPriced = { ...model, pricing: { inputPer1M: 0, outputPer1M: 0 } };
    t.equal(requirePricedModel(selfPriced), selfPriced, 'model-provided pricing counts');
    t.equal(createCostBudget(2.5, priced(model)).snapshot().limits.usd, 2.5);
  });

  it('fails the model call that would exceed the limit and ends the turn', async (t) => {
    const { model, seen } = routedModel({
      parent: sequence(costing(2_000_000, call('list_files', {})), reply('unreachable')),
    });
    const budget = createCostBudget(1, priced(model));
    await withEngine({ model: priced(model), budget }, async (engine) => {
      const turn = await engine.runTurn('look around');
      t.equal(turn.status, 'error');
      t.match(turn.error ?? '', /budget exhausted: usd/);
      t.equal(seen.length, 1, 'the over-limit call is never made');
      t.ok(budget.snapshot().usedUsd >= 2, 'the first call is charged');
    });
  });

  it('shares one limit between the agent and its sub-agents', async (t) => {
    const { model, seen } = routedModel({
      parent: sequence(call('subagent_spawn', { task: 'expensive survey' }), reply('spawned')),
      child: sequence(
        costing(2_000_000, call('subagent_complete', { summary: 'costly' })),
        reply('reported'),
      ),
    });
    const budget = createCostBudget(1, priced(model));
    await withEngine({ model: priced(model), budget }, async (engine) => {
      const turn = await engine.runTurn('survey');
      t.equal(turn.status, 'error', JSON.stringify(turn));
      t.match(turn.error ?? '', /budget exhausted: usd/);
      t.equal(seen.filter((s) => s.seat === 'child').length, 1, 'the sub-agent was charged');
      t.ok(
        seen.filter((s) => s.seat === 'parent').length <= 2,
        'the parent cannot continue past the shared limit',
      );
    });
  });
});

describe('CodeEngine model switching', () => {
  it('runs the next turn on the new model with the same conversation', async (t) => {
    const first = routedModel({ parent: sequence(reply('from the first model')) });
    const second = routedModel({ parent: sequence(reply('from the second model')) });
    await withEngine({ model: first.model }, async (engine) => {
      t.equal(engine.model, first.model);
      t.equal((await engine.runTurn('one')).text, 'from the first model');
      engine.setModel(second.model);
      t.equal(engine.model, second.model);
      t.equal((await engine.runTurn('two')).text, 'from the second model');
      t.equal(first.seen.length, 1, 'the first model is not called again');
      const history = JSON.stringify(second.seen[0]!.messages);
      t.ok(history.includes('from the first model'), 'the history carries over');
    });
  });

  it('continues a suspended approval on the model switched to', async (t) => {
    const first = routedModel({
      parent: sequence(call('write_file', { path: 'a.txt', content: 'alpha' })),
    });
    const second = routedModel({ parent: sequence(reply('finished on the second')) });
    await withEngine({ model: first.model }, async (engine) => {
      const turn = await engine.runTurn('write a');
      t.equal(turn.status, 'suspended');
      engine.setModel(second.model);
      const done = await engine.decide(turn.approvals[0]!, { approved: true });
      t.equal(done.text, 'finished on the second');
    });
  });

  it('gives sub-agents that name no model the current one', async (t) => {
    const first = routedModel({ parent: sequence(reply('unused')) });
    const second = routedModel({
      parent: sequence(
        call('subagent_spawn', { task: 'look around' }),
        reply('Spawned.'),
        call('subagent_finalize', { id: 'sa_1' }),
        reply('Done.'),
      ),
      child: sequence(call('subagent_complete', { summary: 'looked' }), reply('reported')),
    });
    await withEngine({ model: first.model }, async (engine) => {
      engine.setModel(second.model);
      t.equal((await engine.runTurn('delegate')).text, 'Done.');
      t.ok(
        second.seen.some((s) => s.seat === 'child'),
        'the sub-agent ran on the new model',
      );
      t.equal(first.seen.length, 0);
    });
  });

  it('refuses something that is not a model', async (t) => {
    const { model } = routedModel({ parent: sequence() });
    await withEngine({ model }, async (engine) => {
      t.throws(() => engine.setModel(null as unknown as Model), /needs a model/);
      t.equal(engine.model, model, 'the model is unchanged');
    });
  });
});

describe('createCodeModelCatalog', () => {
  it('lists configured providers, caches, refreshes and builds listed models', async (t) => {
    const server = fakeOpenAI([textChunks('hi')], { models: ['local-a', 'local-b'] });
    try {
      const catalog = createCodeModelCatalog({ env: { OPENAI_BASE_URL: server.url } });
      const listed = await catalog.list();
      t.deepEqual(
        listed.models.map((info) => `${info.provider}/${info.id}`),
        ['openai/local-a', 'openai/local-b'],
      );
      t.deepEqual(listed.errors, []);
      await catalog.list();
      t.equal(server.listings(), 1, 'the listing is cached');
      await catalog.list(true);
      t.equal(server.listings(), 2, 'refresh lists again');
      const model = await catalog.create('local-b', 'openai');
      t.equal(model.name, 'local-b');
      const unlisted = await catalog.create('not-listed');
      t.equal(unlisted.name, 'not-listed', 'an unlisted id resolves like --model');
    } finally {
      await server.close();
    }
  });

  it('reports a provider whose listing fails instead of failing', async (t) => {
    const server = fakeOpenAI([]);
    try {
      const catalog = createCodeModelCatalog({ env: { OPENAI_BASE_URL: server.url } });
      const listed = await catalog.list();
      t.deepEqual(listed.models, []);
      t.equal(listed.errors.length, 1);
      t.match(listed.errors[0]!, /^openai: .*model listing/);
    } finally {
      await server.close();
    }
  });

  it('offers and builds only priced models under a spend limit', async (t) => {
    const priced = Object.keys(PRICING)[0]!;
    const server = fakeOpenAI([], { models: [priced, 'unpriced-model'] });
    try {
      const catalog = createCodeModelCatalog({
        env: { OPENAI_BASE_URL: server.url },
        priced: true,
      });
      t.deepEqual(
        (await catalog.list()).models.map((info) => info.id),
        [priced],
      );
      t.equal((await catalog.create(priced, 'openai')).name, priced, 'a listed priced model');
      await t.rejects(() => catalog.create('unpriced-model'), /cannot price/);
    } finally {
      await server.close();
    }
  });

  it('lists nothing when no provider is configured', async (t) => {
    t.deepEqual(await createCodeModelCatalog({ env: {} }).list(), { models: [], errors: [] });
  });
});

describe('fino code session management', () => {
  it('renames, clears, archives and restores a session', async (t) => {
    const store = memoryStore();
    const { model } = routedModel({ parent: sequence(reply('ok')) });
    await withEngine({ model, store }, async (engine) => {
      await engine.runTurn('first title');
      const id = engine.threadId;
      await renameCodeSession(store, id, '  Loader rewrite  ');
      t.equal((await loadThreadSummary(store, id))?.info.title, 'Loader rewrite');
      await renameCodeSession(store, id, '   ');
      t.equal((await loadThreadSummary(store, id))?.info.title, undefined, 'empty clears');
      await archiveCodeSession(store, id, true);
      t.deepEqual(await listCodeSessions(store), []);
      t.deepEqual(
        (await listCodeSessions(store, { archived: true })).map((s) => s.thread.threadId),
        [id],
      );
      await archiveCodeSession(store, id, false);
      t.deepEqual(
        (await listCodeSessions(store)).map((s) => s.thread.threadId),
        [id],
      );
    });
  });

  it('deletes a session with its sub-agents, leaving other sessions', async (t) => {
    const store = memoryStore();
    const { model } = routedModel({
      parent: sequence(
        call('subagent_spawn', { task: 'look around' }),
        reply('Spawned.'),
        call('subagent_finalize', { id: 'sa_1' }),
        reply('Done.'),
        reply('Other session.'),
      ),
      child: sequence(call('subagent_complete', { summary: 'looked' }), reply('reported')),
    });
    const ws = await workspace();
    try {
      const doomed = await CodeEngine.open({ cwd: ws.root, store, model });
      await doomed.runTurn('delegate');
      const kept = await CodeEngine.open({ cwd: ws.root, store, model });
      await kept.runTurn('keep me');
      t.deepEqual(await listSubagentThreads(store, doomed.threadId), [`${doomed.threadId}:sa_1`]);

      t.equal(await deleteCodeSession(store, doomed.threadId), true);
      t.deepEqual(
        (await listCodeSessions(store)).map((s) => s.thread.threadId),
        [kept.threadId],
      );
      t.deepEqual(await listSubagentThreads(store, doomed.threadId), []);
      t.equal(await loadConversationThread(store, doomed.threadId), null);
      t.equal(await deleteCodeSession(store, doomed.threadId), false, 'already gone');
      const reopened = await CodeEngine.open({
        cwd: ws.root,
        store,
        model,
        threadId: doomed.threadId,
      });
      t.deepEqual(reopened.subagents(), [], 'no sub-agent records survive');
    } finally {
      await ws.done();
    }
  });

  it('refuses ids that are not fino code sessions', async (t) => {
    const store = memoryStore();
    await t.rejects(() => renameCodeSession(store, 'other-thread', 'x'), /not a fino code session/);
    await t.rejects(() => archiveCodeSession(store, 'code-a:sa_1', true), /not a fino code/);
    await t.rejects(() => deleteCodeSession(store, 'ticket-42'), /not a fino code session/);
  });

  it('supports CodeSessionStore class methods directly', async (t) => {
    const store = memoryStore();
    const sessions = new CodeSessionStore(store);
    const { model } = routedModel({ parent: sequence(reply('hello')) });
    await withEngine({ model, store }, async (engine) => {
      await engine.runTurn('store class test');
      const id = engine.threadId;
      t.deepEqual(
        (await sessions.list()).map((s) => s.thread.threadId),
        [id],
      );
      t.ok((await sessions.loadHistory(id)).length >= 2);
      t.deepEqual(await sessions.listSubagentThreads(id), []);
      await sessions.rename(id, 'Renamed via class');
      t.equal((await loadThreadSummary(store, id))?.info.title, 'Renamed via class');
      await sessions.archive(id, true);
      t.deepEqual(await sessions.list(), []);
      t.deepEqual(
        (await sessions.list({ archived: true })).map((s) => s.thread.threadId),
        [id],
      );
      t.equal(await sessions.delete(id), true);
      t.equal(await sessions.delete(id), false);
    });
  });
});
