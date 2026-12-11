/**
 * fino:template — small Mustache-style template rendering.
 *
 * Supports escaped variables, triple-mustache/unescaped variables, truthy and
 * inverted sections, list iteration, and dotted-name lookup. Full Mustache
 * lambdas are not implemented: function values are called as normal lookup
 * values, not with raw section text and a render callback. Partials, delimiter
 * changes, and standalone-line trimming are intentionally out of scope for this
 * release; unsupported syntax is rejected during compilation where possible.
 *
 * @example
 * ```ts no_run
 * import { compile, render } from 'fino:template';
 *
 * const renderUser = compile('{{#active}}{{name}}{{/active}}{{^active}}disabled{{/active}}');
 * const output = renderUser({ active: true, name: '<Ada>' });
 * const list = render('{{#items}}{{.}} {{/items}}', { items: ['a', 'b'] });
 * ```
 */
type Token =
  | {
      type: 'text';
      value: string;
    }
  | {
      type: 'variable';
      name: string;
      escaped: boolean;
    }
  | {
      type: 'section';
      name: string;
      inverted: boolean;
      children: Token[];
    };
/**
 * Options accepted by one-shot template rendering.
 *
 * The current renderer has no runtime flags, so this interface is intentionally
 * empty and exists to keep `render()` forward-compatible with future escaping
 * or partial-loading options.
 *
 * ```ts no_run
 * import { render, type RenderOptions } from 'fino:template';
 *
 * const options: RenderOptions = {};
 * render('Hello {{name}}', { name: 'Ada' }, options);
 * ```
 */
export interface RenderOptions {}
/**
 * Options accepted by template compilation.
 *
 * `CompileOptions` currently inherits the empty `RenderOptions` shape. Pass the
 * same options to `compile()` that you would pass to `render()`.
 *
 * ```ts no_run
 * import { compile, type CompileOptions } from 'fino:template';
 *
 * const options: CompileOptions = {};
 * const renderUser = compile('{{name}}', options);
 * renderUser({ name: 'Ada' });
 * ```
 */
export interface CompileOptions extends RenderOptions {}
interface ContextFrame {
  value: unknown;
  parent: ContextFrame | null;
}
/**
 * Escape a value for safe insertion into HTML text or attributes.
 *
 * `null` and `undefined` become the empty string. Other values are stringified
 * and the five HTML-sensitive characters (`&`, `<`, `>`, `"`, and `'`) are
 * replaced with entities. This is the same escaping used for normal
 * `{{name}}` template variables.
 *
 * ```ts no_run
 * import { escapeHtml } from 'fino:template';
 *
 * escapeHtml('<script>alert("x")<\/script>');
 * // '&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt;'
 * ```
 */
export function escapeHtml(value: unknown): string {
  if (value === null || value === undefined) return '';
  const s = typeof value === 'string' ? value : String(value);
  const len = s.length;
  let last = 0;
  let out = '';
  for (let i = 0; i < len; i++) {
    let rep: string;
    switch (s.charCodeAt(i)) {
      case 38: // &
        rep = '&amp;';
        break;
      case 60: // <
        rep = '&lt;';
        break;
      case 62: // >
        rep = '&gt;';
        break;
      case 34: // "
        rep = '&quot;';
        break;
      case 39: // '
        rep = '&#39;';
        break;
      default:
        continue;
    }
    if (last !== i) out += s.slice(last, i);
    out += rep;
    last = i + 1;
  }
  if (last === 0) return s;
  return last < len ? out + s.slice(last) : out;
}
/**
 * Compile a template string into a reusable render function.
 *
 * The returned function accepts any data value. Objects are searched by own
 * properties, maps by key, arrays and other iterables drive sections, and
 * dotted names traverse nested objects. Syntax errors such as unclosed
 * sections throw during compilation.
 *
 * ```ts no_run
 * import { compile } from 'fino:template';
 *
 * const renderUser = compile('Hello, {{name}}');
 * renderUser({ name: '<Ada>' }); // 'Hello, &lt;Ada&gt;'
 * ```
 */
