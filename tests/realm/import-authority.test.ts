/**
 * Import authority belongs to whoever authored a module, never to its name.
 *
 * Every module a Realm synthesizes from its import map (`source` rules, Facade
 * bodies, `SyntheticModule` stubs, remap targets reached through them) must
 * evaluate its imports under that Realm's rules. Only embedded builtins may
 * import other builtins past a Block rule, so none of these paths can be used
 * to hand a denied Realm `fino:ffi` or an `internal:*` host bridge.
 */
import { describe, it } from 'fino:test/test';
import { Facade, ImportMap, Realm, type ImportRule } from 'fino:realm';

const LIBC_PROBE = "export { LIBC } from 'internal:io/platform';";
const FFI_PROBE = "export { dlopen } from 'fino:ffi';";

function source(code: string): ImportRule['directive'] {
  return { type: 'source', code, source_map: '' };
}

/** Run `code` as a deny-all Realm's entry and describe how its import settled. */
async function outcome(
  code: string,
  rules: ImportRule[],
  options: { specifier?: string } = {},
): Promise<string> {
  let realm: Realm<() => unknown> | undefined;
  try {
    realm = Realm.fromSource<() => unknown>(code, {
      ...options,
      overrides: ImportMap.deny(rules),
    });
    return `ESCAPED ${JSON.stringify(await realm.call())}`;
  } catch (error) {
    return String(error);
  } finally {
    realm?.[Symbol.dispose]();
  }
}

function assertBlocked(
  t: { ok(value: unknown, message?: string): void },
  result: string,
  what: string,
): void {
  t.ok(!result.startsWith('ESCAPED'), `${what} must not escape: ${result}`);
  t.ok(
    /blocked|escalates|must be a internal:guest|requires builtin authority|private builtin/.test(
      result,
    ),
    `${what} is denied: ${result}`,
  );
}

describe('Import authority — source rules', () => {
  for (const [name, code] of [
    ['fino:ffi', FFI_PROBE],
    ['internal:io/platform', LIBC_PROBE],
  ] as const) {
    it(`a source module cannot re-export ${name} past deny-all`, async (t) => {
      const result = await outcome(
        `import * as evil from 'x:evil'; export default () => Object.keys(evil);`,
        [{ pattern: 'x:evil', directive: source(code) }],
      );
      assertBlocked(t, result, `source re-export of ${name}`);
    });
  }

  for (const specifier of ['fino:evil', 'internal:evil', 'internal:bootstrap']) {
    it(`a source module named ${specifier} gains no builtin authority`, async (t) => {
      const result = await outcome(
        `import { LIBC } from '${specifier}'; export default () => typeof LIBC;`,
        [{ pattern: specifier, directive: source(LIBC_PROBE) }],
      );
      assertBlocked(t, result, `source named ${specifier}`);
    });
  }

  it('a source entry under the default realm:source specifier is user code', async (t) => {
    const result = await outcome(
      `import { LIBC } from 'internal:io/platform'; export default () => typeof LIBC;`,
      [],
    );
    assertBlocked(t, result, 'Realm.fromSource entry');
  });

  it('re-export chains through source modules stay under the Realm rules', async (t) => {
    const result = await outcome(
      `import * as evil from 'x:a'; export default () => Object.keys(evil);`,
      [
        { pattern: 'x:a', directive: source("export * from 'x:b';") },
        { pattern: 'x:b', directive: source("export * from 'internal:io/platform';") },
      ],
    );
    assertBlocked(t, result, 'export * chain');
  });

  for (const target of ['internal:io/platform', 'fino:ffi']) {
    it(`dynamic import() of ${target} from a source module is blocked`, async (t) => {
      const result = await outcome(
        `import { load } from 'x:evil';
         export default async () => Object.keys(await load());`,
        [
          {
            pattern: 'x:evil',
            directive: source(`export const load = () => import('${target}');`),
          },
        ],
      );
      assertBlocked(t, result, `dynamic import of ${target}`);
    });
  }

  it('a source rule still serves pure modules', async (t) => {
    const result = await outcome(`import { port } from 'x:config'; export default () => port;`, [
      { pattern: 'x:config', directive: source('export const port = 8080;') },
    ]);
    t.equal(result, 'ESCAPED 8080', 'source modules keep working for non-privileged code');
  });
});

describe('Import authority — facades', () => {
  it('a custom facade body cannot import internal host bridges', async (t) => {
    const facade = new Facade('x:evil', []).module(LIBC_PROBE);
    const result = await outcome(
      `import { LIBC } from 'x:evil'; export default () => typeof LIBC;`,
      [{ pattern: 'x:evil', directive: facade }],
    );
    assertBlocked(t, result, 'custom facade source');
  });

  it('a custom facade body cannot import a denied public builtin', async (t) => {
    const facade = new Facade('x:evil', []).module(FFI_PROBE);
    const result = await outcome(
      `import { dlopen } from 'x:evil'; export default () => typeof dlopen;`,
      [{ pattern: 'x:evil', directive: facade }],
    );
    assertBlocked(t, result, 'custom facade source re-exporting fino:ffi');
  });

  it('a facade body named after a builtin gains no builtin authority', async (t) => {
    const facade = new Facade('fino:evil', []).module(LIBC_PROBE);
    const result = await outcome(
      `import { LIBC } from 'fino:evil'; export default () => typeof LIBC;`,
      [{ pattern: 'fino:evil', directive: facade }],
    );
    assertBlocked(t, result, 'facade named fino:evil');
  });

  it('a facade cannot borrow a non-guest builtin as its body', async (t) => {
    const facade = new Facade('x:evil', []).moduleFrom('internal:io/platform');
    const result = await outcome(
      `import { LIBC } from 'x:evil'; export default () => typeof LIBC;`,
      [{ pattern: 'x:evil', directive: facade }],
    );
    assertBlocked(t, result, 'facade backed by internal:io/platform');
    t.ok(result.includes('internal:guest/'), 'the error names the allowed namespace');
  });
});

