/**
 * internal:commands/code/tui — the interactive `fino code` terminal interface.
 *
 * The interface is an inline app over `fino:tty/inline`: the conversation is
 * committed into the terminal's own scrollback, where it can be selected,
 * scrolled and searched and outlives the process, while a footer pinned below
 * it is repainted in place. Mouse capture stays off.
 *
 * Committed blocks are user messages, the assistant's text, tool calls with a
 * one-line result preview, sub-agent tool calls, approval decisions and turn
 * outcomes. The footer holds the streaming tail of the assistant's current
 * text, an activity line while a turn runs, queued messages, sub-agents that
 * are still open, the pending approval, the composer and a status line with
 * the mode, model and session.
 *
 * Approvals put the complete tool arguments into scrollback before asking, so
 * nothing about what is approved can be cut off by the footer's height.
 *
 * Keys: Enter sends (queued while a turn runs), Alt+Enter inserts a newline,
 * Shift+Tab cycles plan → build → auto, Esc interrupts a running turn,
 * Ctrl+C interrupts or clears and then exits, Ctrl+D exits from an empty
 * composer, and `y`/`n` answer an approval. Slash commands: `/plan`,
 * `/build`, `/auto`, `/model`, `/sessions`, `/new`, `/help` and `/exit`. `/model` opens a
 * filterable list of the configured providers' models in the footer;
 * `/model <id>` switches directly. A switch applies from the next run.
 * `/sessions` lists the sessions in the footer, with archived ones last:
 * Enter opens one (replaying it and resuming what it left unfinished), and
 * `n`, `r`, `a` and `d` start a new one, rename, archive or restore, and
 * delete (pressed twice; never the open or a running session).
 *
 * The turn logic is `CodeEngine`'s; this module only maps keys and agent
 * events onto it.
 *
 * ```ts no_run
 * import { runCodeTui } from 'internal:commands/code/tui';
 * import { CodeEngine, createCodeModel } from 'internal:commands/code/engine';
 * import { env } from 'fino:process';
 * import { memoryStore } from 'fino:store';
 *
 * const store = memoryStore();
 * const model = createCodeModel({ env });
 * await runCodeTui({
 *   modelName: model.name,
 *   open: (threadId, onSubagentEvent) =>
 *     CodeEngine.open({ cwd: '/repo', store, model, onSubagentEvent, ...(threadId ? { threadId } : {}) }),
 * });
 * ```
 *
 * @internal
 */
import type { AgentEvent } from 'fino:ai/runtime';
import type { ModelMessage } from 'fino:ai/model';
import { batch, createSignal, h, type VNode } from 'fino:ui';
import {
  Badge,
  HStack,
  KeyHint,
  Spinner,
  Text,
  Clickable,
  VStack,
  createTextArea,
  type UiKeyEvent,
  type ToneVariant,
} from 'fino:ui/components';
import { styles } from 'fino:ui/components/theme';
import { contentText, transcriptEntries } from 'internal:commands/code/transcript';
import { renderInline, type InlineApp } from 'fino:tty/inline';
import type { TuiEvent } from 'fino:tty/tui';
import type { ThreadSummary } from 'fino:ai/threads';
import { Picker, type PickerItem } from 'internal:commands/code/picker';
import type {
  CodeEngine,
  CodeModelCatalog,
  CodeMode,
  PendingApproval,
  TurnHooks,
  TurnResult,
} from 'internal:commands/code/engine';

/** Options for {@link runCodeTui}. */
export interface CodeTuiOptions {
  /**
   * Open the engine for a thread (a new one when `threadId` is undefined),
   * forwarding sub-agent events to `onSubagentEvent`. Called at start and by
   * `/new`.
   */
  open: (
    threadId: string | undefined,
    onSubagentEvent: (id: string, event: AgentEvent) => void,
  ) => Promise<CodeEngine>;
  /** Thread to continue at start; a new thread when absent. */
  threadId?: string;
  /** Model name shown in the status line until `/model` changes it. */
  modelName: string;
  /** Models `/model` offers; without it `/model` explains it is unavailable. */
  models?: CodeModelCatalog;
  /** Session store operations behind `/sessions`; without it the manager is unavailable. */
  sessions?: CodeSessionControl;
  /** Permission level at start; defaults to `build`. */
  mode?: CodeMode;
  /** Fixed terminal width; defaults to the terminal's. */
  width?: number;
}