export function compile(
  template: string,
  _options: CompileOptions = {},
): (data?: unknown) => string {
  const tokens = parseTemplate(template);
  return (data: unknown = {}) =>
    renderTokens(tokens, {
      value: data,
      parent: null,
    });
}
/**
 * Render a template once with the provided data.
 *
 * This is equivalent to `compile(template, options)(data)`. Use `compile()`
 * directly when the same template is rendered repeatedly.
 *
 * ```ts no_run
 * import { render } from 'fino:template';
 *
 * render('{{#items}}{{.}} {{/items}}', { items: ['a', 'b'] });
 * ```
 */
export function render(template: string, data: unknown = {}, options: RenderOptions = {}): string {
  return compile(template, options)(data);
}
function parseTemplate(template: string): Token[] {
  const root: Token[] = [];
  const stack: Array<{
    name: string;
    tokens: Token[];
    section: Token & {
      type: 'section';
    };
  }> = [];
  let tokens = root;
  const len = template.length;
  let pos = 0;
  while (pos < len) {
    const open = template.indexOf('{{', pos);
    if (open === -1) {
      if (pos < len) {
        tokens.push({
          type: 'text',
          value: pos === 0 ? template : template.slice(pos),
        });
      }
      break;
    }
    if (open > pos) {
      tokens.push({
        type: 'text',
        value: template.slice(pos, open),
      });
    }
    pos = open;
    if (pos + 2 < len && template.charCodeAt(pos + 2) === 123) {
      pos += 3;
      const close = template.indexOf('}}}', pos);
      if (close === -1) throw new Error('template: unclosed triple mustache');
      const name = validateTemplateName(template.slice(pos, close), 'variable');
      pos = close + 3;
      tokens.push({
        type: 'variable',
        name,
        escaped: false,
      });
      continue;
    }
    pos += 2;
    const close = template.indexOf('}}', pos);
    if (close === -1) throw new Error('template: unclosed tag');
    let tag = template.slice(pos, close).trim();
    pos = close + 2;
    if (tag.length === 0) continue;
    if (tag.startsWith('=') && tag.endsWith('=')) {
      throw new Error('template: delimiter changes are not supported');
    }
    const sigil = tag[0]!;
    if (
      sigil === '#' ||
      sigil === '^' ||
      sigil === '/' ||
      sigil === '!' ||
      sigil === '>' ||
      sigil === '&'
    ) {
      tag = tag.slice(1).trim();
    }
    if (sigil === '!') continue;
    if (sigil === '>') throw new Error('template: partials are not supported yet');
    if (sigil === '#') {
      const name = validateTemplateName(tag, 'section');
      const section: Token & {
        type: 'section';
      } = {
        type: 'section',
        name,
        inverted: false,
        children: [],
      };
      tokens.push(section);
      stack.push({
        name,
        tokens,
        section,
      });
      tokens = section.children;
      continue;
    }
    if (sigil === '^') {
      const name = validateTemplateName(tag, 'section');
      const section: Token & {
        type: 'section';
      } = {
        type: 'section',
        name,
        inverted: true,
        children: [],
      };
      tokens.push(section);
      stack.push({
        name,
        tokens,
        section,
      });
      tokens = section.children;
      continue;
    }
    if (sigil === '/') {
      const name = validateTemplateName(tag, 'section close');
      const frame = stack.pop();
      if (frame === undefined || frame.name !== name)
        throw new Error(`template: unmatched section close "${name}"`);
      tokens = frame.tokens;
      continue;
    }
    tokens.push({
      type: 'variable',
      name: validateTemplateName(tag, 'variable'),
      escaped: sigil !== '&',
    });
  }
  const unclosed = stack.pop();
  if (unclosed !== undefined) throw new Error(`template: unclosed section "${unclosed.name}"`);
  return root;
}
function validateTemplateName(raw: string, kind: string): string {
  const name = raw.trim();
  if (name === '') {
    if (kind.includes('section')) throw new Error('template: empty section name');
    throw new Error('template: empty variable name');
  }
  if (name === '.') return name;
  let off = 0;
  while (name.startsWith('../', off)) {
    off += 3;
    if (off >= name.length) throw new Error(`template: malformed name "${name}"`);
  }
  const rest = off === 0 ? name : name.slice(off);
  if (
    rest === '' ||
    rest.startsWith('.') ||
    rest.endsWith('.') ||
    rest.includes('..') ||
    rest.includes('/')
  ) {
    throw new Error(`template: malformed name "${name}"`);
  }
  return name;
}
function renderTokens(tokens: Token[], context: ContextFrame): string {
  let out = '';
  for (const token of tokens) {
    if (token.type === 'text') {
      out += token.value;
    } else if (token.type === 'variable') {
      const value = resolveName(context, token.name);
      out += token.escaped ? escapeHtml(value) : String(value ?? '');
    } else {
      out += renderSection(token, context);
    }
  }
  return out;
}
function renderSection(
  token: Token & {
    type: 'section';
  },
  context: ContextFrame,
): string {
  const value = resolveName(context, token.name);
  const list = iterableValues(value);
  const active = isTruthySectionValue(value, list);
  if (token.inverted) return active ? '' : renderTokens(token.children, context);
  if (!active) return '';
  if (list !== null) {
    let out = '';
    for (const item of list)
      out += renderTokens(token.children, {
        value: item,
        parent: context,
      });
    return out;
  }
  if (isObjectLike(value))
    return renderTokens(token.children, {
      value,
      parent: context,
    });
  return renderTokens(token.children, context);
}
function resolveName(context: ContextFrame, name: string): unknown {
  if (name === '.') return context.value;
  if (name.startsWith('../')) {
    let current: ContextFrame | null = context;
    let rest = name;
    while (rest.startsWith('../')) {
      current = current?.parent ?? null;
      rest = rest.slice(3);
    }
    return current === null ? undefined : lookupPath(current.value, rest);
  }
  let current: ContextFrame | null = context;
  while (current !== null) {
    const found = lookupPath(current.value, name);
    if (found !== undefined) return found;
    current = current.parent;
  }
  return undefined;
}
function lookupPath(value: unknown, path: string): unknown {
  if (path === '.') return value;
  let current = value;
  for (const part of path.split('.')) {
    if (part.length === 0) return undefined;
    current = lookupPart(current, part);
    if (current === undefined || current === null) return current;
  }
  return current;
}
function lookupPart(value: unknown, key: string): unknown {
  if (value === null || value === undefined) return undefined;
  if (typeof value === 'object' || typeof value === 'function') {
    if (value instanceof Map) return value.get(key);
    if (Object.prototype.hasOwnProperty.call(value, key)) {
      const out = (value as Record<string, unknown>)[key];
      return typeof out === 'function' ? out.call(value) : out;
    }
  }
  return undefined;
}
function iterableValues(value: unknown): unknown[] | null {
  if (typeof value === 'string') return null;
  if (Array.isArray(value)) return value;
  if (
    value !== null &&
    typeof value === 'object' &&
    Symbol.iterator in value &&
    typeof (value as Iterable<unknown>)[Symbol.iterator] === 'function'
  ) {
    return Array.from(value as Iterable<unknown>);
  }
  return null;
}
function isTruthySectionValue(value: unknown, list: unknown[] | null): boolean {
  if (list !== null) return list.length > 0;
  return value !== false && value !== null && value !== undefined && value !== '';
}
function isObjectLike(value: unknown): value is object {
  return (typeof value === 'object' || typeof value === 'function') && value !== null;
}
