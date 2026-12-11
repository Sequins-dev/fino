/**
 * Benchmarks for fino:ai/context (`MessageHistory`, `estimateTokens`,
 * snapshots, diffs, and budget/pricing helpers).
 *
 * Run with: ./target/release/fino bench benchmarks/ai/context.bench.ts
 */
import { MessageHistory, appendOnlyHistoryStrategy, costOf, estimateTokens } from 'fino:ai/context';
import type { Model, ModelMessage } from 'fino:ai/model';
import { bench } from 'fino:bench';

const MOCK_MODEL: Model = {
  id: 'gpt-4o',
  name: 'gpt-4o',
  provider: 'mock',
  async generate() {
    throw new Error('not called');
  },
  stream() {
    throw new Error('not called');
  },
};

const MESSAGES_100: ModelMessage[] = Array.from({ length: 100 }, (_, i) => ({
  role: i % 2 === 0 ? 'user' : 'assistant',
  content: `Turn ${i}: discussing runtime architecture, event loop scheduling, and deterministic realms in Fino.`,
}));

const MESSAGES_1000: ModelMessage[] = Array.from({ length: 1000 }, (_, i) => ({
  role: i % 2 === 0 ? 'user' : 'assistant',
  content: `Turn ${i}: discussing runtime architecture, event loop scheduling, and deterministic realms in Fino.`,
}));

let SEED_HISTORY = new MessageHistory();
for (const msg of MESSAGES_100) {
  SEED_HISTORY = await SEED_HISTORY.append(msg);
}
const BASE_REV = SEED_HISTORY.revisionId;
let EXTENDED_HISTORY = SEED_HISTORY;
for (let i = 0; i < 10; i++) {
  EXTENDED_HISTORY = await EXTENDED_HISTORY.append({
    role: 'user',
    content: `follow-up message ${i}`,
  });
}

bench('ai/context MessageHistory & token budgeting', (b) => {
  b.measure('estimateTokens (100 messages)', () => estimateTokens(MESSAGES_100));
  b.measure('estimateTokens (1000 messages)', () => estimateTokens(MESSAGES_1000));

  b.measure('MessageHistory.append() single onto 100-msg history', () =>
    SEED_HISTORY.append({ role: 'user', content: 'next prompt' }),
  );

  b.measure('MessageHistory.render() (100 messages)', () => SEED_HISTORY.render());
  b.measure('MessageHistory.toSnapshot() (100 messages)', () => SEED_HISTORY.toSnapshot());
  b.measure('MessageHistory.changesSince() (10-entry delta)', () =>
    EXTENDED_HISTORY.changesSince(BASE_REV),
  );

  b.measure('appendOnlyHistoryStrategy onRead (100 messages)', async () => {
    const strategy = appendOnlyHistoryStrategy(SEED_HISTORY);
    return await strategy.onRead({ model: MOCK_MODEL, budgetTokens: 16_000 });
  });

  b.measure('costOf() usage pricing lookup', () =>
    costOf({ inputTokens: 12_000, outputTokens: 1_500 }, 'gpt-4o'),
  );
});
