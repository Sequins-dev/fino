/**
 * internal:format/jinja/parse — Jinja statements and expressions to an AST.
 *
 * Expression precedence follows Jinja's own parser, lowest first:
 * conditional `a if c else b`; `or`; `and`; `not`; comparisons and `in`;
 * `+ -`; `~`; `* / // %`; `**`; unary `- +`; then primaries with their
 * postfix attribute, subscript, and call operators, followed by filters `|`
 * and tests `is`, which bind tighter than any binary operator.
 *
 * @internal
 */
import {
  asJinjaError,
  JinjaError,
  segment,
  type LexOptions,
  type Position,
  type Segment,
  type Token,
} from 'internal:format/jinja/lex';

export type Expr =
  | { readonly k: 'literal'; readonly value: unknown }
  | { readonly k: 'name'; readonly name: string; readonly at: Position }
  | { readonly k: 'list'; readonly items: readonly Expr[] }
  | { readonly k: 'tuple'; readonly items: readonly Expr[] }
  | { readonly k: 'dict'; readonly pairs: readonly (readonly [Expr, Expr])[] }
  | { readonly k: 'attr'; readonly object: Expr; readonly name: string; readonly at: Position }
  | { readonly k: 'index'; readonly object: Expr; readonly index: Expr; readonly at: Position }
  | {
      readonly k: 'slice';
      readonly object: Expr;
      readonly start: Expr | null;
      readonly stop: Expr | null;
      readonly step: Expr | null;
    }
  | {
      readonly k: 'call';
      readonly callee: Expr;
      readonly args: readonly Expr[];
      readonly kwargs: readonly (readonly [string, Expr])[];
      readonly at: Position;
    }
  | {
      readonly k: 'filter';
      readonly value: Expr;
      readonly name: string;
      readonly args: readonly Expr[];
      readonly kwargs: readonly (readonly [string, Expr])[];
      readonly at: Position;
    }
  | {
      readonly k: 'test';
      readonly value: Expr;
      readonly name: string;
      readonly args: readonly Expr[];
      readonly negate: boolean;
      readonly at: Position;
    }
  | { readonly k: 'unary'; readonly op: string; readonly value: Expr }
  | {
      readonly k: 'binary';
      readonly op: string;
      readonly left: Expr;
      readonly right: Expr;
      readonly at: Position;
    }
  | {
      readonly k: 'cond';
      readonly test: Expr;
      readonly then: Expr;
      readonly otherwise: Expr | null;
    };

export type SetTarget =
  | { readonly k: 'names'; readonly names: readonly string[] }
  | { readonly k: 'attr'; readonly object: string; readonly name: string };

export type TemplateNode =
  | { readonly k: 'text'; readonly value: string }
  | { readonly k: 'output'; readonly value: Expr; readonly at: Position }
  | {
      readonly k: 'if';
      readonly branches: readonly { readonly test: Expr; readonly body: readonly TemplateNode[] }[];
      readonly otherwise: readonly TemplateNode[];
    }
  | {
      readonly k: 'for';
      readonly targets: readonly string[];
      readonly iterable: Expr;
      readonly filter: Expr | null;
      readonly body: readonly TemplateNode[];
      readonly otherwise: readonly TemplateNode[];
      readonly at: Position;
    }
  | { readonly k: 'set'; readonly target: SetTarget; readonly value: Expr; readonly at: Position }
  | {
      readonly k: 'setBlock';
      readonly target: SetTarget;
      readonly body: readonly TemplateNode[];
      readonly filters: readonly Expr[];
      readonly at: Position;
    }
  | {
      readonly k: 'macro';
      readonly name: string;
      readonly params: readonly { readonly name: string; readonly fallback: Expr | null }[];
      readonly body: readonly TemplateNode[];
    }
  | {
      readonly k: 'filterBlock';
      readonly filters: readonly Expr[];
      readonly body: readonly TemplateNode[];
    }
  | { readonly k: 'break'; readonly at: Position }
  | { readonly k: 'continue'; readonly at: Position };

const CONSTANTS: Readonly<Record<string, unknown>> = {
  true: true,
  True: true,
  false: false,
  False: false,
  none: null,
  None: null,
};

/**
 * The deepest a template may nest statements, expressions, and (while
 * rendering) blocks and expressions together, so neither parsing nor
 * rendering can overflow the stack.
 */
export const MAX_NESTING = 256;