const MODES: readonly CodeMode[] = ['plan', 'build', 'auto'];
const MODE_TONE: Record<CodeMode, ToneVariant> = {
  plan: 'accent',
  build: 'success',
  auto: 'warning',
};
const TAIL_ROWS = 6;
const SUMMARY_CHARS = 120;
const PREVIEW_CHARS = 160;
const HELP = [
  'Enter send · Alt+Enter newline · Shift+Tab mode · Esc interrupt · Ctrl+D exit',
  '/plan /build /auto  set the mode (plan is read-only; auto skips approvals)',
  '/model  choose the model · /model <id>  switch to <id>',
  '/sessions  open, rename, archive or delete sessions',
  '/new  start a new session · /exit  quit · /help  this list',
];

/** First line of `text`, clipped to `max` characters. */
export function clipLine(text: string, max: number): string {
  const first = text.split('\n', 1)[0] ?? '';
  const multiline = text.includes('\n');
  if (first.length > max) return `${first.slice(0, max - 1)}…`;
  return multiline ? `${first} …` : first;
}

/** One-line summary of a tool call's arguments for the transcript. */
export function summarizeArgs(args: unknown): string {
  if (args === null || typeof args !== 'object')
    return clipLine(JSON.stringify(args) ?? '', SUMMARY_CHARS);
  const entries = Object.entries(args as Record<string, unknown>);
  // A single string argument (a path, a command, a query) reads best bare.
  if (entries.length === 1 && typeof entries[0]![1] === 'string') {
    return clipLine(entries[0]![1] as string, SUMMARY_CHARS);
  }
  return clipLine(JSON.stringify(args), SUMMARY_CHARS);
}

/** One-line preview of a tool result, noting how many lines it had. */
export function previewResult(result: string): string {
  const trimmed = result.trim();
  if (trimmed === '') return '(no output)';
  const lines = trimmed.split('\n').length;
  const first = clipLine(trimmed, PREVIEW_CHARS).replace(/ …$/, '');
  return lines > 1 ? `${first} (+${lines - 1} lines)` : first;
}

function userBlock(text: string): VNode {
  return h(HStack, {
    children: [
      h(Text, { children: ['› '], style: [styles.accent, styles.bold] }),
      h(Text, { children: [text], wrap: true, grow: 1 }),
    ],
  });
}

function assistantBlock(text: string): VNode {
  return h(Text, { children: [text.trim()], wrap: true });
}

function toolBlock(name: string, args: unknown, prefix = ''): VNode {
  return h(Text, {
    children: [`${prefix}● ${name} `, summarizeArgs(args)],
    style: styles.muted,
    wrap: true,
  });
}

function resultBlock(result: string, isError: boolean): VNode {
  return h(Text, {
    children: [`  ⎿ ${previewResult(result)}`],
    style: isError ? styles.danger : styles.muted,
    wrap: true,
  });
}

function noteBlock(text: string, tone: keyof typeof styles = 'muted'): VNode {
  return h(Text, { children: [text], style: styles[tone], wrap: true });
}

/** Transcript blocks replaying a stored conversation. */
export function historyBlocks(messages: readonly ModelMessage[]): VNode[] {
  return transcriptEntries(messages).map((entry) => {
    switch (entry.kind) {
      case 'user':
        return userBlock(entry.text);
      case 'assistant':
        return assistantBlock(entry.text);
      case 'tool_call':
        return toolBlock(entry.name, entry.args);
      case 'tool_result':
        return resultBlock(entry.text, entry.isError);
      case 'media':
        return noteBlock(`${entry.role} attached ${entry.type} (${entry.mediaType})`);
    }
  });
}

const ARCHIVED = 'Archived';
const UNTITLED = '(untitled)';

