import { describe, it } from 'fino:test/test';
import { DiskFileSystem } from 'fino:file';
import { compileJinja, JinjaError, renderJinja, type JinjaTemplate } from 'fino:format/jinja';
import { ParseError } from 'fino:parsing/scanner';
import { HttpClient } from 'fino:net/http';
import { env, pid } from 'fino:process';

const r = (source: string, context: Record<string, unknown> = {}, options = {}) =>
  renderJinja(source, context, options);

describe('fino:format/jinja — output and literals', () => {
  it('prints values as Python does', (t) => {
    t.equal(r('{{ x }}', { x: 'hi' }), 'hi');
    t.equal(r('{{ 1 }} {{ 2.5 }} {{ true }} {{ none }} {{ False }}'), '1 2.5 True None False');
    t.equal(r("{{ ['a', 1, none, true] }}"), "['a', 1, None, True]");
    t.equal(r("{{ {'k': \"it's\"} }}"), "{'k': \"it's\"}");
    t.equal(r('{{ missing }}|{{ missing.attr.deeper }}|{{ x[5] }}', { x: [] }), '||');
    t.equal(r('{{ "a" "b" }}'), 'ab');
    t.equal(r("{{ 'line\\nbreak\\t\\u00e9' }}"), 'line\nbreak\té');
    t.equal(r('{{ (1, 2) }}{{ () }}'), '[1, 2][]');
    t.equal(
      r('{{ x }}', { x: ['a\u0001\u007f\t'] }),
      "['a\\x01\\x7f\\t']",
      'control characters escape as in Python',
    );
  });

  it('evaluates operators with Jinja precedence', (t) => {
    t.equal(r('{{ 1 + 2 * 3 }} {{ (1 + 2) * 3 }} {{ 2 ** 3 ** 2 }}'), '7 9 64');
    t.equal(r('{{ 7 // 2 }} {{ -7 // 2 }} {{ 7 % 3 }} {{ -7 % 3 }} {{ 7 / 2 }}'), '3 -4 1 2 3.5');
    t.equal(r("{{ 'a' ~ 1 ~ none }}"), 'a1None');
    t.equal(r("{{ 'ab' * 2 }} {{ [1] + [2] }} {{ 'x' + 'y' }}"), 'abab [1, 2] xy');
    t.throws(() => r('{{ 1 + 2 | string }}'), /unsupported operand types for \+: 'int' and 'str'/);
    t.equal(r("{{ 'a' + 'b' | upper }}"), 'aB');
    t.equal(r('{{ not x is defined }}'), 'True');
    t.equal(r('{{ 1 < 2 and 2 < 3 or false }} {{ none or "d" }} {{ 0 and 1 }}'), 'True d 0');
    t.equal(
      r("{{ 'b' in 'abc' }} {{ 2 in [1, 2] }} {{ 'k' in {'k': 1} }} {{ 3 not in [1] }}"),
      'True True True True',
    );
    t.equal(r("{{ 'yes' if x else 'no' }} {{ 'only' if false }}|", { x: 1 }), 'yes |');
    t.equal(r('{{ -x + +2 }}', { x: 3 }), '-1');
    t.equal(
      r('{{ [1, 2] == [1, 2] }} {{ {"a": 1} == {"a": 1} }} {{ 1 == true }}'),
      'True True True',
    );
  });

  it('indexes, slices, and calls Python methods', (t) => {
    const ctx = { xs: [1, 2, 3, 4], s: 'Hello World', d: { a: 1, 'b c': 2 } };
    t.equal(
      r('{{ xs[0] }} {{ xs[-1] }} {{ xs[1:3] }} {{ xs[::-1] }} {{ xs[::2] }} {{ s[:5] }}', ctx),
      '1 4 [2, 3] [4, 3, 2, 1] [1, 3] Hello',
    );
    t.equal(
      r("{{ d.a }} {{ d['b c'] }} {{ d.get('z', 9) }} {{ d.get('z') }} {{ xs.0 }}", ctx),
      '1 2 9 None 1',
    );
    t.equal(
      r(
        "{{ '  x  '.strip() }}|{{ 'xxaxx'.strip('x') }}|{{ ' x'.lstrip() }}|{{ 'x\\n'.rstrip('\\n') }}",
      ),
      'x|a|x|x',
    );
    t.equal(
      r("{{ 'a,b,,c'.split(',') }} {{ ' a  b '.split() }} {{ 'a b c'.split(' ', 1) }}"),
      "['a', 'b', '', 'c'] ['a', 'b'] ['a', 'b c']",
    );
    t.equal(
      r(
        "{{ s.startswith('He') }} {{ s.endswith(('x', 'ld')) }} {{ s.upper() }} {{ s.lower() }}",
        ctx,
      ),
      'True True HELLO WORLD hello world',
    );
    t.equal(
      r(
        "{{ 'hello wORLD'.title() }} {{ 'hELLO'.capitalize() }} {{ 'aaa'.replace('a', 'b', 2) }} {{ s.find('o') }} {{ s.count('o') }}",
        ctx,
      ),
      'Hello World Hello bba 4 2',
    );
    t.equal(r("{{ '-'.join(['a', 'b']) }} {{ '{} and {}'.format(1, 'x') }}"), 'a-b 1 and x');
    t.equal(
      r(
        '{% for k, v in d.items() %}{{ k }}={{ v }};{% endfor %}{{ d.keys() }}{{ d.values() }}',
        ctx,
      ),
      "a=1;b c=2;['a', 'b c'][1, 2]",
    );
    t.equal(r('{% set l = [] %}{% set _ = l.append(1) %}{{ l }}'), '[1]');
  });
});

describe('fino:format/jinja — statements', () => {
  it('branches with if, elif, and else', (t) => {
    const tpl = compileJinja('{% if x > 1 %}big{% elif x == 1 %}one{% else %}small{% endif %}');
    t.deepEqual(
      [2, 1, 0].map((x) => tpl.render({ x })),
      ['big', 'one', 'small'],
    );
  });

  it('loops with loop variables, filters, else, break, and continue', (t) => {
    t.equal(
      r(
        '{% for x in xs %}{{ loop.index }}{{ loop.index0 }}{{ loop.revindex }}{{ loop.first }}{{ loop.last }}{{ loop.length }};{% endfor %}',
        { xs: ['a', 'b'] },
      ),
      '102TrueFalse2;211FalseTrue2;',
    );
    t.equal(
      r('{% for x in xs if x % 2 %}{{ x }}{{ loop.index }}{% endfor %}', { xs: [1, 2, 3] }),
      '1132',
    );
    t.equal(r('{% for x in [] %}x{% else %}empty{% endfor %}'), 'empty');
    t.equal(
      r(
        '{% for x in xs %}{% if x == 3 %}{% break %}{% endif %}{% if x == 1 %}{% continue %}{% endif %}{{ x }}{% endfor %}',
        { xs: [1, 2, 3, 4] },
      ),
      '2',
    );
    t.equal(r('{% for a, b in [[1, 2], [3, 4]] %}{{ a + b }}{% endfor %}'), '37');
    t.equal(
      r(
        '{% for x in xs %}{{ loop.previtem }}-{{ loop.nextitem }}|{{ loop.cycle("o", "e") }} {% endfor %}',
        { xs: [1, 2] },
      ),
      '-2|o 1-|e ',
    );
    t.equal(
      r('{% for c in "ab" %}{{ c }}.{% endfor %}{% for k in {"x": 1} %}{{ k }}{% endfor %}'),
      'a.b.x',
    );
  });

  it('scopes set inside loops, and lets namespaces carry state out', (t) => {
    t.equal(r('{% set x = 1 %}{% for i in [1] %}{% set x = 2 %}{% endfor %}{{ x }}'), '1');
    t.equal(
      r(
        '{% set ns = namespace(n=0) %}{% for i in [1, 2] %}{% set ns.n = ns.n + i %}{% endfor %}{{ ns.n }}',
      ),
      '3',
    );
    t.equal(r('{% set ns = namespace() %}{% set ns.found = true %}{{ ns.found }}'), 'True');
    t.equal(r('{% set a, b = [1, 2] %}{{ b }}{{ a }}'), '21');
    t.equal(r('{% set body %}  hi {{ 1 }}{% endset %}[{{ body }}]'), '[  hi 1]');
    t.equal(r('{% set body | trim | upper %}  hi  {% endset %}[{{ body }}]'), '[HI]');
    t.throws(() => r('{% set x = 1 %}{% set x.y = 2 %}'), /non-namespace/);
  });

  it('defines and calls macros with defaults and keyword arguments', (t) => {
    const src =
      '{% macro tag(name, cls="c") %}<{{ name }} {{ cls }}{{ suffix }}>{% endmacro %}{{ tag("a") }}{{ tag("b", cls="d") }}{{ tag(name="e") }}';
    t.equal(r(src, { suffix: '!' }), '<a c!><b d!><e c!>');
  });

  it('applies filter blocks and renders generation blocks', (t) => {
    t.equal(r('{% filter upper %}abc{% endfilter %}'), 'ABC');
    t.equal(r('{% generation %}gen{% endgeneration %}'), 'gen');
    t.equal(r('{# a comment #}x{# another #}'), 'x');
    t.equal(r('{% raw %}{{ not evaluated }}{% endraw %}'), '{{ not evaluated }}');
  });
});

