/**
 * fino:commands/code — the `fino code` coding agent.
 *
 * `fino code "<prompt>"` runs one turn of the Fino coding agent against the
 * current directory and streams the answer. The agent reads, searches, and
 * edits files under the project root, runs commands in the sandboxed shell,
 * and fans work out to sub-agents; a turn ends only once the sub-agents it
 * started have been reviewed.
 *
 * Conversations persist in `.fino/code/sessions.db` under the project root.
 * `--continue` resumes the most recent session, `--thread <id>` a specific
 * one, `fino code sessions` lists them, and `fino code sessions show [id]`
 * prints one as a Markdown (or `--json`) transcript. Continuing first finishes
 * anything the previous process left behind: a run interrupted mid-step, a
 * pending approval, or sub-agents still awaiting review.
 *
 * ## Modes
 *
 * - default (`build`): file edits and shell commands ask for approval. On a
 *   terminal each one is confirmed; without one they are rejected and the
 *   agent is told to continue without them.
 * - `--plan`: read-only tools only; the agent researches and writes a plan.
 * - `--auto`: edits and commands run without asking.
 *
 * The model comes from `--model`/`--provider`, then `FINO_CODE_MODEL`, with
 * credentials from `ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, or
 * `OPENAI_BASE_URL` for an OpenAI-compatible server.
 *
 * `--max-cost <usd>` caps what this invocation spends across the agent and
 * its sub-agents: the model call that would exceed it fails and ends the
 * turn. Spend is priced from the model's own `pricing` (local models are
 * free) or `fino:ai/context`'s `PRICING`, so a model neither prices is
 * refused rather than counted as free.
 *
 * Besides the file tools and `shell`, the agent gets Fino's own commands as
 * tools: `docs_search` and `docs_show` over the project's `fino doc build`
 * index, `fino_lint`, and (outside `--plan`) `fino_fmt`, `fino_test` and
 * `fino_bench`, all under the same sandbox as `shell`.
 *
 * ```sh
 * fino code "why does the h2 test time out?"
 * fino code --auto --continue "apply the fix and run the tests"
 * fino code sessions
 * fino code sessions show
 * ```
 */
import { join } from '../file/path.ts';
import { DiskFileSystem } from 'fino:file';
import { cwd, env } from '../process.ts';
import { stdinIsTTY, stdoutIsTTY } from 'fino:tty';
import { Task, type TaskContext, type TaskJsonValue } from '../task.ts';
import { sqliteStore, type SqliteStore } from 'fino:store';
import type { AgentEvent } from 'fino:ai/runtime';
import type { CodeEngine, TurnResult } from 'internal:commands/code/engine';

interface CodeInput {
  prompt?: string[] | undefined;
  model?: string | undefined;
  provider?: string | undefined;
  plan?: boolean | undefined;
  auto?: boolean | undefined;
  continue?: boolean | undefined;
  thread?: string | undefined;
  'max-cost'?: number | undefined;
}

const NON_INTERACTIVE_REJECTION =
  'not approved: fino code is running without a terminal; rerun with --auto to allow it';

async function ensureDirectory(fs: DiskFileSystem, path: string): Promise<void> {
  try {
    await fs.mkdir(path);
  } catch (error) {
    const stat = await fs.stat(path).catch(() => null);
    if (!stat?.isDirectory()) throw error;
  }
}

function storePath(root: string): string {
  return join(root, '.fino', 'code', 'sessions.db').toString();
}

/** Open, creating if needed, the project's store at `<root>/.fino/code/sessions.db`. */
async function openStore(root: string): Promise<SqliteStore> {
  const fs = new DiskFileSystem();
  await ensureDirectory(fs, join(root, '.fino').toString());
  await ensureDirectory(fs, join(root, '.fino', 'code').toString());
  return sqliteStore({ path: storePath(root) });
}

