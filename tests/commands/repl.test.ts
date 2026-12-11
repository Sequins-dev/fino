import { describe, it } from 'fino:test/test';
import { Realm } from 'fino:realm';
import { EnvelopeKind } from 'internal:realm/envelope';
import { addControlHandler, postControl, type RealmPort } from 'internal:realm/transport-port';
import { Process, env, execPath } from 'fino:process';
import { openPty, type PtyHandle } from 'fino:test/pty';
const encodeUtf8 = (value: string): Uint8Array => new TextEncoder().encode(value);
const decodeUtf8 = (value: ArrayBuffer | ArrayBufferView): string =>
  new TextDecoder().decode(value);
async function readAll(reader: AsyncIterable<Uint8Array>): Promise<string> {
  const chunks: Uint8Array[] = [];
  for await (const chunk of reader) chunks.push(chunk);
  const total = chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0);
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return decodeUtf8(merged);
}
async function runRepl(input: string | Uint8Array): Promise<{
  stdout: string;
  stderr: string;
  result: Awaited<ReturnType<Process['wait']>>;
}> {
  const childEnv: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) {
    if (value !== undefined) childEnv[key] = value;
  }
  const proc = new Process(execPath, ['repl'], { env: childEnv });
  await proc.stdin.write(typeof input === 'string' ? encodeUtf8(input) : input);
  proc.stdin.close();
  const [stdout, stderr, result] = await Promise.all([
    readAll(proc.stdout),
    readAll(proc.stderr),
    proc.wait(),
  ]);
  return {
    stdout,
    stderr,
    result,
  };
}
interface EvalOutcome {
  ok: boolean;
  value?: unknown;
  message?: string;
}
function sendEval(port: RealmPort, id: number, code: string): void {
  postControl(port, EnvelopeKind.ReplEval, id, code);
}
function awaitResponse(port: RealmPort, id: number): Promise<EvalOutcome> {
  return new Promise((resolve) => {
    const detach = addControlHandler(port, (envelope, value) => {
      if (envelope.correlation !== id) return false;
      if (envelope.kind === EnvelopeKind.ReplEvalResult) {
        detach();
        resolve({ ok: true, value });
        return true;
      }
      if (envelope.kind === EnvelopeKind.ReplEvalError) {
        detach();
        const err = value as { message?: string } | null | undefined;
        resolve({ ok: false, message: err?.message });
        return true;
      }
      return false;
    });
  });
}
async function evalIn(port: RealmPort, id: number, code: string): Promise<EvalOutcome> {
  const pending = awaitResponse(port, id);
  sendEval(port, id, code);
  return pending;
}
async function withRepl(fn: (port: RealmPort) => Promise<void>): Promise<void> {
  const realm = new Realm({ repl: true });
  const port = realm.port as unknown as RealmPort;
  port.start();
  const runPromise = realm.run();
  try {
    await fn(port);
  } finally {
    // Terminate through the public API: a termination request is runtime
    // protocol carried in the envelope header, so it cannot be posted as a
    // message payload.
    realm.terminate();
    port.close();
    await runPromise;
  }
}
describe('REPL realm', () => {
  it('evaluates a simple expression', async (t) => {
    await withRepl(async (port) => {
      const res = await evalIn(port, 1, '1 + 2');
      t.equal(res.ok, true, 'result envelope received');
      t.equal(res.value, 3, 'got correct value');
    });
  });
  it('persists state across multiple evals', async (t) => {
    await withRepl(async (port) => {
      const r1 = await evalIn(port, 1, 'let x = 42');
      t.equal(r1.ok, true, 'let declaration succeeds');
      const r2 = await evalIn(port, 2, 'x + 1');
      t.equal(r2.ok, true, 'variable visible');
      t.equal(r2.value, 43, 'correct value');
    });
  });
  it('allows re-declaration of let in REPL mode', async (t) => {
    await withRepl(async (port) => {
      await evalIn(port, 1, 'let y = 10');
      const r2 = await evalIn(port, 2, 'let y = 20');
      t.equal(r2.ok, true, 'redeclare succeeds');
      const r3 = await evalIn(port, 3, 'y');
      t.equal(r3.value, 20, 'updated value');
    });
  });
  it('returns error envelope for SyntaxError', async (t) => {
    await withRepl(async (port) => {
      const res = await evalIn(port, 1, '1 +');
      t.equal(res.ok, false, 'error envelope received');
      t.ok(typeof res.message === 'string', 'message present');
    });
  });
  it('returns error envelope for ReferenceError', async (t) => {
    await withRepl(async (port) => {
      const res = await evalIn(port, 1, 'undeclaredVariableXyz');
      t.equal(res.ok, false, 'error envelope received');
      t.ok(typeof res.message === 'string', 'message present');
    });
  });
  it('handles top-level await', async (t) => {
    await withRepl(async (port) => {
      const res = await evalIn(port, 1, 'await Promise.resolve(99)');
      t.equal(res.ok, true, 'result envelope received');
      t.equal(res.value, 99, 'awaited value correct');
    });
  });
  it('ignores spoofed __eval user postMessage payloads (EnvelopeKind isolation)', async (t) => {
    await withRepl(async (port) => {
      let spoofedControlFrame = false;
      const detach = addControlHandler(port, (envelope) => {
        if (
          envelope.correlation === 777 &&
          (envelope.kind === EnvelopeKind.ReplEvalResult ||
            envelope.kind === EnvelopeKind.ReplEvalError)
        ) {
          spoofedControlFrame = true;
        }
        return false;
      });
      try {
        // Send a plain user message with the legacy __eval property.
        port.postMessage({
          __eval: true,
          id: 777,
          code: 'globalThis.__spoofedEval = true; 123',
        });
        // Follow with a real control-frame eval; because channel frames are FIFO,
        // if the spoofed message had triggered eval it would have run before this.
        const check = await evalIn(port, 2, 'typeof globalThis.__spoofedEval');
        t.equal(check.ok, true, 'legitimate control-frame eval succeeds');
        t.equal(check.value, 'undefined', 'spoofed postMessage did not evaluate code');
        t.equal(spoofedControlFrame, false, 'spoofed postMessage produced no eval response');
      } finally {
        detach();
      }
    });
  });
  it('buffers early ReplEval control frames sent before handler installation', async (t) => {
    await withRepl(async (port) => {
      const first = awaitResponse(port, 10);
      const second = awaitResponse(port, 11);
      sendEval(port, 10, 'const early = 7');
      sendEval(port, 11, 'early * 6');
      const [r1, r2] = await Promise.all([first, second]);
      t.equal(r1.ok, true, 'first early eval succeeds');
      t.equal(r2.ok, true, 'second early eval succeeds');
      t.equal(r2.value, 42, 'early evals execute in FIFO order');
    });
  });
  it('rejects repl with process, remote, or watch options', async (t) => {
    for (const option of ['process', 'remote', 'watch'] as const) {
      t.throws(
        () =>
          new Realm({
            repl: true,
            [option]: true,
          }),
        /repl: true is not supported with process, remote, or watch/,
        `throws for ${option} + repl`,
      );
    }
  });
});
describe('REPL CLI', () => {
  it('evaluates stdin expressions and exits on .exit', async (t) => {
    const { stdout, stderr, result } = await runRepl('1 + 2\n.exit\n');
    t.equal(result.code, 0, 'repl exits successfully');
    t.equal(stderr, '', 'repl does not write stderr');
    t.ok(stdout.includes('Fino REPL'), 'repl prints the banner');
    t.ok(stdout.includes('> 3\n'), 'repl prints expression results');
  });
  it('continues multiline input until brackets close', async (t) => {
    const { stdout, stderr, result } = await runRepl('({\nanswer: 42\n})\n.exit\n');
    t.equal(result.code, 0, 'multiline repl exits successfully');
    t.equal(stderr, '', 'multiline repl does not write stderr');
    t.ok(stdout.includes('... '), 'multiline repl prints continuation prompts');
    t.ok(stdout.includes('"answer": 42'), 'multiline expression result is formatted');
  });
  it('formats object and JSON-compatible results', async (t) => {
    const { stdout, stderr, result } = await runRepl('({ name: "fino", values: [1, 2] })\n.exit\n');
    t.equal(result.code, 0, 'object repl exits successfully');
    t.equal(stderr, '', 'object repl does not write stderr');
    t.ok(stdout.includes('"name": "fino"'), 'object result includes string properties');
    t.ok(
      stdout.includes('"values": [\n    1,\n    2\n  ]'),
      'object result includes nested JSON values',
    );
  });
  it('prints thrown errors and keeps the session alive', async (t) => {
    const { stdout, stderr, result } = await runRepl('throw new Error("boom")\n21 * 2\n.exit\n');
    t.equal(result.code, 0, 'error repl exits successfully');
    t.equal(stderr, '', 'error repl does not write stderr');
    t.ok(stdout.includes('boom'), 'thrown error message is printed');
    t.ok(stdout.includes('> 42\n'), 'repl continues after thrown errors');
  });
  it('edits input at the cursor with left and right arrows', async (t) => {
    const { stdout, stderr, result } = await runRepl('12\x1B[D+\x1B[C*10\n.exit\n');
    t.equal(result.code, 0, 'cursor-edit repl exits successfully');
    t.equal(stderr, '', 'cursor-edit repl does not write stderr');
    t.ok(
      stdout.includes('> 21\n'),
      'left and right arrows edit the submitted expression at the cursor',
    );
  });
  it('navigates submitted input history with up and down arrows', async (t) => {
    const { stdout, stderr, result } = await runRepl('1 + 2\n4 + 5\n\x1B[A\x1B[A\x1B[B\n.exit\n');
    t.equal(result.code, 0, 'history repl exits successfully');
    t.equal(stderr, '', 'history repl does not write stderr');
    const results = [...stdout.matchAll(/^> (\d+)$/gm)].map((match) => match[1]);
    t.deepEqual(
      results,
      ['3', '9', '9'],
      'up and down arrows recall previous submitted expressions',
    );
  });
  it('falls back when a result cannot be JSON stringified', async (t) => {
    const { stdout, stderr, result } = await runRepl('const a = {}; a.self = a; a\n.exit\n');
    t.equal(result.code, 0, 'circular object repl exits successfully');
    t.equal(stderr, '', 'circular object repl does not write stderr');
    t.ok(
      stdout.includes('> Object\n'),
      'circular object falls back to inspector description formatting',
    );
  });
  it('exits on stdin EOF, Ctrl-D, and Ctrl-C', async (t) => {
    const eof = await runRepl('1 + 1\n');
    const ctrlD = await runRepl('');
    const ctrlC = await runRepl('');
    t.equal(eof.result.code, 0, 'EOF exits successfully');
    t.ok(eof.stdout.includes('> 2\n'), 'EOF still evaluates preceding input');
    t.equal(ctrlD.result.code, 0, 'Ctrl-D exits successfully');
    t.equal(ctrlD.stderr, '', 'Ctrl-D does not write stderr');
    t.equal(ctrlC.result.code, 0, 'Ctrl-C exits successfully');
    t.equal(ctrlC.stderr, '', 'Ctrl-C does not write stderr');
  });
});