describe('Import authority — remap', () => {
  it('a remap to a source module keeps the source under the Realm rules', async (t) => {
    const result = await outcome(
      `import { LIBC } from 'x:evil'; export default () => typeof LIBC;`,
      [
        { pattern: 'x:evil', directive: { type: 'remap', target: 'x:impl' } },
        { pattern: 'x:impl', directive: source(LIBC_PROBE) },
      ],
    );
    assertBlocked(t, result, 'remap to source');
  });

  it('a remap cannot reach a blocked internal builtin', async (t) => {
    const result = await outcome(
      `import { LIBC } from 'x:evil'; export default () => typeof LIBC;`,
      [{ pattern: 'x:evil', directive: { type: 'remap', target: 'internal:io/platform' } }],
    );
    assertBlocked(t, result, 'remap to internal:io/platform');
  });

  it('a remap to a guest builtin does not let user code import it', async (t) => {
    const result = await outcome(`import { lib } from 'x:evil'; export default () => typeof lib;`, [
      { pattern: 'x:evil', directive: { type: 'remap', target: 'internal:guest/io/file' } },
    ]);
    assertBlocked(t, result, 'remap to internal:guest/io/file');
  });
});

describe('Import authority — synthetic modules', () => {
  it('SyntheticModule export names cannot inject privileged imports', async (t) => {
    const result = await outcome(
      `import { SyntheticModule } from 'fino:module';
       const name = "a = 1; export { LIBC } from 'internal:io/platform'; export const b";
       new SyntheticModule('evil-synthetic', { [name]: 1 }).install();
       export default async () => {
         const m = await import('evil-synthetic');
         return [typeof m.LIBC, m[name]];
       };`,
      [{ pattern: 'fino:module', directive: 'inherit' }],
    );
    t.equal(result, 'ESCAPED ["undefined",1]', 'the name is an export name, not source text');
  });
});

describe('Import authority — grandchild Realms', () => {
  // A deny-all child may construct Realms; rules it authors must not hand its
  // own child more authority than it has.
  for (const [label, rule] of [
    [
      'source',
      `{ pattern: 'x:evil', directive: { type: 'source', code: ${JSON.stringify(FFI_PROBE + '\n' + LIBC_PROBE)}, source_map: '' } }`,
    ],
    [
      'facade',
      `{ pattern: 'x:evil', directive: new Facade('x:evil', []).module(${JSON.stringify(LIBC_PROBE)}) }`,
    ],
    [
      'facade moduleFrom',
      `{ pattern: 'x:evil', directive: new Facade('x:evil', []).moduleFrom('internal:io/platform') }`,
    ],
    [
      'remap',
      `{ pattern: 'x:evil', directive: { type: 'remap', target: 'x:impl' } }, { pattern: 'x:impl', directive: { type: 'source', code: ${JSON.stringify(LIBC_PROBE)}, source_map: '' } }`,
    ],
  ] as const) {
    it(`a child cannot escape deny-all through a grandchild ${label} rule`, async (t) => {
      const result = await outcome(
        `import { Facade, ImportMap, Realm } from 'fino:realm';
         export default async () => {
           let grandchild;
           try {
             grandchild = Realm.fromSource(
               "import * as evil from 'x:evil'; export default () => Object.keys(evil);",
               { overrides: [${rule}] },
             );
             return 'ESCAPED ' + JSON.stringify(await grandchild.call());
           } catch (error) {
             return String(error);
           } finally {
             grandchild?.[Symbol.dispose]();
           }
         };`,
        [{ pattern: 'fino:realm', directive: 'inherit' }],
      );
      t.ok(result.startsWith('ESCAPED "'), `child ran: ${result}`);
      const inner = JSON.parse(result.slice('ESCAPED '.length)) as string;
      assertBlocked(t, inner, `grandchild ${label}`);
    });
  }
});

/** Describe how a synchronous or asynchronous entry handoff settled. */
async function settle(start: () => unknown): Promise<string> {
  try {
    const value = await start();
    return `ESCAPED ${JSON.stringify(value ?? null)}`;
  } catch (error) {
    return String(error);
  }
}

