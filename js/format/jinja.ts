/**
 * fino:format/jinja — render Jinja templates over plain data, for chat templates.
 *
 * Model files ship their prompt format as a Jinja template: GGUF's
 * `tokenizer.chat_template` and Hugging Face's `tokenizer_config.json` both
 * hold one, and the model only behaves as trained when its messages are
 * rendered through exactly that template. This module implements the part
 * of Jinja those templates use, and renders it the way Hugging Face's
 * `apply_chat_template` does, so a prompt rendered here matches the one the
 * model was trained on.
 *
 * Use it to render chat templates and similar small text templates over
 * JSON-like data. It is not a web templating engine: there is no HTML
 * autoescaping, no template loading (`include`, `import`, `extends`), and no
 * access to host objects.
 *
 * ## Supported language
 *
 * - Output `{{ … }}`, statements `{% … %}`, comments `{# … #}`, and the
 *   `-` whitespace-control markers on any of them.
 * - Statements: `if`/`elif`/`else`; `for … in …` with tuple unpacking, an
 *   `if` filter, `else`, `loop` (`index`, `index0`, `revindex`,
 *   `revindex0`, `first`, `last`, `length`, `previtem`, `nextitem`,
 *   `cycle`), and `break`/`continue`; `set` (including `namespace`
 *   attributes and block `set`); `macro` with default arguments; `filter`
 *   blocks; and `generation` blocks, which render their body.
 * - Expressions: literals (strings, numbers, `true`/`false`/`none` in either
 *   case, lists, dicts, tuples); arithmetic `+ - * / // % **`; string
 *   concatenation `~`; comparisons; `and`/`or`/`not`; `in`/`not in`;
 *   conditional expressions `a if c else b`; attribute and subscript access;
 *   slices `[a:b:c]`; calls with positional and keyword arguments; filters
 *   `|`; and tests `is`/`is not`.
 * - Filters: `abs`, `attr`, `batch`, `capitalize`, `center`, `count`,
 *   `default`/`d`, `dictsort`, `escape`/`e`, `first`, `float`, `indent`,
 *   `int`, `items`, `join`, `last`, `length`, `list`, `lower`, `map`, `max`,
 *   `min`, `reject`, `rejectattr`, `replace`, `reverse`, `round`, `safe`,
 *   `select`, `selectattr`, `sort`, `string`, `sum`, `title`, `tojson`,
 *   `trim`, `unique`, `upper`, `wordcount`. As in Jinja, `sort`,
 *   `dictsort`, `unique`, `max`, and `min` compare strings
 *   case-insensitively unless given `case_sensitive=true`.
 * - Tests: `boolean`, `callable`, `defined`, `divisibleby`, `even`,
 *   `false`, `float`, `in`, `integer`, `iterable`, `lower`, `mapping`,
 *   `none`, `number`, `odd`, `sameas`, `sequence`, `string`, `true`,
 *   `undefined`, `upper`, and the comparison tests (`eq`, `==`, `ne`, `lt`,
 *   `gt`, `le`, `ge`, …).
 * - Globals: `range`, `namespace`, `dict`, and `raise_exception` (which
 *   throws a {@link JinjaError} with the template's message, as Hugging Face
 *   defines it). Callers add their own, such as `strftime_now`.
 * - Python string, list, and dict methods that templates call: `strip`,
 *   `lstrip`, `rstrip`, `split`, `startswith`, `endswith`, `upper`,
 *   `lower`, `title`, `capitalize`, `replace`, `find`, `count`, `join`,
 *   `format` (positional `{}` only), `items`, `keys`, `values`, `get`, and
 *   `append` on lists.
 *
 * Values print as Python prints them (`True`, `None`, `['a', 1]`), because
 * templates are written against Python's Jinja, and `tojson` matches the
 * filter Hugging Face installs (`json.dumps` with `ensure_ascii=False`, so
 * `", "` and `": "` separators). An undefined name or missing key is
 * *undefined*: it prints as nothing, is false, iterates as empty, and
 * undefined attributes of it are undefined too.
 *
 * ## Design and limits
 *
 * Templates compile to an AST once and render many times. Rendering is pure:
 * the template sees only the context and globals it is given, values are
 * plain data, and calls reach only the functions listed above or passed in.
 * The context and global values are copied before rendering, so a template
 * never mutates caller data (`list.append` changes only the copy), and dict
 * keys such as `__proto__` or `constructor` are ordinary keys.
 *
 * Templates are treated as untrusted input. A render is bounded by
 * `maxOutput` characters of output (1 MiB by default), `maxSteps`
 * evaluation steps (1,000,000), `maxAllocation` characters and list items
 * built in intermediate values (16 Mi), a call depth of 64, and a nesting
 * depth of 256 for statements and expressions. Every operation spends from
 * the allocation budget before it builds a string or list, so a request
 * such as `'a' * n` or `center(n)` fails without allocating, and printing,
 * joining, or serializing a nested value is spent piece by piece, stopping
 * at the budget. Steps are charged in proportion to work: per element
 * compared, hashed, or passed to a filter or test, and a fraction of a step
 * per item copied or character scanned. Filters applied through `map`,
 * `select`, and the like are charged exactly as if the template applied
 * them. So a template cannot hang, exhaust memory, or overflow the stack.
 * Every failure, in
 * syntax, evaluation, or a limit, throws {@link JinjaError}, with a line and
 * column when one is known.
 *
 * `trimBlocks` (drop the first newline after a block tag) and
 * `lstripBlocks` (strip whitespace before a block tag on its line) default
 * to `true`, as in Hugging Face's environment. `keepTrailingNewline`
 * defaults to `false`, as in Jinja.
 *
 * Useful references:
 *
 * - [Jinja template designer documentation](https://jinja.palletsprojects.com/en/stable/templates/)
 * - [Hugging Face chat templating](https://huggingface.co/docs/transformers/main/en/chat_templating)
 *
 * ## Example
 *
 * ```ts no_run
 * import { compileJinja } from 'fino:format/jinja';
 *
 * const template = compileJinja(
 *   "{% for m in messages %}<|{{ m.role }}|>\n{{ m.content | trim }}\n{% endfor %}" +
 *     "{% if add_generation_prompt %}<|assistant|>\n{% endif %}",
 * );
 * const prompt = template.render({
 *   messages: [{ role: 'user', content: ' Hello! ' }],
 *   add_generation_prompt: true,
 * });
 * ```
 */
