/**
 * Seeded random Jinja templates for the resource-limit fuzz test
 * (tests/format/jinja-fuzz.test.ts). Each template composes filters,
 * operators, and methods over large inputs: big ranges, long strings,
 * nested and repeated lists, and widths or counts far beyond memory. The
 * same seed always yields the same templates, so a failure names a case
 * that reproduces.
 */

/** mulberry32: a small, fast, seedable 32-bit generator. */
function generator(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// Sizes span empty, small, and far beyond any budget.
const COUNTS = ['0', '1', '3', '1000', '100000', '1000000', '100000000000'];
const WIDTHS = ['0', '7', '1000', '10000000', '200000000'];

/** Every filter the engine registers, so each is composed with the others. */
export const FILTERS = [
  'abs',
  'attr',
  'batch',
  'capitalize',
  'center',
  'count',
  'd',
  'default',
  'dictsort',
  'e',
  'escape',
  'first',
  'float',
  'indent',
  'int',
  'items',
  'join',
  'last',
  'length',
  'list',
  'lower',
  'map',
  'max',
  'min',
  'reject',
  'rejectattr',
  'replace',
  'reverse',
  'round',
  'safe',
  'select',
  'selectattr',
  'sort',
  'string',
  'sum',
  'title',
  'tojson',
  'trim',
  'unique',
  'upper',
  'wordcount',
];

export function generateCases(seed: number, count: number): string[] {
  const random = generator(seed);
  const pick = <T>(items: readonly T[]): T => items[Math.floor(random() * items.length)]!;
  const chance = (p: number): boolean => random() < p;

  const source = (depth: number): string => {
    const choices: (() => string)[] = [
      () => `range(${pick(['0', '3', '1000', '100000', '1000000'])})`,
      () => `('ab c&\\n' * ${pick(COUNTS)})`,
      () => `('A' * ${pick(COUNTS)})`,
      () => `['x', 'Y', 1, true, none]`,
      () => `{'a': 'k' * ${pick(COUNTS)}, 'b': [1, 2]}`,
      () => `[{'a': 'z'}, {'a': 'Z'}, {'a': 'y'}]`,
      () => `''`,
      () => `[]`,
    ];
    if (depth > 0) {
      choices.push(
        () => `([${source(depth - 1)}] * ${pick(COUNTS)})`,
        () => `[${source(depth - 1)}, ${source(depth - 1)}]`,
        () => `(${source(depth - 1)}|list)`,
      );
    }
    return pick(choices)();
  };

  const filter = (depth: number): string => {
    const name = pick(FILTERS);
    const w = (): string => pick(WIDTHS);
    switch (name) {
      case 'center':
        return `center(${w()})`;
      case 'indent':
        return chance(0.5) ? `indent(${w()})` : `indent(${w()}, true, true)`;
      case 'replace':
        return pick([
          `replace('a', 'bb' * ${w()})`,
          `replace('', 'x')`,
          `replace('c', '')`,
          `replace('A', 'yy', ${pick(COUNTS)})`,
        ]);
      case 'tojson':
        return chance(0.5) ? 'tojson' : `tojson(indent=${w()})`;
      case 'join':
        return pick(['join', `join(', ')`, `join('-' * ${w()})`, `join(attribute='a')`]);
      case 'batch':
        return chance(0.5) ? `batch(${pick(COUNTS)})` : `batch(${pick(COUNTS)}, 0)`;
      case 'map':
        return pick([
          `map('${pick(['string', 'tojson', 'length', 'upper', 'e', 'list', 'unique'])}')`,
          `map('center', ${w()})`,
          `map('indent', ${w()})`,
          `map('replace', 'a', 'b' * ${w()})`,
          `map(attribute='a')`,
          `map('join', '-')`,
        ]);
      case 'select':
      case 'reject':
        return pick([
          name,
          `${name}('odd')`,
          `${name}('in', ${source(depth)})`,
          `${name}('lower')`,
        ]);
      case 'selectattr':
      case 'rejectattr':
        return pick([`${name}('a')`, `${name}('a', 'equalto', 'z')`]);
      case 'sort':
        return pick([
          'sort',
          'sort(reverse=true)',
          `sort(attribute='a')`,
          'sort(case_sensitive=true)',
        ]);
      case 'unique':
        return pick(['unique', `unique(attribute='a')`, 'unique(case_sensitive=true)']);
      case 'attr':
        return `attr('a')`;
      case 'default':
      case 'd':
        return `${name}(${source(0)})`;
      case 'trim':
        return chance(0.5) ? 'trim' : `trim('a ')`;
      case 'round':
        return 'round(2)';
      default:
        return name;
    }
  };

  const method = (): string =>
    pick([
      '.split()',
      `.split(' ')`,
      `.split('a', 2)`,
      `.count('a')`,
      `.count('')`,
      `.replace('a', 'bb' * ${pick(WIDTHS)})`,
      '.upper()',
      '.strip()',
      `.find('zz')`,
      `.startswith('ab')`,
      '.items()',
      '.keys()',
      `.get('a')`,
      `.index(1)`,
    ]);

  const expression = (depth: number): string => {
    let expr = source(depth);
    const ops = 1 + Math.floor(random() * 4);
    for (let i = 0; i < ops; i++) {
      const kind = random();
      if (kind < 0.55) expr = `(${expr})|${filter(depth)}`;
      else if (kind < 0.7) expr = `(${expr})${method()}`;
      else {
        expr = pick([
          `(${expr}) * ${pick(COUNTS)}`,
          `(${expr}) + (${expr})`,
          `(${expr}) ~ (${expr})`,
          `(${expr})[::${pick(['2', '-1', '-3'])}]`,
          `(${expr})[1:${pick(COUNTS)}]`,
          `(${expr}) in (${source(depth)})`,
          `(${expr}) == (${expr})`,
          `(${expr}) < (${source(depth)})`,
          `', '.join(${expr})`,
          `'{}{}'.format(${expr}, ${expr})`,
        ]);
      }
    }
    return expr;
  };

  const template = (): string => {
    const depth = Math.floor(random() * 3);
    const expr = expression(depth);
    switch (pick(['length', 'print', 'loop', 'for', 'in'])) {
      case 'length':
        return `{{ (${expr})|length }}`;
      case 'print':
        return `{{ ${expr} }}`;
      case 'loop':
        return (
          `{% set ns = namespace(v=${source(depth)}) %}` +
          `{% for i in range(${pick(['3', '40', '1000'])}) %}` +
          `{% set ns.v = ${pick([
            '(ns.v) + (ns.v)',
            '(ns.v) ~ (ns.v)',
            '(ns.v) * 2',
            '[ns.v, ns.v]',
            `(ns.v)|${filter(depth)}`,
            `(ns.v)${method()}`,
          ])} %}` +
          `{% endfor %}{{ ns.v|length }}`
        );
      case 'for':
        return `{% for x in ${expr} %}{{ x|length }}{% endfor %}`;
      default:
        return (
          `{% set big = ${source(depth)} %}` +
          `{% for i in range(${pick(['10', '2000'])}) %}` +
          `{% if (${expr}) in big %}y{% endif %}{% endfor %}`
        );
    }
  };

  return Array.from({ length: count }, template);
}