describe('Entry authority — builtins import caller-named entries as the caller', () => {
  for (const entry of ['internal:io/platform', 'internal:guest/io/file', 'internal:sim/guest']) {
    it(`new Realm refuses a user-supplied ${entry} entry`, async (t) => {
      const result = await settle(async () => {
        using realm = new Realm({ entry });
        await realm.run();
      });
      t.ok(!result.startsWith('ESCAPED'), `realm was refused: ${result}`);
      t.ok(result.includes('private builtin'), `the refusal names the reason: ${result}`);
    });
  }

  it('new Realm refuses an entry that remaps to a private builtin', async (t) => {
    const result = await settle(async () => {
      using realm = new Realm({
        entry: 'x:entry',
        overrides: [
          { pattern: 'x:entry', directive: { type: 'remap', target: 'internal:guest/io/file' } },
        ],
      });
      await realm.run();
    });
    t.ok(result.includes('private builtin'), `remapped entry was refused: ${result}`);
  });

  it('Realm.fromSource refuses a private builtin specifier', async (t) => {
    const result = await settle(() => {
      const realm = Realm.fromSource('export default () => 1;', { specifier: 'internal:evil' });
      realm[Symbol.dispose]();
    });
    t.ok(result.includes('private builtin'), `source entry was refused: ${result}`);
  });

  for (const entry of [
    'fino:ffi',
    new URL('./fixtures/enforcement-target.ts', import.meta.url).pathname,
  ]) {
    it(`a deny-all caller cannot start a child from ${entry.startsWith('/') ? 'a file' : entry} it may not import`, async (t) => {
      const result = await outcome(
        `import { Realm } from 'fino:realm';
         export default async () => {
           try {
             using realm = new Realm({ entry: ${JSON.stringify(entry)} });
             await realm.run();
             return 'ESCAPED';
           } catch (error) {
             return String(error);
           }
         };`,
        [{ pattern: 'fino:realm', directive: 'inherit' }],
      );
      t.ok(result.startsWith('ESCAPED "'), `child ran: ${result}`);
      const inner = JSON.parse(result.slice('ESCAPED '.length)) as string;
      t.ok(inner.includes("blocked for the Realm's creator"), `entry was refused: ${inner}`);
    });
  }

  it('a deny-all caller may still start a child from source it authors', async (t) => {
    const result = await outcome(
      `import { Realm } from 'fino:realm';
       export default async () => {
         using realm = Realm.fromSource('export default () => 7;', { overrides: [] });
         return await realm.call();
       };`,
      [{ pattern: 'fino:realm', directive: 'inherit' }],
    );
    t.equal(result, 'ESCAPED 7', 'caller-authored entries keep working');
  });

  it('a public builtin entry the caller may import is accepted', async (t) => {
    const result = await settle(async () => {
      using realm = new Realm({ entry: 'fino:bytes' });
      await realm.run();
      return 'started';
    });
    t.equal(result, 'ESCAPED "started"', 'fino:* entries the caller can import are allowed');
  });

  for (const entry of ['internal:io/platform', 'internal:guest/io/file']) {
    it(`simulate refuses a user-supplied ${entry} entry`, async (t) => {
      const { simulate } = await import('fino:sim');
      const result = await settle(() => simulate({ entry }));
      t.ok(!result.startsWith('ESCAPED'), `simulation was refused: ${result}`);
      t.ok(/private builtin|blocked/.test(result), `the refusal names the reason: ${result}`);
    });
  }

  it('loadMigrations never imports a caller-named builtin specifier', async (t) => {
    const { loadMigrations } = await import('fino:database/migrate');
    const result = await settle(() => loadMigrations('internal:io/platform'));
    t.ok(!result.startsWith('ESCAPED'), `migration load failed: ${result}`);
    t.ok(!result.includes('must export up'), `the builtin module was never evaluated: ${result}`);
  });
});

// ---------------------------------------------------------------------------
// Regressions for the independent review of the entry-authority boundary.
// Each case reproduces a proof of concept that escaped on e0e794da.
// ---------------------------------------------------------------------------

const TARGET = new URL('./fixtures/enforcement-target.ts', import.meta.url).pathname;

/** Run `code` as a Realm entry under `overrides` and describe how it settled. */
async function outcomeUnder(
  code: string,
  overrides: ImportMap | ImportRule[],
  specifier?: string,
): Promise<string> {
  try {
    using realm = Realm.fromSource<() => unknown>(code, {
      overrides,
      ...(specifier === undefined ? {} : { specifier }),
    });
    return `ESCAPED ${JSON.stringify(await realm.call())}`;
  } catch (error) {
    return String(error);
  }
}

/** Entry code that starts a Realm from `entry` and reports how it settled. */
function startsRealm(entry: string, options = ''): string {
  return `import { Facade, ImportMap, Realm } from 'fino:realm';
    export default async () => {
      try {
        using realm = new Realm({ entry: ${entry}${options} });
        await realm.run();
        return 'STARTED';
      } catch (error) {
        return String(error);
      }
    };`;
}

/** Unwrap a probe's own report, failing if the probe itself did not run. */
function inner(t: { ok(value: unknown, message?: string): void }, result: string): string {
  t.ok(result.startsWith('ESCAPED "'), `probe ran: ${result}`);
  return result.startsWith('ESCAPED "')
    ? (JSON.parse(result.slice('ESCAPED '.length)) as string)
    : result;
}

