/**
 * Tests for the Facade RPC mechanism.
 *
 * Facades let a parent-realm implement an interface that child realms call.
 * The call is forwarded via `internal:parent-rpc` and settled when the
 * parent's handler returns.
 *
 * These tests cover thread-realm facades; process realm facades follow
 * the same path through a different transport.
 */
import { describe, it } from 'fino:test/test';
import { Realm, Facade, FacadeHandle, ImportMap } from 'fino:realm';
import { EnvelopeKind } from 'internal:realm/envelope';
import type facadeCallFn from './fixtures/facade-call.ts';
import type facadeUnknownFn from './fixtures/facade-unknown-method.ts';
import type facadeStreamFn from './fixtures/facade-stream-fn.ts';
import type facadeStreamErrorFn from './fixtures/facade-stream-error-fn.ts';
import type facadeHandleFn from './fixtures/facade-handle-fn.ts';
import type facadeHandleSinkFn from './fixtures/facade-handle-sink-fn.ts';
import type facadeRequestKindsFn from './fixtures/facade-request-kinds-fn.ts';
import type facadeSinkFn from './fixtures/facade-sink-fn.ts';
import type facadeSinkAbortFn from './fixtures/facade-sink-abort-fn.ts';
describe('Facade RPC — reactor-pooled realm', () => {
  it('basic call-response round-trip', async (t) => {
    const facade = new Facade('fino:test-facade', ['greet']).handle(
      'greet',
      async (name) => `hello ${name}`,
    );
    const realm = new Realm<typeof facadeCallFn>({
      overrides: ImportMap.deny([
        {
          pattern: 'internal:runtime/loop',
          directive: 'inherit',
        },
        {
          pattern: 'fino:test-facade',
          directive: facade,
        },
      ]),
      entry: new URL('./fixtures/facade-call.ts', import.meta.url).pathname,
    });
    const result = await realm.call();
    t.equal(result, 'hello world', 'facade returned expected greeting');
  });
  it('handler that throws causes call() to reject', async (t) => {
    const facade = new Facade('fino:test-facade', ['greet']).handle('greet', async () => {
      throw new Error('handler exploded');
    });
    const realm = new Realm<typeof facadeCallFn>({
      overrides: ImportMap.deny([
        {
          pattern: 'internal:runtime/loop',
          directive: 'inherit',
        },
        {
          pattern: 'fino:test-facade',
          directive: facade,
        },
      ]),
      entry: new URL('./fixtures/facade-call.ts', import.meta.url).pathname,
    });
    try {
      await realm.call();
      t.fail('should have rejected');
    } catch (err) {
      t.ok(err instanceof Error, 'rejects with Error');
      t.ok(
        (err as Error).message.includes('handler exploded'),
        'error message propagated: ' + (err as Error).message,
      );
    }
  });
  it('calling an unknown method rejects', async (t) => {
    const facade = new Facade('fino:test-facade', ['greet', 'unknownMethod']).handle(
      'greet',
      async () => 'hi',
    );
    // Note: 'unknownMethod' is in exports but has no handler registered
    const realm = new Realm<typeof facadeUnknownFn>({
      overrides: ImportMap.deny([
        {
          pattern: 'internal:runtime/loop',
          directive: 'inherit',
        },
        {
          pattern: 'fino:test-facade',
          directive: facade,
        },
      ]),
      entry: new URL('./fixtures/facade-unknown-method.ts', import.meta.url).pathname,
    });
    try {
      await realm.call();
      t.fail('should have rejected for unknown method');
    } catch (err) {
      t.ok(err instanceof Error, 'rejects with Error');
      t.ok(
        (err as Error).message.toLowerCase().includes('unknown') ||
          (err as Error).message.toLowerCase().includes('method') ||
          (err as Error).message.toLowerCase().includes('handler'),
        'error message indicates unknown/missing method: ' + (err as Error).message,
      );
    }
  });
  it('streaming handler delivers chunks in order', async (t) => {
    const facade = new Facade('fino:test-facade', []).stream('chunks', async function* () {
      yield 'alpha';
      yield 'beta';
      yield 'gamma';
    });
    const realm = new Realm<typeof facadeStreamFn>({
      overrides: ImportMap.deny([
        {
          pattern: 'internal:runtime/loop',
          directive: 'inherit',
        },
        {
          pattern: 'fino:test-facade',
          directive: facade,
        },
      ]),
      entry: new URL('./fixtures/facade-stream-fn.ts', import.meta.url).pathname,
    });
    const result = (await realm.call()) as unknown[];
    t.deepEqual(result, ['alpha', 'beta', 'gamma'], 'all chunks delivered in order');
  });
  it('distinguishes scalar and streaming requests at the transport boundary', async (t) => {
    const facade = new Facade('fino:test-facade', ['greet'])
      .handle('greet', async () => 'hello')
      .stream('chunks', async function* () {
        yield 'chunk';
      });
    const realm = new Realm<typeof facadeRequestKindsFn>({
      overrides: ImportMap.deny([
        { pattern: 'internal:runtime/loop', directive: 'inherit' },
        { pattern: 'fino:test-facade', directive: facade },
      ]),
      entry: new URL('./fixtures/facade-request-kinds-fn.ts', import.meta.url).pathname,
    });
    const requestKinds: number[] = [];
    const observablePort = realm.port as typeof realm.port & {
      observe(observer: {
        filter(metadata: { direction: string }): boolean;
        next(frame: { kind: number }): void;
      }): () => void;
    };
    const detach = observablePort.observe({
      filter: (metadata: { direction: string }) => metadata.direction === 'inbound',
      next: (frame: { kind: number }) => {
        if (
          frame.kind === EnvelopeKind.RpcRequest ||
          frame.kind === EnvelopeKind.RpcStreamRequest
        ) {
          requestKinds.push(frame.kind);
        }
      },
    });

    await realm.call();
    detach();

    t.deepEqual(
      requestKinds,
      [EnvelopeKind.RpcRequest, EnvelopeKind.RpcStreamRequest],
      'scalar and streaming calls use distinct request kinds',
    );
  });
  it('streaming handler that throws propagates the error', async (t) => {
    const facade = new Facade('fino:test-facade', []).stream('failingChunks', async function* () {
      yield 'first';
      throw new Error('stream exploded');
    });
    const realm = new Realm<typeof facadeStreamErrorFn>({
      overrides: ImportMap.deny([
        {
          pattern: 'internal:runtime/loop',
          directive: 'inherit',
        },
        {
          pattern: 'fino:test-facade',
          directive: facade,
        },
      ]),
      entry: new URL('./fixtures/facade-stream-error-fn.ts', import.meta.url).pathname,
    });
    const result = (await realm.call()) as {
      ok: boolean;
      message: string;
      collected: unknown[];
    };
    t.equal(result.ok, false, 'error was caught');
    t.deepEqual(result.collected, ['first'], 'first chunk was received before error');
    t.ok(result.message.includes('stream exploded'), 'error message propagated: ' + result.message);
  });
  it('empty streaming handler ends immediately', async (t) => {
    const facade = new Facade('fino:test-facade', []).stream('chunks', async function* () {
      // yield nothing
    });
    const realm = new Realm<typeof facadeStreamFn>({
      overrides: ImportMap.deny([
        {
          pattern: 'internal:runtime/loop',
          directive: 'inherit',
        },
        {
          pattern: 'fino:test-facade',
          directive: facade,
        },
      ]),
      entry: new URL('./fixtures/facade-stream-fn.ts', import.meta.url).pathname,
    });
    const result = (await realm.call()) as unknown[];
    t.deepEqual(result, [], 'empty stream returns empty array');
  });
  it('Facade.from() wraps object methods', async (t) => {
    const service = {
      async greet(name: unknown) {
        return `greetings ${name}`;
      },
    };
    const facade = Facade.from(service, { specifier: 'fino:test-facade' });
    const realm = new Realm<typeof facadeCallFn>({
      overrides: ImportMap.deny([
        {
          pattern: 'internal:runtime/loop',
          directive: 'inherit',
        },
        {
          pattern: 'fino:test-facade',
          directive: facade,
        },
      ]),
      entry: new URL('./fixtures/facade-call.ts', import.meta.url).pathname,
    });
    const result = await realm.call();
    t.equal(result, 'greetings world', 'Facade.from wraps method correctly');
  });
  it('handle() declares scalar exports without a duplicate constructor list', async (t) => {
    const facade = new Facade('fino:test-facade', []).handle(
      'greet',
      async (name) => `hello ${name}`,
    );
    const realm = new Realm<typeof facadeCallFn>({
      overrides: ImportMap.deny([
        {
          pattern: 'internal:runtime/loop',
          directive: 'inherit',
        },
        {
          pattern: 'fino:test-facade',
          directive: facade,
        },
      ]),
      entry: new URL('./fixtures/facade-call.ts', import.meta.url).pathname,
    });
    t.equal(await realm.call(), 'hello world', 'registered handler became importable');
  });
  it('Facade.proxy() resolves an allowlisted service lazily and preserves its receiver', async (t) => {
    let resolutions = 0;
    const service = {
      prefix: 'proxied',
      async greet(this: { prefix: string }, name: unknown) {
        return `${this.prefix} ${name}`;
      },
      async hidden() {
        return 'not exported';
      },
    };
    const facade = Facade.proxy(
      () => {
        resolutions++;
        return service;
      },
      { specifier: 'fino:test-facade', methods: ['greet'] },
    );
    const realm = new Realm<typeof facadeCallFn>({
      overrides: ImportMap.deny([
        {
          pattern: 'internal:runtime/loop',
          directive: 'inherit',
        },
        {
          pattern: 'fino:test-facade',
          directive: facade,
        },
      ]),
      entry: new URL('./fixtures/facade-call.ts', import.meta.url).pathname,
    });
    t.equal(await realm.call(), 'proxied world', 'call reached the resolved service');
    t.equal(resolutions, 1, 'service resolved when called');
  });
  it('custom module source exposes classes and values', async (t) => {
    const facade = new Facade('app:counter', [])
      .module(`
        import { call } from 'internal:parent-rpc';

        export const version = 1;
        export const specifier = import.meta.url;
        export class Counter {
          constructor(start = 0) { this.value = start; }
          add(amount) {
            this.value += amount;
            return call(import.meta.url, 'observe', [this.value]);
          }
        }
      `)
      .handle('observe', async (value) => Number(value) * 2);
    const realm = Realm.fromSource<() => Promise<unknown>>(
      `
        import { Counter, specifier, version } from 'app:counter';
        export default async function () {
          return { specifier, version, value: await new Counter(2).add(3) };
        }
      `,
      {
        overrides: ImportMap.deny([
          { pattern: 'internal:runtime/loop', directive: 'inherit' },
          { pattern: 'app:counter', directive: facade },
        ]),
      },
    );
    t.deepEqual(
      await realm.call(),
      { specifier: 'app:counter', version: 1, value: 10 },
      'module shape and metadata are preserved',
    );
  });
  it('serializes module-backed facades without embedding source', (t) => {
    const directive = new Facade('app:files', [])
      .moduleFrom('internal:guest/sim/file')
      .toDirective();

    t.deepEqual(
      directive,
      {
        type: 'facade',
        specifier: 'app:files',
        exports: [],
        streams: [],
        sinks: [],
        module: 'internal:guest/sim/file',
      },
      'the loader receives only the registered module specifier',
    );
  });
});
// ---------------------------------------------------------------------------
// C2 — embedded realm (same V8 isolate, MessagePort transport)
// ---------------------------------------------------------------------------
describe('Facade RPC — embedded realm', () => {
  it('basic call-response round-trip via IntraPort', async (t) => {
    const facade = new Facade('fino:test-facade', ['greet']).handle(
      'greet',
      async (name) => `hello ${name}`,
    );
    const realm = new Realm<typeof facadeCallFn>({
      overrides: ImportMap.deny([
        {
          pattern: 'internal:runtime/loop',
          directive: 'inherit',
        },
        {
          pattern: 'fino:test-facade',
          directive: facade,
        },
      ]),
      entry: new URL('./fixtures/facade-call.ts', import.meta.url).pathname,
    });
    const result = await realm.call();
    t.equal(result, 'hello world', 'embedded realm facade returned correct greeting');
  });
  it('handler error propagates through embedded realm facade', async (t) => {
    const facade = new Facade('fino:test-facade', ['greet']).handle('greet', async () => {
      throw new Error('embedded boom');
    });
    const realm = new Realm<typeof facadeCallFn>({
      overrides: ImportMap.deny([
        {
          pattern: 'internal:runtime/loop',
          directive: 'inherit',
        },
        {
          pattern: 'fino:test-facade',
          directive: facade,
        },
      ]),
      entry: new URL('./fixtures/facade-call.ts', import.meta.url).pathname,
    });
    try {
      await realm.call();
      t.fail('should have rejected');
    } catch (err) {
      t.ok(err instanceof Error, 'rejects with Error');
      t.ok((err as Error).message.includes('embedded boom'), 'error message propagated');
    }
  });
  it('streaming handler delivers chunks via IntraPort', async (t) => {
    const facade = new Facade('fino:test-facade', []).stream('chunks', async function* () {
      yield 'one';
      yield 'two';
      yield 'three';
    });
    const realm = new Realm<typeof facadeStreamFn>({
      overrides: ImportMap.deny([
        {
          pattern: 'internal:runtime/loop',
          directive: 'inherit',
        },
        {
          pattern: 'fino:test-facade',
          directive: facade,
        },
      ]),
      entry: new URL('./fixtures/facade-stream-fn.ts', import.meta.url).pathname,
    });
    const result = (await realm.call()) as unknown[];
    t.deepEqual(result, ['one', 'two', 'three'], 'all chunks delivered via IntraPort');
  });
});
// ---------------------------------------------------------------------------
// FacadeHandle — stateful handle protocol
// ---------------------------------------------------------------------------
describe('Facade RPC — FacadeHandle (reactor-pooled realm)', () => {
  it('handle with scalar and streaming methods round-trips correctly', async (t) => {
    const facade = new Facade('fino:test-facade', ['openHandle']).handle(
      'openHandle',
      async (key: unknown) => {
        return new FacadeHandle(
          {
            getValue: async () => `value-for-${key}`,
            close: async () => undefined,
          },
          {
            readChunks: async function* (n: unknown) {
              for (let i = 0; i < (n as number); i++) yield `chunk-${i}`;
            },
          },
        );
      },
    );
    const realm = new Realm<typeof facadeHandleFn>({
      overrides: ImportMap.deny([
        {
          pattern: 'internal:runtime/loop',
          directive: 'inherit',
        },
        {
          pattern: 'fino:test-facade',
          directive: facade,
        },
      ]),
      entry: new URL('./fixtures/facade-handle-fn.ts', import.meta.url).pathname,
    });
    const result = (await realm.call()) as {
      value: string;
      chunks: string[];
    };
    t.equal(result.value, 'value-for-my-key', 'scalar handle method returned correct value');
    t.deepEqual(
      result.chunks,
      ['chunk-0', 'chunk-1', 'chunk-2'],
      'streaming handle method yielded 3 chunks',
    );
  });
  it('handle scalar method error propagates', async (t) => {
    const facade = new Facade('fino:test-facade', ['openHandle']).handle('openHandle', async () => {
      return new FacadeHandle(
        {
          getValue: async () => {
            throw new Error('handle getValue failed');
          },
          close: async () => undefined,
        },
        {
          readChunks: async function* () {
            yield 'x';
          },
        },
      );
    });
    const realm = new Realm<typeof facadeHandleFn>({
      overrides: ImportMap.deny([
        {
          pattern: 'internal:runtime/loop',
          directive: 'inherit',
        },
        {
          pattern: 'fino:test-facade',
          directive: facade,
        },
      ]),
      entry: new URL('./fixtures/facade-handle-fn.ts', import.meta.url).pathname,
    });
    try {
      await realm.call();
      t.fail('should have rejected');
    } catch (err) {
      t.ok(err instanceof Error, 'rejects with Error');
      t.ok((err as Error).message.includes('handle getValue failed'), 'error message propagated');
    }
  });
  it('handle method error propagates if called on non-existent method', async (t) => {
    // The handle has no getValue method — calling it should reject.
    const facade = new Facade('fino:test-facade', ['openHandle']).handle('openHandle', async () => {
      return new FacadeHandle({}, { readChunks: async function* () {} });
    });
    const realm = new Realm<typeof facadeHandleFn>({
      overrides: ImportMap.deny([
        {
          pattern: 'internal:runtime/loop',
          directive: 'inherit',
        },
        {
          pattern: 'fino:test-facade',
          directive: facade,
        },
      ]),
      entry: new URL('./fixtures/facade-handle-fn.ts', import.meta.url).pathname,
    });
    try {
      await realm.call();
      t.fail('should have rejected');
    } catch (err) {
      t.ok(err instanceof Error, 'rejects with Error on missing handle method');
      t.ok(
        (err as Error).message.includes('getValue') || (err as Error).message.includes('method'),
        'error mentions missing method: ' + (err as Error).message,
      );
    }
  });
  it('handle write stream delivers chunks and returns its result', async (t) => {
    const facade = new Facade('fino:test-facade', ['openHandle']).handle('openHandle', async () => {
      return new FacadeHandle(
        {},
        {},
        {
          writeChunks: async (args, source) => {
            const chunks: unknown[] = [];
            for await (const chunk of source) chunks.push(chunk);
            return { args, chunks };
          },
        },
      );
    });
    const realm = new Realm<typeof facadeHandleSinkFn>({
      overrides: ImportMap.deny([
        { pattern: 'internal:runtime/loop', directive: 'inherit' },
        { pattern: 'fino:test-facade', directive: facade },
      ]),
      entry: new URL('./fixtures/facade-handle-sink-fn.ts', import.meta.url).pathname,
    });

    t.deepEqual(await realm.call(), {
      args: ['log'],
      chunks: ['one', 'two'],
    });
  });
});
// ---------------------------------------------------------------------------
// callSink — write stream (child→parent, QUIC client-initiated stream model)
// ---------------------------------------------------------------------------
describe('Facade RPC — callSink / sendStream (reactor-pooled realm)', () => {
  it('sink delivers all chunks to the parent handler without per-chunk ack', async (t) => {
    const received: string[] = [];
    const facade = new Facade('fino:test-facade', []).sendStream(
      'writeChunks',
      async (_args, source) => {
        for await (const chunk of source) received.push(chunk as string);
        return {
          chunks: received.length,
          joined: received.join(''),
        };
      },
    );
    const realm = new Realm<typeof facadeSinkFn>({
      overrides: ImportMap.deny([
        {
          pattern: 'internal:runtime/loop',
          directive: 'inherit',
        },
        {
          pattern: 'fino:test-facade',
          directive: facade,
        },
      ]),
      entry: new URL('./fixtures/facade-sink-fn.ts', import.meta.url).pathname,
    });
    const result = (await realm.call()) as {
      chunks: number;
      joined: string;
    };
    t.equal(result.chunks, 3, '3 chunks received by parent handler');
    t.equal(result.joined, 'hello world!', 'chunks arrived in order, joined correctly');
  });
  it('sink handler error rejects sink.result', async (t) => {
    const facade = new Facade('fino:test-facade', []).sendStream(
      'writeChunks',
      async (_args, _source) => {
        throw new Error('sink handler failed');
      },
    );
    const realm = new Realm<typeof facadeSinkFn>({
      overrides: ImportMap.deny([
        {
          pattern: 'internal:runtime/loop',
          directive: 'inherit',
        },
        {
          pattern: 'fino:test-facade',
          directive: facade,
        },
      ]),
      entry: new URL('./fixtures/facade-sink-fn.ts', import.meta.url).pathname,
    });
    try {
      await realm.call();
      t.fail('should have rejected');
    } catch (err) {
      t.ok(err instanceof Error, 'rejects with Error');
      t.ok((err as Error).message.includes('sink handler failed'), 'error message propagated');
    }
  });
  it('sink abort delivers an Error to the parent source', async (t) => {
    let received: unknown;
    const facade = new Facade('fino:test-facade', []).sendStream(
      'writeChunks',
      async (_args, source) => {
        try {
          for await (const _chunk of source) {
            // Drain until the typed abort reaches the source.
          }
        } catch (error) {
          received = error;
          throw error;
        }
      },
    );
    const realm = new Realm<typeof facadeSinkAbortFn>({
      overrides: ImportMap.deny([
        { pattern: 'internal:runtime/loop', directive: 'inherit' },
        { pattern: 'fino:test-facade', directive: facade },
      ]),
      entry: new URL('./fixtures/facade-sink-abort-fn.ts', import.meta.url).pathname,
    });
    await t.rejects(() => realm.call(), /sink input aborted/);
    t.ok(received instanceof Error, 'parent source rejects with Error');
  });
});
describe('Facade RPC — process realm parity', () => {
  it('basic call-response round-trip', async (t) => {
    const facade = new Facade('fino:test-facade', ['greet']).handle(
      'greet',
      async (name) => `hello ${name}`,
    );
    const realm = new Realm<typeof facadeCallFn>({
      process: true,
      overrides: ImportMap.deny([
        {
          pattern: 'internal:runtime/loop',
          directive: 'inherit',
        },
        {
          pattern: 'fino:test-facade',
          directive: facade,
        },
      ]),
      entry: new URL('./fixtures/facade-call.ts', import.meta.url).pathname,
    });
    const result = await realm.call();
    t.equal(result, 'hello world', 'process realm facade returned expected greeting');
  });
  it('unknown method rejects', async (t) => {
    const facade = new Facade('fino:test-facade', ['greet', 'unknownMethod']).handle(
      'greet',
      async () => 'hi',
    );
    const realm = new Realm<typeof facadeUnknownFn>({
      process: true,
      overrides: ImportMap.deny([
        {
          pattern: 'internal:runtime/loop',
          directive: 'inherit',
        },
        {
          pattern: 'fino:test-facade',
          directive: facade,
        },
      ]),
      entry: new URL('./fixtures/facade-unknown-method.ts', import.meta.url).pathname,
    });
    await t.rejects(() => realm.call(), /unknown|method|handler/i);
  });
  it('streaming handler delivers chunks in order', async (t) => {
    const facade = new Facade('fino:test-facade', []).stream('chunks', async function* () {
      yield 'process-alpha';
      yield 'process-beta';
    });
    const realm = new Realm<typeof facadeStreamFn>({
      process: true,
      overrides: ImportMap.deny([
        {
          pattern: 'internal:runtime/loop',
          directive: 'inherit',
        },
        {
          pattern: 'fino:test-facade',
          directive: facade,
        },
      ]),
      entry: new URL('./fixtures/facade-stream-fn.ts', import.meta.url).pathname,
    });
    const result = (await realm.call()) as unknown[];
    t.deepEqual(result, ['process-alpha', 'process-beta']);
  });
  it('sink delivers chunks to the parent handler', async (t) => {
    const received: string[] = [];
    const facade = new Facade('fino:test-facade', []).sendStream(
      'writeChunks',
      async (_args, source) => {
        for await (const chunk of source) received.push(chunk as string);
        return {
          chunks: received.length,
          joined: received.join(''),
        };
      },
    );
    const realm = new Realm<typeof facadeSinkFn>({
      process: true,
      overrides: ImportMap.deny([
        {
          pattern: 'internal:runtime/loop',
          directive: 'inherit',
        },
        {
          pattern: 'fino:test-facade',
          directive: facade,
        },
      ]),
      entry: new URL('./fixtures/facade-sink-fn.ts', import.meta.url).pathname,
    });
    const result = (await realm.call()) as {
      chunks: number;
      joined: string;
    };
    t.equal(result.chunks, 3);
    t.equal(result.joined, 'hello world!');
  });
  it('handler errors propagate', async (t) => {
    const facade = new Facade('fino:test-facade', ['greet']).handle('greet', async () => {
      throw new Error('process handler exploded');
    });
    const realm = new Realm<typeof facadeCallFn>({
      process: true,
      overrides: ImportMap.deny([
        {
          pattern: 'internal:runtime/loop',
          directive: 'inherit',
        },
        {
          pattern: 'fino:test-facade',
          directive: facade,
        },
      ]),
      entry: new URL('./fixtures/facade-call.ts', import.meta.url).pathname,
    });
    await t.rejects(() => realm.call(), /process handler exploded/);
  });
});