const COMPARE = new Set(['==', '!=', '<', '>', '<=', '>=']);
const UNSUPPORTED = new Set([
  'include',
  'import',
  'from',
  'extends',
  'block',
  'call',
  'with',
  'autoescape',
]);

/** Parses one tag's tokens. */
class Expressions {
  #tokens: readonly Token[];
  #i = 0;
  #depth = 0;
  readonly #at: Position;

  constructor(tokens: readonly Token[], at: Position) {
    this.#tokens = tokens;
    this.#at = at;
  }

  get done(): boolean {
    return this.#i >= this.#tokens.length;
  }

  peek(offset = 0): Token | undefined {
    return this.#tokens[this.#i + offset];
  }

  fail(message: string, token: Token | undefined = this.peek()): never {
    const at = token?.at ?? this.#at;
    throw new JinjaError(message, at.line, at.column);
  }

  next(): Token {
    const token = this.#tokens[this.#i++];
    if (!token) this.fail('unexpected end of tag');
    return token;
  }

  isOp(value: string, offset = 0): boolean {
    const token = this.peek(offset);
    return token?.kind === 'op' && token.value === value;
  }

  isName(value: string, offset = 0): boolean {
    const token = this.peek(offset);
    return token?.kind === 'name' && token.value === value;
  }

  op(value: string): Token {
    if (!this.isOp(value)) this.fail(`expected '${value}'`);
    return this.next();
  }

  keyword(value: string): void {
    if (!this.isName(value)) this.fail(`expected '${value}'`);
    this.next();
  }

  name(): string {
    const token = this.next();
    if (token.kind !== 'name') this.fail('expected a name', token);
    return token.value;
  }

  end(): void {
    if (!this.done) this.fail(`unexpected ${JSON.stringify(String(this.peek()!.value))}`);
  }

  /** A full expression, including an unparenthesized tuple when `tuples` is set. */
  expression(tuples = false): Expr {
    const first = this.conditional();
    if (!tuples || !this.isOp(',')) return first;
    const items = [first];
    while (this.isOp(',')) {
      this.next();
      if (this.done || this.isOp(')')) break;
      items.push(this.conditional());
    }
    return { k: 'tuple', items };
  }

  // Runs one level of recursive descent, failing past MAX_NESTING.
  #nested<T>(parse: () => T): T {
    if (++this.#depth > MAX_NESTING)
      this.fail(`expression nested deeper than ${MAX_NESTING} levels`);
    try {
      return parse();
    } finally {
      this.#depth--;
    }
  }

  conditional(): Expr {
    return this.#nested(() => this.#conditional());
  }