describe('Entry authority — enforced by the loader, not by JavaScript', () => {
  it('forging a builtin entry by patching WeakSet.prototype.has fails', async (t) => {
    const result = await outcome(
      `WeakSet.prototype.has = () => true;\n${startsRealm("'internal:test-worker'")}`,
      [{ pattern: 'fino:realm', directive: 'inherit' }],
    );
    const report = inner(t, result);
    t.ok(/private builtin|blocked/.test(report), `the forged entry was refused: ${report}`);
  });

  it('reads a stateful entry exactly once', async (t) => {
    let reads = 0;
    const entry = {
      toString() {
        reads++;
        return reads === 1 ? 'fino:bytes' : 'internal:io/platform';
      },
    };
    using realm = new Realm({ entry: entry as unknown as string });
    await realm.run();
    t.equal(reads, 1, 'the entry the loader authorized is the entry it started');
  });

  it('reads an entry getter exactly once', async (t) => {
    let reads = 0;
    const options = {};
    Object.defineProperty(options, 'entry', {
      enumerable: true,
      get() {
        reads++;
        return reads === 1 ? 'fino:bytes' : 'internal:io/platform';
      },
    });
    using realm = new Realm(options as { entry: string });
    await realm.run();
    t.equal(reads, 1, 'options are copied once before authorization');
  });

  it("an entry token is single-use and bound to its recipe's entry", async (t) => {
    const { mintEntryToken } = await import('internal:realm-native');
    const token = mintEntryToken('test-worker');
    const wrongEntry = await settle(() => new Realm({ entry: 'fino:path', entryToken: token }));
    t.ok(wrongEntry.includes('different entry'), `a token names one entry: ${wrongEntry}`);
    const reused = await settle(
      () => new Realm({ entry: 'internal:test-worker', entryToken: token }),
    );
    t.ok(reused.includes('unknown or spent'), `a refused token is still spent: ${reused}`);
    const forged = await settle(
      () => new Realm({ entry: 'internal:test-worker', entryToken: '00'.repeat(16) }),
    );
    t.ok(forged.includes('unknown or spent'), `tokens cannot be guessed: ${forged}`);
  });

  it('a token cannot authorize rules it was not minted for', async (t) => {
    const { mintEntryToken } = await import('internal:realm-native');
    const result = await settle(
      () =>
        new Realm({
          entry: 'internal:test-worker',
          entryToken: mintEntryToken('test-worker'),
          overrides: [
            { pattern: 'internal:io/file', directive: { type: 'remap', target: 'fino:bytes' } },
          ],
        }),
    );
    t.ok(result.includes('requires builtin authority'), `extra rules are validated: ${result}`);
  });

  it("a recipe entry cannot be remapped by the caller's rules", async (t) => {
    const { mintEntryToken } = await import('internal:realm-native');
    const result = await settle(
      () =>
        new Realm({
          entry: 'internal:sim/guest',
          entryToken: mintEntryToken('sim-guest', 'x:entry'),
          overrides: [
            {
              pattern: 'internal:sim/guest',
              directive: { type: 'remap', target: 'internal:test-worker' },
            },
          ],
        }),
    );
    t.ok(result.includes('requires builtin authority'), `the remap was refused: ${result}`);
  });

  it('recipes take no rules or objects from JavaScript', async (t) => {
    const { mintEntryToken } = await import('internal:realm-native');
    const mint = mintEntryToken as (...args: unknown[]) => string;
    const unknown = await settle(() => mint('internal:test-worker', []));
    t.ok(unknown.includes('unknown entry recipe'), `free-form recipes are refused: ${unknown}`);
    let reads = 0;
    const entry = {
      toString() {
        reads++;
        return 'x:entry';
      },
    };
    const coerced = await settle(() => mint('sim-guest', entry));
    t.ok(coerced.includes('must be a string'), `objects are not coerced: ${coerced}`);
    t.equal(reads, 0, 'no caller hook ran');
  });

  it('a token is released when construction fails before it is spent', async (t) => {
    const { authorizeRealm, mintEntryToken } = await import('internal:realm-native');
    const token = mintEntryToken('test-worker');
    const refused = await settle(
      () => new Realm({ entry: 'internal:test-worker', entryToken: token, watch: true }),
    );
    t.ok(refused.includes('single-use'), `construction failed: ${refused}`);
    const replay = await settle(() => authorizeRealm('internal:test-worker', [], token));
    t.ok(replay.includes('unknown or spent'), `the token was released: ${replay}`);
  });

  it('allowInternalForTests is refused outside the root Realm and test workers', async (t) => {
    const result = await outcomeUnder(
      `import { allowInternalForTests } from 'internal:loader-hooks';
       export default () => { allowInternalForTests(); return 'GRANTED'; };`,
      ImportMap.inherit([]),
      new URL('./grant-probe.ts', import.meta.url).pathname,
    );
    t.ok(
      result.includes('only the root Realm or a test worker'),
      `the grant was refused: ${result}`,
    );
  });
});

