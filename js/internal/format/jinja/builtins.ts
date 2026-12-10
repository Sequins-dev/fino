/**
 * internal:format/jinja/builtins — built-in Jinja filters, tests, and global
 * callables (`range`, `namespace`, `dict`, `raise_exception`).
 *
 * Every filter declares whether it returns a newly allocated value or an
 * existing one so the evaluator's dispatcher can settle allocation budgets.
 *
 * @internal
 */
import { JinjaError, type Position } from 'internal:format/jinja/lex';
import {
  Callable,
  LIST_OVERHEAD,
  Namespace,
  UNDEFINED,
  arg,
  attribute,
  attributeGetter,
  capitalize,
  caseKey,
  codePointAt,
  codePointLength,
  codePoints,
  contains,
  dictPairs,
  fail,
  hashKey,
  htmlEscape,
  isDict,
  iterate,
  joinInto,
  length,
  mapCase,
  mergeEntries,
  meter,
  newDict,
  numeric,
  occurrences,
  pyCompare,
  pyEqual,
  pyStr,
  replaceCount,
  stripChars,
  title,
  toInt,
  toJson,
  toNumber,
  truthy,
  typeName,
  wordCount,
  type Returns,
} from './values.ts';

/**
 * What filters may call back into: the dispatchers, so a filter that applies
 * another filter or a test (`map`, `select`, …) is charged as if the
 * template had applied it.
 */
export interface FilterEnv {
  filter(
    name: string,
    value: unknown,
    args: unknown[],
    kwargs: Record<string, unknown>,
    at: Position,
  ): unknown;
  test(name: string, value: unknown, args: unknown[], at: Position): boolean;
}

/** A filter implementation and what it returns; see `Returns`. */
export interface FilterSpec {
  readonly returns: Returns;
  readonly run: (
    value: unknown,
    args: unknown[],
    kwargs: Record<string, unknown>,
    env: FilterEnv,
    at: Position,
  ) => unknown;
}

export type TestFn = (value: unknown, args: unknown[], at: Position) => boolean;

function sortItems(
  items: readonly unknown[],
  key: (item: unknown) => unknown,
  reverse: boolean,
  at: Position,
): unknown[] {
  // The keys, an order over them, and the result.
  meter.allocItems(3 * items.length, at);
  const keys = items.map(key);
  const order = keys.map((_, i) => i);
  // Negating the comparison rather than reversing afterwards keeps equal
  // items in their original order, as Python's `reverse=True` does.
  const sign = reverse ? -1 : 1;
  order.sort((x, y) => sign * pyCompare(keys[x], keys[y], at));
  return order.map((i) => items[i]);
}

/** `select`, `reject`, `selectattr`, and `rejectattr`. */
function selectItems(
  value: unknown,
  args: unknown[],
  env: FilterEnv,
  at: Position,
  keep: boolean,
  path?: unknown,
): unknown[] {
  const items = iterate(value, at);
  meter.allocItems(items.length, at);
  const get = path === undefined ? (item: unknown) => item : attributeGetter(path);
  const [testName, ...testArgs] = args;
  return items.filter((item) => {
    const subject = get(item);
    const passed =
      testName === undefined || testName === UNDEFINED
        ? (meter.step(1, at), truthy(subject))
        : env.test(pyStr(testName), subject, testArgs, at);
    return passed === keep;
  });
}

/** `max` (`sign` 1) and `min` (`sign` -1). */
function extreme(
  value: unknown,
  args: unknown[],
  kwargs: Record<string, unknown>,
  at: Position,
  sign: number,
): unknown {
  const items = iterate(value, at);
  if (items.length === 0) return UNDEFINED;
  const caseSensitive = truthy(arg(args, kwargs, 0, 'case_sensitive', false));
  const get = attributeGetter(arg(args, kwargs, 1, 'attribute', undefined));
  const key = (item: unknown): unknown => caseKey(get(item), caseSensitive, at);
  let best = items[0];
  let bestKey = key(best);
  for (let i = 1; i < items.length; i++) {
    const itemKey = key(items[i]);
    if (sign * pyCompare(itemKey, bestKey, at) > 0) {
      best = items[i];
      bestKey = itemKey;
    }
  }
  return best;
}

