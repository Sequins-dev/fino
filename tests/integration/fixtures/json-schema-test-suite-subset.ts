export interface JsonSchemaExample {
  description: string;
  data: unknown;
  valid: boolean;
}
export interface JsonSchemaCase {
  description: string;
  schema: Record<string, unknown> | boolean;
  tests: JsonSchemaExample[];
}
export interface JsonSchemaKeywordFile {
  draft: string;
  keyword: string;
  file: string;
  supported: boolean;
  reason?: string;
  cases: JsonSchemaCase[];
}
export const JSON_SCHEMA_TEST_SUITE_SUBSET: JsonSchemaKeywordFile[] = [
  {
    draft: 'draft2020-12',
    keyword: 'type',
    file: 'type.json',
    supported: true,
    cases: [
      {
        description: 'primitive JSON types',
        schema: { type: ['string', 'number', 'integer', 'boolean', 'null', 'array', 'object'] },
        tests: [
          {
            description: 'string is valid',
            data: 'x',
            valid: true,
          },
          {
            description: 'integer is valid',
            data: 1,
            valid: true,
          },
          {
            description: 'non-integer number is valid',
            data: 1.5,
            valid: true,
          },
          {
            description: 'object is valid',
            data: {},
            valid: true,
          },
        ],
      },
      {
        description: 'integer excludes fractional numbers',
        schema: { type: 'integer' },
        tests: [
          {
            description: 'integer matches',
            data: 2,
            valid: true,
          },
          {
            description: 'fractional number fails',
            data: 2.5,
            valid: false,
          },
        ],
      },
    ],
  },
  {
    draft: 'draft2020-12',
    keyword: 'const',
    file: 'const.json',
    supported: true,
    cases: [
      {
        description: 'const validates deep JSON equality',
        schema: { const: { a: [1, true, null] } },
        tests: [
          {
            description: 'same object is valid',
            data: { a: [1, true, null] },
            valid: true,
          },
          {
            description: 'different array value is invalid',
            data: { a: [1, false, null] },
            valid: false,
          },
        ],
      },
    ],
  },
  {
    draft: 'draft2020-12',
    keyword: 'enum',
    file: 'enum.json',
    supported: true,
    cases: [
      {
        description: 'enum validates deep JSON equality',
        schema: { enum: ['red', { tagged: true }, null] },
        tests: [
          {
            description: 'string member is valid',
            data: 'red',
            valid: true,
          },
          {
            description: 'object member is valid',
            data: { tagged: true },
            valid: true,
          },
          {
            description: 'missing member is invalid',
            data: 'blue',
            valid: false,
          },
        ],
      },
    ],
  },
  {
    draft: 'draft2020-12',
    keyword: 'properties',
    file: 'properties.json',
    supported: true,
    cases: [
      {
        description: 'properties and required',
        schema: {
          type: 'object',
          properties: {
            name: { type: 'string' },
            count: { type: 'integer' },
          },
          required: ['name'],
        },
        tests: [
          {
            description: 'required property present',
            data: {
              name: 'ok',
              count: 1,
            },
            valid: true,
          },
          {
            description: 'required property missing',
            data: { count: 1 },
            valid: false,
          },
          {
            description: 'property schema failure',
            data: {
              name: 'ok',
              count: '1',
            },
            valid: false,
          },
        ],
      },
      {
        description: 'required without properties (Validation §6.5.3)',
        schema: {
          type: 'object',
          required: ['foo', 'bar'],
        },
        tests: [
          {
            description: 'object with all required properties is valid',
            data: { foo: 1, bar: 2 },
            valid: true,
          },
          {
            description: 'empty object fails required without properties',
            data: {},
            valid: false,
          },
          {
            description: 'partial object fails required without properties',
            data: { foo: 1 },
            valid: false,
          },
          {
            description: 'Object.prototype keys do not satisfy required',
            data: { foo: 1, toString: undefined },
            valid: false,
          },
        ],
      },
      {
        description: 'required ignores non-objects',
        schema: { required: ['foo'] },
        tests: [
          {
            description: 'string ignores required',
            data: 'hello',
            valid: true,
          },
          {
            description: 'array ignores required',
            data: ['foo'],
            valid: true,
          },
        ],
      },
    ],
  },
  {
    draft: 'draft2020-12',
    keyword: 'additionalProperties',
    file: 'additionalProperties.json',
    supported: true,
    cases: [
      {
        description: 'additionalProperties false rejects extras',
        schema: {
          type: 'object',
          properties: { name: { type: 'string' } },
          additionalProperties: false,
        },
        tests: [
          {
            description: 'known property only is valid',
            data: { name: 'ok' },
            valid: true,
          },
          {
            description: 'unknown property is invalid',
            data: {
              name: 'ok',
              extra: true,
            },
            valid: false,
          },
        ],
      },
      {
        description: 'additionalProperties schema validates extras',
        schema: {
          type: 'object',
          properties: { name: { type: 'string' } },
          additionalProperties: {
            type: 'integer',
            minimum: 1,
          },
        },
        tests: [
          {
            description: 'valid extra value',
            data: {
              name: 'ok',
              retries: 2,
            },
            valid: true,
          },
          {
            description: 'invalid extra value',
            data: {
              name: 'ok',
              retries: 0,
            },
            valid: false,
          },
        ],
      },
    ],
  },
  {
    draft: 'draft2020-12',
    keyword: 'items',
    file: 'items.json',
    supported: true,
    cases: [
      {
        description: 'homogeneous array items',
        schema: {
          type: 'array',
          items: { type: 'string' },
        },
        tests: [
          {
            description: 'all items match',
            data: ['a', 'b'],
            valid: true,
          },
          {
            description: 'one item fails',
            data: ['a', 1],
            valid: false,
          },
        ],
      },
      {
        description: 'items false rejects any non-empty array (Core §10.3.1.2)',
        schema: {
          type: 'array',
          items: false,
        },
        tests: [
          {
            description: 'empty array is valid',
            data: [],
            valid: true,
          },
          {
            description: 'single element is invalid',
            data: [1],
            valid: false,
          },
        ],
      },
    ],
  },
  {
    draft: 'draft2020-12',
    keyword: 'prefixItems',
    file: 'prefixItems.json',
    supported: true,
    cases: [
      {
        description: 'tuple validation (Core §10.3.1.1)',
        schema: {
          type: 'array',
          prefixItems: [{ type: 'string' }, { type: 'integer' }],
        },
        tests: [
          {
            description: 'tuple items match',
            data: ['a', 1],
            valid: true,
          },
          {
            description: 'tuple item fails',
            data: ['a', '1'],
            valid: false,
          },
          {
            description: 'shorter array passes prefixItems',
            data: ['a'],
            valid: true,
          },
          {
            description: 'empty array passes prefixItems',
            data: [],
            valid: true,
          },
          {
            description: 'longer array passes prefixItems when items is omitted',
            data: ['a', 1, true, { extra: true }],
            valid: true,
          },
        ],
      },
      {
        description: 'prefixItems with items false rejects extra elements (Core §10.3.1.2)',
        schema: {
          type: 'array',
          prefixItems: [{ type: 'string' }, { type: 'integer' }],
          items: false,
        },
        tests: [
          {
            description: 'shorter array is valid',
            data: ['a'],
            valid: true,
          },
          {
            description: 'exact length is valid',
            data: ['a', 1],
            valid: true,
          },
          {
            description: 'additional element is rejected by items false',
            data: ['a', 1, 'extra'],
            valid: false,
          },
        ],
      },
      {
        description: 'prefixItems with items schema validates trailing elements (Core §10.3.1.2)',
        schema: {
          type: 'array',
          prefixItems: [{ type: 'string' }],
          items: { type: 'integer' },
        },
        tests: [
          {
            description: 'trailing integers pass',
            data: ['head', 1, 2, 3],
            valid: true,
          },
          {
            description: 'invalid trailing element fails',
            data: ['head', 1, 'bad'],
            valid: false,
          },
        ],
      },
    ],
  },
  {
    draft: 'draft2020-12',
    keyword: 'anyOf',
    file: 'anyOf.json',
    supported: true,
    cases: [
      {
        description: 'anyOf validates at least one branch',
        schema: {
          anyOf: [
            {
              type: 'string',
              minLength: 2,
            },
            {
              type: 'integer',
              minimum: 10,
            },
          ],
        },
        tests: [
          {
            description: 'first branch matches',
            data: 'ok',
            valid: true,
          },
          {
            description: 'second branch matches',
            data: 12,
            valid: true,
          },
          {
            description: 'no branch matches',
            data: 3,
            valid: false,
          },
        ],
      },
      {
        description: 'anyOf evaluates sibling keywords (Core §10.2.1.2)',
        schema: {
          type: 'object',
          properties: {
            a: { type: 'string' },
            b: { type: 'integer' },
          },
          anyOf: [{ required: ['a'] }, { required: ['b'] }],
        },
        tests: [
          {
            description: 'satisfies both sibling properties and anyOf',
            data: { a: 'ok' },
            valid: true,
          },
          {
            description: 'matches anyOf but fails sibling property type',
            data: { a: 123 },
            valid: false,
          },
          {
            description: 'matches sibling type but fails anyOf',
            data: {},
            valid: false,
          },
          {
            description: 'fails sibling type even when anyOf branch ignores non-objects',
            data: 'not-an-object',
            valid: false,
          },
        ],
      },
    ],
  },
  {
    draft: 'draft2020-12',
    keyword: 'string',
    file: 'minLength-maxLength-pattern-format.json',
    supported: true,
    cases: [
      {
        description: 'string size pattern and supported formats',
        schema: {
          type: 'string',
          minLength: 3,
          maxLength: 8,
          pattern: '^[a-z]+@[a-z]+\\.[a-z]+$',
          format: 'email',
        },
        tests: [
          {
            description: 'valid email-like string',
            data: 'a@b.co',
            valid: true,
          },
          {
            description: 'too short',
            data: 'a@',
            valid: false,
          },
          {
            description: 'pattern mismatch',
            data: 'A@b.co',
            valid: false,
          },
          {
            description: 'format mismatch',
            data: 'abcde',
            valid: false,
          },
        ],
      },
      {
        description: 'minLength and maxLength count Unicode code points (Validation §§6.3.1–6.3.2)',
        schema: {
          type: 'string',
          minLength: 2,
          maxLength: 2,
        },
        tests: [
          {
            description: 'single astral emoji has length 1 (not UTF-16 length 2)',
            data: '💩',
            valid: false,
          },
          {
            description: 'two astral emojis have length 2 (not UTF-16 length 4)',
            data: '💩😀',
            valid: true,
          },
          {
            description: 'three astral emojis exceed maxLength 2',
            data: '💩😀🚀',
            valid: false,
          },
        ],
      },
    ],
  },
  {
    draft: 'draft2020-12',
    keyword: 'number',
    file: 'minimum-maximum.json',
    supported: true,
    cases: [
      {
        description: 'numeric minimum and maximum',
        schema: {
          type: 'number',
          minimum: 1,
          maximum: 5,
        },
        tests: [
          {
            description: 'inside inclusive bounds',
            data: 3,
            valid: true,
          },
          {
            description: 'below minimum',
            data: 0,
            valid: false,
          },
          {
            description: 'above maximum',
            data: 6,
            valid: false,
          },
        ],
      },
    ],
  },
  {
    draft: 'draft2020-12',
    keyword: 'array',
    file: 'minItems-maxItems.json',
    supported: true,
    cases: [
      {
        description: 'array length',
        schema: {
          type: 'array',
          minItems: 1,
          maxItems: 2,
        },
        tests: [
          {
            description: 'length in range',
            data: [1],
            valid: true,
          },
          {
            description: 'too few items',
            data: [],
            valid: false,
          },
          {
            description: 'too many items',
            data: [1, 2, 3],
            valid: false,
          },
        ],
      },
    ],
  },
  {
    draft: 'draft2020-12',
    keyword: 'boolean_schema',
    file: 'boolean_schema.json',
    supported: true,
    cases: [
      {
        description: 'boolean schema true (Core §4.3.2)',
        schema: true,
        tests: [
          { description: 'number is valid', data: 1, valid: true },
          { description: 'string is valid', data: 'foo', valid: true },
          { description: 'null is valid', data: null, valid: true },
          { description: 'object is valid', data: { a: 1 }, valid: true },
        ],
      },
      {
        description: 'boolean schema false (Core §4.3.2)',
        schema: false,
        tests: [
          { description: 'number is invalid', data: 1, valid: false },
          { description: 'string is invalid', data: 'foo', valid: false },
          { description: 'null is invalid', data: null, valid: false },
          { description: 'object is invalid', data: {}, valid: false },
        ],
      },
      {
        description: 'nested boolean schemas in properties',
        schema: {
          type: 'object',
          properties: {
            allowed: true,
            forbidden: false,
          },
        },
        tests: [
          {
            description: 'allowed property accepts anything',
            data: { allowed: [1, 2] },
            valid: true,
          },
          {
            description: 'forbidden property rejects any value',
            data: { forbidden: null },
            valid: false,
          },
          { description: 'absent forbidden property is valid', data: {}, valid: true },
        ],
      },
    ],
  },
  {
    draft: 'draft2020-12',
    keyword: '$ref',
    file: 'ref.json',
    supported: true,
    cases: [
      {
        description: 'local $ref into $defs',
        schema: {
          $ref: '#/$defs/name',
          $defs: { name: { type: 'string', minLength: 1 } },
        },
        tests: [
          { description: 'matching string is valid', data: 'ada', valid: true },
          { description: 'non-string fails', data: 42, valid: false },
          { description: 'empty string fails referenced minLength', data: '', valid: false },
        ],
      },
      {
        description: 'local $ref into legacy definitions with JSON Pointer escaping (RFC 6901)',
        schema: {
          definitions: {
            'a/b': { type: 'integer' },
            'm~n': { type: 'boolean' },
            'c%d': { type: 'string' },
          },
          type: 'object',
          properties: {
            slash: { $ref: '#/definitions/a~1b' },
            tilde: { $ref: '#/definitions/m~0n' },
            percent: { $ref: '#/definitions/c%25d' },
          },
        },
        tests: [
          {
            description: 'all escaped pointers resolve',
            data: { slash: 1, tilde: true, percent: 'ok' },
            valid: true,
          },
          {
            description: 'invalid value fails escaped pointer schema',
            data: { slash: 'nope' },
            valid: false,
          },
        ],
      },
      {
        description: '$ref with sibling keywords (Core §8.2.3.1)',
        schema: {
          $defs: { positive: { type: 'integer', minimum: 1 } },
          $ref: '#/$defs/positive',
          maximum: 5,
        },
        tests: [
          { description: 'in range passes both ref and sibling', data: 3, valid: true },
          { description: 'fails ref minimum', data: 0, valid: false },
          { description: 'fails sibling maximum', data: 6, valid: false },
        ],
      },
      {
        description: 'recursive root # and $defs schemas',
        schema: {
          type: 'object',
          properties: {
            name: { type: 'string' },
            children: { type: 'array', items: { $ref: '#' } },
          },
          required: ['name'],
        },
        tests: [
          {
            description: 'nested tree is valid',
            data: {
              name: 'root',
              children: [{ name: 'a' }, { name: 'b', children: [{ name: 'c' }] }],
            },
            valid: true,
          },
          {
            description: 'deeply nested invalid node fails',
            data: { name: 'root', children: [{ name: 'a', children: [{ name: 99 }] }] },
            valid: false,
          },
        ],
      },
      {
        description: 'local $anchor resolution',
        schema: {
          $defs: {
            pos: { $anchor: 'positiveInt', type: 'integer', minimum: 1 },
          },
          $ref: '#positiveInt',
        },
        tests: [
          { description: 'positive integer is valid', data: 4, valid: true },
          { description: 'zero fails anchored schema', data: 0, valid: false },
        ],
      },
      {
        description: '$ref targeting boolean schema',
        schema: {
          $defs: { never: false, always: true },
          properties: { a: { $ref: '#/$defs/always' }, b: { $ref: '#/$defs/never' } },
        },
        tests: [
          { description: 'ref to true passes', data: { a: 123 }, valid: true },
          { description: 'ref to false fails', data: { b: 123 }, valid: false },
        ],
      },
    ],
  },
  {
    draft: 'draft2020-12',
    keyword: 'oneOf',
    file: 'oneOf.json',
    supported: true,
    cases: [
      {
        description: 'oneOf requires exactly one matching branch (Core §10.2.1.3)',
        schema: {
          oneOf: [{ type: 'integer' }, { minimum: 2 }],
        },
        tests: [
          { description: 'matches first branch only', data: 1, valid: true },
          { description: 'matches second branch only', data: 2.5, valid: true },
          { description: 'matches both branches fails', data: 3, valid: false },
          { description: 'matches neither branch fails', data: 1.5, valid: false },
        ],
      },
      {
        description: 'single-branch oneOf',
        schema: { oneOf: [{ type: 'string' }] },
        tests: [
          { description: 'matches branch', data: 'ok', valid: true },
          { description: 'fails when no branch matches', data: 42, valid: false },
        ],
      },
    ],
  },
  {
    draft: 'draft2020-12',
    keyword: 'allOf',
    file: 'allOf.json',
    supported: true,
    cases: [
      {
        description: 'allOf requires every branch to match (Core §10.2.1.1)',
        schema: {
          allOf: [
            { properties: { bar: { type: 'integer' } }, required: ['bar'] },
            { properties: { foo: { type: 'string' } }, required: ['foo'] },
          ],
        },
        tests: [
          { description: 'matches all branches', data: { foo: 'baz', bar: 2 }, valid: true },
          { description: 'missing second branch required fails', data: { bar: 2 }, valid: false },
          {
            description: 'wrong type in first branch fails',
            data: { foo: 'baz', bar: 'no' },
            valid: false,
          },
        ],
      },
      {
        description: 'single-branch allOf',
        schema: { allOf: [{ type: 'string' }] },
        tests: [
          { description: 'string matches', data: 'ok', valid: true },
          { description: 'fails when branch fails', data: 42, valid: false },
        ],
      },
    ],
  },
  {
    draft: 'draft2020-12',
    keyword: 'not',
    file: 'not.json',
    supported: true,
    cases: [
      {
        description: 'not negates subschema (Core §10.2.1.4)',
        schema: { not: { type: 'number' } },
        tests: [
          { description: 'string is allowed', data: 'foo', valid: true },
          { description: 'fails for negated schema match', data: 42, valid: false },
        ],
      },
      {
        description: 'not with boolean schemas',
        schema: {
          properties: {
            allowAll: { not: false },
            rejectAll: { not: true },
          },
        },
        tests: [
          { description: 'not false accepts anything', data: { allowAll: 1 }, valid: true },
          { description: 'not true rejects anything', data: { rejectAll: 1 }, valid: false },
        ],
      },
    ],
  },
  {
    draft: 'draft2020-12',
    keyword: 'patternProperties',
    file: 'patternProperties.json',
    supported: true,
    cases: [
      {
        description: 'patternProperties validates matching keys (Core §10.3.2.2)',
        schema: {
          type: 'object',
          patternProperties: { '^s_': { type: 'string' } },
        },
        tests: [
          { description: 'matching property valid', data: { s_key: 'ok' }, valid: true },
          { description: 'matching property invalid', data: { s_key: 1 }, valid: false },
          { description: 'non-matching property ignored', data: { other: 1 }, valid: true },
        ],
      },
      {
        description:
          'patternProperties interacts with properties and additionalProperties (Core §10.3.2.3)',
        schema: {
          type: 'object',
          properties: { foo: { type: 'string' } },
          patternProperties: { '^f': { minLength: 3 }, '^num_': { type: 'integer' } },
          additionalProperties: false,
        },
        tests: [
          {
            description: 'satisfies both properties and overlapping patternProperties',
            data: { foo: 'abc', num_a: 1 },
            valid: true,
          },
          {
            description: 'passes properties but fails overlapping patternProperties',
            data: { foo: 'ab' },
            valid: false,
          },
          {
            description: 'unmatched key rejected by additionalProperties false',
            data: { foo: 'abc', extra: true },
            valid: false,
          },
          {
            description: 'pattern-matched key is allowed even with additionalProperties false',
            data: { num_x: 42 },
            valid: true,
          },
        ],
      },
    ],
  },
  {
    draft: 'draft2020-12',
    keyword: 'exclusiveMinimum-exclusiveMaximum',
    file: 'exclusiveMinimum-exclusiveMaximum.json',
    supported: true,
    cases: [
      {
        description: 'strict numeric bounds (Validation §§6.2.3, 6.2.5)',
        schema: {
          type: 'number',
          exclusiveMinimum: 0,
          exclusiveMaximum: 10,
        },
        tests: [
          { description: 'strictly inside bounds is valid', data: 5, valid: true },
          { description: 'equal to exclusiveMinimum fails', data: 0, valid: false },
          { description: 'equal to exclusiveMaximum fails', data: 10, valid: false },
        ],
      },
    ],
  },
  {
    draft: 'draft2020-12',
    keyword: 'multipleOf',
    file: 'multipleOf.json',
    supported: true,
    cases: [
      {
        description: 'integer and decimal multipleOf (Validation §6.2.1)',
        schema: { type: 'number', multipleOf: 0.1 },
        tests: [
          { description: '0.3 is a multiple of 0.1 without float drift', data: 0.3, valid: true },
          { description: '0 is a multiple of 0.1', data: 0, valid: true },
          { description: '-0.6 is a multiple of 0.1', data: -0.6, valid: true },
          { description: '0.35 is not a multiple of 0.1', data: 0.35, valid: false },
        ],
      },
      {
        description: 'small decimal multipleOf and large values',
        schema: { type: 'number', multipleOf: 0.0001 },
        tests: [
          { description: '0.0075 is a multiple of 0.0001', data: 0.0075, valid: true },
          { description: '0.00751 is not a multiple of 0.0001', data: 0.00751, valid: false },
        ],
      },
      {
        description: 'large dividend avoids Infinity quotient bug',
        schema: { type: 'number', multipleOf: 0.123456789 },
        tests: [
          { description: '1e308 is not a multiple of 0.123456789', data: 1e308, valid: false },
        ],
      },
    ],
  },
  {
    draft: 'draft2020-12',
    keyword: 'uniqueItems',
    file: 'uniqueItems.json',
    supported: true,
    cases: [
      {
        description: 'uniqueItems uses JSON Schema deep equality (Validation §6.4.3)',
        schema: { type: 'array', uniqueItems: true },
        tests: [
          { description: 'distinct primitives pass', data: [1, '1', true, null], valid: true },
          { description: 'duplicate numbers fail (0 and -0)', data: [0, -0], valid: false },
          {
            description: 'duplicate objects with different key order fail',
            data: [
              { a: 1, b: 2 },
              { b: 2, a: 1 },
            ],
            valid: false,
          },
          {
            description: 'distinct nested arrays pass',
            data: [
              [1, 2],
              [2, 1],
            ],
            valid: true,
          },
          {
            description: 'duplicate nested arrays fail',
            data: [
              [1, 2],
              [1, 2],
            ],
            valid: false,
          },
        ],
      },
    ],
  },
  {
    draft: 'draft2020-12',
    keyword: 'minProperties-maxProperties',
    file: 'minProperties-maxProperties.json',
    supported: true,
    cases: [
      {
        description: 'object property count bounds (Validation §§6.5.1–6.5.2)',
        schema: { minProperties: 1, maxProperties: 2 },
        tests: [
          { description: 'within bounds passes', data: { a: 1 }, valid: true },
          { description: 'too few properties fails', data: {}, valid: false },
          { description: 'too many properties fails', data: { a: 1, b: 2, c: 3 }, valid: false },
          { description: 'non-object ignores property bounds', data: [], valid: true },
        ],
      },
    ],
  },
  {
    draft: 'draft2020-12',
    keyword: 'dependentRequired',
    file: 'dependentRequired.json',
    supported: true,
    cases: [
      {
        description: 'dependentRequired (Validation §6.5.4)',
        schema: {
          type: 'object',
          dependentRequired: {
            credit_card: ['billing_address'],
          },
        },
        tests: [
          {
            description: 'trigger absent passes',
            data: { name: 'ada' },
            valid: true,
          },
          {
            description: 'trigger present with dependency passes',
            data: { credit_card: '4111', billing_address: '123 Main' },
            valid: true,
          },
          {
            description: 'trigger present without dependency fails',
            data: { credit_card: '4111' },
            valid: false,
          },
        ],
      },
    ],
  },
  {
    draft: 'draft2020-12',
    keyword: 'if-then-else',
    file: 'if-then-else.json',
    supported: true,
    cases: [
      {
        description: 'conditional if/then/else (Core §§10.2.2.1–10.2.2.3)',
        schema: {
          if: { properties: { kind: { const: 'num' } }, required: ['kind'] },
          then: { properties: { val: { type: 'number' } }, required: ['val'] },
          else: { properties: { val: { type: 'string' } }, required: ['val'] },
        },
        tests: [
          { description: 'if true and then passes', data: { kind: 'num', val: 5 }, valid: true },
          {
            description: 'if true and then fails',
            data: { kind: 'num', val: 'five' },
            valid: false,
          },
          {
            description: 'if false and else passes',
            data: { kind: 'str', val: 'five' },
            valid: true,
          },
          { description: 'if false and else fails', data: { kind: 'str', val: 5 }, valid: false },
        ],
      },
      {
        description: 'then and else ignored without if',
        schema: {
          then: false,
          else: false,
        },
        tests: [{ description: 'passes when if is absent', data: 'anything', valid: true }],
      },
    ],
  },
  {
    draft: 'draft2020-12',
    keyword: 'contains',
    file: 'contains.json',
    supported: true,
    cases: [
      {
        description: 'contains with minContains and maxContains (Core §10.3.1.3)',
        schema: {
          type: 'array',
          contains: { type: 'integer', minimum: 5 },
          minContains: 2,
          maxContains: 3,
        },
        tests: [
          { description: 'two matches passes', data: [1, 5, 'x', 7], valid: true },
          { description: 'one match fails minContains', data: [1, 5, 2], valid: false },
          { description: 'four matches fails maxContains', data: [5, 6, 7, 8], valid: false },
        ],
      },
      {
        description: 'contains with minContains 0 allows zero matches',
        schema: {
          type: 'array',
          contains: { type: 'string' },
          minContains: 0,
        },
        tests: [
          { description: 'empty array passes when minContains is 0', data: [], valid: true },
          {
            description: 'no matching item passes when minContains is 0',
            data: [1, 2],
            valid: true,
          },
        ],
      },
    ],
  },
  {
    draft: 'draft2020-12',
    keyword: 'propertyNames',
    file: 'propertyNames.json',
    supported: true,
    cases: [
      {
        description: 'propertyNames validates all keys (Core §10.3.2.4)',
        schema: {
          type: 'object',
          propertyNames: { maxLength: 3 },
        },
        tests: [
          { description: 'short keys pass', data: { a: 1, abc: 2 }, valid: true },
          { description: 'long key fails', data: { a: 1, abcd: 2 }, valid: false },
        ],
      },
      {
        description: 'propertyNames false allows only empty object',
        schema: { propertyNames: false },
        tests: [
          { description: 'empty object passes', data: {}, valid: true },
          { description: 'non-empty object fails', data: { a: 1 }, valid: false },
        ],
      },
    ],
  },
  {
    draft: 'draft2020-12',
    keyword: 'format',
    file: 'format.json',
    supported: true,
    cases: [
      {
        description: 'uuid format (RFC 4122 / Validation §7.3.5)',
        schema: { type: 'string', format: 'uuid' },
        tests: [
          {
            description: 'valid lowercase uuid',
            data: '2eb8aa08-aa98-11ea-b4aa-73b441d16380',
            valid: true,
          },
          {
            description: 'valid uppercase uuid',
            data: '2EB8AA08-AA98-11EA-B4AA-73B441D16380',
            valid: true,
          },
          { description: 'invalid uuid string', data: 'not-a-uuid', valid: false },
          {
            description: 'wrong group length',
            data: '2eb8aa08-aa98-11ea-b4aa-73b441d1638',
            valid: false,
          },
        ],
      },
      {
        description: 'date-time format (RFC 3339)',
        schema: { type: 'string', format: 'date-time' },
        tests: [
          { description: 'valid UTC date-time', data: '2024-02-29T12:30:45.123Z', valid: true },
          { description: 'valid offset date-time', data: '2024-06-15t08:00:00+02:00', valid: true },
          { description: 'valid UTC leap second', data: '1990-12-31T23:59:60Z', valid: true },
          { description: 'non-leap-year Feb 29 fails', data: '2023-02-29T12:00:00Z', valid: false },
          { description: 'missing timezone fails', data: '2024-01-01T12:00:00', valid: false },
        ],
      },
      {
        description: 'ipv4 format (RFC 2673)',
        schema: { type: 'string', format: 'ipv4' },
        tests: [
          { description: 'valid ipv4', data: '192.168.0.1', valid: true },
          { description: 'octet > 255 fails', data: '192.168.0.256', valid: false },
          { description: 'leading zero fails', data: '192.168.01.1', valid: false },
        ],
      },
      {
        description: 'ipv6 format (RFC 4291)',
        schema: { type: 'string', format: 'ipv6' },
        tests: [
          { description: 'loopback ::1 is valid', data: '::1', valid: true },
          {
            description: 'full address is valid',
            data: '2001:0db8:85a3:0000:0000:8a2e:0370:7334',
            valid: true,
          },
          { description: 'ipv4-mapped ipv6 is valid', data: '::ffff:192.0.2.128', valid: true },
          { description: 'double :: fails', data: '1::2::3', valid: false },
          { description: 'zone id fails', data: 'fe80::1%eth0', valid: false },
        ],
      },
    ],
  },
];