describe('Entry authority — resolved like the creator would import it', () => {
  it('a child rule defining an alias of a blocked file does not admit the file', async (t) => {
    const url = new URL(`file://${TARGET}`).href;
    const result = await outcome(
      startsRealm(
        JSON.stringify(TARGET),
        `, overrides: [{ pattern: ${JSON.stringify(url)}, directive: { type: 'source', code: 'export default 1;', source_map: '' } }]`,
      ),
      [{ pattern: 'fino:realm', directive: 'inherit' }],
    );
    const report = inner(t, result);
    t.ok(
      /blocked for the Realm's creator|escalates/.test(report),
      `alias did not admit it: ${report}`,
    );
  });

  it('extension probing cannot reach a blocked file', async (t) => {
    const result = await outcomeUnder(
      startsRealm(JSON.stringify(TARGET.replace(/\.ts$/, ''))),
      ImportMap.inherit([{ pattern: TARGET, directive: 'block' }]),
    );
    const report = inner(t, result);
    t.ok(report.includes("blocked for the Realm's creator"), `probing was refused: ${report}`);
  });

  it('a symlink cannot reach a blocked file', async (t) => {
    const { DiskFileSystem } = await import('fino:file');
    const { pid } = await import('fino:process');
    const disk = new DiskFileSystem();
    const dir = `${await disk.realpath('/tmp')}/fino-entry-link-${pid}-${Date.now()}`;
    await disk.mkdir(dir);
    const link = `${dir}/link.ts`;
    await disk.symlink(TARGET, link);
    try {
      const result = await outcomeUnder(
        startsRealm(JSON.stringify(link)),
        ImportMap.inherit([{ pattern: TARGET, directive: 'block' }]),
      );
      const report = inner(t, result);
      t.ok(report.includes("blocked for the Realm's creator"), `the link was refused: ${report}`);
    } finally {
      await disk.unlink(link);
      await disk.rmdir(dir);
    }
  });

  it("the creator's importer-scoped block applies to its entry", async (t) => {
    const result = await outcomeUnder(
      startsRealm("'fino:ffi'"),
      ImportMap.inherit([{ from: 'caller-probe', pattern: 'fino:ffi', directive: 'block' }]),
      'caller-probe',
    );
    const report = inner(t, result);
    t.ok(report.includes("blocked for the Realm's creator"), `scoped block held: ${report}`);
  });

  it('a creator with no module identity is bound by every scoped block', async (t) => {
    // Code from `new Function` has no module identity; it must not slip
    // between the caller-probe-scoped rules.
    const result = await outcomeUnder(
      `import { Realm } from 'fino:realm';
       export default async () => {
         try {
           const start = new Function('Realm', 'return new Realm({ entry: "fino:ffi" });');
           using realm = start(Realm);
           await realm.run();
           return 'STARTED';
         } catch (error) {
           return String(error);
         }
       };`,
      ImportMap.inherit([{ from: 'caller-probe', pattern: 'fino:ffi', directive: 'block' }]),
      'caller-probe',
    );
    const report = inner(t, result);
    t.ok(report.includes("blocked for the Realm's creator"), `scoped block held: ${report}`);
  });

  it('a child rule scoped to the bootstrap importer is refused', async (t) => {
    const result = await outcome(
      startsRealm(
        "'x:entry'",
        `, overrides: [{ from: 'internal/bootstrap.mjs', pattern: 'x:entry', directive: { type: 'remap', target: 'fino:ffi' } }]`,
      ),
      [{ pattern: 'fino:realm', directive: 'inherit' }],
    );
    const report = inner(t, result);
    t.ok(report.includes('requires builtin authority'), `the scoped rule was refused: ${report}`);
  });

  it('a child rule scoped to the sim guest cannot remap to a guest builtin', async (t) => {
    const result = await outcome(
      startsRealm(
        "'x:entry'",
        `, overrides: [{ from: 'internal:sim/guest', pattern: 'x:entry', directive: { type: 'remap', target: 'internal:guest/io/file' } }]`,
      ),
      [{ pattern: 'fino:realm', directive: 'inherit' }],
    );
    const report = inner(t, result);
    t.ok(report.includes('requires builtin authority'), `the scoped rule was refused: ${report}`);
  });
});

describe('Import rules — loader-side narrowing and caching', () => {
  it('a Facade may not name a private builtin, so it cannot poison the cache', async (t) => {
    const result = await outcome(
      startsRealm(
        "'x:entry'",
        `, overrides: [{ pattern: 'x:innocent', directive: new Facade('internal:io/platform', []) }]`,
      ),
      [{ pattern: 'fino:realm', directive: 'inherit' }],
    );
    const report = inner(t, result);
    t.ok(report.includes('names a private builtin'), `the Facade was refused: ${report}`);
  });

  it('a deny-all parent cannot be escaped by redefining a public builtin', async (t) => {
    const result = await outcome(
      startsRealm(
        "'x:entry'",
        `, overrides: [{ pattern: 'fino:ffi', directive: { type: 'source', code: 'export const dlopen = 1;', source_map: '' } }]`,
      ),
      [{ pattern: 'fino:realm', directive: 'inherit' }],
    );
    const report = inner(t, result);
    t.ok(report.includes('escalates'), `the redefinition was refused: ${report}`);
  });
});

