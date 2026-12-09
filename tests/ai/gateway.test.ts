import { describe, it } from 'fino:test/test';
import { memoryStore } from 'fino:store';
import { GatewayRateLimitError, gatewayModel, GatewayPolicy, modelFacade } from 'fino:ai/gateway';
import type { GenerateRequest, GenerateResult, Model, ModelStream } from 'fino:ai/model';
import { ImportMap, Realm } from 'fino:realm';
import { RateLimitError } from 'fino:ratelimit';
import { ModelStreamImpl } from 'internal:ai/shared';
function modelNamed(name: string, calls: string[]): Model {
  const result: GenerateResult = {
    text: name,
    toolCalls: [],
    usage: {
      inputTokens: 1,
      outputTokens: 1,
    },
    stopReason: 'end_turn',
  };
  return {
    name,
    dimensions: 0,
    stream(_request: GenerateRequest): ModelStream {
      calls.push(name);
      async function* events() {
        yield {
          type: 'text_delta' as const,
          index: 0,
          text: name,
        };
        yield {
          type: 'usage' as const,
          usage: result.usage,
        };
        yield {
          type: 'stop' as const,
          reason: 'end_turn' as const,
        };
      }
      return new ModelStreamImpl(events());
    },
    async generate() {
      calls.push(name);
      return result;
    },
    async embed() {
      return [];
    },
  };
}
describe('GatewayPolicy stored state', () => {
  it('ignores counters written in the old {count, resetAt} format', async (t) => {
    const store = memoryStore();
    await store
      .namespace('fino:ai:gateway')
      .expiration!.set('tenant', { count: 5, resetAt: 1 }, 60_000);
    const policy = new GatewayPolicy({ store, requests: 2, windowMs: 60_000, clock: () => 10_000 });
    t.deepEqual(await policy.acquire('tenant'), { remaining: 1, resetAt: 70_000 });
  });
});

describe('AI gateway policy', () => {
  it('isolates quotas per tenant and returns deterministic retry metadata', async (t) => {
    let now = 1e3;
    const store = memoryStore({ clock: { now: () => now } });
    const policy = new GatewayPolicy({
      store,
      requests: 2,
      windowMs: 100,
      clock: () => now,
    });
    await policy.acquire('tenant-a');
    await policy.acquire('tenant-a');
    let rejected: unknown;
    try {
      await policy.acquire('tenant-a');
    } catch (error) {
      rejected = error;
    }
    t.ok(rejected instanceof GatewayRateLimitError);
    t.equal((rejected as GatewayRateLimitError).retryAfterMs, 100);
    await policy.acquire('tenant-b');
    now = 1101;
    await policy.acquire('tenant-a');
  });
  it('wraps provider calls without putting credentials into child policy state', async (t) => {
    const calls: string[] = [];
    const policy = new GatewayPolicy({
      store: memoryStore(),
      requests: 1,
      windowMs: 1e3,
    });
    const wrapped = gatewayModel(modelNamed('parent-provider', calls), {
      policy,
      key: 'tenant-a',
    });
    await wrapped.generate({
      messages: [
        {
          role: 'user',
          content: 'hi',
        },
      ],
    });
    await t.rejects(
      () =>
        wrapped.generate({
          messages: [
            {
              role: 'user',
              content: 'again',
            },
          ],
        }),
      GatewayRateLimitError,
    );
    t.deepEqual(calls, ['parent-provider']);
  });
  it('composes the generic fino:ratelimit limiter, including its algorithms and errors', async (t) => {
    let now = 0;
    const store = memoryStore({ clock: { now: () => now } });
    const policy = new GatewayPolicy({
      store,
      requests: 2,
      windowMs: 100,
      algorithm: 'token-bucket',
      clock: () => now,
    });
    await policy.acquire('k');
    await policy.acquire('k');
    const error = await policy.acquire('k').catch((e) => e);
    t.ok(error instanceof GatewayRateLimitError);
    t.ok(error instanceof RateLimitError, 'gateway denials are fino:ratelimit errors');
    t.equal(error.name, 'GatewayRateLimitError');
    t.equal(error.retryAfterMs, 50, 'token bucket refills one request every 50ms');
    now = 50;
    t.deepEqual(await policy.acquire('k'), { remaining: 0, resetAt: 150 });
    await t.rejects(() => policy.acquire(''), TypeError);
  });
  it('resolves the parent model on every facade call for rotation and revocation', async (t) => {
    const calls: string[] = [];
    let active: Model | null = modelNamed('first', calls);
    const facade = modelFacade(() => active, { specifier: 'app:model' });
    const call = async () => {
      const realm = new Realm<() => Promise<string>>({
        entry: new URL('../realm/fixtures/model-facade-call.ts', import.meta.url).pathname,
        overrides: ImportMap.deny([
          {
            pattern: 'internal:runtime/loop',
            directive: 'inherit',
          },
          {
            pattern: 'app:model',
            directive: facade,
          },
        ]),
      });
      try {
        return await realm.call();
      } finally {
        realm.terminate();
      }
    };
    t.equal(await call(), 'first');
    active = modelNamed('rotated', calls);
    t.equal(await call(), 'rotated');
    active = null;
    await t.rejects(() => call(), /revoked/i);
  });
});