/** Whether a string is unchanged by a case mapping; the mapping is charged. */
function caseStable(value: unknown, map: (value: string) => string, at: Position): boolean {
  return typeof value === 'string' && value === mapCase(value, map, at);
}

/** Built-in Jinja filters keyed by name. */
export const FILTERS: Record<string, FilterSpec> = Object.assign(Object.create(null), {
  safe: { returns: 'existing', run: (value) => value },
  string: { returns: 'new', run: (value) => pyStr(value) },
  escape: { returns: 'new', run: (value, _a, _k, _e, at) => htmlEscape(pyStr(value), at) },
  trim: {
    returns: 'new',
    run: (value, args, kwargs, _e, at) =>
      stripChars(pyStr(value), arg(args, kwargs, 0, 'chars', undefined), true, true, at),
  },
  upper: {
    returns: 'new',
    run: (value, _a, _k, _e, at) => mapCase(pyStr(value), (x) => x.toUpperCase(), at),
  },
  lower: {
    returns: 'new',
    run: (value, _a, _k, _e, at) => mapCase(pyStr(value), (x) => x.toLowerCase(), at),
  },
  capitalize: {
    returns: 'new',
    run: (value, _a, _k, _e, at) => mapCase(pyStr(value), capitalize, at),
  },
  title: { returns: 'new', run: (value, _a, _k, _e, at) => mapCase(pyStr(value), title, at) },
  replace: {
    returns: 'new',
    run: (value, args, kwargs, _e, at) =>
      replaceCount(
        pyStr(value),
        pyStr(arg(args, kwargs, 0, 'old', '')),
        pyStr(arg(args, kwargs, 1, 'new', '')),
        arg(args, kwargs, 2, 'count', undefined),
        at,
      ),
  },
  center: {
    returns: 'new',
    run: (value, args, kwargs, _e, at) => {
      const width = toInt(arg(args, kwargs, 0, 'width', 80));
      const text = pyStr(value);
      meter.alloc(Math.max(width, text.length), at);
      const total = Math.max(0, width - text.length);
      const left = Math.floor(total / 2) + (total % 2 && width % 2 ? 1 : 0);
      return ' '.repeat(left) + text + ' '.repeat(total - left);
    },
  },
  indent: {
    returns: 'new',
    run: (value, args, kwargs, _e, at) => {
      const width = arg(args, kwargs, 0, 'width', 4);
      const padWidth = typeof width === 'string' ? width.length : Math.max(0, toInt(width));
      const first = truthy(arg(args, kwargs, 1, 'first', false));
      const blank = truthy(arg(args, kwargs, 2, 'blank', false));
      const text = pyStr(value);
      const lines = occurrences(text, '\n', at) + 1;
      // The pad, the list of lines, and the result, in which at most every
      // line gains the pad.
      meter.allocItems(lines, at);
      meter.alloc(padWidth + text.length + lines * padWidth, at);
      const pad = typeof width === 'string' ? width : ' '.repeat(padWidth);
      return text
        .split('\n')
        .map((line, i) =>
          (i === 0 && !first) || (!blank && i > 0 && line.trim() === '') ? line : pad + line,
        )
        .join('\n');
    },
  },
  wordcount: { returns: 'existing', run: (value, _a, _k, _e, at) => wordCount(pyStr(value), at) },
  length: { returns: 'existing', run: (value, _a, _k, _e, at) => length(value, at) },
  first: {
    returns: 'existing',
    run: (value, _a, _k, _e, at) => {
      if (typeof value === 'string') return codePointAt(value, 0) ?? UNDEFINED;
      return iterate(value, at)[0] ?? UNDEFINED;
    },
  },
  last: {
    returns: 'existing',
    run: (value, _a, _k, _e, at) => {
      if (typeof value === 'string') {
        const n = codePointLength(value);
        return n ? codePointAt(value, n - 1) : UNDEFINED;
      }
      const items = iterate(value, at);
      return items.length ? items[items.length - 1] : UNDEFINED;
    },
  },
  list: {
    returns: 'new',
    run: (value, _a, _k, _e, at) => {
      if (typeof value === 'string' || isDict(value)) return iterate(value, at);
      const items = iterate(value, at);
      meter.allocItems(items.length, at);
      return [...items];
    },
  },
  reverse: {
    returns: 'new',
    run: (value, _a, _k, _e, at) => {
      if (typeof value === 'string') {
        const chars = codePoints(value, at);
        meter.alloc(chars.length, at);
        return chars.reverse().join('');
      }
      const items = iterate(value, at);
      meter.allocItems(items.length, at);
      return [...items].reverse();
    },
  },
  join: {
    returns: 'new',
    run: (value, args, kwargs, _e, at) => {
      const get = attributeGetter(arg(args, kwargs, 1, 'attribute', undefined));
      const items = iterate(value, at);
      meter.allocItems(items.length, at);
      return joinInto(items.map(get), pyStr(arg(args, kwargs, 0, 'd', '')), at);
    },
  },
  default: {
    returns: 'existing',
    run: (value, args, kwargs) => {
      const fallback = arg(args, kwargs, 0, 'default_value', '');
      const boolean = truthy(arg(args, kwargs, 1, 'boolean', false));
      return value === UNDEFINED || (boolean && !truthy(value)) ? fallback : value;
    },
  },
  items: {
    returns: 'new',
    run: (value, _a, _k, _e, at) => {
      if (value === UNDEFINED) return [];
      if (!isDict(value)) fail(`items filter needs a mapping, not ${typeName(value)}`, at);
      return dictPairs(value, at);
    },
  },
  dictsort: {
    returns: 'new',
    run: (value, args, kwargs, _e, at) => {
      if (!isDict(value)) fail(`dictsort needs a mapping, not ${typeName(value)}`, at);
      const caseSensitive = truthy(arg(args, kwargs, 0, 'case_sensitive', false));
      const byValue = arg(args, kwargs, 1, 'by', 'key') === 'value';
      const reverse = truthy(arg(args, kwargs, 2, 'reverse', false));
      return sortItems(
        dictPairs(value, at),
        (pair) => caseKey((pair as unknown[])[byValue ? 1 : 0], caseSensitive, at),
        reverse,
        at,
      );
    },
  },
  sort: {
    returns: 'new',
    run: (value, args, kwargs, _e, at) => {
      const reverse = truthy(arg(args, kwargs, 0, 'reverse', false));
      const caseSensitive = truthy(arg(args, kwargs, 1, 'case_sensitive', false));
      const get = attributeGetter(arg(args, kwargs, 2, 'attribute', undefined));
      return sortItems(
        iterate(value, at),
        (item) => caseKey(get(item), caseSensitive, at),
        reverse,
        at,
      );
    },
  },
  unique: {
    returns: 'new',
    run: (value, args, kwargs, _e, at) => {
      const caseSensitive = truthy(arg(args, kwargs, 0, 'case_sensitive', false));
      const get = attributeGetter(arg(args, kwargs, 1, 'attribute', undefined));
      const items = iterate(value, at);
      // The result and the set of keys seen are each at most the input.
      meter.allocItems(2 * items.length, at);
      const seen = new Set<unknown>();
      // Lists and dicts are unhashable in Python; they are compared one by
      // one, each comparison charged.
      const unhashable: unknown[] = [];
      const out: unknown[] = [];
      for (const item of items) {
        meter.step(1, at);
        const key = caseKey(get(item), caseSensitive, at);
        const hashed = hashKey(key);
        if (hashed !== undefined) {
          if (seen.has(hashed)) continue;
          seen.add(hashed);
        } else {
          if (unhashable.some((other) => pyEqual(other, key))) continue;
          unhashable.push(key);
        }
        out.push(item);
      }
      return out;
    },
  },
  map: {
    returns: 'new',
    run: (value, args, kwargs, env, at) => {
      const items = iterate(value, at);
      meter.allocItems(items.length, at);
      if (Object.hasOwn(kwargs, 'attribute')) {
        const get = attributeGetter(kwargs.attribute);
        const fallback = kwargs.default;
        return items.map((item) => {
          const found = get(item);
          return found === UNDEFINED && fallback !== undefined ? fallback : found;
        });
      }
      const name = pyStr(args[0]);
      const rest = args.slice(1);
      return items.map((item) => env.filter(name, item, rest, kwargs, at));
    },
  },
  select: { returns: 'new', run: (v, a, _k, env, at) => selectItems(v, a, env, at, true) },
  reject: { returns: 'new', run: (v, a, _k, env, at) => selectItems(v, a, env, at, false) },
  selectattr: {
    returns: 'new',
    run: (v, a, _k, env, at) => selectItems(v, a.slice(1), env, at, true, a[0]),
  },
  rejectattr: {
    returns: 'new',
    run: (v, a, _k, env, at) => selectItems(v, a.slice(1), env, at, false, a[0]),
  },
  attr: { returns: 'existing', run: (value, args) => attribute(value, pyStr(args[0])) },
  sum: {
    returns: 'existing',
    run: (value, args, kwargs, _e, at) => {
      const get = attributeGetter(arg(args, kwargs, 0, 'attribute', undefined));
      let total = arg(args, kwargs, 1, 'start', 0);
      for (const item of iterate(value, at)) {
        meter.step(1, at);
        const addend = get(item);
        total =
          numeric(total) && numeric(addend)
            ? Number(total) + Number(addend)
            : fail(
                `unsupported operand types for +: '${typeName(total)}' and '${typeName(addend)}'`,
                at,
              );
      }
      return total;
    },
  },
  max: { returns: 'existing', run: (v, a, k, _e, at) => extreme(v, a, k, at, 1) },
  min: { returns: 'existing', run: (v, a, k, _e, at) => extreme(v, a, k, at, -1) },
  abs: {
    returns: 'existing',
    run: (value, _a, _k, _e, at) => Math.abs(toNumber(value, 'abs()', at)),
  },
  int: {
    returns: 'existing',
    run: (value, args, kwargs) => toInt(value, toInt(arg(args, kwargs, 0, 'default', 0))),
  },
  float: {
    returns: 'existing',
    run: (value, args, kwargs) => {
      if (typeof value === 'string') meter.scan(value.length);
      const number =
        typeof value === 'string' ? Number(value.trim()) : numeric(value) ? Number(value) : NaN;
      return Number.isNaN(number) ? arg(args, kwargs, 0, 'default', 0) : number;
    },
  },
  round: {
    returns: 'existing',
    run: (value, args, kwargs, _e, at) => {
      const precision = toInt(arg(args, kwargs, 0, 'precision', 0));
      const how = arg(args, kwargs, 1, 'method', 'common');
      const scale = 10 ** precision;
      const scaled = toNumber(value, 'round()', at) * scale;
      const rounded =
        how === 'ceil'
          ? Math.ceil(scaled)
          : how === 'floor'
            ? Math.floor(scaled)
            : Math.sign(scaled) * Math.round(Math.abs(scaled));
      return rounded / scale;
    },
  },
  batch: {
    returns: 'new',
    run: (value, args, _k, _e, at) => {
      const size = Math.max(1, toInt(args[0]));
      const items = iterate(value, at);
      const batches = Math.ceil(items.length / size);
      const fill = args.length > 1 && items.length % size ? size - (items.length % size) : 0;
      // The fill is spent before it is built: `size` is arbitrary.
      meter.allocItems(batches * (1 + LIST_OVERHEAD) + items.length + fill, at);
      const out: unknown[][] = [];
      for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
      for (let i = 0; i < fill; i++) out[out.length - 1]!.push(args[1]);
      return out;
    },
  },
  tojson: {
    returns: 'new',
    run: (value, args, kwargs, _e, at) =>
      toJson(
        value,
        arg(args, kwargs, 0, 'indent', undefined),
        kwargs.separators,
        truthy(kwargs.sort_keys ?? false),
        truthy(kwargs.ensure_ascii ?? false),
        at,
      ),
  },
} satisfies Record<string, FilterSpec>);
FILTERS.e = FILTERS.escape!;
FILTERS.d = FILTERS.default!;
FILTERS.count = FILTERS.length!;

