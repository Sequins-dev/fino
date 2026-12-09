/**
 * Reasoning ("thinking") stream events: provider mapping, result folding,
 * agent replay, usage accounting, and cache replay.
 */
import { describe, it } from 'fino:test/test';
import { anthropic, openai } from 'fino:ai/model';
import type { GenerateRequest, Model, ModelStream, StreamEvent } from 'fino:ai/model';
import { agent } from 'fino:ai/agent';
import { tool } from 'fino:ai/tool';
import { cachedModel } from 'fino:ai/cache';
import { cache } from 'fino:cache';
import { memoryStore } from 'fino:store';
import { ModelStreamImpl, addUsage, subUsage } from 'internal:ai/shared';

const enc = new TextEncoder();
const sse = (event: string, data: unknown) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
const data = (value: unknown) => `data: ${JSON.stringify(value)}\n\n`;

function fakeClient(bodies: Array<string[] | Record<string, unknown>>) {
  let index = 0;
  return {
    bodies: [] as Array<Record<string, any>>,
    request(_url: string, init?: { body?: string | null }) {
      if (init?.body) this.bodies.push(JSON.parse(init.body));
      const next = bodies[index++]!;
      if (Array.isArray(next)) {
        const bytes = enc.encode(next.join(''));
        return Promise.resolve({
          status: 200,
          body: {
            [Symbol.asyncIterator]: async function* () {
              yield bytes;
            },
          },
          text: async () => '',
          json: async () => ({}),
        });
      }
      return Promise.resolve({
        status: 200,
        body: null,
        text: async () => '',
        json: async () => next,
      });
    },
  };
}

const anthropicThinkingSse = [
  sse('message_start', { message: { usage: { input_tokens: 9 } } }),
  sse('content_block_start', { index: 0, content_block: { type: 'thinking', thinking: '' } }),
  sse('content_block_delta', { index: 0, delta: { type: 'thinking_delta', thinking: 'Weigh ' } }),
  sse('content_block_delta', { index: 0, delta: { type: 'thinking_delta', thinking: 'options.' } }),
  sse('content_block_delta', { index: 0, delta: { type: 'signature_delta', signature: 'sig-' } }),
  sse('content_block_delta', { index: 0, delta: { type: 'signature_delta', signature: 'abc' } }),
  sse('content_block_stop', { index: 0 }),
  sse('content_block_start', {
    index: 1,
    content_block: { type: 'redacted_thinking', data: 'ENC' },
  }),
  sse('content_block_stop', { index: 1 }),
  sse('content_block_start', { index: 2, content_block: { type: 'text', text: '' } }),
  sse('content_block_delta', { index: 2, delta: { type: 'text_delta', text: 'Answer' } }),
  sse('content_block_stop', { index: 2 }),
  sse('message_delta', { delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 20 } }),
  sse('message_stop', {}),
];

