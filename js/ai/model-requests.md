---
weight: 31
---
# Model Requests

Use one-off model requests when the caller has a complete prompt, does not need
tool execution, and can handle parsing or validation itself. This is the
lowest-level AI surface: it is stateless, provider-neutral, and useful for
summarization, classification, extraction, embeddings, and simple generation.

## Concept Map

- `openai()` and `anthropic()` create bundled provider adapters.
- `Model.generate()` returns a complete `GenerateResult`.
- `Model.stream()` emits normalized `StreamEvent` values.
- `assembleResult()` folds stream events into a `GenerateResult`.
- `responseFormat` requests native provider JSON Schema output when supported.
- `agent()` is the next layer up when history, tools, sessions, guardrails, or
  structured-output repair are needed.

## Basic Request

Keep model calls stateless unless the workflow needs history. Send only the
messages required for the current task, include an explicit system instruction
when policy matters, and parse the returned text in application code.

```ts
import { openai } from 'fino:ai/model';

const model = openai({ model: 'gpt-4o' });

const result = await model.generate({
  system: 'Write concise support summaries for internal staff.',
  messages: [
    { role: 'user', content: 'Customer cannot reset MFA after changing phones.' },
  ],
  temperature: 0.2,
  maxTokens: 200,
});

console.log(result.text);
console.log(result.usage);
```

Provider adapters expose `id`, `provider`, and `capabilities` so application
code can make explicit decisions instead of guessing from a model name:

```ts
if (model.capabilities?.structuredOutput?.native) {
  console.log(`${model.provider}:${model.id} supports native structured output`);
}
```

## Streaming

Use streaming when a CLI, chat UI, or log tail should show partial text. The
stream events are provider-neutral; `assembleResult()` is useful when the UI
needs incremental output and the final usage or stop reason.

```ts
import { assembleResult, anthropic } from 'fino:ai/model';
import { writeStdout } from 'fino:tty';

const model = anthropic({ model: 'claude-sonnet-4-6' });
const stream = model.stream({
  messages: [{ role: 'user', content: 'Draft a three-bullet incident update.' }],
});

for await (const event of stream) {
  if (event.type === 'text_delta') {
    await writeStdout(event.text);
  }
}

const result = await assembleResult(model.stream({
  messages: [{ role: 'user', content: 'Summarize the same incident in one line.' }],
}));

console.log(result.stopReason);
```

## Reasoning

Reasoning models stream their deliberation separately from the answer, as
`reasoning_delta` events. A block of reasoning may close with a
`reasoning_end` carrying the provider's signature or an encrypted
(`redactedData`) payload. The folded result keeps the parts in
`result.reasoning`, and `usage.reasoningTokens` reports how many output
tokens went to reasoning when the provider breaks that out (OpenAI-compatible
APIs do; Anthropic bills thinking inside `outputTokens` without a split).

```ts no_run
import { anthropic } from 'fino:ai/model';

const model = anthropic({ model: 'claude-sonnet-4-6' });
const stream = model.stream({
  messages: [{ role: 'user', content: 'Is 2^61 - 1 prime?' }],
  providerOptions: { anthropic: { thinking: { type: 'enabled', budget_tokens: 4096 } } },
});
for await (const event of stream) {
  if (event.type === 'reasoning_delta') showThinking(event.text);
  if (event.type === 'text_delta') showAnswer(event.text);
}
```

When reasoning is present, `result.content` lists the turn's reasoning, text,
and tool calls in the order the provider produced them. If you continue a
tool-calling conversation yourself, send `result.content` back unchanged as
the assistant message. Anthropic rejects a latest assistant message whose
signed thinking was dropped or moved relative to its text and tool calls.
Agents do this for you. They also surface reasoning as `model_event`s whose
`event.type` is `reasoning_delta`, while `streamText()` yields only the
answer text.

Reasoning from one provider cannot always be replayed to another. The
Anthropic adapter drops reasoning parts that have neither a signature nor a
redacted payload (for example, history produced by an OpenAI-compatible model
or a fallback), because Anthropic rejects unsigned thinking. OpenAI-compatible
adapters drop reasoning parts from requests by default. Servers that need
reasoning sent back can opt in with `replayReasoning`, which names the
message field to use. DeepSeek's thinking mode is one such server: with
`tools` present, it rejects a request unless every earlier assistant turn
includes its `reasoning_content`.

```ts no_run
import { openai } from 'fino:ai/model';

const deepseek = openai({
  baseUrl: 'https://api.deepseek.com',
  model: 'deepseek-flash',
  replayReasoning: 'reasoning_content',
});
```

## Native Structured Output

Native `responseFormat` is a provider request feature. It asks the adapter to
send the provider's JSON Schema response-format option, and the result still
comes back as text. Validate or parse it at the boundary where your code uses
it.

