/**
 * Every public closable participates in explicit resource management.
 *
 * The guard introspects each public builtin's runtime exports: a class whose
 * instances can be closed, stopped, terminated, destroyed, shut down, killed,
 * cancelled, or disposed (including `Symbol.dispose`) must also implement
 * `Symbol.asyncDispose`. A second guard checks the objects that public
 * factories return. The per-type cases then prove that `await using` reaches
 * the canonical verb and that repeated disposal is safe.
 */
import { describe, it } from 'fino:test/test';
import { builtinSources } from 'internal:loader-hooks';
import { Compressor, Decompressor } from 'fino:compress';
import { Watcher } from 'fino:file/watch';
import { Socket } from 'fino:net/socket';
import { EventSource } from 'fino:net/http/eventsource';
import { WebSocket } from 'fino:net/http/websocket';
import { WebTransport } from 'fino:net/http/webtransport';
import { HttpClient } from 'fino:net/http/client';
import { PostgresPool } from 'fino:database/postgres';
import { agent } from 'fino:ai/agent';
import { acpServer } from 'fino:ai/acp';
import { MCPClient } from 'fino:ai/mcp';
import { AISandbox } from 'fino:ai/sandbox';
import { memoryTransportPair } from 'fino:jsonrpc/transport';
import { Realm } from 'fino:realm';
import {
  BatchLogRecordProcessor,
  BatchSpanProcessor,
  InMemoryExporter,
  ManualMetricReader,
  OTLPHttpJsonExporter,
  OtelSDK,
  PeriodicMetricReader,
} from 'fino:opentelemetry/sdk';
import { ClusterClient } from 'internal:cluster/client';
import { SeedServer } from 'internal:cluster/seed';
import type { GenerateRequest, Model, ModelStream } from 'fino:ai/model';
import { local } from 'fino:ai/model/local';
import { serve as h3Serve, h3Available } from 'internal:net/http/h3';
import { quicAvailable } from 'fino:net/quic';
import { serve as httpServe } from 'fino:net/http/server';
import { openPty } from 'fino:test/pty';
import { Process, execPath } from 'fino:process';
import { DiskFileSystem } from 'fino:file';
import { Database, sqliteAvailable } from 'fino:database/sqlite';
import { Generator, tensor } from 'fino:tensor';
import { Linear, Parameter } from 'fino:tensor/nn';
import { SGD } from 'fino:tensor/optim';
import { topic } from 'fino:context/topic';
import { getMeterProvider } from 'fino:opentelemetry';

/** Run inside a terminal: the TUI factories need a TTY to start. */
const TUI_FACTORIES = `
import { h } from 'fino:ui';
import { Text, render } from 'fino:tty/tui';
import { renderInline } from 'fino:tty/inline';
import { writeStdout } from 'fino:tty';
const results = [];
{
  const app = render(h(Text, null, 'tui'), { input: false });
  results.push('tui=' + typeof app[Symbol.asyncDispose] + '/' + typeof app[Symbol.dispose]);
  await using _app = app;
}
{
  const app = renderInline(h(Text, null, 'inline'), { input: false });
  results.push('inline=' + typeof app[Symbol.asyncDispose]);
  await using _app = app;
}
await writeStdout('FACTORIES ' + results.join(' ') + '\\r\\n');
`;

const VERBS = [
  'close',
  'stop',
  'terminate',
  'destroy',
  'shutdown',
  'kill',
  'cancel',
  'dispose',
] as const;

/**
 * Exported classes that deliberately do not implement `Symbol.asyncDispose`.
 * Every entry needs a reason a reviewer can check.
 */
const ALLOWLIST: Record<string, string> = {
  // fino:opentelemetry/sdk (re-exported by fino:opentelemetry)
  SpanProcessor:
    'Extension contract: the SDK owns processor lifetime and calls shutdown(); callers pass structural object literals, so a required dispose member would break them. Concrete processors dispose.',
  LogRecordProcessor:
    'Extension contract: the SDK owns processor lifetime and calls shutdown(); callers pass structural object literals. Concrete processors dispose.',
  MetricReader:
    'Extension contract: the SDK owns reader lifetime and calls shutdown(); callers pass structural object literals. Concrete readers dispose.',
  // fino:ai/session (re-exported by fino:ai)
  Session:
    'cancel() records a durable cancelled outcome in the conversation store; the handle owns no resources, and leaving a scope must not cancel durable work.',
  // fino:workflow
  WorkflowRun:
    'cancel() durably cancels the stored workflow run; the handle owns no resources, and leaving a scope must not cancel durable work.',
  // fino:ai/subagents
  SubagentPool:
    'cancel(id) cancels one child run by id; it is not a teardown of the pool, which owns no resources of its own.',
};