import { evaluateTemplate, type RenderLimits } from 'internal:format/jinja/evaluate';
import { parseTemplate, type TemplateNode } from 'internal:format/jinja/parse';
import { JinjaError } from 'internal:format/jinja/lex';

export { JinjaError };

/**
 * Options for {@link compileJinja}.
 *
 * ```ts no_run
 * import { compileJinja } from 'fino:format/jinja';
 *
 * const template = compileJinja('{{ x }}\n', { keepTrailingNewline: true, maxOutput: 4096 });
 * ```
 */
export interface JinjaOptions {
  /** Remove the first newline after a block tag. Defaults to `true`. */
  trimBlocks?: boolean;
  /** Strip spaces and tabs before a block tag at the start of a line. Defaults to `true`. */
  lstripBlocks?: boolean;
  /** Keep a single trailing newline at the end of the template. Defaults to `false`. */
  keepTrailingNewline?: boolean;
  /** The most characters a render may produce. Defaults to 1 MiB. */
  maxOutput?: number;
  /** The most evaluation steps a render may take. Defaults to 1,000,000. */
  maxSteps?: number;
  /**
   * The most characters and list items a render may build in intermediate
   * strings and lists, summed over the render. Defaults to 16 Mi
   * (16,777,216).
   */
  maxAllocation?: number;
}

/** A function a template may call: positional arguments, then keyword arguments. */
export type JinjaFunction = (args: unknown[], kwargs: Record<string, unknown>) => unknown;

/**
 * A compiled template. Render it as often as needed; it holds no state
 * between renders.
 *
 * ```ts no_run
 * import { compileJinja } from 'fino:format/jinja';
 *
 * const t = compileJinja('{{ greet(name) }}');
 * t.render({ name: 'Ada' }, { greet: ([name]) => `Hello, ${name}` });
 * ```
 */
export class JinjaTemplate {
  readonly #nodes: readonly TemplateNode[];
  readonly #limits: RenderLimits;

  /** @internal Use {@link compileJinja}. */
  constructor(nodes: readonly TemplateNode[], limits: RenderLimits) {
    this.#nodes = nodes;
    this.#limits = limits;
  }

  /**
   * Render with the variables in `context`. `globals` adds functions (or
   * values) the template can call by name. Context values shadow globals,
   * and both shadow the built-in globals. Both are copied first, so the
   * render never mutates them. Throws a {@link JinjaError} for an
   * evaluation error, a `raise_exception` call, or an exceeded limit.
   */
  render(
    context: Record<string, unknown> = {},
    globals: Record<string, JinjaFunction | unknown> = {},
  ): string {
    return evaluateTemplate(this.#nodes, context, globals, this.#limits);
  }
}

function limit(value: number | undefined, fallback: number, name: string): number {
  if (value === undefined) return fallback;
  if (!Number.isSafeInteger(value) || value <= 0)
    throw new RangeError(`${name} must be a positive integer; got ${value}`);
  return value;
}

/**
 * Compile `source` into a {@link JinjaTemplate}. Throws a {@link JinjaError}
 * with the line and column of the first syntax error, including any
 * unsupported statement such as `include` or `extends`.
 */
export function compileJinja(source: string, options: JinjaOptions = {}): JinjaTemplate {
  const nodes = parseTemplate(source, {
    trimBlocks: options.trimBlocks ?? true,
    lstripBlocks: options.lstripBlocks ?? true,
    keepTrailingNewline: options.keepTrailingNewline ?? false,
  });
  return new JinjaTemplate(nodes, {
    maxOutput: limit(options.maxOutput, 1024 * 1024, 'maxOutput'),
    maxSteps: limit(options.maxSteps, 1_000_000, 'maxSteps'),
    maxAllocation: limit(options.maxAllocation, 16 * 1024 * 1024, 'maxAllocation'),
  });
}

/** Compile and render `source` once; see {@link compileJinja} and {@link JinjaTemplate.render}. */
export function renderJinja(
  source: string,
  context: Record<string, unknown> = {},
  options: JinjaOptions & { globals?: Record<string, JinjaFunction | unknown> } = {},
): string {
  return compileJinja(source, options).render(context, options.globals ?? {});
}