// The pty child competes with other suite processes for startup time.
const PTY_STARTUP = { timeout: 30_000 };
const screen = (pty: PtyHandle): string => pty.term.text().join('\n');
async function withPtyRepl(run: (pty: PtyHandle) => Promise<void>): Promise<void> {
  const pty = await openPty(execPath, ['repl'], {
    cols: 80,
    rows: 24,
    env: { PATH: env.PATH ?? '/usr/bin:/bin', ...(env.HOME ? { HOME: env.HOME } : {}) },
  });
  try {
    await pty.waitFor((term) => term.text().some((line) => line.trimEnd() === '>'), PTY_STARTUP);
    await run(pty);
  } finally {
    await pty.close();
  }
}
describe('REPL terminal input', () => {
  it('decodes UTF-8 input split across terminal reads', async (t) => {
    await withPtyRepl(async (pty) => {
      await pty.send('"é');
      // Split the four-byte emoji and three-byte CJK character mid-sequence.
      await pty.send(new Uint8Array([0xf0, 0x9f]));
      await pty.send(new Uint8Array([0x98, 0x80, 0xe4]));
      await pty.send(new Uint8Array([0xb8, 0xad]));
      await pty.send('".length + ":" + "é😀中"');
      await pty.sendKey('enter');
      await pty.waitFor((term) => term.text().some((line) => line.startsWith('4:é😀中')));
      t.ok(screen(pty).includes('> "é😀中".length'), 'the input line echoes decoded characters');
      t.notOk(screen(pty).includes('Ã'), 'input bytes are not widened to Latin-1');
      await pty.send('.exit');
      await pty.sendKey('enter');
      t.equal(await pty.waitExit(PTY_STARTUP), 0, 'the REPL exits cleanly');
    });
  });
  it('edits around non-BMP characters as whole code points', async (t) => {
    await withPtyRepl(async (pty) => {
      await pty.send('"a😀b😀c"');
      await pty.sendKey('left');
      await pty.sendKey('left');
      await pty.sendKey('backspace');
      await pty.sendKey('left');
      await pty.sendKey('left');
      await pty.send('\x1B[3~');
      await pty.send('X');
      await pty.sendKey('enter');
      await pty.waitFor((term) => term.text().some((line) => line === 'aXbc'));
      t.notOk(screen(pty).includes('\uFFFD'), 'no surrogate half is left behind');
    });
  });
});
describe('REPL CLI UTF-8 input', () => {
  it('replaces malformed UTF-8 without swallowing the following key', async (t) => {
    // A truncated two-byte lead (0xC3) followed by Enter, then a stray
    // continuation byte (0xA9) inside a string literal.
    const bytes = new Uint8Array([
      ...encodeUtf8('"a'),
      0xc3,
      ...encodeUtf8('"\n"'),
      0xa9,
      ...encodeUtf8('b".length\n.exit\n'),
    ]);
    const { stdout, stderr, result } = await runRepl(bytes);
    t.equal(result.code, 0, 'malformed input does not end the session');
    t.equal(stderr, '', 'malformed input does not write stderr');
    t.ok(
      stdout.includes('> a\uFFFD\n'),
      'a truncated sequence decodes to U+FFFD and Enter still submits',
    );
    t.ok(stdout.includes('> 2\n'), 'a stray continuation byte decodes to one U+FFFD');
  });
  it('decodes multi-byte characters from piped input', async (t) => {
    const { stdout, result } = await runRepl('"é😀中"\n.exit\n');
    t.equal(result.code, 0, 'UTF-8 repl exits successfully');
    t.ok(stdout.includes('> é😀中\n'), 'multi-byte characters round-trip through the REPL');
  });
});