async function projectRoot(ctx: TaskContext): Promise<string> {
  return new DiskFileSystem().realpath(ctx.cwd ?? cwd());
}

function write(ctx: TaskContext, text: string): void | Promise<void> {
  if (ctx.writer.mode === 'text') return ctx.writer.writeText(text);
}

async function emitJson<T extends TaskJsonValue>(ctx: TaskContext, value: T): Promise<T> {
  if (ctx.writer.mode === 'json') await ctx.writer.writeJson(value);
  return value;
}

/** One-line call summary for logs; never used to ask for approval. */
function summarizeCall(name: string, args: unknown): string {
  const json = JSON.stringify(args ?? {});
  return `${name} ${json.length > 200 ? `${json.slice(0, 199)}…` : json}`;
}

async function storeExists(root: string): Promise<boolean> {
  return new DiskFileSystem()
    .stat(storePath(root))
    .then(() => true)
    .catch(() => false);
}

const showCommand = new Task({
  name: 'show',
  description: 'Print the transcript of a fino code session',
  outputMode: 'both',
  run: async function runSessionsShowCommand(raw: unknown, ctx) {
    const input = (raw ?? {}) as { id?: string };
    const root = await projectRoot(ctx);
    if (!(await storeExists(root))) throw new Error('fino code: no sessions yet');
    const { isCodeThread, listCodeSessions, listSubagentThreads, loadCodeHistory } =
      await import('internal:commands/code/engine');
    const { renderTranscript, transcriptEntries } =
      await import('internal:commands/code/transcript');
    const { loadThreadSummary } = await import('fino:ai/threads');
    const store = await sqliteStore({ path: storePath(root) });
    try {
      const id = input.id ?? (await listCodeSessions(store))[0]?.thread.threadId;
      if (id === undefined) throw new Error('fino code: no sessions yet');
      const summary = isCodeThread(id) ? await loadThreadSummary(store, id) : null;
      if (summary === null) throw new Error(`fino code: no session ${id}`);
      const entries = transcriptEntries(await loadCodeHistory(store, id));
      const subagents = await Promise.all(
        (await listSubagentThreads(store, id)).map(async (threadId) => ({
          id: threadId.slice(id.length + 1),
          entries: transcriptEntries(await loadCodeHistory(store, threadId)),
        })),
      );
      const title = summary.info.title ?? '';
      const updatedAt = new Date(summary.thread.updatedAt).toISOString();
      if (ctx.writer.mode === 'json') {
        return emitJson(ctx, {
          command: 'code sessions show',
          ok: true,
          id,
          title,
          updatedAt,
          // Stored history is plain JSON; `args` is only typed as unknown.
          entries: entries as unknown as TaskJsonValue,
          subagents: subagents as unknown as TaskJsonValue,
        });
      }
      const sections = [
        `# ${title === '' ? id : title}`,
        `Session ${id} · updated ${updatedAt.slice(0, 16).replace('T', ' ')}`,
        entries.length > 0 ? renderTranscript(entries) : '_No messages yet._',
      ];
      for (const child of subagents) {
        sections.push(`## Sub-agent ${child.id}`, renderTranscript(child.entries));
      }
      return `${sections.join('\n\n')}\n`;
    } finally {
      await store.close();
    }
  },
  cli: {
    usage: 'fino code sessions show [id]',
    positionals: [
      {
        name: 'id',
        type: 'string',
        description: 'Session id (default: the most recent session)',
      },
    ],
  },
});