describe('anthropic reasoning', () => {
  it('streams thinking as reasoning events distinct from answer text', async (t) => {
    const model = anthropic({ apiKey: 'k', client: fakeClient([anthropicThinkingSse]) });
    const events: StreamEvent[] = [];
    const stream = model.stream({ messages: [{ role: 'user', content: 'q' }] });
    for await (const event of stream) events.push(event);
    t.deepEqual(
      events.filter((e) => e.type.startsWith('reasoning')),
      [
        { type: 'reasoning_delta', index: 0, text: 'Weigh ' },
        { type: 'reasoning_delta', index: 0, text: 'options.' },
        { type: 'reasoning_end', index: 0, signature: 'sig-abc' },
        { type: 'reasoning_end', index: 1, redactedData: 'ENC' },
      ],
    );
    t.equal(stream.state.get().reasoning, 'Weigh options.');
    t.equal(stream.state.get().text, 'Answer', 'reasoning never leaks into text');
  });

  it('assembles reasoning parts and replays them as signed thinking blocks', async (t) => {
    const client = fakeClient([anthropicThinkingSse, anthropicThinkingSse]);
    const model = anthropic({ apiKey: 'k', client });
    const result = await model.stream({ messages: [{ role: 'user', content: 'q' }] }).result();
    t.equal(result.text, 'Answer');
    t.deepEqual(result.reasoning, [
      { type: 'reasoning', text: 'Weigh options.', signature: 'sig-abc' },
      { type: 'reasoning', text: '', redactedData: 'ENC' },
    ]);
    await model
      .stream({
        messages: [
          { role: 'user', content: 'q' },
          {
            role: 'assistant',
            content: [...result.reasoning!, { type: 'text', text: result.text }],
          },
          { role: 'user', content: 'more' },
        ],
      })
      .result();
    t.deepEqual(client.bodies[1]!.messages[1].content, [
      { type: 'thinking', thinking: 'Weigh options.', signature: 'sig-abc' },
      { type: 'redacted_thinking', data: 'ENC' },
      { type: 'text', text: 'Answer' },
    ]);
  });

  it('drops reasoning without a signature or redacted payload from requests', async (t) => {
    const client = fakeClient([anthropicThinkingSse]);
    const model = anthropic({ apiKey: 'k', client });
    await model
      .stream({
        messages: [
          { role: 'user', content: 'q' },
          {
            role: 'assistant',
            content: [
              { type: 'reasoning', text: 'from another provider' },
              { type: 'text', text: 'prev' },
            ],
          },
          { role: 'assistant', content: [{ type: 'reasoning', text: 'only reasoning' }] },
          { role: 'user', content: 'more' },
        ],
      })
      .result();
    t.deepEqual(client.bodies[0]!.messages, [
      { role: 'user', content: 'q' },
      { role: 'assistant', content: [{ type: 'text', text: 'prev' }] },
      { role: 'user', content: 'more' },
    ]);
  });

  it('keeps thinking, text, and tool calls in content-block order', async (t) => {
    const model = anthropic({
      apiKey: 'k',
      client: fakeClient([
        {
          content: [
            { type: 'text', text: 'Let me check.' },
            { type: 'thinking', thinking: 'a', signature: 's1' },
            { type: 'tool_use', id: 't1', name: 'f', input: { x: 1 } },
            { type: 'thinking', thinking: 'b', signature: 's2' },
            { type: 'tool_use', id: 't2', name: 'g', input: {} },
          ],
          stop_reason: 'tool_use',
          usage: { input_tokens: 1, output_tokens: 2 },
        },
      ]),
    });
    const result = await model.generate({ messages: [{ role: 'user', content: 'q' }] });
    t.deepEqual(result.content, [
      { type: 'text', text: 'Let me check.' },
      { type: 'reasoning', text: 'a', signature: 's1' },
      { type: 'tool_use', id: 't1', name: 'f', args: { x: 1 } },
      { type: 'reasoning', text: 'b', signature: 's2' },
      { type: 'tool_use', id: 't2', name: 'g', args: {} },
    ]);
  });

  it('generate() returns thinking blocks from a JSON response', async (t) => {
    const model = anthropic({
      apiKey: 'k',
      client: fakeClient([
        {
          content: [
            { type: 'thinking', thinking: 'hmm', signature: 's1' },
            { type: 'redacted_thinking', data: 'X' },
            { type: 'text', text: 'ok' },
          ],
          stop_reason: 'end_turn',
          usage: { input_tokens: 1, output_tokens: 2 },
        },
      ]),
    });
    const result = await model.generate({ messages: [{ role: 'user', content: 'q' }] });
    t.deepEqual(result.reasoning, [
      { type: 'reasoning', text: 'hmm', signature: 's1' },
      { type: 'reasoning', text: '', redactedData: 'X' },
    ]);
    t.equal(result.text, 'ok');
  });
});