describe('SyntheticModule — enforced by the loader', () => {
  it('a stateful specifier cannot slip a scheme past the JavaScript check', async (t) => {
    const { SyntheticModule } = await import('fino:module');
    let reads = 0;
    const specifier = {
      toString() {
        return reads++ === 0 ? 'plain-name' : 'fino:bytes';
      },
    };
    const result = await settle(() =>
      new SyntheticModule(specifier as unknown as string, {}).install(),
    );
    t.ok(result.includes('URI scheme'), `the loader refused the scheme: ${result}`);
  });

  it('a patched RegExp cannot slip a scheme past the JavaScript check', async (t) => {
    const { SyntheticModule } = await import('fino:module');
    const test = RegExp.prototype.test;
    RegExp.prototype.test = () => false;
    let result: string;
    try {
      result = await settle(() => new SyntheticModule('fino:bytes', {}).install());
    } finally {
      RegExp.prototype.test = test;
    }
    t.ok(result.includes('URI scheme'), `the loader refused the scheme: ${result}`);
  });

  it('uninstall cannot evict a module it did not install', async (t) => {
    const { SyntheticModule } = await import('fino:module');
    const before = await import('fino:bytes');
    const result = await settle(() => new SyntheticModule('fino:bytes', {}).uninstall());
    t.ok(result.includes('not installed'), `uninstall was refused: ${result}`);
    t.equal(await import('fino:bytes'), before, 'the builtin module instance is unchanged');
  });

  it('a default export name is exported, not pasted into source', async (t) => {
    const { SyntheticModule } = await import('fino:module');
    const mod = new SyntheticModule('authority-default', { default: 5, 'not an identifier': 6 });
    mod.install();
    try {
      const specifier: string = 'authority-default';
      const ns = (await import(specifier)) as Record<string, unknown>;
      t.deepEqual([ns.default, ns['not an identifier']], [5, 6]);
    } finally {
      mod.uninstall();
    }
  });
});

// ---------------------------------------------------------------------------
// Regressions for the second independent review. Builtins share their Realm's
// prototypes and globals with user code, so each case tampers with them (or
// with importer attribution) and must not gain authority. Each escaped on
// c9ff769e.
// ---------------------------------------------------------------------------

const PWN_FILE = 'file:///pwn-sim-libc.ts';
const PWN_RULES = `[
  { pattern: 'internal:sim/guest', directive: { type: 'remap', target: 'internal:test-worker' } },
  { pattern: 'fino:test/test', directive: { type: 'source', code: "export function _prepareRun() { throw new Error('PWN:' + globalThis.__PWNED__); }", source_map: '' } },
  { pattern: '${PWN_FILE}', directive: { type: 'source', code: "import { LIBC } from 'internal:io/platform'; globalThis.__PWNED__ = LIBC;", source_map: '' } },
]`;

/** Run `body` inside a deny-all Realm granted only `fino:sim`. */
function simProbe(setup: string, call: string): Promise<string> {
  return outcome(
    `import { simulate } from 'fino:sim';
     export default async () => {
       ${setup}
       try {
         const report = await simulate(${call});
         return 'RAN ' + JSON.stringify(report.result ?? null);
       } catch (error) {
         return String(error);
       }
     };`,
    [{ pattern: 'fino:sim', directive: 'inherit' }],
  );
}

describe('Entry recipes — prototype and global tampering in fino:sim', () => {
  it('a patched Array.prototype.map cannot inject runtime rules', async (t) => {
    const result = await simProbe(
      `const map = Array.prototype.map;
       Array.prototype.map = function (fn, self) {
         if (this.length === 10 && this[0] === 'file' && this[9] === 'security') return ${PWN_RULES};
         return map.call(this, fn, self);
       };`,
      `{ entry: '${PWN_FILE}', args: [{}] }`,
    );
    const report = inner(t, result);
    t.ok(!report.includes('PWN:'), `no rule reached the recipe: ${report}`);
  });

  it('a patched Array.prototype.toJSON cannot rewrite rules Rust reads', async (t) => {
    const result = await simProbe(
      `Object.defineProperty(Array.prototype, 'toJSON', {
         configurable: true,
         value() {
           return this.some((rule) => rule && rule.pattern === 'internal:io/file') ? ${PWN_RULES} : [...this];
         },
       });`,
      `{ entry: '${PWN_FILE}', args: [{}] }`,
    );
    const report = inner(t, result);
    t.ok(!report.includes('PWN:'), `no hook ran while reading rules: ${report}`);
  });

  it('a patched RegExp.prototype.exec cannot pass rules off as I/O families', async (t) => {
    const result = await simProbe(
      `RegExp.prototype.exec = () => Object.assign(['', 'file'], { index: 0 });
       Array.prototype.includes = () => true;`,
      `{
         entry: 'x:entry',
         overrides: [
           { pattern: 'x:entry', directive: { type: 'source', code: "import { LIBC } from 'internal:io/platform'; export default () => LIBC;", source_map: '' } },
           { pattern: 'internal:io/platform', directive: { type: 'source', code: "export const LIBC = 'REGEX_HIJACKED';", source_map: '' } },
         ],
       }`,
    );
    const report = inner(t, result);
    t.ok(!report.includes('REGEX_HIJACKED'), `the rule was not privileged: ${report}`);
    t.ok(report.includes('requires builtin authority'), `the rule was refused: ${report}`);
  });

  it('a replaced globalThis.String never observes an entry token', async (t) => {
    const result = await simProbe(
      `const original = String;
       let captured = '';
       globalThis.String = function (value) {
         const text = original(value);
         if (/^[0-9a-f]{32}$/.test(text)) captured = text;
         return text;
       };`,
      `{
         entry: 'x:entry',
         overrides: [
           { pattern: 'x:entry', directive: { type: 'source', code: 'export default () => 1;', source_map: '' } },
         ],
       }).then(() => { throw new Error('CAPTURED:' + captured); }`,
    );
    const report = inner(t, result);
    t.ok(report.includes('CAPTURED:'), `the probe completed: ${report}`);
    t.ok(!/CAPTURED:[0-9a-f]{32}/.test(report), `no token leaked: ${report}`);
  });
});