const sessionsCommand = new Task({
  name: 'sessions',
  description: 'List fino code sessions in this project',
  outputMode: 'both',
  run: async function runSessionsCommand(raw: unknown, ctx) {
    const input = (raw ?? {}) as { archived?: boolean };
    const { listCodeSessions } = await import('internal:commands/code/engine');
    const root = await projectRoot(ctx);
    if (!(await storeExists(root))) {
      return ctx.writer.mode === 'json'
        ? emitJson(ctx, { command: 'code sessions', ok: true, sessions: [] })
        : 'No sessions yet.';
    }
    const store = await sqliteStore({ path: storePath(root) });
    try {
      const sessions = (await listCodeSessions(store, { archived: input.archived === true })).map(
        (summary) => ({
          id: summary.thread.threadId,
          title: summary.info.title ?? '',
          updatedAt: new Date(summary.thread.updatedAt).toISOString(),
          attention: summary.attention,
        }),
      );
      if (ctx.writer.mode === 'json')
        return emitJson(ctx, { command: 'code sessions', ok: true, sessions });
      if (sessions.length === 0) {
        return input.archived ? 'No archived sessions.' : 'No sessions yet.';
      }
      const lines = sessions.map(
        (s) =>
          `${s.id}  ${s.updatedAt.slice(0, 16).replace('T', ' ')}  ${s.attention.padEnd(7)}  ${s.title}`,
      );
      return `${lines.join('\n')}\n\nContinue one with: fino code --thread <id> "<prompt>"\nRead one with: fino code sessions show <id>`;
    } finally {
      await store.close();
    }
  },
  cli: {
    usage: 'fino code sessions [--archived]',
    options: [
      { flags: '--archived', type: 'boolean', description: 'List archived sessions instead' },
    ],
  },
  children: [showCommand],
});

async function settleApprovals(
  engine: CodeEngine,
  turn: TurnResult,
  ctx: TaskContext,
  onEvent: (event: AgentEvent) => void,
): Promise<TurnResult> {
  let current = turn;
  while (current.status === 'suspended' && current.approvals.length > 0) {
    const approval = current.approvals[0]!;
    const who = approval.agent === 'main' ? '' : `${approval.agent}: `;
    const { toolName, args } = approval.request;
    let approved = false;
    if (ctx.prompt?.isInteractive) {
      // Show the complete arguments: a truncated summary could hide what is approved.
      await write(ctx, `\n${who}${toolName} ${JSON.stringify(args ?? {}, null, 2)}\n`);
      approved = await ctx.prompt.confirm({
        label: `Allow ${who}${toolName}?`,
        defaultValue: false,
      });
    } else {
      await write(ctx, `\n[rejected ${who}${summarizeCall(toolName, args)}]\n`);
    }
    current = await engine.decide(
      approval,
      approved
        ? { approved: true }
        : {
            approved: false,
            reason: ctx.prompt?.isInteractive ? 'the user declined' : NON_INTERACTIVE_REJECTION,
          },
      { onEvent, signal: ctx.signal },
    );
  }
  return current;
}