describe('fino:format/jinja — whitespace control', () => {
  it('trims block newlines and strips block indentation by default, as Hugging Face does', (t) => {
    t.equal(r('{% if true %}\n  x\n{% endif %}\n'), '  x\n');
    t.equal(r('a\n    {% if true %}b{% endif %}'), 'a\nb');
    t.equal(r('{{ 1 }} {% if true %}x{% endif %} {# c #}'), '1 x ');
    t.equal(r('a\n\t {%- if true %}b{% endif %}'), 'ab');
    t.equal(r('{{ 1 }}\n{{ 2 }}'), '1\n2');
  });

  it('honours - and + markers and the options', (t) => {
    t.equal(r('a  {%- if true -%}  b  {%- endif -%}  c'), 'abc');
    t.equal(r('a\n  {{- 1 -}}  \nb'), 'a1b');
    t.equal(r('a\n  {%+ if true %}b{% endif %}'), 'a\n  b');
    t.equal(r('{% if true %}\nx{% endif %}', {}, { trimBlocks: false }), '\nx');
    t.equal(r('  {% if true %}x{% endif %}', {}, { lstripBlocks: false }), '  x');
    t.equal(r('x\n', {}, {}), 'x');
    t.equal(r('x\n', {}, { keepTrailingNewline: true }), 'x\n');
    t.equal(r('{# c -#}\n  x'), 'x');
    t.equal(r("{{ '%}' }}{{ '}}' }}"), '%}}}');
  });
});

describe('fino:format/jinja — filters and tests', () => {
  it('implements the common filters', (t) => {
    const msgs = [
      { role: 'user', content: 'a' },
      { role: 'assistant', content: 'b' },
      { role: 'user', content: 'c' },
    ];
    t.equal(
      r(
        "{{ msgs | selectattr('role', 'equalto', 'user') | map(attribute='content') | join(',') }}",
        { msgs },
      ),
      'a,c',
    );
    t.equal(r("{{ msgs | rejectattr('role', 'eq', 'user') | list | length }}", { msgs }), '1');
    t.equal(
      r(
        '{{ [1, 0, 2] | select | list }} {{ [1, 2, 3] | reject("odd") | list }} {{ [1, 2, 3, 4] | select("divisibleby", 2) | list }}',
      ),
      '[1, 2] [2] [2, 4]',
    );
    t.equal(
      r(
        "{{ ['b', 'a'] | sort }} {{ [3, 1] | sort(reverse=true) }} {{ msgs | sort(attribute='content') | map(attribute='role') | first }}",
        { msgs },
      ),
      "['a', 'b'] [3, 1] user",
    );
    t.equal(r("{{ x | default('d') }} {{ '' | default('d', true) }} {{ 0 | d(5) }}"), 'd d 0');
    t.equal(
      r(
        "{{ '  a  ' | trim }}|{{ 'xax' | trim('x') }}|{{ 'ab' | upper }}|{{ 'AB' | lower }}|{{ 'ab cd' | title }}|{{ 'aB' | capitalize }}",
      ),
      'a|a|AB|ab|Ab Cd|Ab',
    );
    t.equal(
      r(
        "{{ 'aXbX' | replace('X', '-') }} {{ [1, 2] | first }} {{ [1, 2] | last }} {{ 'abc' | reverse }} {{ [1, 2] | reverse | list }}",
      ),
      'a-b- 1 2 cba [2, 1]',
    );
    t.equal(
      r(
        "{{ {'b': 1, 'a': 2} | dictsort }} {{ {'a': 1} | items | list }} {{ [1, 1, 2] | unique | list }}",
      ),
      "[['a', 2], ['b', 1]] [['a', 1]] [1, 2]",
    );
    t.equal(
      r(
        "{{ [1, 2, 3] | sum }} {{ [3, 1] | max }} {{ [3, 1] | min }} {{ -2 | abs }} {{ '42' | int }} {{ 'x' | int(7) }} {{ '1.5' | float }} {{ 2.567 | round(2) }} {{ 2.5 | round }}",
      ),
      '6 3 1 2 42 7 1.5 2.57 3',
    );
    t.equal(
      r(
        "{{ 'a b c' | wordcount }} {{ [1, 2, 3] | batch(2) | list }} {{ 'x' | center(5) }}| {{ '<&>' | e }} {{ 'a\\nb' | indent(2) }} {{ 'a' | safe }}",
      ),
      '3 [[1, 2], [3]]   x  | &lt;&amp;&gt; a\n  b a',
    );
    t.equal(r("{{ msgs | map('upper') | list }}", { msgs: ['a'] }), "['A']");
    t.equal(r("{{ x | attr('k') }} {{ x | count }}", { x: { k: 'v' } }), 'v 1');
  });

  it('serializes tojson as Hugging Face does', (t) => {
    const value = {
      name: 'f',
      args: [1, 'é', null, true, { nested: '"q"\n' }],
      empty: {},
      list: [],
    };
    t.equal(
      r('{{ v | tojson }}', { v: value }),
      '{"name": "f", "args": [1, "é", null, true, {"nested": "\\"q\\"\\n"}], "empty": {}, "list": []}',
    );
    t.equal(r('{{ v | tojson(indent=2) }}', { v: { a: [1] } }), '{\n  "a": [\n    1\n  ]\n}');
    t.equal(r('{{ v | tojson(ensure_ascii=true) }}', { v: 'é' }), '"\\u00e9"');
    t.equal(
      r('{{ v | tojson(sort_keys=true, separators=[",", ":"]) }}', { v: { b: 1, a: 2 } }),
      '{"a":2,"b":1}',
    );
  });

  it('implements the tests', (t) => {
    const ctx = { s: 'x', n: 3, f: 1.5, l: [], d: {}, none: null };
    const cases: [string, string][] = [
      ['s is string', 'True'],
      ['n is number and n is integer and f is float', 'True'],
      ['l is sequence and d is mapping and l is iterable', 'True'],
      ['none is none and missing is undefined and s is defined', 'True'],
      ['n is odd and 4 is even and 9 is divisibleby 3 and 9 is divisibleby(3)', 'True'],
      ['true is true and false is false and true is boolean', 'True'],
      ["'ab' is lower and 'AB' is upper and 2 is in [1, 2]", 'True'],
      ['n is eq 3 and n is ne 2 and n is lt 4 and n is gt 2 and n is le 3 and n is ge 3', 'True'],
      ['n is == 3 and n is not sameas 4', 'True'],
      ['range is callable', 'True'],
    ];
    for (const [expr, want] of cases) t.equal(r(`{{ ${expr} }}`, ctx), want, expr);
  });

  it('provides range, dict, and namespace, and caller globals', (t) => {
    t.equal(
      r('{{ range(3) | list }} {{ range(1, 7, 2) | list }} {{ range(3, 0, -1) | list }}'),
      '[0, 1, 2] [1, 3, 5] [3, 2, 1]',
    );
    t.equal(r("{{ dict(a=1) }} {{ namespace({'x': 1}, y=2).y }}"), "{'a': 1} 2");
    t.equal(
      compileJinja("{{ strftime_now('%d') }}").render(
        {},
        { strftime_now: ([format]: unknown[]) => `date:${format}` },
      ),
      'date:%d',
    );
    t.equal(compileJinja('{{ range }}').render({ range: 'shadowed' }), 'shadowed');
  });
});