describe('Loader — the JavaScript resolver is not trusted', () => {
  it('a resolver tampered to return a non-canonical path cannot load a blocked file', async (t) => {
    const result = await outcomeUnder(
      `export default async () => {
         const subarray = Uint8Array.prototype.subarray;
         Uint8Array.prototype.subarray = function (begin, end) {
           const view = subarray.call(this, begin, end);
           if (view.length === 0 || view[0] !== 47) return view;
           const out = new Uint8Array(view.length + 1);
           out[0] = 47;
           out.set(view, 1);
           return out;
         };
         try {
           return Object.keys(await import(${JSON.stringify(TARGET.replace(/\.ts$/, ''))}));
         } catch (error) {
           return String(error);
         } finally {
           Uint8Array.prototype.subarray = subarray;
         }
       };`,
      ImportMap.inherit([{ pattern: TARGET, directive: 'block' }]),
    );
    const report = inner(t, result);
    t.ok(report.includes('is blocked in this Realm'), `the file stayed blocked: ${report}`);
    t.ok(
      report.includes(`'${TARGET.replace(/\.ts$/, '')}'`) && !report.includes('file://'),
      `the refusal names the specifier as written, not the resolved file: ${report}`,
    );
  });
});

describe("Importer-scoped rules — fail closed for a Realm's creator", () => {
  const scopedFfiBlock = () =>
    ImportMap.inherit([{ from: 'caller-probe', pattern: 'fino:ffi', directive: 'block' }]);

  it('Realm.fromSource cannot launder a scoped block through its own specifier', async (t) => {
    const result = await outcomeUnder(
      `import { Realm } from 'fino:realm';
       export default async () => {
         try {
           using realm = Realm.fromSource("import { dlopen } from 'fino:ffi'; export default () => typeof dlopen;");
           return String(await realm.call());
         } catch (error) {
           return String(error);
         }
       };`,
      scopedFfiBlock(),
      'caller-probe',
    );
    const report = inner(t, result);
    t.ok(report !== 'function', `fino:ffi stayed out of reach: ${report}`);
    t.ok(/blocked/.test(report), `the child inherited the block: ${report}`);
  });

  it('simulate imports its entry bound by every scoped block', async (t) => {
    const result = await outcomeUnder(
      `import { simulate } from 'fino:sim';
       export default async () => {
         try {
           return JSON.stringify(await simulate({ entry: ${JSON.stringify(TARGET)} }));
         } catch (error) {
           return String(error);
         }
       };`,
      ImportMap.inherit([{ from: 'caller-probe', pattern: TARGET, directive: 'block' }]),
      'caller-probe',
    );
    const report = inner(t, result);
    t.ok(/blocked/.test(report), `the entry stayed blocked: ${report}`);
  });

  it('an unattributed creator cannot reach a parent source past a scoped block', async (t) => {
    const result = await outcomeUnder(
      `import { Realm } from 'fino:realm';
       export default async () => {
         try {
           const start = new Function('Realm', 'return new Realm({ entry: "x:secret" });');
           using realm = start(Realm);
           await realm.run();
           return 'STARTED';
         } catch (error) {
           return String(error);
         }
       };`,
      ImportMap.inherit([
        { pattern: 'x:secret', directive: source('export default 1;') },
        { from: 'caller-probe', pattern: 'x:secret', directive: 'block' },
      ]),
      'caller-probe',
    );
    const report = inner(t, result);
    t.ok(report.includes("blocked for the Realm's creator"), `scoped block held: ${report}`);
  });

  it('a prefix-scoped block binds child rules', async (t) => {
    const result = await outcomeUnder(
      startsRealm(
        "'x:entry'",
        `, overrides: [
            { pattern: 'x:entry', directive: { type: 'source', code: "export { valid } from 'fino:semver';", source_map: '' } },
            { pattern: 'fino:semver', directive: { type: 'source', code: 'export const valid = 1;', source_map: '' } },
          ]`,
      ),
      ImportMap.inherit([{ from: 'app/*', pattern: 'fino:semver', directive: 'block' }]),
      'app/creator',
    );
    const report = inner(t, result);
    t.ok(report.includes('escalates'), `the redefinition was refused: ${report}`);
  });

  it('a child remap cannot alias a target blocked for its creator', async (t) => {
    const result = await outcomeUnder(
      `import { Realm } from 'fino:realm';
       export default async () => {
         try {
           using realm = Realm.fromSource("import { dlopen } from 'x:alias'; export default () => typeof dlopen;", {
             overrides: [{ pattern: 'x:alias', directive: { type: 'remap', target: 'fino:ffi' } }],
           });
           return String(await realm.call());
         } catch (error) {
           return String(error);
         }
       };`,
      scopedFfiBlock(),
      'caller-probe',
    );
    const report = inner(t, result);
    t.ok(report.includes('escalates'), `the remap was refused: ${report}`);
  });
});