/** Run one `fino code` turn against the current directory. */
const command = new Task({
  name: 'code',
  description: 'Run the Fino coding agent for one turn',
  outputMode: 'both',
  run: async function runCodeCommand(raw: unknown, ctx) {
    const input = (raw ?? {}) as CodeInput;
    if (input.plan && input.auto) throw new TypeError('fino code: --plan and --auto conflict');
    const prompt = (input.prompt ?? []).join(' ').trim();
    const json = ctx.writer.mode === 'json';
    const interactive = prompt === '';
    if (interactive && (json || !stdinIsTTY || !stdoutIsTTY)) {
      throw new TypeError(
        'fino code: give a prompt, or run without one on a terminal for the interactive interface',
      );
    }
    const {
      CodeEngine,
      archiveCodeSession,
      deleteCodeSession,
      renameCodeSession,
      createCodeModel,
      createCodeModelCatalog,
      createCostBudget,
      listCodeSessions,
      requirePricedModel,
    } = await import('internal:commands/code/engine');
    const root = await projectRoot(ctx);
    const model = createCodeModel({ model: input.model, provider: input.provider, env });
    const budget =
      input['max-cost'] === undefined ? undefined : createCostBudget(input['max-cost'], model);
    const store = await openStore(root);
    try {
      let threadId = input.thread;
      if (threadId === undefined && input.continue) {
        threadId = (await listCodeSessions(store))[0]?.thread.threadId;
      }
      const mode = input.plan ? 'plan' : input.auto ? 'auto' : 'build';
      const base = {
        cwd: root,
        store,
        model,
        resolveModel: (id: string) => {
          const resolved = createCodeModel({ model: id, env });
          return budget === undefined ? resolved : requirePricedModel(resolved);
        },
        ...(budget !== undefined ? { budget } : {}),
        mode,
      } as const;
      if (interactive) {
        const { runCodeTui } = await import('internal:commands/code/tui');
        await runCodeTui({
          modelName: model.name,
          models: createCodeModelCatalog({ env, priced: budget !== undefined }),
          sessions: {
            list: (archived) => listCodeSessions(store, { archived }),
            rename: (id, title) => renameCodeSession(store, id, title),
            archive: (id, archived) => archiveCodeSession(store, id, archived),
            delete: (id) => deleteCodeSession(store, id),
          },
          ...(threadId !== undefined ? { threadId } : {}),
          open: (id, onSubagentEvent) =>
            CodeEngine.open({
              ...base,
              onSubagentEvent,
              ...(id !== undefined ? { threadId: id } : {}),
            }),
        });
        return '';
      }
      const engine = await CodeEngine.open({
        ...base,
        ...(threadId !== undefined ? { threadId } : {}),
        onSubagentEvent: (id, event) => {
          if (!json && event.type === 'tool_start' && !event.awaitingApproval) {
            void write(ctx, `\n[${id}: ${event.name}]\n`);
          }
        },
      });
      let streamed = '';
      const onEvent = (event: AgentEvent): void => {
        if (event.type === 'model_event' && event.event.type === 'text_delta') {
          streamed += event.event.text;
          if (!json) void write(ctx, event.event.text);
        } else if (event.type === 'tool_start' && !event.awaitingApproval && !json) {
          void write(ctx, `\n[${event.name}]\n`);
        }
      };
      const hooks = { onEvent, signal: ctx.signal };
      const recovered = await engine.recover(hooks);
      if (recovered) await settleApprovals(engine, recovered, ctx, onEvent);
      streamed = '';
      const turn = await settleApprovals(engine, await engine.runTurn(prompt, hooks), ctx, onEvent);
      if (json) {
        return emitJson(ctx, {
          command: 'code',
          ok: turn.status === 'done',
          status: turn.status,
          threadId: engine.threadId,
          text: turn.text ?? streamed,
          ...(turn.error !== undefined ? { error: turn.error } : {}),
        });
      }
      await write(ctx, '\n');
      if (turn.status !== 'done') {
        const why = turn.error ?? turn.reason ?? turn.status;
        throw new Error(`fino code: the turn ended ${turn.status}: ${why}`);
      }
      return '';
    } finally {
      await store.close();
    }
  },
  cli: {
    usage: 'fino code [options] [prompt...]',
    options: [
      { flags: '--model', type: 'string', description: 'Model id (default: FINO_CODE_MODEL)' },
      { flags: '--provider', type: 'string', description: 'Provider: anthropic or openai' },
      { flags: '--plan', type: 'boolean', description: 'Read-only tools; produce a plan' },
      { flags: '--auto', type: 'boolean', description: 'Run edits and commands without asking' },
      { flags: '--continue', type: 'boolean', description: 'Continue the most recent session' },
      { flags: '--thread', type: 'string', description: 'Continue the session with this id' },
      {
        flags: '--max-cost',
        type: 'number',
        description: 'Stop once this run has spent this many US dollars (priced models only)',
      },
    ],
    positionals: [
      {
        name: 'prompt',
        type: 'string',
        multiple: true,
        description: 'What to ask the agent; omit on a terminal for the interactive interface',
      },
    ],
  },
  children: [sessionsCommand],
});

export { command as default };