type Closable = { [Symbol.asyncDispose](): Promise<void> } & Record<string, unknown>;

/**
 * Hold `value` with `await using`, check the canonical `verb` ran, then dispose
 * twice more to prove idempotence.
 */
async function checkDisposal(
  t: { equal: Function; ok: Function },
  label: string,
  value: Closable,
  verb: string,
): Promise<void> {
  const original = value[verb] as (...args: unknown[]) => unknown;
  let calls = 0;
  value[verb] = (...args: unknown[]) => {
    calls++;
    return original.apply(value, args);
  };
  {
    await using _held = value;
  }
  t.ok(calls >= 1, `${label}: await using calls ${verb}()`);
  await value[Symbol.asyncDispose]();
  await value[Symbol.asyncDispose]();
  t.ok(true, `${label}: repeated asyncDispose is harmless`);
  const dispose = (value as { [Symbol.dispose]?: () => void })[Symbol.dispose];
  if (typeof dispose === 'function') dispose.call(value);
}

function silentModel(): Model {
  return {
    name: 'silent',
    stream(_req: GenerateRequest): ModelStream {
      throw new Error('not used');
    },
    async generate() {
      throw new Error('not used');
    },
  } as unknown as Model;
}

class FakeTransport {
  nodeId: string;
  closed = 0;
  constructor(nodeId: string) {
    this.nodeId = nodeId;
  }
  send(): void {}
  broadcast(): void {}
  on(): void {}
  async listen(): Promise<void> {}
  async close(): Promise<void> {
    this.closed++;
  }
}