/** Store operations the session manager needs. */
export interface CodeSessionControl {
  /** Sessions newest first; archived ones when `archived` is set. */
  list(archived: boolean): Promise<ThreadSummary[]>;
  /** Set or, with an empty title, clear a session's title. */
  rename(threadId: string, title: string): Promise<void>;
  /** Archive or restore a session. */
  archive(threadId: string, archived: boolean): Promise<void>;
  /** Delete a session that is not open or running. */
  delete(threadId: string): Promise<boolean>;
}

/** "just now", "5m ago", "3h ago", "2d ago". */
export function relativeTime(then: number, now: number): string {
  const seconds = Math.max(0, Math.round((now - then) / 1000));
  if (seconds < 60) return 'just now';
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  return `${Math.floor(hours / 24)}d ago`;
}

/** Code-point order; this V8 build has no ICU collation for `localeCompare()`. */
function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** The last `rows` lines of `text`. */
function tailLines(text: string, rows: number): string {
  const lines = text.replace(/\s+$/, '').split('\n');
  return lines.slice(-rows).join('\n');
}

/**
 * Run the interactive interface until the user exits.
 *
 * Resolves after the terminal has been restored.
 */
export async function runCodeTui(opts: CodeTuiOptions): Promise<void> {
  const tui = new CodeTui(opts);
  await tui.start();
  await tui.done;
}

class CodeTui {
  readonly #opts: CodeTuiOptions;
  #engine!: CodeEngine;
  #app!: InlineApp;
  #exit!: () => void;
  readonly done: Promise<void>;
  #abort: AbortController | null = null;
  #pendingCancel = false;
  #queue: string[] = [];
  #stopping = false;

  readonly #composer = createTextArea();
  readonly #mode = createSignal<CodeMode>('build');
  readonly #busy = createSignal(false);
  readonly #activity = createSignal('');
  readonly #tail = createSignal('');
  readonly #queued = createSignal<readonly string[]>([]);
  readonly #approval = createSignal<PendingApproval | null>(null);
  readonly #subagents = createSignal<readonly string[]>([]);
  readonly #thread = createSignal('');
  readonly #hint = createSignal('');
  readonly #modelName = createSignal('');
  /** The open footer list (`/model`), which takes keys before the composer. */
  readonly #picker = createSignal<Picker | null>(null);
  /** Set while the composer holds a session title being edited. */
  readonly #renaming = createSignal<{ threadId: string; draft: string } | null>(null);

  constructor(opts: CodeTuiOptions) {
    this.#opts = opts;
    this.#modelName.set(opts.modelName);
    this.done = new Promise<void>((resolve) => {
      this.#exit = resolve;
    });
  }

