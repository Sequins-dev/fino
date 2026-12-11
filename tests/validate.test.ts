import { describe, it } from 'fino:test/test';
import { ValidationError, compile, parse, safeParse, v } from 'fino:validate';
describe('fino:validate', () => {
  it('builders are directly JSON serializable as JSON Schema', (t) => {
    const schema = v
      .object({
        name: v.string().min(2),
        port: v.integer().min(1).max(65535).default(3e3),
        debug: v.boolean().optional(),
      })
      .additionalProperties(false);
    const json = JSON.parse(JSON.stringify(schema));
    t.equal(json.type, 'object', 'object schema type emitted');
    t.deepEqual(json.required, ['name', 'port'], 'optional properties are excluded from required');
    t.equal(json.properties.name.minLength, 2, 'string constraints are JSON Schema');
    t.equal(json.properties.port.default, 3e3, 'defaults are JSON Schema');
    t.equal(json.additionalProperties, false, 'additionalProperties is preserved');
  });
  it('describe() adds description to JSON Schema output', (t) => {
    const schema = v.object({
      query: v.string().describe('The search query string'),
      limit: v.integer().min(1).max(100).default(10).describe('Max results to return'),
    });
    const json = JSON.parse(JSON.stringify(schema));
    t.equal(
      json.properties.query.description,
      'The search query string',
      'field description emitted',
    );
    t.equal(
      json.properties.limit.description,
      'Max results to return',
      'field description alongside other constraints',
    );
    t.equal(json.properties.limit.default, 10, 'default preserved alongside description');
  });
  it('accepts raw JSON Schema objects in all validation APIs', (t) => {
    const schema = {
      type: 'object',
      properties: {
        id: {
          type: 'string',
          pattern: '^[a-z]+$',
        },
        count: {
          type: 'integer',
          minimum: 1,
        },
      },
      required: ['id', 'count'],
      additionalProperties: false,
    };
    const validator = compile(schema);
    t.deepEqual(
      parse(schema, {
        id: 'abc',
        count: 2,
      }),
      {
        id: 'abc',
        count: 2,
      },
      'parse accepts raw schema',
    );
    t.equal(
      validator.safeParse({
        id: 'abc',
        count: 2,
      }).success,
      true,
      'compiled validator accepts valid input',
    );
    t.equal(
      safeParse(schema, {
        id: 'ABC',
        count: 0,
      }).success,
      false,
      'safeParse reports invalid input',
    );
  });
  it('applies defaults and reports nested validation errors', (t) => {
    const schema = v.object({
      service: v.object({
        name: v.string().min(1),
        port: v.integer().default(8080),
      }),
      tags: v.array(v.string()).min(1),
    });
    const value = parse(schema, {
      service: { name: 'api' },
      tags: ['backend'],
    });
    t.deepEqual(
      value,
      {
        service: {
          name: 'api',
          port: 8080,
        },
        tags: ['backend'],
      },
      'defaults are applied',
    );
    t.throws(
      () =>
        parse(schema, {
          service: { name: '' },
          tags: [],
        }),
      (err) => err instanceof ValidationError && err.issues.length === 2,
      'throws ValidationError with nested issues',
    );
  });
  it('supports unions, enums, tuples, and refinements', (t) => {
    const schema = v.object({
      mode: v.enum(['dev', 'prod']),
      endpoint: v.union([v.string().format('url'), v.literal(null)]),
      pair: v.tuple([v.string(), v.integer()]),
      even: v.number().refine((value) => Number(value) % 2 === 0, 'must be even'),
    });
    t.equal(
      parse(schema, {
        mode: 'prod',
        endpoint: 'https://example.com',
        pair: ['a', 1],
        even: 4,
      }).even,
      4,
      'valid composite schema parses',
    );
    t.equal(
      safeParse(schema, {
        mode: 'test',
        endpoint: 'not-url',
        pair: ['a'],
        even: 3,
      }).success,
      false,
      'invalid composite schema fails',
    );
  });
  it('supports nullable, const, and string formats', (t) => {
    const schema = v.object({
      maybe: v.string().nullable(),
      fixed: v.literal('ready'),
      email: v.string().format('email'),
      uri: v.string().format('uri'),
    });
    t.deepEqual(
      parse(schema, {
        maybe: null,
        fixed: 'ready',
        email: 'ops@example.com',
        uri: 'https://example.com/path',
      }),
      {
        maybe: null,
        fixed: 'ready',
        email: 'ops@example.com',
        uri: 'https://example.com/path',
      },
      'nullable and formatted values parse',
    );
    const result = safeParse(schema, {
      maybe: 1,
      fixed: 'pending',
      email: 'not-email',
      uri: 'not uri',
    });
    t.equal(result.success, false, 'invalid nullable, const, and formats fail');
    if (!result.success) {
      const keywords = result.issues.map((issue) => issue.keyword);
      t.ok(keywords.includes('anyOf'), 'nullable anyOf failure is reported');
      t.ok(keywords.includes('const'), 'const failure is reported');
      t.equal(
        keywords.filter((keyword) => keyword === 'format').length,
        2,
        'both format failures are reported',
      );
    }
  });
  it('supports raw JSON Schema type arrays', (t) => {
    const schema = { type: ['string', 'null'] };
    t.equal(safeParse(schema, 'ok').success, true, 'string is accepted');
    t.equal(safeParse(schema, null).success, true, 'null is accepted');
    t.equal(safeParse(schema, 42).success, false, 'other types are rejected');
  });
  it('clones object and array defaults before returning parsed values', (t) => {
    const schema = v.object({
      settings: v.any().default({
        tags: ['api'],
        nested: { enabled: true },
      }),
    });
    const first = parse<Record<string, any>>(schema, {});
    const second = parse<Record<string, any>>(schema, {});
    first.settings.tags.push('mutated');
    first.settings.nested.enabled = false;
    t.deepEqual(
      second,
      {
        settings: {
          tags: ['api'],
          nested: { enabled: true },
        },
      },
      'later defaults are not mutated by earlier parse output',
    );
  });
  it('validates arrays, tuples, and object edge cases with paths', (t) => {
    const schema = v
      .object({
        list: v.array(v.integer()).min(2).max(3),
        tuple: v.tuple([v.string(), v.integer()]),
      })
      .additionalProperties(false);
    const result = safeParse(schema, {
      list: [1, 'two', 3, 4],
      tuple: ['ok', 'bad', 'extra'],
      extra: true,
    });
    t.equal(result.success, false, 'invalid arrays, tuples, and extra keys fail');
    if (!result.success) {
      t.ok(
        result.issues.some((issue) => issue.path === 'list' && issue.keyword === 'maxItems'),
        'array length issue is reported',
      );
      t.ok(
        result.issues.some((issue) => issue.path === 'list[1]' && issue.keyword === 'type'),
        'array item issue uses indexed path',
      );
      t.ok(
        result.issues.some((issue) => issue.path === 'tuple[1]' && issue.keyword === 'type'),
        'tuple item issue uses indexed path',
      );
      t.ok(
        result.issues.some((issue) => issue.path === 'tuple' && issue.keyword === 'maxItems'),
        'tuple extra item issue is reported',
      );
      t.ok(
        result.issues.some(
          (issue) => issue.path === 'extra' && issue.keyword === 'additionalProperties',
        ),
        'extra object key issue is reported',
      );
    }
  });
  it('validates schema-valued additionalProperties', (t) => {
    const schema = v.object({ known: v.string() }).additionalProperties(v.integer().min(1).schema);
    t.deepEqual(
      parse(schema, {
        known: 'ok',
        retries: 3,
      }),
      {
        known: 'ok',
        retries: 3,
      },
      'valid extra property parses',
    );
    const result = safeParse(schema, {
      known: 'ok',
      retries: 0,
      mode: 'fast',
    });
    t.equal(result.success, false, 'invalid extra properties fail against schema');
    if (!result.success) {
      t.ok(
        result.issues.some((issue) => issue.path === 'retries' && issue.keyword === 'minimum'),
        'numeric extra property constraint is reported',
      );
      t.ok(
        result.issues.some((issue) => issue.path === 'mode' && issue.keyword === 'type'),
        'typed extra property constraint is reported',
      );
    }
  });
  it('reports invalid schemas and applies refinements after defaults', (t) => {
    t.throws(() => compile(null), /Expected JSON Schema object/, 'null schema is rejected');
    t.throws(
      () => v.array(null as any),
      /Expected JSON Schema object/,
      'invalid item schema is rejected',
    );
    const schema = v
      .string()
      .default('generated')
      .refine((value) => value.startsWith('gen'), 'must be generated');
    t.equal(parse(schema, undefined), 'generated', 'refinement sees defaulted value');
    t.equal(
      safeParse(schema, 'manual').success,
      false,
      'refinement rejects explicit invalid value',
    );
  });
  it('ignores unknown keywords and formats while enforcing Draft 2020-12 keywords', (t) => {
    t.equal(
      safeParse(
        {
          type: 'string',
          minLength: 2,
          unknownKeyword: true,
        },
        'a',
      ).success,
      false,
      'supported keywords still apply alongside unknown keywords',
    );
    t.equal(
      safeParse(
        {
          type: 'string',
          unknownKeyword: true,
        },
        'a',
      ).success,
      true,
      'unknown keywords are ignored',
    );
    t.equal(
      safeParse(
        {
          type: 'string',
          format: 'x-custom-format',
        },
        'anything',
      ).success,
      true,
      'unknown custom formats are ignored as annotations',
    );
    t.equal(
      safeParse(
        {
          $ref: '#/$defs/name',
          $defs: { name: { type: 'string' } },
        },
        42,
      ).success,
      false,
      '$ref and $defs are resolved and enforced',
    );
    t.equal(safeParse({ oneOf: [{ type: 'string' }] }, 42).success, false, 'oneOf is enforced');
    t.equal(safeParse({ allOf: [{ type: 'string' }] }, 42).success, false, 'allOf is enforced');
    t.equal(safeParse({ not: { type: 'number' } }, 42).success, false, 'not is enforced');
    t.equal(
      safeParse(
        {
          type: 'string',
          format: 'uuid',
        },
        'not-a-uuid',
      ).success,
      false,
      'uuid format is enforced',
    );
    t.equal(
      safeParse(
        {
          type: 'string',
          format: 'uuid',
        },
        '550e8400-e29b-41d4-a716-446655440000',
      ).success,
      true,
      'valid uuid passes',
    );
  });

  it('supports boolean schemas at root and nested positions', (t) => {
    t.equal(parse(true, 'anything'), 'anything', 'root true schema accepts string');
    t.equal(parse(true, null), null, 'root true schema accepts null');
    t.equal(safeParse(false, 'anything').success, false, 'root false schema rejects value');
    t.throws(() => parse(false, 123), ValidationError, 'parse(false, ...) throws ValidationError');
    const compiledTrue = compile(true);
    const compiledFalse = compile(false);
    t.equal(compiledTrue.safeParse({ a: 1 }).success, true, 'compiled true validator passes');
    t.equal(compiledFalse.safeParse({ a: 1 }).success, false, 'compiled false validator fails');
  });

  it('handles $ref cycles, unresolvable pointers, and external refs safely', (t) => {
    const linkedList = compile({
      $defs: {
        node: {
          type: 'object',
          properties: {
            value: { type: 'integer' },
            next: { $ref: '#/$defs/node' },
          },
          required: ['value'],
          additionalProperties: false,
        },
      },
      $ref: '#/$defs/node',
    });
    t.equal(
      linkedList.safeParse({ value: 1, next: { value: 2, next: { value: 3 } } }).success,
      true,
      'recursive $ref validates nested linked list',
    );
    t.equal(
      linkedList.safeParse({ value: 1, next: { value: 'bad' } }).success,
      false,
      'recursive $ref rejects invalid nested node',
    );

    const directCycle = compile({ $ref: '#' });
    const directResult = directCycle.safeParse('x');
    t.equal(directResult.success, false, 'direct zero-progress $ref cycle fails gracefully');
    if (!directResult.success) {
      t.equal(directResult.issues[0]?.keyword, '$ref', 'cyclic $ref reports $ref keyword');
    }

    const mutualCycle = compile({
      $defs: {
        a: { $ref: '#/$defs/b' },
        b: { $ref: '#/$defs/a' },
      },
      $ref: '#/$defs/a',
    });
    t.equal(
      mutualCycle.safeParse({}).success,
      false,
      'mutual zero-progress cycle fails gracefully',
    );

    t.throws(
      () => compile({ $ref: '#/$defs/missing' }),
      /Unresolvable \$ref/,
      'unresolvable local JSON Pointer throws at compile time',
    );
    t.throws(
      () => compile({ $ref: 'https://example.com/schema.json' }),
      /Unsupported external \$ref/,
      'external $ref throws at compile time',
    );
  });

  it('skips user refinements when base type validation fails', (t) => {
    const schema = v.string().refine((value) => value.startsWith('ok'), 'must start with ok');
    const result = safeParse(schema, 123);
    t.equal(result.success, false, 'wrong type fails cleanly without throwing TypeError');
    if (!result.success) {
      t.equal(result.issues.length, 1, 'only type issue is reported');
      t.equal(result.issues[0]?.keyword, 'type', 'issue keyword is type');
    }
  });
});
describe('fino:validate schema normalization and inference', () => {
  it('normalizeSchema() unwraps builders and passes raw JSON Schema through', async (t) => {
    const { normalizeSchema } = await import('fino:validate');
    const builder = v.object({ name: v.string() });
    t.equal(normalizeSchema(builder), builder.schema, 'builder normalizes to its schema object');
    const raw = { type: 'object' };
    t.equal(normalizeSchema(raw), raw, 'raw JSON Schema is returned unchanged');
    // Builders from another Realm's module copy fail `instanceof`, so detection is structural.
    const foreign = { schema: { type: 'string' }, parse() {}, safeParse() {} };
    t.equal(normalizeSchema(foreign as never), foreign.schema, 'structural builder detection');
    // A plain JSON Schema may carry a non-standard "schema" keyword of its own.
    const keyword = { type: 'object', schema: { type: 'string' } };
    t.equal(normalizeSchema(keyword), keyword, 'schema keyword alone is not a builder');
  });

  it('compile() and parse() accept a compiled validator instead of treating it as an empty schema', async (t) => {
    const { compile, parse, safeParse } = await import('fino:validate');
    const compiled = compile(v.object({ port: v.integer() }));
    t.throws(() => parse(compiled, { port: 'x' }), /port: expected integer/);
    t.equal(safeParse(compiled, { port: 1 }).success, true);
    t.equal(compile(compiled).schema, compiled.schema, 'recompiling reuses the same JSON Schema');
  });

  it('v.object() infers required and optional property types', (t) => {
    const schema = v.object({
      name: v.string(),
      age: v.integer().optional(),
      raw: { type: 'boolean' },
    });
    const value = schema.parse({ name: 'Ada', raw: true });
    // Compile-time contract: `name` is a string, `age` optional, raw schemas unknown.
    const name: string = value.name;
    const age: number | undefined = value.age;
    const raw: unknown = value.raw;
    // @ts-expect-error `name` is required in the inferred type.
    const missing: typeof value = { raw: true };
    void missing;
    t.equal(name, 'Ada');
    t.equal(age, undefined);
    t.equal(raw, true);
  });

  it('preserves JSON Schema equality semantics for const and enum edge cases', (t) => {
    // -0 equals 0 both directly and nested inside objects/arrays.
    t.equal(safeParse({ const: 0 }, -0).success, true, 'const: -0 equals 0');
    t.equal(
      safeParse({ const: { n: 0, list: [0] } }, { n: -0, list: [-0] }).success,
      true,
      'nested -0 equals 0',
    );
    t.equal(safeParse({ enum: [0, 'x'] }, -0).success, true, 'enum: -0 matches 0');

    // NaN never equals NaN.
    t.equal(
      safeParse({ const: Number.NaN }, Number.NaN).success,
      false,
      'const: NaN does not equal NaN',
    );
    t.equal(
      safeParse({ enum: [Number.NaN] }, Number.NaN).success,
      false,
      'enum: NaN does not match NaN',
    );

    // Arrays never equal plain objects with matching numeric keys.
    t.equal(safeParse({ const: [] }, {}).success, false, 'const: [] does not equal {}');
    t.equal(safeParse({ const: {} }, []).success, false, 'const: {} does not equal []');
    t.equal(
      safeParse({ const: [1] }, { 0: 1 }).success,
      false,
      'const: [1] does not equal { 0: 1 }',
    );
    t.equal(
      safeParse({ enum: [[1]] }, { 0: 1 }).success,
      false,
      'enum: [1] does not match { 0: 1 }',
    );

    // Present undefined keys differ from absent keys.
    t.equal(
      safeParse({ const: {} }, { a: undefined }).success,
      false,
      'const: { a: undefined } does not equal {}',
    );
    t.equal(
      safeParse({ const: { a: undefined } }, {}).success,
      false,
      'const: {} does not equal { a: undefined }',
    );
    t.equal(
      safeParse({ const: { a: undefined } }, { a: undefined }).success,
      true,
      'const: { a: undefined } equals { a: undefined }',
    );
  });

  it('clones primitive, undefined, null, array, and nested object defaults cleanly', (t) => {
    const defaultObj = { nested: { flag: true }, items: [1, 2] };
    const schema = v.object({
      undef: v.any().default(undefined),
      nil: v.any().default(null),
      num: v.number().default(42),
      str: v.string().default('hi'),
      cfg: v.any().default(defaultObj),
      list: v.any().default([{ k: 1 }]),
    });
    const first = parse<Record<string, any>>(schema, {});
    const second = parse<Record<string, any>>(schema, {});
    t.equal(first.undef, undefined, 'undefined default preserved');
    t.equal(first.nil, null, 'null default preserved');
    t.equal(first.num, 42, 'number default preserved');
    t.equal(first.str, 'hi', 'string default preserved');
    t.notEqual(first.cfg, defaultObj, 'object default is cloned');
    first.cfg.nested.flag = false;
    first.cfg.items.push(3);
    first.list[0].k = 999;
    t.equal(second.cfg.nested.flag, true, 'mutating nested object default does not leak');
    t.deepEqual(second.cfg.items, [1, 2], 'mutating nested array default does not leak');
    t.equal(second.list[0].k, 1, 'mutating array-of-objects default does not leak');
    t.equal(defaultObj.nested.flag, true, 'original schema default object untouched');
  });

  it('copy-on-write returns input reference unchanged when no defaults apply and copies when defaults apply', (t) => {
    const noDefaults = compile(
      v.object({
        id: v.integer().min(1),
        tags: v.array(v.string().min(1)),
        nested: v.object({ flag: v.boolean() }),
      }),
    );
    const input = { id: 7, tags: ['a', 'b'], nested: { flag: true } };
    const res = noDefaults.safeParse(input);
    t.equal(res.success, true);
    if (res.success) {
      const value = res.value as typeof input;
      t.equal(value, input, 'top-level object reference preserved when no defaults exist');
      t.equal(value.tags, input.tags, 'nested array reference preserved');
      t.equal(value.nested, input.nested, 'nested object reference preserved');
    }

    const withDefaults = compile(
      v.object({
        id: v.integer(),
        role: v.string().default('user'),
        nested: v.object({ count: v.integer().default(0) }),
      }),
    );
    const partial = { id: 1, nested: {} };
    const filled = withDefaults.parse(partial) as Record<string, any>;
    t.notEqual(filled, partial, 'new object allocated when defaults apply');
    t.notEqual(
      filled.nested,
      partial.nested,
      'new nested object allocated when nested defaults apply',
    );
    t.equal(filled.role, 'user');
    t.equal(filled.nested.count, 0);
    t.equal('role' in partial, false, 'input object is never mutated');
    t.equal('count' in partial.nested, false, 'nested input object is never mutated');

    const alreadyFull = { id: 2, role: 'admin', nested: { count: 5 } };
    const unchanged = withDefaults.parse(alreadyFull);
    t.equal(
      unchanged,
      alreadyFull,
      'already-populated input keeps original reference even when schema has defaults',
    );
  });

  it('supports mixed primitive + object enums and re-entrant parse() calls', (t) => {
    const mixedEnum = compile({
      enum: ['alpha', 42, true, null, { nested: [1, 2] }],
    });
    t.equal(mixedEnum.safeParse('alpha').success, true);
    t.equal(mixedEnum.safeParse(42).success, true);
    t.equal(mixedEnum.safeParse(true).success, true);
    t.equal(mixedEnum.safeParse(null).success, true);
    t.equal(mixedEnum.safeParse({ nested: [1, 2] }).success, true);
    t.equal(mixedEnum.safeParse({ nested: [1, 3] }).success, false);
    t.equal(mixedEnum.safeParse('beta').success, false);

    // Re-entrant parse() inside a custom getter exercises the fallback ValidationState path.
    const inner = compile(v.object({ n: v.integer().min(10) }));
    const outer = compile(v.object({ x: v.integer().min(1) }));
    const payload = {
      get x() {
        const innerRes = inner.safeParse({ n: 3 });
        t.equal(innerRes.success, false, 'nested validation failure stays isolated');
        return 5;
      },
    };
    const outerRes = outer.safeParse(payload);
    t.equal(outerRes.success, true, 'outer validation succeeds despite re-entrant inner failure');
  });
});
