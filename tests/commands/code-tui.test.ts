/** The interactive `fino code` interface, driven through a pty against a scripted model. */
import { describe, it } from 'fino:test/test';
import { DiskFileSystem } from 'fino:file';
import { env, execPath } from 'fino:process';
import { openPty, type PtyHandle } from 'fino:test/pty';
import {
  fakeOpenAI,
  project,
  textChunks,
  toolChunks,
  transcript,
  type Chunk,
  type Scripted,
} from './code-test-helpers.ts';

const fs = new DiskFileSystem();
const decoder = new TextDecoder();
const STARTUP = { timeout: 30_000 };
const SHIFT_TAB = '\x1b[Z';

type Screen = { text(): string[] };
const screen = (term: Screen) => term.text().join('\n');

/** Open `fino code` with no prompt on a pty and wait for the status line. */
async function openTui(root: string, url: string, args: string[] = []): Promise<PtyHandle> {
  const pty = await openPty(execPath, ['code', ...args], {
    cols: 100,
    rows: 30,
    cwd: root,
    env: {
      OPENAI_BASE_URL: url,
      PATH: env.PATH ?? '/usr/bin:/bin',
      ...(env.HOME ? { HOME: env.HOME } : {}),
    },
  });
  try {
    await pty.waitFor((term) => /shift\+tab/.test(screen(term)), STARTUP);
    // Startup recovery runs briefly as its own turn; let it settle first.
    await idle(pty);
  } catch (error) {
    await pty.close();
    throw error;
  }
  return pty;
}

async function type(pty: PtyHandle, text: string): Promise<void> {
  await pty.send(text);
  await pty.sendKey('enter');
}

/** Wait until no turn is running. */
async function idle(pty: PtyHandle): Promise<void> {
  await pty.waitFor((term) => !/esc to interrupt/.test(screen(term)), STARTUP);
}

/** Exit once the current turn has settled, so nothing is left to recover. */
async function exitTui(pty: PtyHandle): Promise<number | null> {
  await idle(pty);
  await type(pty, '/exit');
  return pty.waitExit(STARTUP);
}

/** Hold a scripted response until `release` is called. */
function held(chunks: Chunk[]): { response: Scripted; release: () => void } {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { response: () => gate.then(() => chunks), release };
}