describe('openai-compatible reasoning', () => {
  it('streams reasoning_content and reasoning deltas and reports reasoning tokens', async (t) => {
    const client = fakeClient([
      [
        data({
          choices: [{ index: 0, delta: { reasoning_content: 'Think ' }, finish_reason: null }],
        }),
        data({ choices: [{ index: 0, delta: { reasoning: 'more.' }, finish_reason: null }] }),
        data({ choices: [{ index: 0, delta: { content: 'Done' }, finish_reason: null }] }),
        data({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] }),
        data({
          choices: [],
          usage: {
            prompt_tokens: 4,
            completion_tokens: 30,
            completion_tokens_details: { reasoning_tokens: 25 },
          },
        }),
        'data: [DONE]\n\n',
      ],
    ]);
    const model = openai({ apiKey: 'k', client });
    const result = await model.stream({ messages: [{ role: 'user', content: 'q' }] }).result();
    t.equal(result.text, 'Done');
    t.deepEqual(result.reasoning, [{ type: 'reasoning', text: 'Think more.' }]);
    t.deepEqual(result.usage, { inputTokens: 4, outputTokens: 30, reasoningTokens: 25 });
  });

  it('generate() reads message reasoning and drops reasoning parts from requests', async (t) => {
    const client = fakeClient([
      {
        choices: [{ message: { content: 'A', reasoning_content: 'R' }, finish_reason: 'stop' }],
        usage: {
          prompt_tokens: 1,
          completion_tokens: 3,
          completion_tokens_details: { reasoning_tokens: 2 },
        },
      },
    ]);
    const model = openai({ apiKey: 'k', client });
    const result = await model.generate({
      messages: [
        { role: 'user', content: 'q' },
        {
          role: 'assistant',
          content: [
            { type: 'reasoning', text: 'old' },
            { type: 'text', text: 'prev' },
          ],
        },
        { role: 'user', content: 'again' },
      ],
    });
    t.deepEqual(result.reasoning, [{ type: 'reasoning', text: 'R' }]);
    t.equal(result.usage.reasoningTokens, 2);
    t.deepEqual(client.bodies[0]!.messages[1], {
      role: 'assistant',
      content: [{ type: 'text', text: 'prev' }],
    });
  });
});

describe('openai-compatible reasoning replay', () => {
  const history = [
    { role: 'user' as const, content: 'q' },
    {
      role: 'assistant' as const,
      content: [
        { type: 'reasoning' as const, text: 'plan' },
        { type: 'tool_use' as const, id: 'c1', name: 'f', args: {} },
      ],
    },
    {
      role: 'user' as const,
      content: [{ type: 'tool_result' as const, toolCallId: 'c1', content: 'v' }],
    },
    {
      role: 'assistant' as const,
      content: [
        { type: 'reasoning' as const, text: 'done' },
        { type: 'text' as const, text: 'A' },
      ],
    },
    { role: 'user' as const, content: 'next' },
  ];
  const reply = { choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }], usage: {} };

  it('sends reasoning back in the configured field when opted in', async (t) => {
    const client = fakeClient([reply]);
    const model = openai({ apiKey: 'k', client, replayReasoning: 'reasoning_content' });
    await model.generate({ messages: history });
    const sent = client.bodies[0]!.messages;
    t.deepEqual(sent[1], {
      role: 'assistant',
      content: null,
      reasoning_content: 'plan',
      tool_calls: [{ id: 'c1', type: 'function', function: { name: 'f', arguments: '{}' } }],
    });
    t.deepEqual(sent[3], {
      role: 'assistant',
      content: [{ type: 'text', text: 'A' }],
      reasoning_content: 'done',
    });
  });

  it('omits reasoning from requests by default', async (t) => {
    const client = fakeClient([reply]);
    await openai({ apiKey: 'k', client }).generate({ messages: history });
    t.equal(JSON.stringify(client.bodies[0]).includes('reasoning'), false);
  });

  it('orders streamed reasoning before text and tool calls sharing index 0', async (t) => {
    const client = fakeClient([
      [
        data({ choices: [{ index: 0, delta: { reasoning_content: 'R' }, finish_reason: null }] }),
        data({ choices: [{ index: 0, delta: { content: 'T' }, finish_reason: null }] }),
        data({
          choices: [
            {
              index: 0,
              delta: {
                tool_calls: [{ index: 0, id: 'c1', function: { name: 'f', arguments: '{}' } }],
              },
              finish_reason: null,
            },
          ],
        }),
        data({ choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] }),
        'data: [DONE]\n\n',
      ],
    ]);
    const result = await openai({ apiKey: 'k', client })
      .stream({ messages: [{ role: 'user', content: 'q' }] })
      .result();
    t.deepEqual(result.content, [
      { type: 'reasoning', text: 'R' },
      { type: 'text', text: 'T' },
      { type: 'tool_use', id: 'c1', name: 'f', args: {} },
    ]);
  });
});