```ts
import { openai } from 'fino:ai/model';
import { compile, v } from 'fino:validate';

const schema = v.object({
  priority: v.enum(['low', 'normal', 'high']).describe('Ticket priority'),
  summary: v.string().describe('One-sentence internal summary'),
});

const model = openai({ model: 'gpt-4o' });
const result = await model.generate({
  messages: [{ role: 'user', content: 'User is locked out before a renewal call.' }],
  responseFormat: {
    type: 'json_schema',
    name: 'ticket_summary',
    schema: schema.schema,
  },
});

const parsed = compile(schema).parse(JSON.parse(result.text));
console.log(parsed.priority, parsed.summary);
```

Use `agent({ output: schema })` instead when the application wants portable
structured-output behavior, a synthetic forced-tool fallback, validation repair,
or `result.object`.

```ts
import { agent } from 'fino:ai/agent';
import { openai } from 'fino:ai/model';
import { v } from 'fino:validate';

const output = v.object({
  priority: v.enum(['low', 'normal', 'high']),
  summary: v.string(),
});

const classifier = agent({
  model: openai({ model: 'gpt-4o' }),
  instructions: 'Classify support tickets.',
  output,
});

const result = await classifier.generate('Cannot access admin billing settings.');
console.log(result.object);
```

## Pricing and Spend Limits

`result.usage` reports tokens; turning tokens into dollars needs a price per
model. Fino resolves that price in this order:

1. the `pricing` table passed to `agent()`, keyed by model name;
2. the `pricing` table passed to `new Budget()`;
3. the model's own `pricing`, set through the `pricing` option of `openai()`,
   `anthropic()`, or a provider's `createModel()`;
4. the built-in `PRICING` table in `fino:ai/context`.

The built-in table only covers Anthropic models whose rates are verified, so
OpenAI and OpenAI-compatible models need pricing from one of the first three
sources. `local()` models are priced at zero by their provider.

A `Budget` with a `usd` limit never counts an unpriced model as free. `agent()`
throws `BudgetPricingError` when the primary or a fallback model has no price,
and the agent rechecks before each model call in case a grant added a `usd`
limit later. The error is thrown even for `onExhausted: 'suspend'` budgets,
because it is a configuration mistake rather than spent capacity.

```ts no_run
import { agent } from 'fino:ai/agent';
import { Budget } from 'fino:ai/budget';
import { openai } from 'fino:ai/model';

// Illustrative rates: use your provider's current published pricing.
const model = openai({
  model: 'my-gateway-model',
  pricing: { inputPer1M: 0.5, outputPer1M: 1.5 },
});
const bot = agent({ model, budget: new Budget({ usd: 2 }) });
const result = await bot.generate('Summarize the release notes.');
console.log(result.cost);
```

Token-only budgets and `maxCost()` stop conditions do not require pricing; an
unpriced model contributes `0` to `state.cost`.

## When to Use an Agent Instead

Move up to `fino:ai/agent` when any of these are true:

- The model should call tools or use provider-facing tool schemas.
- The workflow needs durable sessions, history curation, or suspend/resume.
- Structured output should be validated and repaired automatically.
- Guardrails, retries, fallback models, budgets, or stop conditions matter.
- A stream represents an agent loop, not just raw provider text.

Model requests are best when they are small, explicit, and disposable. Keep
state in the caller or use higher-level AI modules when state becomes part of
the behavior.

## Local Models

`local()` from `fino:ai/model/local` runs a GGUF model through the system
llama.cpp library behind the same `Model` interface. `stream()` emits a
`text_delta` per complete piece of text (multibyte characters are never split),
holding back text that could still complete a stop sequence, and usage reports
the real prompt and output token counts. Breaking out of a stream, aborting
`signal`, or closing the model stops generation after the token in progress.

The `model` source can name a file in four ways, in order of preference.

A local file never touches the network or the model cache:

```ts no_run
import { local } from 'fino:ai/model/local';

const model = await local({ model: './models/smol.Q4_K_M.gguf' });
// or: await local({ model: { path: '/srv/models/smol.Q4_K_M.gguf' } });
```

A file in your own Hugging Face-compatible hub uses `endpoint`. Downloads go
into the shared content-addressed cache from `fino:model/hub`, are verified,
and load offline once cached:

```ts no_run
const model = await local({
  endpoint: 'https://models.internal.example',
  model: { repo: 'team/smol', file: 'smol.Q4_K_M.gguf', revision: 'v3' },
});
```

Without `endpoint`, the same form resolves on the public Hugging Face hub:

```ts no_run
const model = await local({
  model: { repo: 'bartowski/SmolLM2-135M-Instruct-GGUF', file: 'SmolLM2-135M-Instruct-Q2_K.gguf' },
});
```

Any other HTTP(S) location needs the file's sha256, which is verified before
the file is used:

```ts no_run
const model = await local({
  model: { url: 'https://cdn.example/smol.Q4_K_M.gguf', sha256: '9f86d0…' },
});
```

`local()` writes no lockfile unless you pass `lockfile` (for example
`'./models.lock'`) to pin hub revisions to commits and digests. Files an older
Fino downloaded into `.fino/models` are reused in place. Pass `hub` to supply
a `HubClient` with your own transport; the removed `client` option now throws.