describe('fino:format/jinja — errors and limits', () => {
  it('reports syntax errors with positions', (t) => {
    const cases: [string, RegExp][] = [
      ['{{ x ', /unclosed \{\{ tag \(line 1, column 1\)/],
      ['a\n{% if x %}', /unclosed 'if' block \(line 2, column 1\)/],
      ['{% endif %}', /unexpected 'endif'/],
      ['{% include "x" %}', /'include' is not supported/],
      ['{% extends "x" %}', /'extends' is not supported/],
      ['{% frob %}', /unknown statement 'frob'/],
      ['{{ 1 + }}', /unexpected end of tag/],
      ['{{ "abc }}', /unclosed \{\{ tag|unterminated string/],
      ['{{ a b }}', /unexpected "b"/],
      ['{{ x | }}', /unexpected end of tag/],
      ['{% for x in y recursive %}{% endfor %}', /recursive loops are not supported/],
      ['{{ f(a=1, 2) }}', /positional argument after keyword argument/],
      ['{{ x[] }}', /empty subscript/],
      ['{{ @ }}', /unexpected character "@"/],
    ];
    for (const [source, re] of cases) t.throws(() => compileJinja(source), re, source);
    t.throws(() => compileJinja('{% raw %}x'), /unclosed raw block/);
  });

  it('reports accurate line and column numbers across distinct multiline templates', (t) => {
    const checkPos = (source: string, line: number, column: number) => {
      let caught: unknown;
      try {
        compileJinja(source);
      } catch (err) {
        caught = err;
      }
      t.ok(caught instanceof JinjaError, `throws JinjaError for ${JSON.stringify(source)}`);
      t.ok(
        caught instanceof ParseError,
        `JinjaError extends ParseError for ${JSON.stringify(source)}`,
      );
      t.equal((caught as JinjaError).name, 'JinjaError');
      t.equal((caught as JinjaError).format, 'jinja');
      t.equal((caught as JinjaError).line, line, 'line matches');
      t.equal((caught as JinjaError).column, column, 'column matches');
    };
    checkPos('line1\nline2\n  {{ @ }}', 3, 6);
    checkPos('first\n{{ "unterminated }}', 2, 1);
    checkPos('a\nb\nc\n   {% raw %}never ends', 4, 4);
    checkPos('line1\n  {{ x + $ }}', 2, 10);
  });

  it('reports evaluation errors and raise_exception', (t) => {
    t.throws(
      () => r("{{ raise_exception('Roles must alternate') }}"),
      (e: unknown) => e instanceof JinjaError && e.message === 'Roles must alternate',
    );
    t.throws(() => r('{{ 1 + "a" }}'), /unsupported operand types for \+: 'int' and 'str'/);
    t.throws(() => r('{{ 1 / 0 }}'), /division by zero/);
    t.throws(() => r('{{ x | nope }}'), /unknown filter 'nope'/);
    t.throws(() => r('{{ x is nope }}'), /unknown test 'nope'/);
    t.throws(() => r('{{ x() }}', { x: 1 }), /'int' object is not callable/);
    t.throws(() => r('{% for x in 5 %}{% endfor %}'), /'int' object is not iterable/);
    t.throws(() => r('{{ 1 < "a" }}'), /cannot compare int with str/);
    t.throws(() => r('{% break %}'), /outside a loop/);
    t.throws(() => r('{{ 1 in "a" }}'), /requires string as left operand/);
    t.throws(
      () =>
        r(
          '{{ f() }}',
          {},
          {
            globals: {
              f: () => {
                throw new Error('boom');
              },
            },
          },
        ),
      /f: boom/,
    );
  });

  it('bounds output, steps, and recursion', (t) => {
    t.throws(
      () => r('{% for i in range(100) %}xxxxxxxxxx{% endfor %}', {}, { maxOutput: 500 }),
      /output exceeded 500 characters/,
    );
    t.throws(
      () => r('{% for i in range(1000) %}{% for j in range(1000) %}{% endfor %}{% endfor %}'),
      /exceeded 1000000 evaluation steps/,
    );
    // Each iteration counts, so empty nested loops cannot run unbounded.
    t.throws(
      () => r('{% for i in range(100) %}{% endfor %}', {}, { maxSteps: 50 }),
      /exceeded 50 evaluation steps/,
    );
    t.equal(r('{% for i in range(10) %}{% endfor %}ok', {}, { maxSteps: 50 }), 'ok');
    t.throws(() => r('{% macro m() %}{{ m() }}{% endmacro %}{{ m() }}'), /nested deeper than 64/);
    t.throws(() => r('{{ range(10000000) }}'), /range\(\) is too large/);
    t.throws(() => compileJinja('x', { maxSteps: 0 }), RangeError);
  });
});

// Real Apache-2.0 / MIT templates fetched on demand from pinned Hugging Face
// revisions and cached on disk under FINO_TEST_CACHE_DIR (default
// /tmp/fino-test-hf-cache).
const fs = new DiskFileSystem();
const decoder = new TextDecoder();
const HF_CACHE_DIR = `${env.FINO_TEST_CACHE_DIR || '/tmp/fino-test-hf-cache'}/chat-templates`;
const FETCH_TIMEOUT_MS = 30_000;
let tmpSeq = 0;

interface HfTemplateSource {
  readonly repo: string;
  readonly revision: string;
}

const HF_TEMPLATES = {
  'qwen2.5': {
    repo: 'Qwen/Qwen2.5-0.5B-Instruct',
    revision: '7ae557604adf67be50417f59c2c2f167def9a775',
  },
  qwen3: {
    repo: 'Qwen/Qwen3-0.6B',
    revision: 'c1899de289a04d12100db370d81485cdf75e47ca',
  },
  smollm2: {
    repo: 'HuggingFaceTB/SmolLM2-135M-Instruct',
    revision: '12fd25f77366fa6b3b4b768ec3050bf629380bac',
  },
  tinyllama: {
    repo: 'TinyLlama/TinyLlama-1.1B-Chat-v1.0',
    revision: 'fe8a4ea1ffedaf415f4da2f062534de366a451e6',
  },
  phi3: {
    repo: 'microsoft/Phi-3-mini-4k-instruct',
    revision: 'f39ac1d28e925b323eae81227eaba4464caced4e',
  },
  'mistral-v0.3': {
    repo: 'unsloth/mistral-7b-instruct-v0.3',
    revision: '60b99dcbc7f853b7cd18472a607e8d045b96f03e',
  },
} as const satisfies Record<string, HfTemplateSource>;

type HfTemplateName = keyof typeof HF_TEMPLATES;

async function ensureDir(dir: string): Promise<void> {
  const parts = dir.split('/').filter(Boolean);
  let cur = dir.startsWith('/') ? '' : '.';
  for (const part of parts) {
    cur = `${cur}/${part}`;
    try {
      await fs.mkdir(cur, 0o755);
    } catch (error) {
      if ((error as { code?: string }).code !== 'EEXIST') throw error;
    }
  }
}

async function writeAtomic(path: string, bytes: Uint8Array): Promise<void> {
  await ensureDir(HF_CACHE_DIR);
  const tmp = `${path}.tmp.${pid}-${tmpSeq++}-${Math.random().toString(36).slice(2, 10)}`;
  try {
    await fs.writeFile(tmp, bytes);
    await fs.rename(tmp, path);
  } catch (error) {
    try {
      await fs.unlink(tmp);
    } catch {
      // Ignore cleanup error if write failed early, rename moved, or another process unlinked.
    }
    throw error;
  }
}

async function fetchTemplateSource(name: HfTemplateName): Promise<string> {
  const { repo, revision } = HF_TEMPLATES[name];
  const safe = (s: string) => s.replace(/[^A-Za-z0-9._-]/g, '__');
  const cachePath = `${HF_CACHE_DIR}/${safe(repo)}--${safe(revision)}--tokenizer_config.json`;
  let raw: string | undefined;
  try {
    raw = decoder.decode(await fs.readFile(cachePath));
  } catch (error) {
    if ((error as { code?: string }).code !== 'ENOENT') throw error;
  }
  if (raw === undefined) {
    const url = `https://huggingface.co/${repo}/resolve/${revision}/tokenizer_config.json`;
    const controller = new AbortController();
    const timer = setTimeout(() => {
      controller.abort(new Error(`timed out after ${FETCH_TIMEOUT_MS}ms fetching ${url}`));
    }, FETCH_TIMEOUT_MS);
    try {
      await using client = new HttpClient();
      const response = await client.fetch(url, { signal: controller.signal });
      if (!response.ok) throw new Error(`HTTP ${response.status} fetching ${url}`);
      const bytes = new Uint8Array(await response.arrayBuffer());
      await writeAtomic(cachePath, bytes);
      raw = decoder.decode(bytes);
    } finally {
      clearTimeout(timer);
    }
  }
  const config = JSON.parse(raw) as { chat_template?: unknown };
  if (typeof config.chat_template !== 'string') {
    throw new Error(`${repo}@${revision} tokenizer_config.json has no string chat_template`);
  }
  return config.chat_template;
}

const compiledCache = new Map<HfTemplateName, Promise<JinjaTemplate>>();
const fixture = (name: HfTemplateName): Promise<JinjaTemplate> => {
  let pending = compiledCache.get(name);
  if (!pending) {
    pending = fetchTemplateSource(name).then((source) => compileJinja(source));
    compiledCache.set(name, pending);
  }
  return pending;
};

const CHAT = [
  { role: 'system', content: 'You are terse.' },
  { role: 'user', content: 'Hi' },
  { role: 'assistant', content: 'Hello!' },
  { role: 'user', content: 'Bye' },
];
const SPECIAL = { bos_token: '<s>', eos_token: '</s>', add_generation_prompt: true };

describe('fino:format/jinja — real chat templates', () => {
  it('renders ChatML templates (Qwen2.5, Qwen3, SmolLM2)', { timeout: 60_000 }, async (t) => {
    const chatml =
      '<|im_start|>system\nYou are terse.<|im_end|>\n<|im_start|>user\nHi<|im_end|>\n' +
      '<|im_start|>assistant\nHello!<|im_end|>\n<|im_start|>user\nBye<|im_end|>\n<|im_start|>assistant\n';
    for (const name of ['qwen2.5', 'qwen3', 'smollm2'] as const) {
      t.equal((await fixture(name)).render({ ...SPECIAL, messages: CHAT }), chatml, name);
    }
    // Defaults when there is no system message.
    t.equal(
      (await fixture('qwen2.5')).render({
        ...SPECIAL,
        messages: [{ role: 'user', content: 'Hi' }],
      }),
      '<|im_start|>system\nYou are Qwen, created by Alibaba Cloud. You are a helpful assistant.<|im_end|>\n<|im_start|>user\nHi<|im_end|>\n<|im_start|>assistant\n',
    );
    t.equal(
      (await fixture('smollm2')).render({
        messages: [{ role: 'user', content: 'Hi' }],
        add_generation_prompt: false,
      }),
      '<|im_start|>system\nYou are a helpful AI assistant named SmolLM, trained by Hugging Face<|im_end|>\n<|im_start|>user\nHi<|im_end|>\n',
    );
    t.equal(
      (await fixture('qwen3')).render({
        ...SPECIAL,
        messages: [{ role: 'user', content: 'Hi' }],
        enable_thinking: false,
      }),
      '<|im_start|>user\nHi<|im_end|>\n<|im_start|>assistant\n<think>\n\n</think>\n\n',
    );
  });

  it('renders Qwen tool declarations and calls', { timeout: 60_000 }, async (t) => {
    const tools = [
      {
        type: 'function',
        function: {
          name: 'get_weather',
          parameters: { type: 'object', properties: { city: { type: 'string' } } },
        },
      },
    ];
    const messages = [
      { role: 'user', content: 'Weather?' },
      {
        role: 'assistant',
        content: '',
        tool_calls: [{ function: { name: 'get_weather', arguments: { city: 'Paris' } } }],
      },
      { role: 'tool', content: '{"temp": 20}' },
    ];
    const out = (await fixture('qwen2.5')).render({ ...SPECIAL, messages, tools });
    t.ok(
      out.includes(
        '<tools>\n{"type": "function", "function": {"name": "get_weather", "parameters": {"type": "object", "properties": {"city": {"type": "string"}}}}}\n</tools>',
      ),
      out,
    );
    t.ok(
      out.includes(
        '<|im_start|>assistant\n<tool_call>\n{"name": "get_weather", "arguments": {"city": "Paris"}}\n</tool_call><|im_end|>\n',
      ),
      out,
    );
    t.ok(
      out.endsWith(
        '<|im_start|>user\n<tool_response>\n{"temp": 20}\n</tool_response><|im_end|>\n<|im_start|>assistant\n',
      ),
      out,
    );
    const thinking = (await fixture('qwen3')).render({
      ...SPECIAL,
      messages: [
        { role: 'user', content: 'Q' },
        { role: 'assistant', content: '<think>\nhmm\n</think>\n\nA' },
      ],
      add_generation_prompt: false,
    });
    t.equal(
      thinking,
      '<|im_start|>user\nQ<|im_end|>\n<|im_start|>assistant\n<think>\nhmm\n</think>\n\nA<|im_end|>\n',
    );
  });

  it('renders the Zephyr-style TinyLlama and Phi-3 templates', { timeout: 60_000 }, async (t) => {
    t.equal(
      (await fixture('tinyllama')).render({ ...SPECIAL, messages: CHAT }),
      '<|system|>\nYou are terse.</s>\n<|user|>\nHi</s>\n<|assistant|>\nHello!</s>\n<|user|>\nBye</s>\n<|assistant|>\n',
    );
    t.equal(
      (await fixture('phi3')).render({ ...SPECIAL, messages: CHAT }),
      '<|system|>\nYou are terse.<|end|>\n<|user|>\nHi<|end|>\n<|assistant|>\nHello!<|end|>\n<|user|>\nBye<|end|>\n<|assistant|>\n',
    );
    t.equal(
      (await fixture('phi3')).render({
        ...SPECIAL,
        add_generation_prompt: false,
        messages: CHAT.slice(1, 2),
      }),
      '<|user|>\nHi<|end|>\n</s>',
    );
  });

  it('renders Mistral v0.3, including its role check', { timeout: 60_000 }, async (t) => {
    const mistral = await fixture('mistral-v0.3');
    t.equal(
      mistral.render({ ...SPECIAL, messages: CHAT }),
      '<s>[INST] Hi[/INST] Hello!</s>[INST] You are terse.\n\nBye[/INST]',
    );
    t.throws(
      () => mistral.render({ ...SPECIAL, messages: [{ role: 'assistant', content: 'x' }] }),
      /conversation roles must alternate user\/assistant/,
    );
    const tools = [
      {
        type: 'function',
        function: { name: 'f', description: 'd', parameters: { type: 'object' } },
      },
    ];
    t.equal(
      mistral.render({ ...SPECIAL, messages: [{ role: 'user', content: 'Hi' }], tools }),
      '<s>[AVAILABLE_TOOLS] [{"type": "function", "function": {"name": "f", "description": "d", "parameters": {"type": "object"}}}][/AVAILABLE_TOOLS][INST] Hi[/INST]',
    );
  });
});

describe('fino:format/jinja — untrusted templates', () => {
  const budget = /exceeded its allocation budget of \d+ characters and list items/;

  it('checks size-dependent allocations against the budget before allocating', (t) => {
    // Each of these would allocate hundreds of megabytes, or abort the
    // process, if it allocated before checking.
    const huge = 200_000_000;
    t.throws(() => r(`{{ 'a'|center(${huge})|length }}`), budget);
    t.throws(() => r(`{{ 'ab' * ${huge} }}`), budget);
    t.throws(() => r(`{{ ([1, 2] * ${huge})|length }}`), budget);
    t.throws(() => r(`{{ 'a\\nb'|indent(${huge}) }}`), budget);
    t.throws(() => r(`{{ [1]|batch(${huge}, 0)|length }}`), budget);
    t.throws(() => r(`{{ [[1]]|tojson(indent=${huge}) }}`), budget);
    t.throws(() => r(`{{ ('a' * 1000)|replace('a', 'b' * 100000) }}`), budget);
    t.throws(() => r(`{{ ('a' * 1000).replace('a', 'b' * 100000) }}`), budget);
    t.throws(() => r(`{{ '{}'.format('x' * 1000) }}`, {}, { maxAllocation: 1500 }), budget);
    t.throws(() => r(`{{ ('&' * 4000000)|e }}`), budget);
    // Shared references cannot amplify past the budget when printed or joined.
    const shared = "{% set a = ['x' * 1000] * 1000 %}";
    t.throws(() => r(`${shared}{{ a|join|length }}`, {}, { maxAllocation: 500_000 }), budget);
    t.throws(() => r(`${shared}{{ ','.join(a)|length }}`, {}, { maxAllocation: 500_000 }), budget);
    t.throws(() => r(`${shared}{{ ([a] * 1000)|length }}{{ [a] * 1000 }}`), budget);
    t.throws(() => r(`${shared}{{ ([a] * 1000)|tojson|length }}`), budget);
  });

  it('charges repeated growth cumulatively', (t) => {
    t.throws(
      () =>
        r(
          "{% set ns = namespace(s='ab') %}{% for i in range(40) %}{% set ns.s = ns.s ~ ns.s %}{% endfor %}",
        ),
      budget,
    );
    t.throws(
      () =>
        r(
          '{% set ns = namespace(l=[1]) %}{% for i in range(40) %}{% set ns.l = ns.l + ns.l %}{% endfor %}',
          {},
          { maxAllocation: 100_000 },
        ),
      budget,
    );
    t.throws(
      () =>
        r(
          "{% set l = [] %}{% for i in range(1000) %}{% set _ = l.append('x' * 100000) %}{% endfor %}",
        ),
      budget,
    );
    t.throws(
      () =>
        r(
          "{% for i in range(100) %}{% set s = 'x' * 1000 %}{% endfor %}",
          {},
          { maxAllocation: 50_000 },
        ),
      budget,
    );
    t.equal(
      r(
        "{% for i in range(10) %}{% set s = 'x' * 1000 %}{% endfor %}ok",
        {},
        { maxAllocation: 50_000 },
      ),
      'ok',
    );
    // Allocations within the budget still work.
    t.equal(
      r("{{ 'ab' * 3 }} {{ [1] * 2 }} {{ 'x'|center(5) }}|{{ 'a\\nb'|indent(2) }}"),
      'ababab [1, 1]   x  |a\n  b',
    );
    t.throws(() => compileJinja('x', { maxAllocation: 0 }), RangeError);
  });

  it('caps the total output, including one large value', (t) => {
    t.throws(() => r("{{ 'a' * 2000000 }}"), /output exceeded 1048576 characters/);
    t.throws(
      () =>
        r(
          "{% macro m() %}{{ 'a' * 1000 }}{% endmacro %}{% for i in range(2000) %}{{ m() }}{% endfor %}",
        ),
      /output exceeded 1048576 characters/,
    );
  });

  it('indexes strings by code point without copying them', (t) => {
    t.equal(
      r('{{ s[1] }}|{{ s[-1] }}|{{ s|length }}|{{ s[1:] }}|{{ s|first }}|{{ s[::-1] }}', {
        s: 'a😀b',
      }),
      '😀|b|3|😀b|a|b😀a',
    );
    t.equal(r('{{ s[3] }}|{{ s[-4] }}', { s: 'a😀b' }), '|');
    // A large string from the context is indexed and measured without being
    // spread into an array, which the budget would refuse.
    const big = 'x'.repeat(1_000_000) + 'y';
    t.equal(
      r('{{ s[-1] }}{{ s[1000000] }}{{ s|length }}', { s: big }, { maxAllocation: 100 }),
      'yy1000001',
    );
    const pairs = '😀'.repeat(100_000) + 'z';
    t.equal(
      r('{{ s[-1] }}{{ s[100000] }}{{ s|length }}', { s: pairs }, { maxAllocation: 100 }),
      'zz100001',
    );
    // Iterating a string still materializes it, and is charged.
    t.throws(() => r('{% for c in s %}{% endfor %}', { s: big }, { maxAllocation: 100 }), budget);
  });

  it('never mutates caller data', (t) => {
    const context = { xs: [1], nested: { list: ['a'] }, shared: [] as unknown[] };
    const template = compileJinja(
      "{% set _ = xs.append(2) %}{% set _ = nested.list.append('b') %}{{ xs }} {{ nested.list }}",
    );
    t.equal(template.render(context), "[1, 2] ['a', 'b']");
    t.equal(
      template.render(context),
      "[1, 2] ['a', 'b']",
      'a second render starts from the same data',
    );
    t.deepEqual(context.xs, [1]);
    t.deepEqual(context.nested.list, ['a']);
    const globals = { items: [1] };
    t.equal(r('{% set _ = items.append(9) %}{{ items }}', {}, { globals }), '[1, 9]');
    t.deepEqual(globals.items, [1]);
    // A list a global function returns is copied too.
    const owned = [1];
    t.equal(
      r('{% set l = f() %}{% set _ = l.append(2) %}{{ l }}', {}, { globals: { f: () => owned } }),
      '[1, 2]',
    );
    t.deepEqual(owned, [1]);
    // Shared and cyclic references stay shared and cyclic in the copy.
    const cyclic: unknown[] = [1];
    cyclic.push(cyclic);
    t.equal(r('{{ c }}', { c: cyclic }), '[1, [...]]');
    t.throws(() => r('{{ c|tojson }}', { c: cyclic }), /Circular reference detected/);
    const list = ['x'];
    t.equal(r('{% set _ = a.append(1) %}{{ b }}', { a: list, b: list }), "['x', 1]");
  });

  it('looks up only own methods and keys', (t) => {
    t.equal(
      r("{{ 'x'.constructor }}|{{ 'x'.__proto__ }}|{{ 'x'.constructor is defined }}"),
      '||False',
    );
    t.equal(
      r('{{ xs.constructor }}|{{ d.constructor }}|{{ d.toString }}', { xs: [], d: {} }),
      '||',
    );
    t.throws(() => r("{{ 'x'.constructor('y') }}"), /'undefined' object is not callable/);
    t.equal(
      r(
        "{% set d = {'__proto__': 1, 'constructor': 2} %}{{ d }} {{ d['__proto__'] }} {{ d.constructor }} {{ d|length }}",
      ),
      "{'__proto__': 1, 'constructor': 2} 1 2 2",
    );
    t.equal(
      r("{{ dict({'__proto__': 3}) }} {{ dict({'__proto__': 3}).__proto__ }}"),
      "{'__proto__': 3} 3",
    );
    t.equal(r("{{ {'__proto__': {'polluted': 1} }.polluted }}|{{ {}.polluted }}"), '|');
    // A JSON-parsed __proto__ key is an own key, and stays one.
    const parsed = JSON.parse('{"__proto__": {"x": 1}}') as Record<string, unknown>;
    t.equal(
      r("{{ d.x }}|{{ d['__proto__'].x }}|{{ d }}", { d: parsed }),
      "|1|{'__proto__': {'x': 1}}",
    );
    t.equal(({} as Record<string, unknown>).polluted, undefined);
  });

  it('limits nesting while parsing and rendering', (t) => {
    const deep = 20_000;
    const nested = /nested deeper than 256 levels/;
    t.throws(() => compileJinja(`{{ ${'('.repeat(deep)}1${')'.repeat(deep)} }}`), nested);
    t.throws(() => compileJinja(`{{ ${'['.repeat(deep)}${']'.repeat(deep)} }}`), nested);
    t.throws(() => compileJinja(`{{ ${'not '.repeat(deep)}1 }}`), nested);
    t.throws(() => compileJinja(`{{ ${'-'.repeat(deep)}1 }}`), nested);
    t.throws(
      () => compileJinja(`${'{% if 1 %}'.repeat(deep)}${'{% endif %}'.repeat(deep)}`),
      nested,
    );
    // Left-associative chains parse in a loop, so the renderer bounds them.
    const chain = compileJinja(`{{ ${Array(deep).fill('1').join(' + ')} }}`);
    t.throws(() => chain.render(), nested);
    t.throws(() => r(`{{ x${'|trim'.repeat(deep)} }}`, { x: 'a' }), nested);
    // Moderate nesting still works.
    t.equal(r(`{{ ${'('.repeat(100)}1${')'.repeat(100)} }}`), '1');
    t.equal(r(`{{ ${Array(100).fill('1').join(' + ')} }}`), '100');
    t.equal(r(`${'{% if 1 %}'.repeat(100)}y${'{% endif %}'.repeat(100)}`), 'y');
  });

  it('reports every internal failure as a JinjaError', (t) => {
    // Data nested beyond the stack overflows while being copied or printed.
    let data: unknown = 'leaf';
    for (let i = 0; i < 200_000; i++) data = [data];
    t.throws(() => r('{{ d }}', { d: data }), JinjaError);
    t.throws(() => r('{{ d }}', { d: data }), /nested too deeply/);
    // A throwing getter in caller data surfaces as a JinjaError.
    const hostile = {
      get boom(): string {
        throw new TypeError('getter failed');
      },
    };
    t.throws(() => r('{{ x }}', { x: hostile }), JinjaError);
    t.throws(() => r('{{ x }}', { x: hostile }), /getter failed/);
    // Non-numbers given to numeric filters fail with Python's message, not
    // a JavaScript conversion error.
    t.throws(() => r("{{ {'a': 1}|abs }}"), /bad operand type for abs\(\): 'dict'/);
    t.throws(() => r("{{ 'x'|round }}"), /bad operand type for round\(\): 'str'/);
    t.throws(() => r("{{ [{'a': 1}]|sum }}"), /unsupported operand types for \+: 'int' and 'dict'/);
    t.equal(r("{{ {'a': 1}|float }} {{ 'x'|float(2) }} {{ true|float }}"), '0 2 1');
  });
});

// Each must fail fast with a JinjaError (or, where the answer is cheap,
// produce it fast) rather than exhaust the heap or run for minutes.
describe('fino:format/jinja — allocation and step metering', () => {
  const budget = /exceeded its allocation budget of \d+ characters and list items/;
  const steps = /exceeded \d+ evaluation steps/;
  const quickly = (t: { ok(value: unknown, message?: string): void }, run: () => void): void => {
    const started = Date.now();
    run();
    const ms = Date.now() - started;
    t.ok(ms < 5_000, `finished in ${ms} ms`);
  };

  it('charges filters that map, select, or reject apply, as if applied directly', (t) => {
    quickly(t, () => {
      t.throws(() => r("{{ range(200)|map('center', 10000000)|map('length')|sum }}"), budget);
      t.throws(() => r("{{ range(200)|map('indent', 10000000)|map('length')|sum }}"), budget);
      t.throws(() => r("{{ range(200)|map('tojson', 10000000)|map('length')|sum }}"), budget);
      t.throws(
        () => r("{{ range(200)|map('string')|map('replace', '1', 'x' * 1000000)|list|length }}"),
        budget,
      );
      t.throws(() => r("{{ (['&' * 1000000] * 50)|map('escape')|list|length }}"), budget);
      t.throws(() => r("{{ (['ab' * 1000000] * 20)|map('string')|map('upper')|list }}"), budget);
      t.throws(() => r("{{ ([range(1000)] * 20000)|map('join', ',')|list|length }}"), JinjaError);
    });
    // map passes the remaining arguments, and the filter result, through.
    t.equal(r("{{ ['a', 'bb']|map('center', 4)|join('|') }}"), ' a  | bb ');
    t.equal(r("{{ [none, 1]|map('default', 'x', true)|list }}"), "['x', 1]");
    // select's tests are charged per item.
    t.throws(() => r("{% set a = range(100000)|list %}{{ a|select('in', a)|list|length }}"), steps);
  });

  it('spends nested printing and joining as it goes, stopping at the budget', (t) => {
    quickly(t, () => {
      t.throws(
        () => r('{% set b = range(1000000)|list %}{{ ([b] * 1000)|join|length }}'),
        JinjaError,
      );
      t.throws(() => r("{% set b = ['x' * 100000] * 100 %}{{ ([b] * 1000)|join|length }}"), budget);
      t.throws(() => r("{% set b = ['x' * 100000] * 100 %}{{ [b] * 1000 }}"), budget);
      t.throws(() => r("{% set b = ['x' * 100000] * 100 %}{{ ([b] * 1000) ~ '' }}"), budget);
    });
    // A global's result is settled against the budget even though the
    // engine cannot estimate it beforehand.
    const big = (): string => 'x'.repeat(1_000_000);
    t.throws(
      () => r('{% for i in range(100) %}{% set x = big() %}{% endfor %}', {}, { globals: { big } }),
      budget,
    );
  });

  it('builds nothing when repeating an empty sequence or repeating zero times', (t) => {
    quickly(t, () => {
      t.equal(r('{{ ([] * 100000000000)|length }}'), '0');
      t.equal(r("{{ ('' * 100000000000)|length }}"), '0');
      t.equal(r('{{ ([1, 2] * 0)|length }}{{ ([1] * -5)|length }}'), '00');
    });
  });

  it('dedupes by hashing, as Jinja does', (t) => {
    quickly(t, () => t.equal(r('{{ range(100000)|unique|list|length }}'), '100000'));
    // Case-insensitive by default; True, 1, and 1.0 are one key.
    t.equal(r("{{ ['A', 'a', 'b', 'B', 1, true, 1.0]|unique|list }}"), "['A', 'b', 1]");
    t.equal(r("{{ ['A', 'a']|unique(case_sensitive=true)|list }}"), "['A', 'a']");
    t.equal(
      r("{{ [{'k': 'X'}, {'k': 'x'}, {'k': 'y'}]|unique(attribute='k')|map(attribute='k')|list }}"),
      "['X', 'y']",
    );
    // Unhashable values are compared one by one, each comparison charged.
    t.equal(r('{{ [[1], [1], [2]]|unique|list }}'), '[[1], [2]]');
    t.throws(() => r('{{ (range(3000)|batch(1))|unique|list|length }}'), steps);
  });

  it('charges searches per element compared and per character scanned', (t) => {
    quickly(t, () => {
      t.throws(
        () =>
          r(
            '{% set a = range(1000000)|list %}{% for i in range(2000) %}{% if -1 in a %}x{% endif %}{% endfor %}done',
          ),
        steps,
      );
      const s = 'ab c'.repeat(250_000);
      const few = { maxSteps: 50_000 };
      t.throws(() => r("{{ s.count('a') }}", { s }, few), steps);
      t.throws(() => r("{{ s.split(' ')|length }}", { s }, few), steps);
      t.throws(() => r('{{ s|wordcount }}', { s }, few), steps);
      t.throws(() => r("{{ 'zz' in s }}", { s }, { maxSteps: 10_000 }), steps);
      t.throws(() => r("{% for i in range(1000) %}{{ s.find('zz') }}{% endfor %}", { s }), steps);
      t.throws(
        () => r('{{ a.index(-1) }}', { a: Array.from({ length: 100_000 }, (_, i) => i) }, few),
        steps,
      );
      // Within the default budget the same work completes.
      t.equal(
        r("{{ s.count('a') }} {{ s|wordcount }} {{ s.split()|length }}", { s }),
        '250000 250001 250001',
      );
    });
  });

  it('strips and splits whitespace in linear time', (t) => {
    const spaces = ' '.repeat(200_000);
    quickly(t, () => {
      t.equal(r('{{ (s ~ "x")|trim|length }}', { s: spaces }), '1');
      t.equal(r('{{ ("x" ~ s ~ "y").split()|length }}', { s: spaces }), '2');
    });
    t.equal(
      r("{{ '  a  b  '.split() }} {{ ' a b c '.split(none, 1) }}"),
      "['a', 'b'] ['a', 'b c ']",
    );
    t.equal(
      r("{{ 'a,b,,c'.split(',') }} {{ 'a,b,c'.split(',', 1) }}"),
      "['a', 'b', '', 'c'] ['a', 'b,c']",
    );
    t.equal(r("{{ '\\t a \\n'|trim }}|{{ ' a '.lstrip() }}|{{ ' a '.rstrip() }}|"), 'a|a | a|');
  });

  it('follows Jinja for wordcount, sort, and replace edge cases', (t) => {
    t.equal(r("{{ 'hello, world! a-b c_d 3.14'|wordcount }}"), '7');
    t.equal(r("{{ ['b', 'A', 'a', 'C']|sort }}"), "['A', 'a', 'b', 'C']");
    t.equal(r("{{ ['b', 'A', 'a', 'C']|sort(case_sensitive=true) }}"), "['A', 'C', 'a', 'b']");
    // reverse keeps equal items in their original order.
    t.equal(r("{{ ['a', 'B', 'A', 'b']|sort(reverse=true) }}"), "['B', 'b', 'a', 'A']");
    t.equal(r("{{ {'b': 1, 'A': 2}|dictsort }}"), "[['A', 2], ['b', 1]]");
    t.equal(r("{{ ['b', 'A']|max }} {{ ['b', 'A']|min }}"), 'b A');
    t.equal(r("{{ 'ab'|replace('', '-') }} {{ 'aaa'|replace('a', 'b', 2) }}"), '-a-b- bba');
    t.equal(r("{{ 'a😀'.replace('', '|') }}"), '|a|😀|');
    t.equal(r("{{ ['it\\'s', 'a\\\\b\\n', '\"q\"'] }}"), `["it's", 'a\\\\b\\n', '"q"']`);
  });
});

// Byte-exact renderings recorded against Hugging Face transformers for pinned
// Apache-2.0 (Qwen2.5, Mistral v0.3, SmolLM2) and MIT (Phi-3) templates.
const HF_CONVERSATIONS = {
  user: [{ role: 'user', content: 'Hello! How are you?' }],
  system_user: [
    { role: 'system', content: 'You are a terse assistant.' },
    { role: 'user', content: 'Name three colors.' },
  ],
  multi_turn: [
    { role: 'user', content: 'What is 2+2?' },
    { role: 'assistant', content: 'It is 4.' },
    { role: 'user', content: '  And 3+3?\n' },
  ],
  unicode: [{ role: 'user', content: 'Café — 日本語 🙂 tabs\tand\n\nnewlines' }],
} as const;

type ConversationName = keyof typeof HF_CONVERSATIONS;

interface HfRenderedFamily {
  readonly template: HfTemplateName;
  readonly tokens: Record<string, string>;
  readonly cases: readonly {
    readonly name: string;
    readonly conversation: ConversationName;
    readonly addGenerationPrompt: boolean;
    readonly expected: string;
  }[];
}

const HF_RENDERED: readonly HfRenderedFamily[] = [
  {
    template: 'qwen2.5',
    tokens: { eos_token: '<|im_end|>', pad_token: '<|endoftext|>' },
    cases: [
      {
        name: 'user',
        conversation: 'user',
        addGenerationPrompt: false,
        expected:
          '<|im_start|>system\nYou are Qwen, created by Alibaba Cloud. You are a helpful assistant.<|im_end|>\n<|im_start|>user\nHello! How are you?<|im_end|>\n',
      },
      {
        name: 'user_gen',
        conversation: 'user',
        addGenerationPrompt: true,
        expected:
          '<|im_start|>system\nYou are Qwen, created by Alibaba Cloud. You are a helpful assistant.<|im_end|>\n<|im_start|>user\nHello! How are you?<|im_end|>\n<|im_start|>assistant\n',
      },
      {
        name: 'system_user',
        conversation: 'system_user',
        addGenerationPrompt: false,
        expected:
          '<|im_start|>system\nYou are a terse assistant.<|im_end|>\n<|im_start|>user\nName three colors.<|im_end|>\n',
      },
      {
        name: 'system_user_gen',
        conversation: 'system_user',
        addGenerationPrompt: true,
        expected:
          '<|im_start|>system\nYou are a terse assistant.<|im_end|>\n<|im_start|>user\nName three colors.<|im_end|>\n<|im_start|>assistant\n',
      },
      {
        name: 'multi_turn',
        conversation: 'multi_turn',
        addGenerationPrompt: false,
        expected:
          '<|im_start|>system\nYou are Qwen, created by Alibaba Cloud. You are a helpful assistant.<|im_end|>\n<|im_start|>user\nWhat is 2+2?<|im_end|>\n<|im_start|>assistant\nIt is 4.<|im_end|>\n<|im_start|>user\n  And 3+3?\n<|im_end|>\n',
      },
      {
        name: 'multi_turn_gen',
        conversation: 'multi_turn',
        addGenerationPrompt: true,
        expected:
          '<|im_start|>system\nYou are Qwen, created by Alibaba Cloud. You are a helpful assistant.<|im_end|>\n<|im_start|>user\nWhat is 2+2?<|im_end|>\n<|im_start|>assistant\nIt is 4.<|im_end|>\n<|im_start|>user\n  And 3+3?\n<|im_end|>\n<|im_start|>assistant\n',
      },
      {
        name: 'unicode',
        conversation: 'unicode',
        addGenerationPrompt: false,
        expected:
          '<|im_start|>system\nYou are Qwen, created by Alibaba Cloud. You are a helpful assistant.<|im_end|>\n<|im_start|>user\nCafé — 日本語 🙂 tabs\tand\n\nnewlines<|im_end|>\n',
      },
      {
        name: 'unicode_gen',
        conversation: 'unicode',
        addGenerationPrompt: true,
        expected:
          '<|im_start|>system\nYou are Qwen, created by Alibaba Cloud. You are a helpful assistant.<|im_end|>\n<|im_start|>user\nCafé — 日本語 🙂 tabs\tand\n\nnewlines<|im_end|>\n<|im_start|>assistant\n',
      },
    ],
  },
  {
    template: 'mistral-v0.3',
    tokens: {
      bos_token: '<s>',
      eos_token: '</s>',
      unk_token: '<unk>',
      pad_token: '[control_768]',
    },
    cases: [
      {
        name: 'user',
        conversation: 'user',
        addGenerationPrompt: false,
        expected: '<s>[INST] Hello! How are you?[/INST]',
      },
      {
        name: 'user_gen',
        conversation: 'user',
        addGenerationPrompt: true,
        expected: '<s>[INST] Hello! How are you?[/INST]',
      },
      {
        name: 'system_user',
        conversation: 'system_user',
        addGenerationPrompt: false,
        expected: '<s>[INST] You are a terse assistant.\n\nName three colors.[/INST]',
      },
      {
        name: 'system_user_gen',
        conversation: 'system_user',
        addGenerationPrompt: true,
        expected: '<s>[INST] You are a terse assistant.\n\nName three colors.[/INST]',
      },
      {
        name: 'multi_turn',
        conversation: 'multi_turn',
        addGenerationPrompt: false,
        expected: '<s>[INST] What is 2+2?[/INST] It is 4.</s>[INST]   And 3+3?\n[/INST]',
      },
      {
        name: 'multi_turn_gen',
        conversation: 'multi_turn',
        addGenerationPrompt: true,
        expected: '<s>[INST] What is 2+2?[/INST] It is 4.</s>[INST]   And 3+3?\n[/INST]',
      },
      {
        name: 'unicode',
        conversation: 'unicode',
        addGenerationPrompt: false,
        expected: '<s>[INST] Café — 日本語 🙂 tabs\tand\n\nnewlines[/INST]',
      },
      {
        name: 'unicode_gen',
        conversation: 'unicode',
        addGenerationPrompt: true,
        expected: '<s>[INST] Café — 日本語 🙂 tabs\tand\n\nnewlines[/INST]',
      },
    ],
  },
  {
    template: 'phi3',
    tokens: {
      bos_token: '<s>',
      eos_token: '<|endoftext|>',
      unk_token: '<unk>',
      pad_token: '<|endoftext|>',
    },
    cases: [
      {
        name: 'user',
        conversation: 'user',
        addGenerationPrompt: false,
        expected: '<|user|>\nHello! How are you?<|end|>\n<|endoftext|>',
      },
      {
        name: 'user_gen',
        conversation: 'user',
        addGenerationPrompt: true,
        expected: '<|user|>\nHello! How are you?<|end|>\n<|assistant|>\n',
      },
      {
        name: 'system_user',
        conversation: 'system_user',
        addGenerationPrompt: false,
        expected:
          '<|system|>\nYou are a terse assistant.<|end|>\n<|user|>\nName three colors.<|end|>\n<|endoftext|>',
      },
      {
        name: 'system_user_gen',
        conversation: 'system_user',
        addGenerationPrompt: true,
        expected:
          '<|system|>\nYou are a terse assistant.<|end|>\n<|user|>\nName three colors.<|end|>\n<|assistant|>\n',
      },
      {
        name: 'multi_turn',
        conversation: 'multi_turn',
        addGenerationPrompt: false,
        expected:
          '<|user|>\nWhat is 2+2?<|end|>\n<|assistant|>\nIt is 4.<|end|>\n<|user|>\n  And 3+3?\n<|end|>\n<|endoftext|>',
      },
      {
        name: 'multi_turn_gen',
        conversation: 'multi_turn',
        addGenerationPrompt: true,
        expected:
          '<|user|>\nWhat is 2+2?<|end|>\n<|assistant|>\nIt is 4.<|end|>\n<|user|>\n  And 3+3?\n<|end|>\n<|assistant|>\n',
      },
      {
        name: 'unicode',
        conversation: 'unicode',
        addGenerationPrompt: false,
        expected: '<|user|>\nCafé — 日本語 🙂 tabs\tand\n\nnewlines<|end|>\n<|endoftext|>',
      },
      {
        name: 'unicode_gen',
        conversation: 'unicode',
        addGenerationPrompt: true,
        expected: '<|user|>\nCafé — 日本語 🙂 tabs\tand\n\nnewlines<|end|>\n<|assistant|>\n',
      },
    ],
  },
  {
    template: 'smollm2',
    tokens: {
      bos_token: '<|im_start|>',
      eos_token: '<|im_end|>',
      unk_token: '<|endoftext|>',
      pad_token: '<|im_end|>',
    },
    cases: [
      {
        name: 'user',
        conversation: 'user',
        addGenerationPrompt: false,
        expected:
          '<|im_start|>system\nYou are a helpful AI assistant named SmolLM, trained by Hugging Face<|im_end|>\n<|im_start|>user\nHello! How are you?<|im_end|>\n',
      },
      {
        name: 'user_gen',
        conversation: 'user',
        addGenerationPrompt: true,
        expected:
          '<|im_start|>system\nYou are a helpful AI assistant named SmolLM, trained by Hugging Face<|im_end|>\n<|im_start|>user\nHello! How are you?<|im_end|>\n<|im_start|>assistant\n',
      },
      {
        name: 'system_user',
        conversation: 'system_user',
        addGenerationPrompt: false,
        expected:
          '<|im_start|>system\nYou are a terse assistant.<|im_end|>\n<|im_start|>user\nName three colors.<|im_end|>\n',
      },
      {
        name: 'system_user_gen',
        conversation: 'system_user',
        addGenerationPrompt: true,
        expected:
          '<|im_start|>system\nYou are a terse assistant.<|im_end|>\n<|im_start|>user\nName three colors.<|im_end|>\n<|im_start|>assistant\n',
      },
      {
        name: 'multi_turn',
        conversation: 'multi_turn',
        addGenerationPrompt: false,
        expected:
          '<|im_start|>system\nYou are a helpful AI assistant named SmolLM, trained by Hugging Face<|im_end|>\n<|im_start|>user\nWhat is 2+2?<|im_end|>\n<|im_start|>assistant\nIt is 4.<|im_end|>\n<|im_start|>user\n  And 3+3?\n<|im_end|>\n',
      },
      {
        name: 'multi_turn_gen',
        conversation: 'multi_turn',
        addGenerationPrompt: true,
        expected:
          '<|im_start|>system\nYou are a helpful AI assistant named SmolLM, trained by Hugging Face<|im_end|>\n<|im_start|>user\nWhat is 2+2?<|im_end|>\n<|im_start|>assistant\nIt is 4.<|im_end|>\n<|im_start|>user\n  And 3+3?\n<|im_end|>\n<|im_start|>assistant\n',
      },
      {
        name: 'unicode',
        conversation: 'unicode',
        addGenerationPrompt: false,
        expected:
          '<|im_start|>system\nYou are a helpful AI assistant named SmolLM, trained by Hugging Face<|im_end|>\n<|im_start|>user\nCafé — 日本語 🙂 tabs\tand\n\nnewlines<|im_end|>\n',
      },
      {
        name: 'unicode_gen',
        conversation: 'unicode',
        addGenerationPrompt: true,
        expected:
          '<|im_start|>system\nYou are a helpful AI assistant named SmolLM, trained by Hugging Face<|im_end|>\n<|im_start|>user\nCafé — 日本語 🙂 tabs\tand\n\nnewlines<|im_end|>\n<|im_start|>assistant\n',
      },
    ],
  },
];

describe('fino:format/jinja — Hugging Face renderings', () => {
  for (const { template, tokens, cases } of HF_RENDERED) {
    const { repo } = HF_TEMPLATES[template];
    it(
      `matches apply_chat_template byte for byte: ${template} (${repo})`,
      { timeout: 60_000 },
      async (t) => {
        const compiled = await fixture(template);
        const globals = {
          // The cases pass date_string, so no template should read the clock.
          strftime_now: () => {
            throw new Error('strftime_now called');
          },
        };
        t.ok(cases.length > 0);
        for (const c of cases) {
          const context = {
            messages: HF_CONVERSATIONS[c.conversation],
            add_generation_prompt: c.addGenerationPrompt,
            date_string: '26 Jul 2024',
            ...tokens,
          };
          t.equal(compiled.render(context, globals), c.expected, `${template}/${c.name}`);
        }
      },
    );
  }

  it('covers synthetic date/tool-filter and multimodal/strict-role template patterns', (t) => {
    // Synthetic template exercising strftime_now fallback, reject('equalto') | join,
    // tojson(indent=4), is mapping/iterable/defined/none, messages[1:] slicing, and .items().
    const datedTools = compileJinja(
      `{{- bos_token -}}
{%- set today = date_string if date_string is defined else strftime_now("%d %b %Y") -%}
{%- if messages[0]['role'] == 'system' -%}
  {%- set sys = messages[0]['content'] | trim -%}
  {%- set rest = messages[1:] -%}
{%- else -%}
  {%- set sys = '' -%}
  {%- set rest = messages -%}
{%- endif -%}
[SYS]Date: {{ today }}
{%- if builtin_tools is defined and builtin_tools is not none -%}
{%- set active = builtin_tools | reject('equalto', 'disabled') | join(', ') -%}
{%- if active | length > 0 -%}
{{ '\n' }}Tools: {{ active }}
{%- endif -%}
{%- endif -%}
{%- if sys | length > 0 -%}
{{ '\n' }}{{ sys }}
{%- endif -%}[/SYS]
{%- for msg in rest -%}
[{{ msg['role'] | upper }}]
{%- if msg['tool_calls'] is defined and msg['tool_calls'] is iterable -%}
{%- for call in msg['tool_calls'] -%}
{%- if call is mapping -%}{{ call['name'] }}({% for k, v in call['arguments'].items() %}{{ k }}={{ v | tojson }}{% if not loop.last %}, {% endif %}{% endfor %}){%- endif -%}
{%- endfor -%}
{%- elif msg['content'] is mapping -%}{{ msg['content'] | tojson(indent=4) }}
{%- else -%}{{ msg['content'] | trim }}
{%- endif -%}[/{{ msg['role'] | upper }}]
{%- endfor -%}
{%- if add_generation_prompt %}[ASSISTANT]{% endif -%}`,
    );
    t.equal(
      datedTools.render(
        {
          bos_token: '<bos>',
          date_string: '26 Jul 2024',
          builtin_tools: ['search', 'disabled', 'calc'],
          messages: [
            { role: 'system', content: '  Be brief.  ' },
            { role: 'user', content: '  Hi  ' },
            {
              role: 'assistant',
              tool_calls: [{ name: 'calc', arguments: { a: 1, b: 'two' } }],
            },
            { role: 'tool', content: { ok: true } },
          ],
          add_generation_prompt: true,
        },
        {
          strftime_now: () => {
            throw new Error('strftime_now should not be called when date_string is defined');
          },
        },
      ),
      '<bos>[SYS]Date: 26 Jul 2024\nTools: search, calc\nBe brief.[/SYS][USER]Hi[/USER][ASSISTANT]calc(a=1, b="two")[/ASSISTANT][TOOL]{\n    "ok": true\n}[/TOOL][ASSISTANT]',
    );
    t.equal(
      datedTools.render(
        {
          bos_token: '<bos>',
          messages: [{ role: 'user', content: 'now' }],
          add_generation_prompt: false,
        },
        { strftime_now: ([fmt]: unknown[]) => `NOW(${String(fmt)})` },
      ),
      '<bos>[SYS]Date: NOW(%d %b %Y)[/SYS][USER]now[/USER]',
    );

    // Synthetic template exercising strict system-role refusal, alternation via
    // loop.index0 % 2, and multimodal content dispatch (is string vs is iterable).
    const multimodal = compileJinja(
      `{%- if messages[0]['role'] == 'system' -%}
  {{- raise_exception('System role not supported') -}}
{%- endif -%}
{{- bos_token -}}
{%- for message in messages -%}
  {%- if (message['role'] == 'user') != (loop.index0 % 2 == 0) -%}
    {{- raise_exception('Roles must alternate user/assistant') -}}
  {%- endif -%}
  <turn:{{ 'model' if message['role'] == 'assistant' else message['role'] }}>
  {%- if message['content'] is string -%}
    {{ message['content'] | trim }}
  {%- elif message['content'] is iterable -%}
    {%- for item in message['content'] -%}
      {%- if item['type'] == 'image' -%}<img/>
      {%- elif item['type'] == 'text' -%}{{ item['text'] | trim }}
      {%- endif -%}
    {%- endfor -%}
  {%- endif -%}
  </turn>
{%- endfor -%}
{%- if add_generation_prompt %}<turn:model>{% endif -%}`,
    );
    t.throws(
      () =>
        multimodal.render({
          bos_token: '<bos>',
          messages: [{ role: 'system', content: 'nope' }],
        }),
      (e: unknown) => e instanceof JinjaError && e.message === 'System role not supported',
    );
    t.throws(
      () =>
        multimodal.render({
          bos_token: '<bos>',
          messages: [{ role: 'assistant', content: 'wrong' }],
        }),
      (e: unknown) =>
        e instanceof JinjaError && e.message === 'Roles must alternate user/assistant',
    );
    t.equal(
      multimodal.render({
        bos_token: '<bos>',
        messages: [
          {
            role: 'user',
            content: [{ type: 'image' }, { type: 'text', text: '  Describe this.  ' }],
          },
          { role: 'assistant', content: '  A cat.  ' },
        ],
        add_generation_prompt: true,
      }),
      '<bos><turn:user><img/>Describe this.</turn><turn:model>A cat.</turn><turn:model>',
    );
  });
});