function scriptModel(turns: StreamEvent[][], seen: GenerateRequest[] = []): Model {
  let index = 0;
  return {
    name: 'script',
    stream(req: GenerateRequest): ModelStream {
      seen.push(structuredClone({ messages: req.messages }));
      const turn = turns[index++] ?? [];
      return new ModelStreamImpl(
        (async function* () {
          yield* turn;
        })(),
      );
    },
    async generate(req: GenerateRequest) {
      return this.stream(req).result();
    },
  };
}

describe('agent reasoning', () => {
  it('surfaces reasoning as distinct model events, sums reasoning tokens, and replays signed reasoning', async (t) => {
    const seen: GenerateRequest[] = [];
    const model = scriptModel(
      [
        [
          { type: 'reasoning_delta', index: 0, text: 'Need the tool.' },
          { type: 'reasoning_end', index: 0, signature: 'S' },
          { type: 'tool_call_start', index: 1, id: 'c1', name: 'lookup' },
          { type: 'tool_call_delta', index: 1, json: '{}' },
          { type: 'tool_call_end', index: 1 },
          { type: 'usage', usage: { inputTokens: 5, outputTokens: 10, reasoningTokens: 6 } },
          { type: 'stop', reason: 'tool_use' },
        ],
        [
          { type: 'reasoning_delta', index: 0, text: 'Got it.' },
          { type: 'text_delta', index: 1, text: 'Final' },
          { type: 'usage', usage: { inputTokens: 7, outputTokens: 4, reasoningTokens: 2 } },
          { type: 'stop', reason: 'end_turn' },
        ],
      ],
      seen,
    );
    const bot = agent({
      model,
      tools: [
        tool({
          name: 'lookup',
          description: 'Look up',
          parameters: { type: 'object' },
          execute: () => 'value',
        }),
      ],
    });
    const stream = bot.stream('go');
    const reasoning: string[] = [];
    const text: string[] = [];
    for await (const ev of stream.reader) {
      if (ev.type !== 'model_event') continue;
      if (ev.event.type === 'reasoning_delta') reasoning.push(ev.event.text);
      if (ev.event.type === 'text_delta') text.push(ev.event.text);
    }
    const result = await stream.result;
    t.deepEqual(reasoning, ['Need the tool.', 'Got it.']);
    t.equal(result.text, 'Final', 'reasoning is not part of the answer');
    t.equal(result.usage.reasoningTokens, 8);
    t.equal(result.usage.outputTokens, 14);
    t.deepEqual(seen[1]!.messages[1], {
      role: 'assistant',
      content: [
        { type: 'reasoning', text: 'Need the tool.', signature: 'S' },
        { type: 'tool_use', id: 'c1', name: 'lookup', args: {} },
      ],
    });
  });

  it('replays the assistant turn in the provider content order', async (t) => {
    const seen: GenerateRequest[] = [];
    const model = scriptModel(
      [
        [
          { type: 'text_delta', index: 0, text: 'Checking.' },
          { type: 'reasoning_delta', index: 1, text: 'first' },
          { type: 'reasoning_end', index: 1, signature: 'S1' },
          { type: 'tool_call_start', index: 2, id: 'c1', name: 'lookup' },
          { type: 'tool_call_delta', index: 2, json: '{}' },
          { type: 'tool_call_end', index: 2 },
          { type: 'reasoning_delta', index: 3, text: 'second' },
          { type: 'reasoning_end', index: 3, signature: 'S2' },
          { type: 'tool_call_start', index: 4, id: 'c2', name: 'lookup' },
          { type: 'tool_call_delta', index: 4, json: '{}' },
          { type: 'tool_call_end', index: 4 },
          { type: 'usage', usage: { inputTokens: 1, outputTokens: 1 } },
          { type: 'stop', reason: 'tool_use' },
        ],
        [
          { type: 'text_delta', index: 0, text: 'Final' },
          { type: 'usage', usage: { inputTokens: 1, outputTokens: 1 } },
          { type: 'stop', reason: 'end_turn' },
        ],
      ],
      seen,
    );
    const bot = agent({
      model,
      tools: [
        tool({
          name: 'lookup',
          description: 'Look up',
          parameters: { type: 'object' },
          execute: () => 'value',
        }),
      ],
    });
    await bot.generate('go');
    t.deepEqual(seen[1]!.messages[1], {
      role: 'assistant',
      content: [
        { type: 'text', text: 'Checking.' },
        { type: 'reasoning', text: 'first', signature: 'S1' },
        { type: 'tool_use', id: 'c1', name: 'lookup', args: {} },
        { type: 'reasoning', text: 'second', signature: 'S2' },
        { type: 'tool_use', id: 'c2', name: 'lookup', args: {} },
      ],
    });
  });

  it('subUsage subtracts reasoning tokens', (t) => {
    t.deepEqual(
      subUsage(
        { inputTokens: 5, outputTokens: 9, reasoningTokens: 6 },
        { inputTokens: 2, outputTokens: 4, reasoningTokens: 1 },
      ),
      { inputTokens: 3, outputTokens: 5, reasoningTokens: 5 },
    );
  });

  it('addUsage keeps reported-zero optional counters and sums reasoning', (t) => {
    t.deepEqual(
      addUsage({ inputTokens: 1, outputTokens: 2 }, { inputTokens: 3, outputTokens: 4 }),
      {
        inputTokens: 4,
        outputTokens: 6,
      },
    );
    t.deepEqual(
      addUsage(
        { inputTokens: 1, outputTokens: 2, reasoningTokens: 0 },
        { inputTokens: 0, outputTokens: 1, reasoningTokens: 1 },
      ),
      { inputTokens: 1, outputTokens: 3, reasoningTokens: 1 },
    );
  });
});