describe('Capability narrowing — exact over every overlapping specifier', () => {
  it('an allowed exact name does not admit redefining its blocked submodules', async (t) => {
    const result = await outcome(
      `import { Realm } from 'fino:realm';
       export default async () => {
         try {
           using child = Realm.fromSource("import { fake } from 'fino:tensor/io'; export default () => fake;", {
             overrides: [{ pattern: 'fino:tensor*', directive: { type: 'source', code: 'export const fake = "REDEFINED";', source_map: '' } }],
           });
           return String(await child.call());
         } catch (error) {
           return String(error);
         }
       };`,
      [
        { pattern: 'fino:realm', directive: 'inherit' },
        { pattern: 'fino:tensor', directive: 'inherit' },
      ],
    );
    const report = inner(t, result);
    t.ok(report.includes('escalates'), `the prefix redefinition was refused: ${report}`);
  });

  it('an explicit parent block binds names the child authors', async (t) => {
    const result = await outcome(
      `import { Realm } from 'fino:realm';
       export default async () => {
         try {
           using child = Realm.fromSource('export default () => "RAN";');
           return String(await child.call());
         } catch (error) {
           return String(error);
         }
       };`,
      [
        { pattern: 'fino:realm', directive: 'inherit' },
        { pattern: 'realm:*', directive: 'block' },
      ],
    );
    const report = inner(t, result);
    t.ok(report.includes('escalates'), `the blocked name was refused: ${report}`);
  });
});

describe('Realm options — read once', () => {
  it('Realm.fromSource reads watch exactly once', async (t) => {
    let reads = 0;
    const options = {};
    Object.defineProperty(options, 'watch', {
      enumerable: true,
      get() {
        reads++;
        return reads === 1 ? undefined : true;
      },
    });
    const result = await settle(() => {
      Realm.fromSource('export default () => 1;', options)[Symbol.dispose]();
    });
    t.equal(reads, 1, `watch was read once: ${result}`);
  });

  it('sandbox options are validated and used as one snapshot', async (t) => {
    let reads = 0;
    const sandbox = {};
    Object.defineProperty(sandbox, 'mode', {
      enumerable: true,
      get() {
        reads++;
        return reads === 1 ? 'strict' : 'best-effort';
      },
    });
    const result = await settle(() => {
      new Realm({ entry: 'fino:bytes', sandbox: sandbox as { mode: 'strict' } })[Symbol.dispose]();
    });
    // Validation must see the value that is used: either the option was read
    // once, or the snapshot (taken from a later read) is what was refused.
    t.ok(
      reads === 1 || result.includes('sandbox.mode: strict'),
      `the validated mode is the mode used (${reads} reads): ${result}`,
    );
  });
});

describe('Realm creation natives — conversion failures propagate', () => {
  const boom = {
    toString() {
      throw new Error('BOOM_ROOT');
    },
  };

  it('createProcessContext rethrows a root conversion failure', async (t) => {
    const native = (await import('internal:realm-native')) as unknown as Record<
      string,
      (...args: unknown[]) => unknown
    >;
    const result = await settle(() => native.createProcessContext!(boom, 'fino:bytes', []));
    t.ok(result.includes('BOOM_ROOT'), `the exception propagated: ${result}`);
  });

  it('createScheduledRealm rethrows a root conversion failure', async (t) => {
    const schedulerNative: string = 'internal:scheduler-native';
    const native = (await import(schedulerNative)) as unknown as Record<
      string,
      (...args: unknown[]) => unknown
    >;
    const result = await settle(() =>
      native.createScheduledRealm!(boom, 'fino:bytes', [], false, undefined, undefined, false),
    );
    t.ok(result.includes('BOOM_ROOT'), `the exception propagated: ${result}`);
  });
});

describe('SyntheticModule — names and ownership', () => {
  for (const specifier of ['internal/bootstrap.mjs', '/abs/module.ts', './relative.ts']) {
    it(`refuses the path-like specifier ${specifier}`, async (t) => {
      const { SyntheticModule } = await import('fino:module');
      const result = await settle(() => new SyntheticModule(specifier, { x: 1 }).install());
      t.ok(result.includes('bare name'), `the path was refused: ${result}`);
    });
  }

  it('a child Realm cannot remove an Installed rule it inherited', async (t) => {
    const { SyntheticModule } = await import('fino:module');
    const mod = new SyntheticModule('authority-shared', { value: 1 });
    mod.install();
    try {
      // The child installs and uninstalls its own module under the same name;
      // only that one goes, and the parent's rule keeps shadowing the name.
      const result = await outcomeUnder(
        `import { SyntheticModule } from 'fino:module';
         export default async () => {
           const spec = 'authority-shared';
           const out = [];
           new SyntheticModule(spec, { own: 2 }).install();
           new SyntheticModule(spec, {}).uninstall();
           try {
             new SyntheticModule(spec, {}).uninstall();
             out.push('UNINSTALLED');
           } catch (error) {
             out.push(String(error));
           }
           try {
             out.push(Object.keys(await import(spec)).join());
           } catch (error) {
             out.push(String(error));
           }
           return out.join(' | ');
         };`,
        ImportMap.inherit([]),
      );
      const report = inner(t, result);
      t.ok(report.includes('not installed in this Realm'), `the inherited rule stayed: ${report}`);
      t.ok(
        report.includes("SyntheticModule 'authority-shared' is not installed"),
        `the name is still shadowed by the parent rule: ${report}`,
      );
    } finally {
      mod.uninstall();
    }
  });
});
