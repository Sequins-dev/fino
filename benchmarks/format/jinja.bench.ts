/**
 * Benchmarks for fino:format/jinja: compiling and rendering a ChatML chat
 * template, the per-request work of formatting a local-model prompt.
 *
 * Run with: ./target/release/fino bench benchmarks/format/jinja.bench.ts
 */
import { bench } from 'fino:bench';
import { compileJinja } from 'fino:format/jinja';

const TEMPLATE = `{%- if tools %}
{{- '<|im_start|>system\\n' }}
{%- if messages[0].role == 'system' %}{{- messages[0].content + '\\n\\n' }}{%- endif %}
{{- '# Tools\\n\\n<tools>' }}
{%- for tool in tools %}{{- '\\n' }}{{- tool | tojson }}{%- endfor %}
{{- '\\n</tools><|im_end|>\\n' }}
{%- elif messages[0].role == 'system' %}
{{- '<|im_start|>system\\n' + messages[0].content + '<|im_end|>\\n' }}
{%- endif %}
{%- for message in messages %}
{%- if message.role != 'system' %}
{{- '<|im_start|>' + message.role + '\\n' + message.content | trim + '<|im_end|>\\n' }}
{%- endif %}
{%- endfor %}
{%- if add_generation_prompt %}{{- '<|im_start|>assistant\\n' }}{%- endif %}`;

const MESSAGES = [{ role: 'system', content: 'You are a helpful assistant.' }];
for (let i = 0; i < 32; i++) {
  MESSAGES.push({
    role: i % 2 ? 'assistant' : 'user',
    content: `Message ${i}: ${'lorem ipsum '.repeat(20)}`,
  });
}
const TOOLS = Array.from({ length: 4 }, (_, i) => ({
  type: 'function',
  function: {
    name: `tool_${i}`,
    parameters: { type: 'object', properties: { q: { type: 'string' } } },
  },
}));
const compiled = compileJinja(TEMPLATE);

bench('chat template', (b) => {
  b.measure('compile ChatML template with tools', () => compileJinja(TEMPLATE));
  b.measure('render 33-message conversation', () =>
    compiled.render({ messages: MESSAGES, add_generation_prompt: true }),
  );
  b.measure('render 33 messages plus 4 tool declarations', () =>
    compiled.render({ messages: MESSAGES, tools: TOOLS, add_generation_prompt: true }),
  );
});
