/**
 * Every public closable participates in explicit resource management.
 *
 * The guard introspects each public builtin's runtime exports: a class whose
 * instances can be closed, stopped, terminated, destroyed, or shut down must
 * also implement `Symbol.asyncDispose`. The per-type cases then prove that
 * `await using` reaches the canonical verb and that repeated disposal is safe.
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

const VERBS = ['close', 'stop', 'terminate', 'destroy', 'shutdown'] as const;

/**
 * Exported classes that deliberately do not implement `Symbol.asyncDispose`.
 * Every entry needs a reason a reviewer can check.
 */
const ALLOWLIST: Record<string, string> = {
  'fino:opentelemetry/sdk#SpanProcessor':
    'Extension contract: the SDK owns processor lifetime and calls shutdown(); callers pass structural object literals, so a required dispose member would break them. Concrete processors dispose.',
  'fino:opentelemetry/sdk#LogRecordProcessor':
    'Extension contract: the SDK owns processor lifetime and calls shutdown(); callers pass structural object literals. Concrete processors dispose.',
  'fino:opentelemetry/sdk#MetricReader':
    'Extension contract: the SDK owns reader lifetime and calls shutdown(); callers pass structural object literals. Concrete readers dispose.',
};

function allowlistKey(specifier: string, name: string): string {
  // `fino:opentelemetry` re-exports the SDK classes; key them by their home module.
  const home = specifier === 'fino:opentelemetry' ? 'fino:opentelemetry/sdk' : specifier;
  return `${home}#${name}`;
}

type Closable = { [Symbol.asyncDispose](): Promise<void> } & Record<string, unknown>;

/**
 * Hold `value` with `await using`, check the canonical `verb` ran, then dispose
 * twice more to prove idempotence.
 */
async function checkDisposal(
  t: { equal: Function; ok: Function },
  label: string,
  value: Closable,
  verb: (typeof VERBS)[number],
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
        if (!VERBS.some((verb) => typeof proto[verb] === 'function')) continue;
        closables++;
        if (typeof proto[Symbol.asyncDispose] === 'function') continue;
        const key = allowlistKey(specifier, name);
        if (key in ALLOWLIST) {
          used.add(key);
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

    const socket = new WebSocket('ws://127.0.0.1:1/');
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
    t.ok(clientTransport.closed >= 1, 'cluster client closed its transport');
    const seedTransport = new FakeTransport('seed');
    await checkDisposal(t, 'SeedServer', new SeedServer(seedTransport as never) as never, 'stop');
    t.ok(seedTransport.closed >= 1, 'seed closed its transport');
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
