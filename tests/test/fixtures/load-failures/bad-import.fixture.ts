// A test file that cannot load. Run by tests/test/load-failures.test.ts.
import { describe, it } from 'fino:test/test';
// @ts-expect-error -- the unresolvable specifier is this fixture's purpose.
import { missing } from 'fino:no-such-module-exists';

describe('never runs', () => {
  it('never runs', (t) => t.ok(missing));
});
