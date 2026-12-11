/**
 * Benchmarks for fino:validate
 *
 * Covers flat objects (with & without defaults), 5-level nested trees,
 * arrays of 250 objects, `anyOf` unions, 32-value `enum`s,
 * `additionalProperties: false`, string formats (`email`/`uri`), and invalid
 * payloads.
 *
 * Run with: ./target/release/fino bench benchmarks/validate.bench.ts
 */
import { compile as compileValidator, safeParse, v } from 'fino:validate';
import { bench } from 'fino:bench';

const userWithDefaultsSchema = v.object({
  name: v.string(),
  port: v.integer().min(1).max(65535),
  enabled: v.boolean().default(true),
});
const userNoDefaultsSchema = v.object({
  name: v.string(),
  port: v.integer().min(1).max(65535),
  enabled: v.boolean(),
});

const ROLES_32 = Array.from({ length: 32 }, (_, i) => `role_${i}` as const);

const nestedSchema = v.object({
  org: v.object({
    id: v.string(),
    region: v.enum(ROLES_32),
    cluster: v.object({
      name: v.string(),
      node: v.object({
        host: v.string().format('uri'),
        contact: v.string().format('email'),
        limits: v.object({
          cpu: v.number().min(0),
          memMb: v.integer().min(64),
          tags: v.array(v.string()),
        }),
      }),
    }),
  }),
});

const strictRecordSchema = v
  .object({
    id: v.integer(),
    name: v.string(),
    active: v.boolean(),
    score: v.number(),
  })
  .additionalProperties(false);

const arrayOfObjectsSchema = v.array(strictRecordSchema);

const unionSchema = v.union([
  v.object({ kind: v.literal('text'), body: v.string() }),
  v.object({ kind: v.literal('metric'), name: v.string(), value: v.number() }),
  v.object({ kind: v.literal('event'), id: v.integer(), tags: v.array(v.string()) }),
]);

const compiledUserWithDefaults = compileValidator(userWithDefaultsSchema);
const compiledUserNoDefaults = compileValidator(userNoDefaultsSchema);
const compiledNested = compileValidator(nestedSchema);
const compiledArray250 = compileValidator(arrayOfObjectsSchema);
const compiledUnion = compileValidator(unionSchema);

const VALID_USER = { name: 'fino', port: 3030, enabled: true };
const VALID_NESTED = {
  org: {
    id: 'org-42',
    region: 'role_31',
    cluster: {
      name: 'prod-us-east',
      node: {
        host: 'https://node-01.example.test/api',
        contact: 'ops@example.test',
        limits: {
          cpu: 4.5,
          memMb: 4096,
          tags: ['primary', 'v8', 'tier-1'],
        },
      },
    },
  },
};
const VALID_ARRAY_250 = Array.from({ length: 250 }, (_, i) => ({
  id: i,
  name: `item-${i}`,
  active: (i & 1) === 0,
  score: i * 0.5,
}));
const VALID_UNION_LAST = { kind: 'event', id: 99, tags: ['a', 'b', 'c'] };

bench('validate', (b) => {
  b.measure('compile object schema', () => compileValidator(userWithDefaultsSchema));
  b.measure('compiled parse (with default)', () =>
    compiledUserWithDefaults.parse({ name: 'fino', port: 3030 }),
  );
  b.measure('compiled parse (no defaults)', () => compiledUserNoDefaults.parse(VALID_USER));
  b.measure('safeParse invalid', () =>
    safeParse(userWithDefaultsSchema, { name: 'fino', port: 0 }),
  );
});

bench('validate complex schemas', (b) => {
  b.measure('5-level nested object + enum(32) + uri/email format', () =>
    compiledNested.parse(VALID_NESTED),
  );
  b.measure('array of 250 strict objects', () => compiledArray250.parse(VALID_ARRAY_250));
  b.measure('union (3rd branch match)', () => compiledUnion.parse(VALID_UNION_LAST));
  b.measure('array of 250 strict objects — invalid last element', () => {
    const bad = VALID_ARRAY_250.slice();
    bad[249] = { id: 'oops' as unknown as number, name: 'x', active: true, score: 1 };
    return compiledArray250.safeParse(bad);
  });
});