/** Built-in Jinja tests keyed by name and operator alias. */
export const TESTS: Record<string, TestFn> = Object.assign(Object.create(null), {
  defined: (value) => value !== UNDEFINED,
  undefined: (value) => value === UNDEFINED,
  none: (value) => value === null,
  boolean: (value) => typeof value === 'boolean',
  true: (value) => value === true,
  false: (value) => value === false,
  string: (value) => typeof value === 'string',
  number: (value) => typeof value === 'number',
  integer: (value) => typeof value === 'number' && Number.isInteger(value),
  float: (value) => typeof value === 'number' && !Number.isInteger(value),
  mapping: (value) => isDict(value) || value instanceof Namespace,
  sequence: (value) => Array.isArray(value) || typeof value === 'string' || isDict(value),
  iterable: (value) => Array.isArray(value) || typeof value === 'string' || isDict(value),
  callable: (value) => value instanceof Callable,
  lower: (value, _args, at) => caseStable(value, (x) => x.toLowerCase(), at),
  upper: (value, _args, at) => caseStable(value, (x) => x.toUpperCase(), at),
  even: (value) => toInt(value) % 2 === 0,
  odd: (value) => Math.abs(toInt(value) % 2) === 1,
  divisibleby: (value, [n]) => toInt(n) !== 0 && toInt(value) % toInt(n) === 0,
  sameas: (value, [other]) => value === other,
  in: (value, [container], at) => contains(container, value, at),
  eq: (value, [other]) => pyEqual(value, other),
  ne: (value, [other]) => !pyEqual(value, other),
  lt: (value, [other], at) => pyCompare(value, other, at) < 0,
  gt: (value, [other], at) => pyCompare(value, other, at) > 0,
  le: (value, [other], at) => pyCompare(value, other, at) <= 0,
  ge: (value, [other], at) => pyCompare(value, other, at) >= 0,
} satisfies Record<string, TestFn>);
for (const [alias, name] of [
  ['equalto', 'eq'],
  ['==', 'eq'],
  ['!=', 'ne'],
  ['lessthan', 'lt'],
  ['<', 'lt'],
  ['greaterthan', 'gt'],
  ['>', 'gt'],
  ['<=', 'le'],
  ['>=', 'ge'],
] as const)
  TESTS[alias] = TESTS[name]!;

/** Built-in global callables exposed to every template render. */
export function builtinGlobals(): Record<string, unknown> {
  return {
    range: new Callable('range', (args) => {
      const [a, b, c] = args.map((x) => toInt(x));
      const [start, stop, step] =
        args.length === 1 ? [0, a!, 1] : [a!, b!, args.length > 2 ? c! : 1];
      if (step === 0) throw new Error('range() arg 3 must not be zero');
      const count = Math.max(0, Math.ceil((stop - start) / step));
      if (count > 1_000_000) throw new Error('range() is too large');
      meter.allocItems(count);
      return Array.from({ length: count }, (_, i) => start + i * step);
    }),
    namespace: new Callable('namespace', (args, kwargs) => {
      const ns = new Namespace();
      mergeEntries(args, kwargs, (k, v) => ns.values.set(k, v));
      return ns;
    }),
    dict: new Callable('dict', (args, kwargs) => {
      const out = newDict();
      mergeEntries(args, kwargs, (k, v) => {
        out[k] = v;
      });
      return out;
    }),
    raise_exception: new Callable('raise_exception', (args) => {
      throw new JinjaError(pyStr(args[0] ?? 'raise_exception called'));
    }),
  };
}