  async start(): Promise<void> {
    this.#engine = await this.#opts.open(this.#opts.threadId, (id, event) =>
      this.#onSubagentEvent(id, event),
    );
    if (this.#opts.mode !== undefined) this.#engine.setMode(this.#opts.mode);
    this.#mode.set(this.#engine.mode);
    this.#thread.set(this.#engine.threadId);
    const history = await this.#engine.messages();
    // From here to the recovery drive is synchronous, so the first key can
    // only arrive once that drive has marked the interface busy: anything
    // submitted before recovery settles is queued behind it.
    this.#app = renderInline(() => this.#footer(), {
      ...(this.#opts.width !== undefined ? { width: this.#opts.width } : {}),
      onEvent: (event) => this.#onUnhandled(event),
    });
    if (history.length > 0) {
      this.#print(noteBlock(`Continuing session ${this.#engine.threadId}`));
      for (const block of historyBlocks(history)) this.#print(block);
    }
    this.#focusComposer();
    void this.#drive(() => this.#engine.recover(this.#hooks()), true);
  }

  // ---------------------------------------------------------------- footer

  #footer(): VNode {
    const rows: VNode[] = [];
    const tail = this.#tail.get();
    if (tail.trim() !== '')
      rows.push(h(Text, { children: [tailLines(tail, TAIL_ROWS)], wrap: true }));
    if (this.#busy.get()) {
      rows.push(
        h(HStack, {
          gap: 1,
          children: [
            h(Spinner, { style: styles.accent }),
            h(Text, { children: [this.#activity.get() || 'Working'] }),
            h(Text, { children: ['(esc to interrupt)'], style: styles.muted }),
          ],
        }),
      );
    }
    for (const line of this.#subagents.get()) {
      rows.push(h(Text, { children: [line], style: styles.muted }));
    }
    for (const message of this.#queued.get()) {
      rows.push(
        h(Text, { children: [`queued: ${clipLine(message, SUMMARY_CHARS)}`], style: styles.muted }),
      );
    }
    const approval = this.#approval.get();
    if (approval !== null) {
      const who = approval.agent === 'main' ? '' : `${approval.agent}: `;
      rows.push(
        h(Text, {
          children: [
            `Allow ${who}${approval.request.toolName}? (arguments above)  y approve · n reject`,
          ],
          style: [styles.warning, styles.bold],
        }),
      );
    }
    const hint = this.#hint.get();
    if (hint !== '') rows.push(h(Text, { children: [hint], style: styles.muted, wrap: true }));
    const picker = this.#picker.get();
    if (picker !== null) {
      rows.push(
        h(Clickable, {
          id: 'picker',
          grow: 1,
          captureKeys: true,
          onKey: (event: UiKeyEvent) => this.#onPickerKey(picker, event),
          children: [picker.render()],
        }),
      );
    } else rows.push(this.#composerRow());
    const mode = this.#mode.get();
    rows.push(
      h(HStack, {
        gap: 1,
        children: [
          h(Badge, { label: mode, variant: MODE_TONE[mode] }),
          h(Text, { children: [this.#modelName.get()], style: styles.muted }),
          h(Text, { children: [this.#thread.get()], style: styles.muted }),
          h(KeyHint, {
            keys: [
              { key: 'shift+tab', label: 'mode' },
              { key: '/help', label: 'help' },
            ],
          }),
        ],
      }),
    );
    return h(VStack, { children: rows });
  }

  #composerRow(): VNode {
    const value = this.#composer.value.get();
    const prompt = this.#renaming.get() === null ? '› ' : 'title › ';
    return h(HStack, {
      children: [
        h(Text, { children: [prompt], style: [styles.accent, styles.bold] }),
        // An application composer over primitives: the catalog TextArea is a
        // fixed-height bordered field that does not wrap.
        h(Clickable, {
          id: 'composer',
          grow: 1,
          // Receive keys even before focus lands, so Shift+Tab is never traversal.
          captureKeys: true,
          onKey: (event: UiKeyEvent) => this.#onKey(event),
          children: [
            h(Text, {
              wrap: true,
              caret: this.#composer.caret.get(),
              children: [value],
            }),
          ],
        }),
      ],
    });
  }

  /** Focus whichever of the picker and the composer is showing. */
  #focusComposer(): void {
    this.#app.focus.focus(this.#picker.get() === null ? 'composer' : 'picker');
  }

  // ---------------------------------------------------------------- picker

  /** Picker keys, with Esc/Ctrl+C closing it and interrupts still reachable. */
  #onPickerKey(picker: Picker, event: UiKeyEvent): boolean {
    // Keys typed right after a close can reach the old footer before it repaints.
    if (this.#picker.get() !== picker) return this.#onKey(event);
    if (event.ctrl && event.key === 'c') {
      this.#closePicker();
      return true;
    }
    return picker.onKey(event);
  }

  #openPicker(picker: Picker): void {
    this.#picker.set(picker);
    this.#hint.set('');
    // The footer must rebuild before the new target can take focus.
    queueMicrotask(() => this.#focusComposer());
  }

  #closePicker(): void {
    this.#picker.set(null);
    queueMicrotask(() => this.#focusComposer());
  }

  #openModelPicker(): void {
    const catalog = this.#opts.models;
    if (catalog === undefined) {
      this.#hint.set('Model switching is not available here.');
      return;
    }
    const picker = new Picker({
      title: 'Model',
      filterable: true,
      hints: ['ctrl+r refresh'],
      intercept: (event) => {
        if (!(event.ctrl && event.key === 'r')) return false;
        void load(true);
        return true;
      },
      onCancel: () => this.#closePicker(),
      onPick: (item) => {
        this.#closePicker();
        void this.#switchModel(item.label, item.group);
      },
    });
    const load = async (refresh: boolean) => {
      picker.setStatus('Loading models…');
      try {
        const { models, errors } = await catalog.list(refresh);
        const current = this.#engine.model.name;
        picker.setItems(
          models
            .map(
              (info): PickerItem => ({
                key: `${info.provider}\u0000${info.id}`,
                label: info.id,
                group: info.provider,
                current: info.id === current,
              }),
            )
            .sort((a, b) => compareText(`${a.group}\n${a.label}`, `${b.group}\n${b.label}`)),
        );
        const unlisted = models.length === 0 ? 'No models listed; use /model <id>.' : '';
        picker.setStatus(
          [unlisted, ...errors.map((e) => `Could not list ${e}`)].filter(Boolean).join('\n'),
        );
      } catch (error) {
        picker.setStatus(`Could not list models: ${errorMessage(error)}`);
      }
    };
    this.#openPicker(picker);
    void load(false);
  }

  /** Switch the engine to `id`; it applies from the next run. */
  async #switchModel(id: string, provider?: string): Promise<void> {
    const catalog = this.#opts.models;
    if (catalog === undefined) {
      this.#hint.set('Model switching is not available here.');
      return;
    }
    try {
      const model = await catalog.create(id, provider);
      this.#engine.setModel(model);
      this.#modelName.set(model.name);
      const when = this.#busy.get() ? ' from the next turn' : '';
      this.#print(noteBlock(`Model: ${model.name}${when}`));
    } catch (error) {
      this.#hint.set(errorMessage(error));
    }
  }

  // ------------------------------------------------------------------ keys

  /** Composer keys: bindings first, then ordinary multi-line editing. */
  #onKey(event: UiKeyEvent): boolean {
    return this.#onBinding(event) || this.#composer.apply(event);
  }

  #onBinding(event: UiKeyEvent): boolean {
    if (
      this.#approval.get() !== null &&
      this.#renaming.get() === null &&
      !event.ctrl &&
      !event.alt
    ) {
      if (event.key === 'y' || event.key === 'n') {
        void this.#answer(event.key === 'y');
        return true;
      }
    }
    if (event.key === 'enter') {
      if (event.alt) {
        const value = this.#composer.value.get();
        const caret = this.#composer.caret.get();
        this.#composer.set(`${value.slice(0, caret)}\n${value.slice(caret)}`, caret + 1, null);
        return true;
      }
      this.#submit();
      return true;
    }
    if (event.key === 'tab' && event.shift) {
      this.#cycleMode();
      return true;
    }
    if (event.key === 'escape') {
      if (this.#renaming.get() !== null) this.#finishRename(false);
      else if (this.#busy.get()) this.#interrupt();
      return true;
    }
    if (event.ctrl && event.key === 'c') {
      if (this.#busy.get()) this.#interrupt();
      else if (this.#composer.value.get() !== '') this.#composer.set('', 0, null);
      else void this.#stop();
      return true;
    }
    if (event.ctrl && event.key === 'd') {
      if (!this.#busy.get() && this.#composer.value.get() === '') void this.#stop();
      return true;
    }
    return false;
  }

  #onUnhandled(event: TuiEvent): void {
    // Keys only reach here when the composer (or picker) lost focus; take it back.
    if (event.type !== 'key') return;
    this.#focusComposer();
    const picker = this.#picker.get();
    if (picker !== null) this.#onPickerKey(picker, event);
    else this.#onKey(event);
  }

  #submit(): void {
    if (this.#renaming.get() !== null) {
      this.#finishRename(true);
      return;
    }
    const text = this.#composer.value.get().trim();
    if (text === '') return;
    this.#composer.set('', 0, null);
    this.#hint.set('');
    if (text.startsWith('/')) {
      void this.#command(text);
      return;
    }
    if (this.#busy.get() || this.#approval.get() !== null) {
      this.#queue.push(text);
      this.#queued.set([...this.#queue]);
      return;
    }
    this.#send(text);
  }

  #send(text: string): void {
    this.#print(userBlock(text));
    void this.#drive(() => this.#engine.runTurn(text, this.#hooks()));
  }

  async #command(line: string): Promise<void> {
    const [name = '', ...args] = line.slice(1).trim().split(/\s+/);
    switch (name) {
      case 'sessions':
        this.#openSessionManager();
        return;
      case 'model':
      case 'models':
        if (args.length === 0) this.#openModelPicker();
        else await this.#switchModel(args.join(' '));
        return;
      case 'plan':
      case 'build':
      case 'auto':
        this.#setMode(name);
        return;
      case 'new':
        await this.#newSession();
        return;
      case 'help':
        this.#print(h(VStack, { children: HELP.map((text) => noteBlock(text)) }));
        return;
      case 'exit':
      case 'quit':
        await this.#stop();
        return;
      default:
        this.#hint.set(`Unknown command /${name}. Try /help.`);
    }
  }

  #cycleMode(): void {
    const next = MODES[(MODES.indexOf(this.#mode.get()) + 1) % MODES.length]!;
    this.#setMode(next);
  }

  #setMode(mode: CodeMode): void {
    this.#engine.setMode(mode);
    this.#mode.set(mode);
  }

  /** Whether a turn or approval is in progress, explaining so in the hint. */
  #occupied(action: string): boolean {
    if (!this.#busy.get() && this.#approval.get() === null) return false;
    this.#hint.set(`Finish or interrupt the current turn before ${action}.`);
    return true;
  }

  /**
   * Replace the engine with one on `threadId`, or on a new session, keeping
   * the mode and model. A stored session's history is replayed and whatever
   * it left unfinished is resumed, as at startup.
   */
  async #openSession(threadId: string | undefined): Promise<void> {
    const { mode, model } = this.#engine;
    this.#engine = await this.#opts.open(threadId, (id, event) => this.#onSubagentEvent(id, event));
    this.#engine.setMode(mode);
    this.#engine.setModel(model);
    this.#thread.set(this.#engine.threadId);
    this.#subagents.set([]);
    this.#queue = [];
    this.#queued.set([]);
    if (threadId === undefined) {
      this.#print(noteBlock(`New session ${this.#engine.threadId}`));
      return;
    }
    this.#print(noteBlock(`Switched to session ${this.#engine.threadId}`));
    for (const block of historyBlocks(await this.#engine.messages())) this.#print(block);
    this.#refreshSubagents();
    void this.#drive(() => this.#engine.recover(this.#hooks()), true);
  }

  async #newSession(): Promise<void> {
    if (this.#occupied('starting a new session')) return;
    await this.#openSession(undefined);
  }

  // -------------------------------------------------------------- sessions

  #openSessionManager(): void {
    const sessions = this.#opts.sessions;
    if (sessions === undefined) {
      this.#hint.set('The session manager is not available here.');
      return;
    }
    let pendingDelete: string | null = null;
    const picker: Picker = new Picker({
      title: 'Sessions',
      hints: ['n new', 'r rename', 'a archive', 'd delete'],
      onCancel: () => this.#closePicker(),
      onPick: (item) => {
        if (this.#occupied('switching sessions')) return;
        this.#closePicker();
        void (async () => {
          if (item.group === ARCHIVED) await sessions.archive(item.key, false);
          if (item.key !== this.#engine.threadId) await this.#openSession(item.key);
        })().catch((error) => this.#hint.set(errorMessage(error)));
      },
      actions: {
        n: () => {
          if (this.#occupied('starting a new session')) return;
          this.#closePicker();
          void this.#openSession(undefined);
        },
        r: (item) => {
          if (item === null) return;
          this.#closePicker();
          this.#startRename(item.key, item.label === UNTITLED ? '' : item.label);
        },
        a: (item) => {
          if (item === null) return;
          void sessions
            .archive(item.key, item.group !== ARCHIVED)
            .then(() => load())
            .catch((error) => picker.setStatus(errorMessage(error)));
        },
        d: (item) => {
          if (item === null) return;
          if (item.key === this.#engine.threadId) {
            picker.setStatus('This is the open session; switch to another before deleting it.');
            return;
          }
          if (item.detail?.startsWith('running')) {
            picker.setStatus('That session is running; wait for it to finish first.');
            return;
          }
          if (pendingDelete !== item.key) {
            pendingDelete = item.key;
            picker.setStatus(`Press d again to delete "${item.label}".`);
            return;
          }
          pendingDelete = null;
          void sessions
            .delete(item.key)
            .then(() => load())
            .catch((error) => picker.setStatus(errorMessage(error)));
        },
      },
    });
    const load = async () => {
      try {
        const [active, archived] = await Promise.all([sessions.list(false), sessions.list(true)]);
        const now = Date.now();
        const current = this.#engine.threadId;
        const row = (summary: ThreadSummary, group?: string): PickerItem => ({
          key: summary.thread.threadId,
          label: summary.info.title ?? UNTITLED,
          detail: `${summary.attention} · ${relativeTime(summary.thread.updatedAt, now)} · ${summary.thread.threadId}`,
          ...(group === undefined ? {} : { group }),
          current: summary.thread.threadId === current,
        });
        picker.setItems([
          ...active.map((summary) => row(summary)),
          ...archived.map((summary) => row(summary, ARCHIVED)),
        ]);
        picker.setStatus(active.length + archived.length === 0 ? 'No sessions yet.' : '');
      } catch (error) {
        picker.setStatus(`Could not list sessions: ${errorMessage(error)}`);
      }
    };
    this.#openPicker(picker);
    picker.setStatus('Loading sessions…');
    void load();
  }

  /** Put the title into the composer; Enter saves it and Esc cancels. */
  #startRename(threadId: string, title: string): void {
    this.#renaming.set({ threadId, draft: this.#composer.value.get() });
    this.#composer.set(title, title.length, null);
    this.#hint.set('Rename the session: Enter saves, Esc cancels, empty clears the title.');
  }

  #finishRename(save: boolean): void {
    const renaming = this.#renaming.get();
    if (renaming === null) return;
    const title = this.#composer.value.get().replace(/\s+/g, ' ').trim();
    this.#renaming.set(null);
    this.#composer.set(renaming.draft, renaming.draft.length, null);
    this.#hint.set('');
    if (!save) return;
    void this.#opts
      .sessions!.rename(renaming.threadId, title)
      .then(() =>
        this.#print(
          noteBlock(
            title === '' ? `Cleared the title of ${renaming.threadId}` : `Renamed to "${title}"`,
          ),
        ),
      )
      .catch((error) => this.#hint.set(errorMessage(error)));
  }

  #interrupt(): void {
    if (this.#abort === null) return;
    this.#pendingCancel = true;
    this.#abort.abort();
  }

  async #stop(): Promise<void> {
    if (this.#stopping) return;
    this.#stopping = true;
    this.#abort?.abort();
    await this.#app.stop();
    this.#exit();
  }

  // ----------------------------------------------------------------- turns

  #hooks(): TurnHooks {
    this.#abort = new AbortController();
    return { onEvent: (event) => this.#onEvent(event), signal: this.#abort.signal };
  }

  /** Run one engine step (a turn, a decision, a recovery) and report how it ended. */
  async #drive(step: () => Promise<TurnResult | null>, recovering = false): Promise<void> {
    batch(() => {
      this.#busy.set(true);
      this.#activity.set(recovering ? 'Resuming' : 'Thinking');
    });
    let result: TurnResult | null;
    try {
      result = await step();
    } catch (error) {
      result = {
        status: 'error',
        approvals: [],
        error: error instanceof Error ? error.message : String(error),
      };
    }
    this.#flushTail();
    this.#abort = null;
    this.#refreshSubagents();
    if (this.#stopping) return;
    if (result !== null) this.#report(result);
    batch(() => {
      this.#busy.set(false);
      this.#activity.set('');
    });
    if (result?.status === 'suspended' && result.approvals.length > 0) {
      this.#ask(result.approvals[0]!);
      return;
    }
    this.#pendingCancel = false;
    const next = this.#queue.shift();
    this.#queued.set([...this.#queue]);
    if (next !== undefined) this.#send(next);
  }

  #report(result: TurnResult): void {
    if (result.status === 'error') {
      this.#print(noteBlock(`Error: ${result.error ?? 'the turn failed'}`, 'danger'));
    } else if (result.status === 'cancelled' || this.#pendingCancel) {
      if (result.status === 'cancelled') this.#print(noteBlock('Interrupted.', 'warning'));
    } else if (result.status === 'suspended' && result.approvals.length === 0) {
      this.#print(noteBlock(`Paused: ${result.reason ?? 'waiting for input'}`, 'warning'));
    }
  }

  #ask(approval: PendingApproval): void {
    const who = approval.agent === 'main' ? '' : `[${approval.agent}] `;
    // The complete arguments go into scrollback: the footer could cut them off.
    this.#print(
      h(VStack, {
        children: [
          h(Text, {
            children: [`${who}${approval.request.toolName} wants to run with:`],
            style: [styles.warning, styles.bold],
          }),
          h(Text, { children: [JSON.stringify(approval.request.args ?? {}, null, 2)], wrap: true }),
        ],
      }),
    );
    this.#approval.set(approval);
  }

  async #answer(approved: boolean): Promise<void> {
    const approval = this.#approval.get();
    if (approval === null) return;
    this.#approval.set(null);
    const who = approval.agent === 'main' ? '' : `[${approval.agent}] `;
    this.#print(
      noteBlock(
        `${approved ? '✓ approved' : '✗ rejected'} ${who}${approval.request.toolName}`,
        approved ? 'success' : 'danger',
      ),
    );
    await this.#drive(() =>
      this.#engine.decide(
        approval,
        approved ? { approved: true } : { approved: false, reason: 'the user declined' },
        this.#hooks(),
      ),
    );
  }

  // ---------------------------------------------------------------- events

  #onEvent(event: AgentEvent): void {
    if (event.type === 'model_event') {
      if (event.event.type === 'text_delta') {
        this.#tail.set(this.#tail.get() + event.event.text);
        this.#activity.set('Writing');
      }
      return;
    }
    if (event.type === 'step_start') {
      this.#activity.set('Thinking');
      return;
    }
    if (event.type === 'step_end') {
      this.#flushTail();
      return;
    }
    if (event.type === 'tool_start') {
      this.#flushTail();
      if (event.awaitingApproval) return;
      this.#print(toolBlock(event.name, event.args));
      this.#activity.set(`Running ${event.name}`);
      return;
    }
    if (event.type === 'tool_result') {
      this.#print(resultBlock(contentText(event.result), event.isError === true));
      this.#activity.set('Thinking');
      this.#refreshSubagents();
      return;
    }
    if (event.type === 'tool_error') {
      this.#print(resultBlock(event.message, true));
      return;
    }
    if (event.type === 'retry') {
      this.#activity.set(`Retrying (attempt ${event.attempt})`);
    }
  }

  #onSubagentEvent(id: string, event: AgentEvent): void {
    if (event.type === 'tool_start' && !event.awaitingApproval) {
      this.#print(toolBlock(event.name, event.args, `[${id}] `));
    } else if (event.type === 'tool_result' && event.isError === true) {
      this.#print(resultBlock(`[${id}] ${contentText(event.result)}`, true));
    }
    this.#refreshSubagents();
  }

  #refreshSubagents(): void {
    if (this.#engine === undefined) return;
    const open = this.#engine
      .subagents()
      .filter((agent) => agent.status !== 'done' && agent.status !== 'cancelled')
      .map((agent) => {
        const label = agent.spec.name ? `${agent.id} (${agent.spec.name})` : agent.id;
        return `  ${label}: ${agent.status.replace(/_/g, ' ')}`;
      });
    this.#subagents.set(open);
  }

  // ----------------------------------------------------------------- output

  #flushTail(): void {
    const text = this.#tail.get();
    if (text.trim() !== '') this.#print(assistantBlock(text));
    this.#tail.set('');
  }

  #print(block: VNode): void {
    if (this.#stopping) return;
    this.#app.printAbove(block);
  }
}
