import { describe, it } from 'fino:test/test';
import { agent } from 'fino:ai/agent';
import { Budget, BudgetExceededError, BudgetPricingError } from 'fino:ai/budget';
import type { Pricing } from 'fino:ai/context';
import { session } from 'fino:ai/session';
import { memoryStore } from 'fino:store';
import { tool } from 'fino:ai/tool';
import type { GenerateRequest, Model, ModelStream, StreamEvent } from 'fino:ai/model';
import { ModelStreamImpl } from 'internal:ai/shared';
function thrown(fn: () => unknown): unknown {
  try {
    fn();
  } catch (error) {
    return error;
  }
  return undefined;
}
function usageModel(
  calls: { count: number },
  name = 'budget-test',
  pricing?: Pricing,
  usage = { inputTokens: 3, outputTokens: 2 },
): Model {
  return {
    name,
    ...(pricing ? { pricing } : {}),
    dimensions: 0,
    stream(_request: GenerateRequest): ModelStream {
      calls.count++;
      async function* events(): AsyncGenerator<StreamEvent> {
        yield {
          type: 'text_delta',
          index: 0,
          text: 'ok',
        };
        yield {
          type: 'usage',
          usage,
        };
        yield {
          type: 'stop',
          reason: 'end_turn',
        };
      }
      return new ModelStreamImpl(events());
    },
    async generate() {
      throw new Error('use stream');
    },
    async embed() {
      return [];
    },
  };
}
// 1M input + 1M output tokens per call keeps USD arithmetic exact.
const MILLION = { inputTokens: 1e6, outputTokens: 1e6 };
describe('USD budget pricing', () => {
  it('rejects an unpriced model at configuration time instead of counting $0', (t) => {
    const calls = { count: 0 };
    const err = thrown(() =>
      agent({ model: usageModel(calls, 'gpt-unpriced'), budget: new Budget({ usd: 1 }) }),
    );
    if (!(err instanceof BudgetPricingError)) throw new Error('expected BudgetPricingError');
    t.equal(err.model, 'gpt-unpriced');
    t.match(err.message, /gpt-unpriced/);
    t.equal(calls.count, 0);
  });
  it('rejects an unpriced fallback model', (t) => {
    const calls = { count: 0 };
    const err = thrown(() =>
      agent({
        model: usageModel(calls, 'claude-sonnet-4-6'),
        fallback: [usageModel(calls, 'backup-unpriced')],
        budget: new Budget({ usd: 1 }),
      }),
    );
    if (!(err instanceof BudgetPricingError)) throw new Error('expected BudgetPricingError');
    t.equal(err.model, 'backup-unpriced');
  });
  it('rejects an unpriced model before calling the provider when a grant adds a usd limit', async (t) => {
    const calls = { count: 0 };
    const control = new Budget({ tokens: 1e9, onExhausted: 'suspend' });
    const bot = agent({ model: usageModel(calls, 'gpt-unpriced'), budget: control });
    t.equal((await bot.generate('hi')).text, 'ok', 'token-only budgets need no pricing');
    control.grant({ usd: 1 });
    await t.rejects(() => bot.generate('again'), BudgetPricingError);
    t.equal(calls.count, 1, 'pricing error is raised before the provider call');
  });
  it('does not require pricing when the budget has no usd limit', async (t) => {
    const calls = { count: 0 };
    const bot = agent({
      model: usageModel(calls, 'gpt-unpriced'),
      budget: new Budget({ tokens: 1e9 }),
    });
    t.equal((await bot.generate('hi')).text, 'ok');
  });
  it('trips with explicit agent pricing', async (t) => {
    const calls = { count: 0 };
    const control = new Budget({ usd: 3 });
    const bot = agent({
      model: usageModel(calls, 'gpt-explicit', undefined, MILLION),
      budget: control,
      pricing: { 'gpt-explicit': { inputPer1M: 1, outputPer1M: 1 } },
      defaults: { maxTokens: 1 },
    });
    await bot.generate('hi');
    t.equal(control.snapshot().usedUsd, 2);
    await bot.generate('hi');
    t.equal(control.snapshot().usedUsd, 4);
    await t.rejects(() => bot.generate('hi'), BudgetExceededError);
    t.equal(calls.count, 2);
  });
  it('trips with budget pricing and survives a snapshot restore', async (t) => {
    const calls = { count: 0 };
    const control = new Budget({
      usd: 1,
      pricing: { 'gpt-budget': { inputPer1M: .5, outputPer1M: .5 } },
    });
    const restored = Budget.fromSnapshot(control.snapshot());
    const bot = agent({
      model: usageModel(calls, 'gpt-budget', undefined, MILLION),
      budget: restored,
      defaults: { maxTokens: 1 },
    });
    await bot.generate('hi');
    t.equal(restored.snapshot().usedUsd, 1);
    await t.rejects(() => bot.generate('hi'), BudgetExceededError);
  });
  it('trips with model-provided pricing', async (t) => {
    const calls = { count: 0 };
    const control = new Budget({ usd: 1.5 });
    const bot = agent({
      model: usageModel(calls, 'gpt-model', { inputPer1M: 1, outputPer1M: 1 }, MILLION),
      budget: control,
      defaults: { maxTokens: 1 },
    });
    await bot.generate('hi');
    t.equal(control.snapshot().usedUsd, 2);
    await t.rejects(() => bot.generate('hi'), BudgetExceededError);
    t.equal(calls.count, 1);
  });
  it('resolves explicit agent pricing over budget, model, and built-in pricing', async (t) => {
    const calls = { count: 0 };
    const control = new Budget({
      usd: 100,
      pricing: { 'claude-sonnet-4-6': { inputPer1M: 10, outputPer1M: 10 } },
    });
    const model = usageModel(
      calls,
      'claude-sonnet-4-6',
      { inputPer1M: 20, outputPer1M: 20 },
      MILLION,
    );
    await agent({
      model,
      budget: control,
      pricing: { 'claude-sonnet-4-6': { inputPer1M: 1, outputPer1M: 2 } },
      defaults: { maxTokens: 1 },
    }).generate('hi');
    t.equal(control.snapshot().usedUsd, 3, 'agent pricing wins');
    const budgetOnly = new Budget({ usd: 100, pricing: control.snapshot().pricing! });
    await agent({ model, budget: budgetOnly, defaults: { maxTokens: 1 } }).generate('hi');
    t.equal(budgetOnly.snapshot().usedUsd, 20, 'budget pricing beats model pricing');
    const modelOnly = new Budget({ usd: 100 });
    await agent({ model, budget: modelOnly, defaults: { maxTokens: 1 } }).generate('hi');
    t.equal(modelOnly.snapshot().usedUsd, 40, 'model pricing beats the built-in table');
  });
  it('keeps the built-in Claude pricing path unchanged', async (t) => {
    const calls = { count: 0 };
    const control = new Budget({ usd: 100 });
    const result = await agent({
      model: usageModel(calls, 'claude-sonnet-4-6', undefined, MILLION),
      budget: control,
      defaults: { maxTokens: 1 },
    }).generate('hi');
    t.equal(control.snapshot().usedUsd, 18);
    t.equal(result.cost, 18, 'run cost uses the same resolution');
  });
  it('accepts zero pricing as priced', async (t) => {
    const calls = { count: 0 };
    const control = new Budget({ usd: 1 });
    await agent({
      model: usageModel(calls, 'local-gguf', { inputPer1M: 0, outputPer1M: 0 }, MILLION),
      budget: control,
    }).generate('hi');
    t.equal(control.snapshot().usedUsd, 0);
  });
});
describe('AI budgets', () => {
  it('checks the budget before a model call and records actual usage', async (t) => {
    const calls = { count: 0 };
    const control = new Budget({ tokens: 5 });
    const bot = agent({
      model: usageModel(calls),
      budget: control,
      defaults: { maxTokens: 2 },
    });
    const first = await bot.generate('hi');
    t.equal(first.text, 'ok');
    t.equal(control.snapshot().usedTokens, 5);
    await t.rejects(() => bot.generate('again'), BudgetExceededError);
    t.equal(calls.count, 1, 'exhausted budget blocks before provider invocation');
  });
  it('reserves concurrent capacity atomically and releases provider failures', async (t) => {
    const control = new Budget({ tokens: 10 });
    const first = control.reserve({ tokens: 7 });
    t.throws(() => control.reserve({ tokens: 4 }), BudgetExceededError);
    first.release();
    const second = control.reserve({ tokens: 4 });
    second.commit(
      {
        inputTokens: 2,
        outputTokens: 1,
      },
      .25,
    );
    t.equal(control.snapshot().usedTokens, 3);
    t.equal(control.snapshot().usedUsd, .25);
  });
  it('suspends for approval and resumes from a durable snapshot after a grant', async (t) => {
    const control = new Budget({
      tokens: 4,
      onExhausted: 'suspend',
    });
    let suspended: unknown;
    try {
      control.reserve({ tokens: 5 });
    } catch (error) {
      suspended = error;
    }
    t.equal((suspended as Error).name, 'SuspendSignal');
    const restored = Budget.fromSnapshot(control.snapshot());
    restored.grant(
      { tokens: 6 },
      {
        approvedBy: 'operator@example.com',
        reason: 'finish run',
      },
    );
    const lease = restored.reserve({ tokens: 5 });
    lease.commit(
      {
        inputTokens: 2,
        outputTokens: 3,
      },
      0,
    );
    const snapshot = restored.snapshot();
    t.equal(snapshot.usedTokens, 5);
    t.equal(snapshot.grants.length, 1);
    t.equal(snapshot.grants[0]?.approvedBy, 'operator@example.com');
  });
  it('enforces wall-clock ceilings with an injected deterministic clock', (t) => {
    let now = 100;
    const control = new Budget({
      wallClockMs: 50,
      clock: () => now,
    });
    control.check();
    now = 151;
    t.throws(() => control.check(), BudgetExceededError);
  });
  it('persists suspension, accepts a grant, and resumes without replaying completed tools', async (t) => {
    let modelCalls = 0;
    let toolCalls = 0;
    const model: Model = {
      name: 'budget-session-test',
      dimensions: 0,
      stream(): ModelStream {
        modelCalls++;
        async function* events(): AsyncGenerator<StreamEvent> {
          if (modelCalls === 1) {
            yield {
              type: 'tool_call_start',
              index: 0,
              id: 'call-1',
              name: 'lookup',
            };
            yield {
              type: 'tool_call_delta',
              index: 0,
              json: '{}',
            };
            yield {
              type: 'tool_call_end',
              index: 0,
            };
            yield {
              type: 'usage',
              usage: {
                inputTokens: 3,
                outputTokens: 2,
              },
            };
            yield {
              type: 'stop',
              reason: 'tool_use',
            };
          } else {
            yield {
              type: 'text_delta',
              index: 0,
              text: 'finished',
            };
            yield {
              type: 'usage',
              usage: {
                inputTokens: 2,
                outputTokens: 1,
              },
            };
            yield {
              type: 'stop',
              reason: 'end_turn',
            };
          }
        }
        return new ModelStreamImpl(events());
      },
      async generate() {
        throw new Error('use stream');
      },
      async embed() {
        return [];
      },
    };
    const control = new Budget({
      tokens: 5,
      onExhausted: 'suspend',
    });
    const store = memoryStore();
    const durable = session({
      store,
      agent: agent({
        model,
        budget: control,
        defaults: { maxTokens: 2 },
        tools: [
          tool({
            name: 'lookup',
            description: 'Lookup once',
            parameters: {
              type: 'object',
              properties: {},
            },
            execute: () => {
              toolCalls++;
              return 'found';
            },
          }),
        ],
      }),
    });
    const waiting = await durable.start('go');
    t.equal(waiting.status, 'suspended');
    t.equal(modelCalls, 1);
    t.equal(toolCalls, 1);
    control.grant({ tokens: 100 }, { approvedBy: 'operator' });
    const done = await durable.resume(waiting.state.suspendedOn!.token, { approved: true });
    t.equal(done.status, 'done');
    t.equal(done.text, 'finished');
    t.equal(modelCalls, 2);
    t.equal(toolCalls, 1, 'completed tool work was not replayed');
  });
});
