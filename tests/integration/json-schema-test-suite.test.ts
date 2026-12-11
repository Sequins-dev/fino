/**
 * JSON Schema Draft 2020-12 Test Suite coverage for `fino:validate`.
 *
 * The fixture mirrors the upstream JSON Schema Test Suite shape and covers all
 * supported Draft 2020-12 keywords, edge cases, and regression scenarios. Any
 * explicitly out-of-scope keyword entries remain skipped with a documented
 * reason so TAP output is granular and auditable.
 */
import { describe, it } from 'fino:test/test';
import { safeParse } from 'fino:validate';
import {
  JSON_SCHEMA_TEST_SUITE_SUBSET,
  type JsonSchemaCase,
  type JsonSchemaExample,
  type JsonSchemaKeywordFile,
} from './fixtures/json-schema-test-suite-subset.ts';
interface TestContext {
  equal(actual: unknown, expected: unknown, message?: string): void;
}
function exampleName(testCase: JsonSchemaCase, example: JsonSchemaExample): string {
  return `${testCase.description} — ${example.description}`;
}
function assertExample(
  t: TestContext,
  keywordFile: JsonSchemaKeywordFile,
  testCase: JsonSchemaCase,
  example: JsonSchemaExample,
): void {
  const result = safeParse(testCase.schema as any, example.data);
  t.equal(
    result.success,
    example.valid,
    `${keywordFile.draft}/${keywordFile.file}: expected ${example.valid ? 'valid' : 'invalid'} for ${JSON.stringify(example.data)}`,
  );
}
describe('JSON Schema Test Suite subset — fino:validate', () => {
  it('documents every unsupported fixture with an explicit reason', (t) => {
    for (const keywordFile of JSON_SCHEMA_TEST_SUITE_SUBSET) {
      if (!keywordFile.supported) {
        t.ok(
          keywordFile.reason && keywordFile.reason.length > 0,
          `${keywordFile.keyword} has an out-of-scope reason`,
        );
      }
    }
  });
  for (const keywordFile of JSON_SCHEMA_TEST_SUITE_SUBSET) {
    describe(`${keywordFile.draft}/${keywordFile.file}`, () => {
      for (const testCase of keywordFile.cases) {
        for (const example of testCase.tests) {
          it(
            exampleName(testCase, example),
            { skip: keywordFile.supported ? false : keywordFile.reason },
            (t) => {
              assertExample(t, keywordFile, testCase, example);
            },
          );
        }
      }
    });
  }
});