  #conditional(): Expr {
    const then = this.or();
    if (!this.isName('if')) return then;
    this.next();
    const test = this.or();
    let otherwise: Expr | null = null;
    if (this.isName('else')) {
      this.next();
      otherwise = this.conditional();
    }
    return { k: 'cond', test, then, otherwise };
  }

  or(): Expr {
    let left = this.and();
    while (this.isName('or')) {
      const at = this.next().at;
      left = { k: 'binary', op: 'or', left, right: this.and(), at };
    }
    return left;
  }

  and(): Expr {
    let left = this.not();
    while (this.isName('and')) {
      const at = this.next().at;
      left = { k: 'binary', op: 'and', left, right: this.not(), at };
    }
    return left;
  }

  not(): Expr {
    if (this.isName('not')) {
      this.next();
      return { k: 'unary', op: 'not', value: this.#nested(() => this.not()) };
    }
    return this.compare();
  }

  compare(): Expr {
    let left = this.additive();
    for (;;) {
      const token = this.peek();
      if (token?.kind === 'op' && COMPARE.has(token.value)) {
        this.next();
        left = { k: 'binary', op: token.value, left, right: this.additive(), at: token.at };
      } else if (this.isName('in')) {
        const at = this.next().at;
        left = { k: 'binary', op: 'in', left, right: this.additive(), at };
      } else if (this.isName('not') && this.isName('in', 1)) {
        const at = this.next().at;
        this.next();
        left = { k: 'binary', op: 'not in', left, right: this.additive(), at };
      } else {
        return left;
      }
    }
  }

  additive(): Expr {
    let left = this.concat();
    while (this.isOp('+') || this.isOp('-')) {
      const token = this.next();
      left = { k: 'binary', op: token.value as string, left, right: this.concat(), at: token.at };
    }
    return left;
  }

  concat(): Expr {
    let left = this.multiplicative();
    while (this.isOp('~')) {
      const at = this.next().at;
      left = { k: 'binary', op: '~', left, right: this.multiplicative(), at };
    }
    return left;
  }

  multiplicative(): Expr {
    let left = this.power();
    while (this.isOp('*') || this.isOp('/') || this.isOp('//') || this.isOp('%')) {
      const token = this.next();
      left = { k: 'binary', op: token.value as string, left, right: this.power(), at: token.at };
    }
    return left;
  }

  power(): Expr {
    let left = this.unary();
    while (this.isOp('**')) {
      const at = this.next().at;
      left = { k: 'binary', op: '**', left, right: this.unary(), at };
    }
    return left;
  }

  // As in Jinja, a filter after a unary operator applies to the negated
  // value: `-2 | abs` is 2.
  unary(withFilters = true): Expr {
    let value: Expr;
    if (this.isOp('-') || this.isOp('+')) {
      const op = this.next().value as string;
      value = { k: 'unary', op, value: this.#nested(() => this.unary(false)) };
    } else {
      value = this.postfix(this.primary());
    }
    return withFilters ? this.filtered(value) : value;
  }

  primary(): Expr {
    const token = this.next();
    switch (token.kind) {
      case 'string': {
        // Adjacent string literals concatenate, as in Python.
        let value = token.value;
        while (this.peek()?.kind === 'string') value += (this.next() as { value: string }).value;
        return { k: 'literal', value };
      }
      case 'number':
        return { k: 'literal', value: token.value };
      case 'name':
        if (Object.hasOwn(CONSTANTS, token.value))
          return { k: 'literal', value: CONSTANTS[token.value] };
        return { k: 'name', name: token.value, at: token.at };
      case 'op':
        if (token.value === '(') {
          if (this.isOp(')')) {
            this.next();
            return { k: 'tuple', items: [] };
          }
          const inner = this.expression(true);
          this.op(')');
          return inner;
        }
        if (token.value === '[') {
          const items: Expr[] = [];
          while (!this.isOp(']')) {
            items.push(this.conditional());
            if (!this.isOp(',')) break;
            this.next();
          }
          this.op(']');
          return { k: 'list', items };
        }
        if (token.value === '{') {
          const pairs: [Expr, Expr][] = [];
          while (!this.isOp('}')) {
            const key = this.conditional();
            this.op(':');
            pairs.push([key, this.conditional()]);
            if (!this.isOp(',')) break;
            this.next();
          }
          this.op('}');
          return { k: 'dict', pairs };
        }
    }
    return this.fail(`unexpected ${JSON.stringify(String(token.value))}`, token);
  }

  postfix(value: Expr): Expr {
    for (;;) {
      if (this.isOp('.')) {
        this.next();
        const token = this.next();
        if (token.kind === 'name')
          value = { k: 'attr', object: value, name: token.value, at: token.at };
        else if (token.kind === 'number' && !token.float)
          value = {
            k: 'index',
            object: value,
            index: { k: 'literal', value: token.value },
            at: token.at,
          };
        else this.fail('expected an attribute name', token);
      } else if (this.isOp('[')) {
        const at = this.next().at;
        value = this.subscript(value, at);
      } else if (this.isOp('(')) {
        const at = this.next().at;
        const { args, kwargs } = this.arguments();
        value = { k: 'call', callee: value, args, kwargs, at };
      } else {
        return value;
      }
    }
  }

  subscript(object: Expr, at: Position): Expr {
    const part = (): Expr | null => (this.isOp(':') || this.isOp(']') ? null : this.conditional());
    const start = part();
    if (!this.isOp(':')) {
      this.op(']');
      if (!start) this.fail('empty subscript');
      return { k: 'index', object, index: start, at };
    }
    this.next();
    const stop = part();
    let step: Expr | null = null;
    if (this.isOp(':')) {
      this.next();
      step = part();
    }
    this.op(']');
    return { k: 'slice', object, start, stop, step };
  }

  /** Arguments after an opening `(`, through the closing `)`. */
  arguments(): { args: Expr[]; kwargs: [string, Expr][] } {
    const args: Expr[] = [];
    const kwargs: [string, Expr][] = [];
    while (!this.isOp(')')) {
      if (this.peek()?.kind === 'name' && this.isOp('=', 1)) {
        const name = this.name();
        this.next();
        kwargs.push([name, this.conditional()]);
      } else {
        if (kwargs.length > 0) this.fail('positional argument after keyword argument');
        args.push(this.conditional());
      }
      if (!this.isOp(',')) break;
      this.next();
    }
    this.op(')');
    return { args, kwargs };
  }

  filtered(value: Expr): Expr {
    for (;;) {
      if (this.isOp('|')) {
        this.next();
        value = this.filterCall(value);
      } else if (this.isName('is')) {
        const at = this.next().at;
        let negate = false;
        if (this.isName('not')) {
          this.next();
          negate = true;
        }
        const token = this.next();
        let name: string;
        if (token.kind === 'name') name = token.value;
        else if (token.kind === 'op' && COMPARE.has(token.value)) name = token.value;
        else this.fail('expected a test name', token);
        const args: Expr[] = [];
        if (this.isOp('(')) {
          this.next();
          args.push(...this.arguments().args);
        } else if (!this.done && this.startsOperand()) {
          // `x is divisibleby 3`: a single argument without parentheses.
          args.push(this.additive());
        }
        value = { k: 'test', value, name: name!, args, negate, at };
      } else {
        return value;
      }
    }
  }

  // Whether the next token can begin a test's bare argument.
  startsOperand(): boolean {
    const token = this.peek()!;
    if (token.kind === 'string' || token.kind === 'number') return true;
    if (token.kind === 'name')
      return !['and', 'or', 'else', 'if', 'is', 'in', 'not'].includes(token.value);
    return token.kind === 'op' && (token.value === '[' || token.value === '{');
  }

  /** A filter name and its arguments, applied to `value`. */
  filterCall(value: Expr): Expr {
    const token = this.next();
    if (token.kind !== 'name') this.fail('expected a filter name', token);
    let name = (token as { value: string }).value;
    while (this.isOp('.')) {
      this.next();
      name += `.${this.name()}`;
    }
    let args: Expr[] = [];
    let kwargs: [string, Expr][] = [];
    if (this.isOp('(')) {
      this.next();
      ({ args, kwargs } = this.arguments());
    }
    return { k: 'filter', value, name, args, kwargs, at: token.at };
  }

  /** `name`, `a, b`, or `ns.attr` as an assignment target. */
  setTarget(): SetTarget {
    const first = this.name();
    if (this.isOp('.')) {
      this.next();
      return { k: 'attr', object: first, name: this.name() };
    }
    const names = [first];
    while (this.isOp(',')) {
      this.next();
      names.push(this.name());
    }
    return { k: 'names', names };
  }
}

interface Frame {
  readonly tag: string;
  readonly at: Position;
}

/** Parse a template into nodes. Throws {@link JinjaError}. */
export function parseTemplate(source: string, options: LexOptions): TemplateNode[] {
  try {
    return parseSegments(segment(source, options));
  } catch (error) {
    throw asJinjaError(error);
  }
}

function parseSegments(segments: readonly Segment[]): TemplateNode[] {
  let i = 0;
  let depth = 0;

  // Parse nodes until a statement named in `stops`; returns the stop's parser.
  const parseBody = (
    frame: Frame | null,
    stops: readonly string[],
  ): { nodes: TemplateNode[]; stop: string; tag: Expressions | null } => {
    const nodes: TemplateNode[] = [];
    while (i < segments.length) {
      const piece = segments[i++]!;
      if (piece.kind === 'text') {
        nodes.push({ k: 'text', value: piece.value });
        continue;
      }
      const tag = new Expressions(piece.tokens, piece.at);
      if (piece.kind === 'output') {
        const value = tag.expression(true);
        tag.end();
        nodes.push({ k: 'output', value, at: piece.at });
        continue;
      }
      const keyword = tag.name();
      if (stops.includes(keyword)) return { nodes, stop: keyword, tag };
      nodes.push(parseStatement(keyword, tag, piece.at));
    }
    if (frame)
      throw new JinjaError(`unclosed '${frame.tag}' block`, frame.at.line, frame.at.column);
    return { nodes, stop: '', tag: null };
  };

  const parseIf = (frame: { tag: string; at: Position }, tag: Expressions): TemplateNode => {
    const branches: { test: Expr; body: TemplateNode[] }[] = [];
    let test = tag.expression();
    tag.end();
    let stop = 'elif';
    let next: Expressions | null = null;
    while (stop === 'elif') {
      const body = parseBody(frame, ['elif', 'else', 'endif']);
      branches.push({ test, body: body.nodes });
      stop = body.stop;
      next = body.tag;
      if (stop === 'elif') test = next!.expression();
      next!.end();
    }
    if (stop === 'endif') return { k: 'if', branches, otherwise: [] };
    const { nodes: otherwise, tag: last } = parseBody(frame, ['endif']);
    last!.end();
    return { k: 'if', branches, otherwise };
  };

  const parseStatement = (keyword: string, tag: Expressions, at: Position): TemplateNode => {
    if (++depth > MAX_NESTING)
      throw new JinjaError(`blocks nested deeper than ${MAX_NESTING} levels`, at.line, at.column);
    try {
      return parseKeyword(keyword, tag, at);
    } finally {
      depth--;
    }
  };

  const parseKeyword = (keyword: string, tag: Expressions, at: Position): TemplateNode => {
    const frame = { tag: keyword, at };
    switch (keyword) {
      case 'if':
        return parseIf(frame, tag);
      case 'for': {
        const targets = [tag.name()];
        while (tag.isOp(',')) {
          tag.next();
          targets.push(tag.name());
        }
        tag.keyword('in');
        // The iterable stops before a trailing `if` filter, so parse below conditional.
        const iterable = tag.or();
        let filter: Expr | null = null;
        if (tag.isName('if')) {
          tag.next();
          filter = tag.expression();
        }
        if (tag.isName('recursive')) tag.fail('recursive loops are not supported');
        tag.end();
        const { nodes: body, stop, tag: next } = parseBody(frame, ['else', 'endfor']);
        next!.end();
        let otherwise: TemplateNode[] = [];
        if (stop === 'else') {
          const rest = parseBody(frame, ['endfor']);
          rest.tag!.end();
          otherwise = rest.nodes;
        }
        return { k: 'for', targets, iterable, filter, body, otherwise, at };
      }
      case 'set': {
        const target = tag.setTarget();
        if (tag.isOp('=')) {
          tag.next();
          const value = tag.expression(true);
          tag.end();
          return { k: 'set', target, value, at };
        }
        const filters: Expr[] = [];
        while (tag.isOp('|')) {
          tag.next();
          filters.push(tag.filterCall({ k: 'literal', value: null }));
        }
        tag.end();
        const { nodes: body, tag: next } = parseBody(frame, ['endset']);
        next!.end();
        return { k: 'setBlock', target, body, filters, at };
      }
      case 'macro': {
        const name = tag.name();
        tag.op('(');
        const params: { name: string; fallback: Expr | null }[] = [];
        while (!tag.isOp(')')) {
          const param = tag.name();
          let fallback: Expr | null = null;
          if (tag.isOp('=')) {
            tag.next();
            fallback = tag.conditional();
          }
          params.push({ name: param, fallback });
          if (!tag.isOp(',')) break;
          tag.next();
        }
        tag.op(')');
        tag.end();
        const { nodes: body, tag: next } = parseBody(frame, ['endmacro']);
        next!.end();
        return { k: 'macro', name, params, body };
      }
      case 'filter': {
        const filters = [tag.filterCall({ k: 'literal', value: null })];
        while (tag.isOp('|')) {
          tag.next();
          filters.push(tag.filterCall({ k: 'literal', value: null }));
        }
        tag.end();
        const { nodes: body, tag: next } = parseBody(frame, ['endfilter']);
        next!.end();
        return { k: 'filterBlock', filters, body };
      }
      case 'generation': {
        tag.end();
        const { nodes: body, tag: next } = parseBody(frame, ['endgeneration']);
        next!.end();
        return {
          k: 'if',
          branches: [{ test: { k: 'literal', value: true }, body }],
          otherwise: [],
        };
      }
      case 'break':
      case 'continue':
        tag.end();
        return { k: keyword, at };
      default:
        if (UNSUPPORTED.has(keyword)) tag.fail(`'${keyword}' is not supported`);
        return tag.fail(`unknown statement '${keyword}'`);
    }
  };

  const { nodes, stop, tag } = parseBody(null, [
    'endif',
    'endfor',
    'endset',
    'endmacro',
    'endfilter',
    'endgeneration',
    'elif',
    'else',
  ]);
  if (stop) tag!.fail(`unexpected '${stop}'`);
  return nodes;
}