describe('lifecycle disposal', () => {
  it('every exported closable class in a public module implements Symbol.asyncDispose', async (t) => {
    const specifiers = (builtinSources() as unknown as [string, string][])
      .map(([specifier]) => specifier)
      .filter(
        (specifier) => specifier.startsWith('fino:') && !specifier.startsWith('fino:commands'),
      )
      .sort();
    t.ok(specifiers.length > 50, 'enumerates the public builtins');
    const missing: string[] = [];
    const used = new Set<string>();
    let closables = 0;
    for (const specifier of specifiers) {
      const exports = (await import(specifier)) as Record<string, unknown>;
      for (const [name, value] of Object.entries(exports)) {
        if (typeof value !== 'function' || value.prototype === undefined) continue;
        const proto = value.prototype as Record<PropertyKey, unknown>;
        const closable =
          typeof proto[Symbol.dispose] === 'function' ||
          VERBS.some((verb) => typeof proto[verb] === 'function');
        if (!closable) continue;
        closables++;
        if (typeof proto[Symbol.asyncDispose] === 'function') continue;
        if (name in ALLOWLIST) {
          used.add(name);
          continue;
        }
        missing.push(`${specifier} ${name}`);
      }
    }
    t.ok(closables > 30, `found ${closables} closable exports`);
    t.deepEqual(missing, [], 'closable classes without Symbol.asyncDispose');
    t.deepEqual(
      Object.keys(ALLOWLIST).filter((key) => !used.has(key)),
      [],
      'every allowlist entry is still needed',
    );
  });

  it('objects returned by public factories implement Symbol.asyncDispose', async (t) => {
    const factories: Array<[string, () => Promise<object | null>]> = [
      [
        'fino:net/socket Socket.listen()',
        async () => Socket.listen({ family: 'ipv4', ip: '127.0.0.1', port: 0 }),
      ],
      [
        'fino:net/http/server serve()',
        async () => httpServe({ port: 0 }, (() => new Response('ok')) as never),
      ],
      [
        'internal:net/http/h3 serve()',
        async () =>
          quicAvailable && h3Available
            ? h3Serve(
                {
                  port: 0,
                  certificateFile: 'tests/net/fixtures/test.crt',
                  privateKeyFile: 'tests/net/fixtures/test.key',
                },
                () => new Response('ok'),
              )
            : null,
      ],
      [
        'fino:ai/model/local local()',
        async () =>
          local({
            model: '/tmp/model.gguf',
            bindings: {
              async open() {
                return 1;
              },
              async generate() {
                return '';
              },
              close() {},
            } as never,
          }),
      ],
      ['fino:jsonrpc/transport memoryTransportPair()', async () => memoryTransportPair()[0]],
      ['fino:test/pty openPty()', async () => openPty('/bin/sh', ['-c', 'sleep 30'])],
    ];
    for (const [label, create] of factories) {
      const value = (await create()) as Closable | null;
      if (value === null) {
        t.ok(true, `${label}: unavailable on this host`);
        continue;
      }
      t.equal(typeof value[Symbol.asyncDispose], 'function', `${label} result is async-disposable`);
      await value[Symbol.asyncDispose]();
    }
    // TuiApp and InlineApp need a terminal, so they are checked in a pty child.
    const dir = `/tmp/fino-dispose-factories-${Date.now()}-${Math.floor(Math.random() * 1e6)}`;
    const files = new DiskFileSystem();
    await files.mkdir(dir);
    await files.writeFile(`${dir}/factories.ts`, new TextEncoder().encode(TUI_FACTORIES));
    await using pty = await openPty(execPath, [`${dir}/factories.ts`], { cols: 80, rows: 8 });
    await pty.waitFor((term) => term.text().join('').includes('FACTORIES'), { timeout: 30_000 });
    const line = pty.term.text().join('');
    t.ok(line.includes('tui=function/function'), `fino:tty/tui render() result disposes: ${line}`);
    t.ok(
      line.includes('inline=function'),
      `fino:tty/inline renderInline() result disposes: ${line}`,
    );
    t.equal(await pty.waitExit(), 0, 'both apps restored the terminal and exited');
  });

  it('processes, statements, tensors, and handles dispose through their verb', async (t) => {
    const child = new Process('/bin/sleep', ['30']);
    await checkDisposal(t, 'Process', child as never, 'kill');
    const status = await child.wait().catch((error: Error) => error);
    t.ok(status instanceof Error, 'disposal already reaped the child, so wait() reports it');
    const exited = new Process('/usr/bin/true', []);
    await exited.wait();
    await exited[Symbol.asyncDispose]();
    t.ok(true, 'disposing an already-reaped process does not signal it');

    if (sqliteAvailable) {
      await using db = await Database.open(':memory:');
      await checkDisposal(t, 'Statement', db.prepare('SELECT 1') as never, 'finalize');
    }

    const value = tensor([1, 2], { dtype: 'f32' });
    await checkDisposal(t, 'Tensor', value as never, 'dispose');
    t.equal(value.disposed, true);
    const linear = new Linear(2, 2, { generator: new Generator(1) });
    await checkDisposal(t, 'Module', linear as never, 'dispose');
    t.equal(linear.disposed, true);
    const parameter = new Parameter(tensor([1], { dtype: 'f32' }));
    const optimizer = new SGD([parameter], { lr: 0.1 });
    await checkDisposal(t, 'Optimizer', optimizer as never, 'dispose');
    t.equal(optimizer.disposed, true);
    await checkDisposal(t, 'Parameter', parameter as never, 'dispose');

    const events = topic<number>('fino:test:lifecycle-dispose');
    let delivered = 0;
    const subscription = events.subscribe(() => delivered++);
    await checkDisposal(t, 'SubscriptionHandle', subscription as never, 'dispose');
    events.publish(1);
    t.equal(delivered, 0, 'a disposed subscription receives nothing');

    const gauge = getMeterProvider()
      .getMeter('lifecycle-dispose')
      .createObservableGauge('lifecycle.dispose', () => ({ value: 1 }));
    await checkDisposal(t, 'ObservableGauge', gauge as never, 'dispose');
  });

  it('streams, watchers, ports, and sockets dispose through close()', async (t) => {
    await checkDisposal(t, 'Compressor', new Compressor({ format: 'gzip' }) as never, 'close');
    await checkDisposal(t, 'Decompressor', new Decompressor({ format: 'gzip' }) as never, 'close');
    await checkDisposal(t, 'Watcher', new Watcher() as never, 'close');
    await checkDisposal(t, 'MessagePort', new MessageChannel().port1 as never, 'close');
    const server = Socket.listen({ family: 'ipv4', ip: '127.0.0.1', port: 0 });
    const client = await Socket.connect(server.address);
    await checkDisposal(t, 'Socket', client as never, 'close');
    t.equal(client.closed, true, 'socket is closed');
    await checkDisposal(t, 'Server', server as never, 'close');
    t.equal(server.closed, true, 'listener is closed');
  });

  it('HTTP clients and browser-style transports dispose through close()', async (t) => {
    const client = new HttpClient();
    const session = await client.session('http://127.0.0.1:1');
    await checkDisposal(t, 'HttpSession', session as never, 'close');
    await checkDisposal(t, 'HttpClient', client as never, 'close');
    await t.rejects(() => client.session('http://127.0.0.1:1'), /closed/);

    const source = new EventSource('http://127.0.0.1:1/events');
    source.onerror = () => {};
    await checkDisposal(t, 'EventSource', source as never, 'close');
    t.equal(source.readyState, EventSource.CLOSED);

    const socket = new WebSocket('ws://127.0.0.1:65535/');
    socket.onerror = () => {};
    await checkDisposal(t, 'WebSocket', socket as never, 'close');

    const transport = new WebTransport('https://127.0.0.1:1/');
    transport.ready.catch(() => {});
    await checkDisposal(t, 'WebTransport', transport as never, 'close');
    t.deepEqual(await transport.closed, { closeCode: 0, reason: '' }, 'closed settles cleanly');
  });

  it('AI sessions, servers, clients, and sandboxes dispose through their verb', async (t) => {
    const session = agent({ model: silentModel() }).createSession();
    await checkDisposal(t, 'AgentSession', session as never, 'close');
    {
      using held = agent({ model: silentModel() }).createSession();
      t.ok(held, 'AgentSession also supports using');
    }
    await checkDisposal(
      t,
      'AcpServer',
      acpServer({ agent: agent({ model: silentModel() }) }) as never,
      'close',
    );
    const [transport] = memoryTransportPair();
    await checkDisposal(t, 'MCPClient', new MCPClient({ transport }) as never, 'close');
    const sandbox = new AISandbox('export default () => 1');
    await checkDisposal(t, 'AISandbox', sandbox as never, 'terminate');
    await t.rejects(() => sandbox.call(), /terminated/);
  });

  it('Realms and their ports dispose through terminate() and close()', async (t) => {
    const realm = Realm.fromSource('export default () => 1');
    t.equal(await realm.call(), 1);
    await checkDisposal(t, 'Realm', realm as never, 'terminate');
    // terminate() travels over the port, so the port is disposed afterwards.
    await checkDisposal(t, 'RealmPort', realm.port as never, 'close');
  });

  it('database pools and cluster endpoints dispose through close() and stop()', async (t) => {
    const pool = new PostgresPool('postgres://nobody@127.0.0.1:1/none');
    await checkDisposal(t, 'PostgresPool', pool as never, 'close');
    await t.rejects(() => pool.connect(), /closed/);

    const clientTransport = new FakeTransport('node-a');
    await checkDisposal(
      t,
      'ClusterClient',
      new ClusterClient(clientTransport as never, 'node-a') as never,
      'stop',
    );
    t.equal(clientTransport.closed, 1, 'repeated stops close the cluster client transport once');
    const seedTransport = new FakeTransport('seed');
    await checkDisposal(t, 'SeedServer', new SeedServer(seedTransport as never) as never, 'stop');
    t.equal(seedTransport.closed, 1, 'repeated stops close the seed transport once');
  });

  it('OpenTelemetry components dispose through shutdown()', async (t) => {
    const exporter = new InMemoryExporter();
    await checkDisposal(
      t,
      'OtelSDK',
      new OtelSDK({ exporters: [exporter] }).start() as never,
      'shutdown',
    );
    await checkDisposal(t, 'OTLPHttpJsonExporter', new OTLPHttpJsonExporter() as never, 'shutdown');
    await checkDisposal(
      t,
      'BatchSpanProcessor',
      new BatchSpanProcessor(exporter) as never,
      'shutdown',
    );
    await checkDisposal(
      t,
      'BatchLogRecordProcessor',
      new BatchLogRecordProcessor(exporter) as never,
      'shutdown',
    );
    await checkDisposal(t, 'ManualMetricReader', new ManualMetricReader() as never, 'shutdown');
    await checkDisposal(
      t,
      'PeriodicMetricReader',
      new PeriodicMetricReader(exporter) as never,
      'shutdown',
    );
  });
});
