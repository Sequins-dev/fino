/**
 * internal:format/jinja/evaluate — rendering a parsed Jinja template over plain data.
 *
 * Composes Python value semantics and metering (`./values.ts`) with built-in
 * filters, tests, and globals (`./builtins.ts`) inside the AST {@link Renderer}.
 *
 * @internal
 */
import { asJinjaError, JinjaError, type Position } from 'internal:format/jinja/lex';
import {
  MAX_NESTING,
  type Expr,
  type SetTarget,
  type TemplateNode,
} from 'internal:format/jinja/parse';
import { FILTERS, TESTS, builtinGlobals, type FilterEnv } from './builtins.ts';
import {
  BREAK,
  CONTINUE,
  Callable,
  LoopContext,
  Meter,
  Namespace,
  UNDEFINED,
  Writer,
  attribute,
  contains,
  dictOf,
  fail,
  importValue,
  isDict,
  iterate,
  meter,
  newDict,
  pyCompare,
  pyEqual,
  pyIndex,
  pySlice,
  pyStr,
  repeat,
  setMeter,
  settle,
  strInto,
  truthy,
  typeName,
  type RenderLimits,
  type Scope,
} from './values.ts';

export { UNDEFINED, pyStr, truthy, type RenderLimits };

const MAX_DEPTH = 64;