describe('fino code interactive interface', () => {
  it('commits the conversation above a live footer and exits cleanly', async (t) => {
    const ws = await project();
    const server = fakeOpenAI([textChunks('Hello from the model.'), textChunks('Second answer.')]);
    const pty = await openTui(ws.root, server.url);
    try {
      t.match(screen(pty.term), /build/, 'the status line shows the mode');
      await type(pty, 'first question');
      await pty.waitFor((term) => screen(term).includes('Hello from the model.'), STARTUP);
      t.match(screen(pty.term), /› first question/, 'the user message is committed');
      await type(pty, 'second question');
      await pty.waitFor((term) => screen(term).includes('Second answer.'), STARTUP);
      const text = screen(pty.term);
      t.ok(
        text.indexOf('first question') < text.indexOf('Hello from the model.') &&
          text.indexOf('Hello from the model.') < text.indexOf('second question'),
        'blocks are committed in order',
      );
      t.equal(server.requests.length, 2);
      t.match(
        transcript(server.requests[1]!),
        /Hello from the model\./,
        'the turns share a thread',
      );
      t.equal(await exitTui(pty), 0);
    } finally {
      await pty.close();
      await server.close();
      await ws.done();
    }
  });

  it('shows complete arguments in scrollback and applies an approved edit', async (t) => {
    const ws = await project();
    const content = `${'line\n'.repeat(40)}END_OF_CONTENT`;
    const server = fakeOpenAI([
      toolChunks('write_file', { path: 'out.txt', content }),
      textChunks('Wrote it.'),
    ]);
    const pty = await openTui(ws.root, server.url);
    try {
      await type(pty, 'write a file');
      await pty.waitFor((term) => /Allow write_file\?/.test(screen(term)), STARTUP);
      t.match(screen(pty.term), /END_OF_CONTENT/, 'the end of a long argument is on screen');
      t.notOk(
        await fs.stat(`${ws.root}/out.txt`).then(
          () => true,
          () => false,
        ),
        'nothing is written before approval',
      );
      await pty.send('y');
      await pty.waitFor((term) => screen(term).includes('Wrote it.'), STARTUP);
      t.match(screen(pty.term), /✓ approved write_file/);
      t.equal(decoder.decode(await fs.readFile(`${ws.root}/out.txt`)), content);
      t.equal(await exitTui(pty), 0);
    } finally {
      await pty.close();
      await server.close();
      await ws.done();
    }
  });

  it('rejects an approval and tells the model', async (t) => {
    const ws = await project();
    const server = fakeOpenAI([
      toolChunks('shell', { command: 'echo hi' }),
      textChunks('Skipped the command.'),
    ]);
    const pty = await openTui(ws.root, server.url);
    try {
      await type(pty, 'run something');
      await pty.waitFor((term) => /Allow shell\?/.test(screen(term)), STARTUP);
      await pty.send('n');
      await pty.waitFor((term) => screen(term).includes('Skipped the command.'), STARTUP);
      t.match(screen(pty.term), /✗ rejected shell/);
      t.match(transcript(server.requests[1]!), /the user declined/);
      t.equal(await exitTui(pty), 0);
    } finally {
      await pty.close();
      await server.close();
      await ws.done();
    }
  });

  it('cycles the mode and withholds mutating tools in plan', async (t) => {
    const ws = await project();
    const server = fakeOpenAI([textChunks('A plan.'), textChunks('Unattended.')]);
    const pty = await openTui(ws.root, server.url);
    try {
      await pty.send(SHIFT_TAB);
      await pty.waitFor((term) => /\bauto\b/.test(screen(term)), STARTUP);
      await pty.send(SHIFT_TAB);
      await pty.waitFor((term) => /\bplan\b/.test(screen(term)), STARTUP);
      await type(pty, 'plan it');
      await pty.waitFor((term) => screen(term).includes('A plan.'), STARTUP);
      const planTools = (
        server.requests[0] as unknown as { tools: { function: { name: string } }[] }
      ).tools.map((tool) => tool.function.name);
      t.ok(planTools.includes('read_file'));
      t.notOk(planTools.includes('write_file') || planTools.includes('shell'), planTools.join(','));
      await type(pty, '/auto');
      await pty.waitFor((term) => /\bauto\b/.test(screen(term)), STARTUP);
      await type(pty, 'go');
      await pty.waitFor((term) => screen(term).includes('Unattended.'), STARTUP);
      const autoTools = (
        server.requests[1] as unknown as { tools: { function: { name: string } }[] }
      ).tools.map((tool) => tool.function.name);
      t.ok(autoTools.includes('write_file'), 'auto offers the mutating tools again');
      t.equal(await exitTui(pty), 0);
    } finally {
      await pty.close();
      await server.close();
      await ws.done();
    }
  });

  it('interrupts a running turn with Esc, then runs a queued message', async (t) => {
    const ws = await project();
    const slow = held(textChunks('Too late.'));
    const server = fakeOpenAI([slow.response, textChunks('Queued answer.')]);
    const pty = await openTui(ws.root, server.url);
    try {
      await type(pty, 'take your time');
      await pty.waitFor((term) => /esc to interrupt/.test(screen(term)), STARTUP);
      // Interrupt only once the request holds the scripted answer; an earlier Esc
      // aborts before sending, leaving that answer for the next turn.
      await pty.waitFor(() => server.requests.length === 1, STARTUP);
      await pty.sendKey('escape');
      await pty.waitFor((term) => screen(term).includes('Interrupted.'), STARTUP);
      slow.release();
      t.notOk(screen(pty.term).includes('Too late.'), 'the interrupted answer is not shown');
      await type(pty, 'after the interrupt');
      await pty.waitFor((term) => screen(term).includes('Queued answer.'), STARTUP);
      t.equal(await exitTui(pty), 0);
    } finally {
      slow.release();
      await pty.close();
      await server.close();
      await ws.done();
    }
  });

  it('queues a message sent while a turn is running', async (t) => {
    const ws = await project();
    const slow = held(textChunks('First done.'));
    const server = fakeOpenAI([slow.response, textChunks('Second done.')]);
    const pty = await openTui(ws.root, server.url);
    try {
      await type(pty, 'first');
      await pty.waitFor((term) => /esc to interrupt/.test(screen(term)), STARTUP);
      // The turn shows as running before its request reaches the server.
      await pty.waitFor(() => server.requests.length === 1, STARTUP);
      await type(pty, 'second');
      await pty.waitFor((term) => /queued: second/.test(screen(term)), STARTUP);
      t.equal(server.requests.length, 1, 'the queued message waits for the turn');
      slow.release();
      await pty.waitFor((term) => screen(term).includes('Second done.'), STARTUP);
      const text = screen(pty.term);
      t.ok(text.indexOf('First done.') < text.indexOf('› second'), 'it is sent after the turn');
      t.equal(await exitTui(pty), 0);
    } finally {
      slow.release();
      await pty.close();
      await server.close();
      await ws.done();
    }
  });

  it('replays a continued session and starts a new one with /new', async (t) => {
    const ws = await project();
    const server = fakeOpenAI([textChunks('Remembered answer.'), textChunks('Fresh answer.')]);
    try {
      const first = await openTui(ws.root, server.url);
      try {
        await type(first, 'remember this');
        await first.waitFor((term) => screen(term).includes('Remembered answer.'), STARTUP);
        t.equal(await exitTui(first), 0);
      } finally {
        await first.close();
      }
      const second = await openTui(ws.root, server.url, ['--continue']);
      try {
        await second.waitFor((term) => screen(term).includes('Remembered answer.'), STARTUP);
        t.match(screen(second.term), /Continuing session code-/);
        t.match(screen(second.term), /› remember this/);
        await type(second, '/new');
        await second.waitFor((term) => /New session code-/.test(screen(term)), STARTUP);
        await type(second, 'clean slate');
        await second.waitFor((term) => screen(term).includes('Fresh answer.'), STARTUP);
        t.notOk(
          transcript(server.requests[1]!).includes('remember this'),
          'the new session starts empty',
        );
        t.equal(await exitTui(second), 0);
      } finally {
        await second.close();
      }
    } finally {
      await server.close();
      await ws.done();
    }
  });

  it('explains unknown commands and lists the help', async (t) => {
    const ws = await project();
    const server = fakeOpenAI([]);
    const pty = await openTui(ws.root, server.url);
    try {
      await type(pty, '/bogus');
      await pty.waitFor((term) => /Unknown command \/bogus/.test(screen(term)), STARTUP);
      await type(pty, '/help');
      await pty.waitFor((term) => /start a new session/.test(screen(term)), STARTUP);
      t.equal(server.requests.length, 0, 'commands never reach the model');
      await pty.sendKey('ctrl+d');
      t.equal(await pty.waitExit(STARTUP), 0, 'Ctrl+D exits from an empty composer');
    } finally {
      await pty.close();
      await server.close();
      await ws.done();
    }
  });
  it('switches models from the /model list and by id', async (t) => {
    const ws = await project();
    const server = fakeOpenAI(
      [
        textChunks('Answered by beta.'),
        textChunks('Answered by direct.'),
        textChunks('New session answer.'),
      ],
      { models: ['alpha-coder', 'beta-coder', 'gamma-chat'] },
    );
    const pty = await openTui(ws.root, server.url);
    try {
      await type(pty, '/model');
      await pty.waitFor((term) => /gamma-chat/.test(screen(term)), STARTUP);
      t.match(screen(pty.term), /type to filter/, 'the list opens in the footer');
      await pty.send('coder');
      await pty.waitFor((term) => /filter: coder/.test(screen(term)), STARTUP);
      t.notOk(/gamma-chat/.test(screen(pty.term)), 'the filter narrows the list');
      await pty.sendKey('down');
      await pty.sendKey('enter');
      await pty.waitFor((term) => /Model: beta-coder/.test(screen(term)), STARTUP);
      t.notOk(/type to filter|filter: coder/.test(screen(pty.term)), 'the list closes');
      await type(pty, 'hello');
      await pty.waitFor((term) => screen(term).includes('Answered by beta.'), STARTUP);
      // The answer can render before the turn ends; commands such as /new need it over.
      await idle(pty);
      t.equal(server.requests[0]!.model, 'beta-coder', 'the turn used the chosen model');

      await type(pty, '/model direct-id');
      await pty.waitFor((term) => /Model: direct-id/.test(screen(term)), STARTUP);
      await type(pty, 'again');
      await pty.waitFor((term) => screen(term).includes('Answered by direct.'), STARTUP);
      await idle(pty);
      t.equal(server.requests[1]!.model, 'direct-id');
      t.match(
        transcript(server.requests[1]!),
        /Answered by beta\./,
        'the conversation carries across models',
      );

      await type(pty, '/model');
      await pty.waitFor((term) => /alpha-coder/.test(screen(term)), STARTUP);
      await pty.sendKey('escape');
      await pty.waitFor((term) => !/type to filter/.test(screen(term)), STARTUP);
      t.match(screen(pty.term), /direct-id/, 'Esc keeps the current model');
      t.equal(server.listings(), 1, 'the list is fetched once and reused');
      await type(pty, '/new');
      await pty.waitFor((term) => /New session/.test(screen(term)), STARTUP);
      await type(pty, 'three');
      await pty.waitFor((term) => screen(term).includes('New session answer.'), STARTUP);
      t.equal(server.requests[2]!.model, 'direct-id', 'a new session keeps the model');
      t.equal(await exitTui(pty), 0);
    } finally {
      await pty.close();
      await server.close();
      await ws.done();
    }
  });

  it('switches, renames, archives and deletes sessions from /sessions', async (t) => {
    const ws = await project();
    const server = fakeOpenAI([
      textChunks('Answer about alpha.'),
      textChunks('Answer about beta.'),
      textChunks('Back on alpha.'),
    ]);
    const pty = await openTui(ws.root, server.url);
    const footer = () => screen(pty.term).split('\n');
    // List rows carry the session id; scrollback lines with the same words do not.
    const row = (label: string) =>
      footer().find((line) => line.includes(label) && line.includes(' · code-')) ?? '';
    const listed = (label: string) => (term: Screen) =>
      /n new · r rename/.test(screen(term)) &&
      screen(term)
        .split('\n')
        .some((line) => line.includes(label) && line.includes(' · code-'));
    // Rows are ordered by last update, which a just-finished turn may not have
    // persisted yet, so select rows by label rather than by relative position.
    const sessionRows = () => footer().filter((line) => line.includes(' · code-'));
    const selectedRow = () => sessionRows().find((line) => line.includes('▸')) ?? '';
    const select = async (label: string) => {
      await pty.sendKey('home');
      await pty.waitFor(() => selectedRow() !== '' && selectedRow() === sessionRows()[0], STARTUP);
      while (!selectedRow().includes(label)) {
        const before = selectedRow();
        await pty.sendKey('down');
        await pty.waitFor(() => selectedRow() !== before, STARTUP);
      }
    };
    try {
      await type(pty, 'alpha topic');
      await pty.waitFor((term) => screen(term).includes('Answer about alpha.'), STARTUP);
      await idle(pty);
      await type(pty, '/new');
      await pty.waitFor((term) => /New session/.test(screen(term)), STARTUP);
      await type(pty, 'beta topic');
      await pty.waitFor((term) => screen(term).includes('Answer about beta.'), STARTUP);
      await idle(pty);

      await type(pty, '/sessions');
      await pty.waitFor(listed('alpha topic'), STARTUP);
      t.match(row('beta topic'), /▸ beta topic \(current\)/, 'the open session is selected');
      t.match(row('alpha topic'), /idle · just now · code-/);
      await pty.send('d');
      await pty.waitFor((term) => /This is the open session/.test(screen(term)), STARTUP);
      await select('alpha topic');
      await pty.sendKey('enter');
      await pty.waitFor((term) => /Switched to session/.test(screen(term)), STARTUP);
      await idle(pty);
      t.ok(screen(pty.term).includes('Answer about alpha.'), 'the history is replayed');
      await type(pty, 'follow up');
      await pty.waitFor((term) => screen(term).includes('Back on alpha.'), STARTUP);
      await idle(pty);
      const history = transcript(server.requests[2]!);
      t.ok(history.includes('alpha topic'), 'the turn continues the chosen session');
      t.notOk(history.includes('beta topic'), 'and not the other one');

      await type(pty, '/sessions');
      await pty.waitFor(listed('beta topic'), STARTUP);
      await select('beta topic');
      await pty.send('r');
      await pty.waitFor((term) => /title › beta topic/.test(screen(term)), STARTUP);
      for (let i = 0; i < 'beta topic'.length; i++) await pty.sendKey('backspace');
      await type(pty, 'Renamed beta');
      await pty.waitFor((term) => /Renamed to "Renamed beta"/.test(screen(term)), STARTUP);

      await type(pty, '/sessions');
      await pty.waitFor(listed('Renamed beta'), STARTUP);
      await select('Renamed beta');
      await pty.send('a');
      await pty.waitFor((term) => /Archived/.test(screen(term)), STARTUP);
      const archived = footer();
      t.ok(
        archived.findIndex((line) => line.includes('Archived')) <
          archived.indexOf(row('Renamed beta')),
        'the archived session moves under Archived',
      );
      await pty.send('d');
      await pty.waitFor((term) => /Press d again/.test(screen(term)), STARTUP);
      await pty.send('d');
      await pty.waitFor(
        (term) => !listed('Renamed beta')(term) && /n new/.test(screen(term)),
        STARTUP,
      );
      await pty.sendKey('escape');
      await pty.waitFor((term) => !/n new · r rename/.test(screen(term)), STARTUP);
      t.equal(server.requests.length, 3, 'managing sessions never calls the model');
      t.equal(await exitTui(pty), 0);
    } finally {
      await pty.close();
      await server.close();
      await ws.done();
    }
  });

  it('reports a provider that cannot list models', async (t) => {
    const ws = await project();
    const server = fakeOpenAI([]);
    const pty = await openTui(ws.root, server.url);
    try {
      await type(pty, '/model');
      await pty.waitFor((term) => /Could not list openai/.test(screen(term)), STARTUP);
      t.match(screen(pty.term), /use \/model <id>/);
      await pty.sendKey('escape');
      // Text sent right after ESC would parse as an Alt chord.
      await pty.waitFor((term) => !/type to filter/.test(screen(term)), STARTUP);
      t.equal(await exitTui(pty), 0);
    } finally {
      await pty.close();
      await server.close();
      await ws.done();
    }
  });

  it('exits mid-turn without waiting for the model, restoring the terminal', async (t) => {
    const ws = await project();
    const slow = held(textChunks('Never delivered.'));
    const server = fakeOpenAI([slow.response]);
    const pty = await openTui(ws.root, server.url);
    try {
      await type(pty, 'long job');
      await pty.waitFor((term) => /› long job[\s\S]*esc to interrupt/.test(screen(term)), STARTUP);
      t.match(screen(pty.term), /› long job/, 'the message is committed before exit');
      const started = Date.now();
      await type(pty, '/exit');
      t.equal(await pty.waitExit(STARTUP), 0, 'exits while the response is still held');
      t.ok(Date.now() - started < 10_000, 'the held response is not awaited');
      // Exit can be observed before the harness has read the final output.
      await pty.waitFor((term) => !/esc to interrupt|shift\+tab/.test(screen(term)), STARTUP);
      t.match(screen(pty.term), /› long job/, 'the footer is cleared and the scrollback kept');
    } finally {
      slow.release();
      await pty.close();
      await server.close();
      await ws.done();
    }
  });
});

describe('relativeTime', () => {
  it('rounds elapsed time down to the largest whole unit', async (t) => {
    const { relativeTime } = await import('internal:commands/code/tui');
    const now = 10 * 86_400_000;
    const ago = [
      -5_000,
      0,
      59_000,
      60_000,
      59 * 60_000,
      3_600_000,
      24 * 3_600_000 - 60_000,
      86_400_000,
      9 * 86_400_000,
    ];
    t.deepEqual(
      ago.map((ms) => relativeTime(now - ms, now)),
      [
        'just now',
        'just now',
        'just now',
        '1m ago',
        '59m ago',
        '1h ago',
        '23h ago',
        '1d ago',
        '9d ago',
      ],
    );
  });
});