describe('cached reasoning', () => {
  it('replays reasoning events with signatures on a cache hit', async (t) => {
    let calls = 0;
    const base: Model = {
      name: 'r',
      stream() {
        calls++;
        return new ModelStreamImpl(
          (async function* (): AsyncGenerator<StreamEvent> {
            yield { type: 'reasoning_delta', index: 0, text: 'why' };
            yield { type: 'reasoning_end', index: 0, signature: 'S' };
            yield { type: 'text_delta', index: 1, text: 'because' };
            yield { type: 'usage', usage: { inputTokens: 1, outputTokens: 2 } };
            yield { type: 'stop', reason: 'end_turn' };
          })(),
        );
      },
      async generate(req) {
        return this.stream(req).result();
      },
    };
    const model = cachedModel(base, { cache: cache(memoryStore()) });
    const req = { messages: [{ role: 'user' as const, content: 'q' }] };
    await model.generate(req);
    const hit = await model.stream(req).result();
    t.equal(calls, 1);
    t.deepEqual(hit.reasoning, [{ type: 'reasoning', text: 'why', signature: 'S' }]);
    t.equal(hit.text, 'because');
    t.deepEqual(hit.content, [
      { type: 'reasoning', text: 'why', signature: 'S' },
      { type: 'text', text: 'because' },
    ]);
  });
});