/** One render. */
class Renderer {
  readonly #limits: RenderLimits;
  #depth = 0;
  #nesting = 0;
  #output = 0;
  readonly #root: Scope;
  readonly #globals: Map<string, unknown>;
  readonly #env: FilterEnv = {
    filter: (name, value, args, kwargs, at) => this.#invokeFilter(name, value, args, kwargs, at),
    test: (name, value, args, at) => this.#invokeTest(name, value, args, at),
  };

  constructor(
    context: Record<string, unknown>,
    globals: Record<string, unknown>,
    limits: RenderLimits,
  ) {
    this.#limits = limits;
    this.#globals = new Map(Object.entries(builtinGlobals()));
    const seen = new Map<object, unknown>();
    for (const [name, value] of Object.entries(globals))
      this.#globals.set(name, importValue(value, name, seen));
    this.#root = new Map(
      Object.entries(context).map(([name, value]) => [name, importValue(value, name, seen)]),
    );
  }

  render(nodes: readonly TemplateNode[]): string {
    const out: string[] = [];
    try {
      this.#block(nodes, [this.#root], out);
    } catch (error) {
      if (error === BREAK || error === CONTINUE) fail("'break' or 'continue' outside a loop");
      throw asJinjaError(error);
    }
    return out.join('');
  }

  // Counts one level of block or expression nesting. The caller decrements
  // on return; a throw ends the render, except break and continue, after
  // which #for restores the count, so no try/finally is needed on this path.
  #enter(at?: Position): void {
    if (++this.#nesting > MAX_NESTING)
      fail(`template nested deeper than ${MAX_NESTING} levels`, at);
  }

  #emit(out: string[], text: string, at?: Position): void {
    this.#output += text.length;
    if (this.#output > this.#limits.maxOutput)
      fail(`template output exceeded ${this.#limits.maxOutput} characters`, at);
    out.push(text);
  }

  #lookup(scopes: Scope[], name: string): unknown {
    for (let i = scopes.length - 1; i >= 0; i--) {
      if (scopes[i]!.has(name)) return scopes[i]!.get(name);
    }
    return this.#globals.has(name) ? this.#globals.get(name) : UNDEFINED;
  }

  #assign(scopes: Scope[], target: SetTarget, value: unknown, at: Position): void {
    const scope = scopes[scopes.length - 1]!;
    if (target.k === 'attr') {
      const object = this.#lookup(scopes, target.object);
      if (!(object instanceof Namespace))
        fail(`cannot assign attribute on non-namespace object '${target.object}'`, at);
      object.values.set(target.name, value);
      return;
    }
    if (target.names.length === 1) {
      scope.set(target.names[0]!, value);
      return;
    }
    const items = iterate(value, at);
    if (items.length !== target.names.length)
      fail(`cannot unpack ${items.length} values into ${target.names.length}`, at);
    target.names.forEach((name, i) => scope.set(name, items[i]));
  }

  #block(nodes: readonly TemplateNode[], scopes: Scope[], out: string[]): void {
    this.#enter();
    this.#blockNodes(nodes, scopes, out);
    this.#nesting--;
  }

  #blockNodes(nodes: readonly TemplateNode[], scopes: Scope[], out: string[]): void {
    for (const node of nodes) {
      meter.step();
      switch (node.k) {
        case 'text':
          this.#emit(out, node.value);
          break;
        case 'output':
          this.#emit(out, pyStr(this.#eval(node.value, scopes)), node.at);
          break;
        case 'if': {
          const branch = node.branches.find((b) => truthy(this.#eval(b.test, scopes)));
          this.#block(branch ? branch.body : node.otherwise, scopes, out);
          break;
        }
        case 'for':
          this.#for(node, scopes, out);
          break;
        case 'set':
          this.#assign(scopes, node.target, this.#eval(node.value, scopes), node.at);
          break;
        case 'setBlock': {
          const captured: string[] = [];
          this.#block(node.body, scopes, captured);
          let value: unknown = captured.join('');
          for (const filter of node.filters) value = this.#applyFilter(filter, value, scopes);
          this.#assign(scopes, node.target, value, node.at);
          break;
        }
        case 'macro':
          scopes[scopes.length - 1]!.set(node.name, this.#macro(node));
          break;
        case 'filterBlock': {
          const captured: string[] = [];
          this.#block(node.body, scopes, captured);
          let value: unknown = captured.join('');
          for (const filter of node.filters) value = this.#applyFilter(filter, value, scopes);
          this.#emit(out, pyStr(value));
          break;
        }
        case 'break':
          throw BREAK;
        case 'continue':
          throw CONTINUE;
      }
    }
  }

  #for(node: Extract<TemplateNode, { k: 'for' }>, scopes: Scope[], out: string[]): void {
    const source = this.#eval(node.iterable, scopes);
    let items = isDict(source) ? iterate(source) : iterate(source, node.at);
    if (node.filter) {
      meter.allocItems(items.length, node.at);
      items = items.filter((item) => {
        const scope: Scope = new Map();
        this.#bindTargets(scope, node.targets, item, node.at);
        return truthy(this.#eval(node.filter!, [...scopes, scope]));
      });
    }
    if (items.length === 0) {
      this.#block(node.otherwise, scopes, out);
      return;
    }
    const loop = new LoopContext(items);
    const nesting = this.#nesting;
    for (let i = 0; i < items.length; i++) {
      meter.step(1, node.at);
      loop.index0 = i;
      const scope: Scope = new Map([['loop', loop]]);
      this.#bindTargets(scope, node.targets, items[i], node.at);
      try {
        this.#block(node.body, [...scopes, scope], out);
      } catch (error) {
        if (error !== BREAK && error !== CONTINUE) throw error;
        this.#nesting = nesting;
        if (error === BREAK) break;
      }
    }
  }

  #bindTargets(scope: Scope, targets: readonly string[], item: unknown, at: Position): void {
    if (targets.length === 1) {
      scope.set(targets[0]!, item);
      return;
    }
    const parts = iterate(item, at);
    if (parts.length !== targets.length)
      fail(`cannot unpack ${parts.length} values into ${targets.length}`, at);
    targets.forEach((name, i) => scope.set(name, parts[i]));
  }

  #macro(node: Extract<TemplateNode, { k: 'macro' }>): Callable {
    return new Callable(node.name, (args, kwargs) => {
      if (++this.#depth > MAX_DEPTH) fail(`macro calls nested deeper than ${MAX_DEPTH}`);
      try {
        const scope: Scope = new Map();
        node.params.forEach((param, i) => {
          let value: unknown =
            i < args.length
              ? args[i]
              : Object.hasOwn(kwargs, param.name)
                ? kwargs[param.name]
                : UNDEFINED;
          if (value === UNDEFINED && param.fallback)
            value = this.#eval(param.fallback, [this.#root, scope]);
          scope.set(param.name, value);
        });
        scope.set('varargs', args.slice(node.params.length));
        scope.set(
          'kwargs',
          dictOf(Object.entries(kwargs).filter(([k]) => !node.params.some((p) => p.name === k))),
        );
        const captured: string[] = [];
        this.#block(node.body, [this.#root, scope], captured);
        return captured.join('');
      } finally {
        this.#depth--;
      }
    });
  }

  /** The one dispatcher for calls: macros, globals, and methods. */
  #call(callee: unknown, args: unknown[], kwargs: Record<string, unknown>, at: Position): unknown {
    if (!(callee instanceof Callable)) fail(`'${typeName(callee)}' object is not callable`, at);
    if (++this.#depth > MAX_DEPTH) fail(`calls nested deeper than ${MAX_DEPTH}`, at);
    meter.step(1, at);
    const before = meter.allocated;
    try {
      const result = callee.call(args, kwargs);
      if (callee.returns === 'new') settle(result, before, at);
      return result;
    } catch (error) {
      if (error instanceof JinjaError) throw error;
      return fail(`${callee.name}: ${error instanceof Error ? error.message : String(error)}`, at);
    } finally {
      this.#depth--;
    }
  }

  /**
   * The one dispatcher for filters, whether a template applies them or
   * another filter does (`map`).
   */
  #invokeFilter(
    name: string,
    value: unknown,
    args: unknown[],
    kwargs: Record<string, unknown>,
    at: Position,
  ): unknown {
    meter.step(1, at);
    const spec = FILTERS[name];
    if (spec === undefined) return fail(`unknown filter '${name}'`, at);
    const before = meter.allocated;
    const result = spec.run(value, args, kwargs, this.#env, at);
    // A filter that returns its input allocated nothing.
    if (spec.returns === 'new' && result !== value) settle(result, before, at);
    return result;
  }

  /**
   * The one dispatcher for tests, whether a template applies them or a
   * filter does (`select`).
   */
  #invokeTest(name: string, value: unknown, args: unknown[], at: Position): boolean {
    meter.step(1, at);
    const test = TESTS[name];
    if (test === undefined) return fail(`unknown test '${name}'`, at);
    return test(value, args, at);
  }

  #arguments(
    args: readonly Expr[],
    kwargs: readonly (readonly [string, Expr])[],
    scopes: Scope[],
  ): [unknown[], Record<string, unknown>] {
    return [
      args.map((arg) => this.#eval(arg, scopes)),
      dictOf(kwargs.map(([k, v]) => [k, this.#eval(v, scopes)])),
    ];
  }

  #applyFilter(filter: Expr, value: unknown, scopes: Scope[]): unknown {
    const f = filter as Extract<Expr, { k: 'filter' }>;
    const [args, kwargs] = this.#arguments(f.args, f.kwargs, scopes);
    return this.#invokeFilter(f.name, value, args, kwargs, f.at);
  }

  #eval(expr: Expr, scopes: Scope[]): unknown {
    meter.step();
    this.#enter('at' in expr ? expr.at : undefined);
    const value = this.#evalNode(expr, scopes);
    this.#nesting--;
    return value;
  }

  #evalNode(expr: Expr, scopes: Scope[]): unknown {
    switch (expr.k) {
      case 'literal':
        return expr.value;
      case 'name':
        return this.#lookup(scopes, expr.name);
      case 'list':
        return expr.items.map((item) => this.#eval(item, scopes));
      case 'tuple':
        return expr.items.map((item) => this.#eval(item, scopes));
      case 'dict': {
        const dict = newDict();
        for (const [key, value] of expr.pairs)
          dict[pyStr(this.#eval(key, scopes))] = this.#eval(value, scopes);
        return dict;
      }
      case 'attr':
        return attribute(this.#eval(expr.object, scopes), expr.name);
      case 'index': {
        const object = this.#eval(expr.object, scopes);
        const key = this.#eval(expr.index, scopes);
        const value = pyIndex(object, key);
        return value === UNDEFINED && typeof key === 'string' ? attribute(object, key) : value;
      }
      case 'slice':
        return pySlice(
          this.#eval(expr.object, scopes),
          expr.start ? this.#eval(expr.start, scopes) : null,
          expr.stop ? this.#eval(expr.stop, scopes) : null,
          expr.step ? this.#eval(expr.step, scopes) : null,
        );
      case 'call': {
        const callee = this.#eval(expr.callee, scopes);
        const [args, kwargs] = this.#arguments(expr.args, expr.kwargs, scopes);
        return this.#call(callee, args, kwargs, expr.at);
      }
      case 'filter':
        return this.#applyFilter(expr, this.#eval(expr.value, scopes), scopes);
      case 'test': {
        const value = this.#eval(expr.value, scopes);
        const args = expr.args.map((arg) => this.#eval(arg, scopes));
        const result = this.#invokeTest(expr.name, value, args, expr.at);
        return expr.negate ? !result : result;
      }
      case 'unary': {
        const value = this.#eval(expr.value, scopes);
        if (expr.op === 'not') return !truthy(value);
        if (typeof value !== 'number')
          fail(`bad operand type for unary ${expr.op}: '${typeName(value)}'`);
        return expr.op === '-' ? -value : value;
      }
      case 'binary':
        return this.#binary(expr, scopes);
      case 'cond':
        return truthy(this.#eval(expr.test, scopes))
          ? this.#eval(expr.then, scopes)
          : expr.otherwise
            ? this.#eval(expr.otherwise, scopes)
            : UNDEFINED;
    }
  }

  #binary(expr: Extract<Expr, { k: 'binary' }>, scopes: Scope[]): unknown {
    if (expr.op === 'and') {
      const left = this.#eval(expr.left, scopes);
      return truthy(left) ? this.#eval(expr.right, scopes) : left;
    }
    if (expr.op === 'or') {
      const left = this.#eval(expr.left, scopes);
      return truthy(left) ? left : this.#eval(expr.right, scopes);
    }
    const a = this.#eval(expr.left, scopes);
    const b = this.#eval(expr.right, scopes);
    const at = expr.at;
    const numbers =
      (typeof a === 'number' || typeof a === 'boolean') &&
      (typeof b === 'number' || typeof b === 'boolean');
    switch (expr.op) {
      case '==':
        return pyEqual(a, b);
      case '!=':
        return !pyEqual(a, b);
      case '<':
        return pyCompare(a, b, at) < 0;
      case '>':
        return pyCompare(a, b, at) > 0;
      case '<=':
        return pyCompare(a, b, at) <= 0;
      case '>=':
        return pyCompare(a, b, at) >= 0;
      case 'in':
        return contains(b, a, at);
      case 'not in':
        return !contains(b, a, at);
      case '~': {
        const out = new Writer(at);
        strInto(a, out);
        strInto(b, out);
        return out.toString();
      }
      case '+':
        if (numbers) return Number(a) + Number(b);
        if (
          (typeof a === 'string' && typeof b === 'string') ||
          (Array.isArray(a) && Array.isArray(b))
        ) {
          if (typeof a === 'string') meter.alloc(a.length + b.length, at);
          else meter.allocItems(a.length + b.length, at);
          return typeof a === 'string' ? a + b : [...(a as unknown[]), ...(b as unknown[])];
        }
        break;
      case '-':
        if (numbers) return Number(a) - Number(b);
        break;
      case '*':
        if (numbers) return Number(a) * Number(b);
        if ((typeof a === 'string' || Array.isArray(a)) && typeof b === 'number')
          return repeat(a, b, at);
        break;
      case '/':
        if (numbers) {
          if (Number(b) === 0) fail('division by zero', at);
          return Number(a) / Number(b);
        }
        break;
      case '//':
        if (numbers) {
          if (Number(b) === 0) fail('integer division or modulo by zero', at);
          return Math.floor(Number(a) / Number(b));
        }
        break;
      case '%':
        if (numbers) {
          if (Number(b) === 0) fail('integer division or modulo by zero', at);
          const r = Number(a) % Number(b);
          return r !== 0 && r < 0 !== Number(b) < 0 ? r + Number(b) : r;
        }
        break;
      case '**':
        if (numbers) return Number(a) ** Number(b);
        break;
    }
    return fail(
      `unsupported operand types for ${expr.op}: '${typeName(a)}' and '${typeName(b)}'`,
      at,
    );
  }
}

/** Render parsed `nodes` with `context`, `globals`, and `limits`. */
export function evaluateTemplate(
  nodes: readonly TemplateNode[],
  context: Record<string, unknown>,
  globals: Record<string, unknown>,
  limits: RenderLimits,
): string {
  const outer = setMeter(new Meter(limits.maxSteps, limits.maxAllocation));
  try {
    return new Renderer(context, globals, limits).render(nodes);
  } catch (error) {
    throw asJinjaError(error);
  } finally {
    setMeter(outer);
  }
}
