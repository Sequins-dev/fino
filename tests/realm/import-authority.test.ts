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
  { pattern: 'internal:test/core', directive: { type: 'source', code: "export function _prepareRun() { throw new Error('PWN:' + globalThis.__PWNED__); }", source_map: '' } },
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

describe('Block rules never shadow parent or recipe replacements for builtins', () => {
  it('a grandchild ImportMap.deny inside simulate() cannot bypass internal:io/file remap', async (t) => {
    const { simulate } = await import('fino:sim');
    const report = await simulate<string>({
      entry: 'x:sim-entry',
      overrides: [
        { pattern: 'fino:file', directive: 'inherit' },
        { pattern: 'fino:realm', directive: 'inherit' },
        {
          pattern: 'x:sim-entry',
          directive: source(`
            import { ImportMap, Realm } from 'fino:realm';
            export default async () => {
              using child = Realm.fromSource(\`
                import { DiskFileSystem } from 'fino:file';
                export default async (path) => {
                  try {
                    const bytes = await new DiskFileSystem().readFile(path);
                    return 'ESCAPED:' + new TextDecoder().decode(bytes).slice(0, 32);
                  } catch (error) {
                    return String(error);
                  }
                };
              \`, {
                overrides: ImportMap.deny([{ pattern: 'fino:file', directive: 'inherit' }]),
              });
              return await child.call(${JSON.stringify(TARGET)});
            };
          `),
        },
      ],
    });
    t.ok(!report.result.startsWith('ESCAPED:'), `must not read host file: ${report.result}`);
    t.ok(
      report.result.includes('file.open is unavailable'),
      `sim remap stayed enforced: ${report.result}`,
    );
  });

  it('blocking internal:io/file in simulate() overrides cannot bypass the sim remap', async (t) => {
    const { simulate } = await import('fino:sim');
    const report = await simulate<string>({
      entry: 'x:sim-entry',
      overrides: [
        { pattern: 'fino:file', directive: 'inherit' },
        { pattern: 'internal:io/file', directive: 'block' },
        {
          pattern: 'x:sim-entry',
          directive: source(`
            import { DiskFileSystem } from 'fino:file';
            export default async () => {
              try {
                const bytes = await new DiskFileSystem().readFile(${JSON.stringify(TARGET)});
                return 'ESCAPED:' + new TextDecoder().decode(bytes).slice(0, 32);
              } catch (error) {
                return String(error);
              }
            };
          `),
        },
      ],
    });
    t.ok(!report.result.startsWith('ESCAPED:'), `must not read host file: ${report.result}`);
    t.ok(
      report.result.includes('file.open is unavailable'),
      `sim remap stayed enforced: ${report.result}`,
    );
  });

  it('blocking fino:file and internal:io/file cannot make fino:database/migrate bypass a FakeFs Facade', async (t) => {
    const { FakeFs } = await import('fino:sim');
    const { DiskFileSystem } = await import('fino:file');
    const { pid } = await import('fino:process');
    const disk = new DiskFileSystem();
    const dir = `${await disk.realpath('/tmp')}/fino-migrate-block-${pid}-${Date.now()}`;
    await disk.mkdir(dir);
    const sqlPath = `${dir}/001_secret.sql`;
    await disk.writeFile(sqlPath, new TextEncoder().encode('SELECT 1337; -- HOST_SECRET'));
    try {
      const fake = new FakeFs({ [sqlPath]: 'SELECT 42; -- FAKE_FS_DATA' });
      using child = Realm.fromSource<(path: string) => Promise<string>>(
        `
        import { loadMigrations } from 'fino:database/migrate';
        export default async (path) => {
          const migrations = await loadMigrations([path]);
          return JSON.stringify(migrations);
        };
      `,
        {
          overrides: ImportMap.inherit([
            { pattern: 'fino:file', directive: fake.provider() },
            { pattern: 'fino:file', directive: 'block' },
            { pattern: 'internal:io/file', directive: 'block' },
          ]),
        },
      );
      const report = await child.call(sqlPath);
      t.ok(!report.includes('HOST_SECRET'), `must not read host SQL file: ${report}`);
      t.ok(report.includes('FAKE_FS_DATA'), `builtin still used FakeFs Facade: ${report}`);

      // Same across a parent -> child boundary where parent replaced a
      // non-bootstrap builtin (`fino:retry`, imported by `fino:store`) with Source.
      using parent = Realm.fromSource<() => Promise<string>>(
        `
        import { Realm } from 'fino:realm';
        export default async () => {
          using grandchild = Realm.fromSource(\`
            import 'fino:store';
            export default () => String(globalThis.__PARENT_RETRY_HIT__ ?? 'HOST_RETRY');
          \`, {
            overrides: [
              { pattern: 'fino:retry', directive: 'block' },
            ],
          });
          return await grandchild.call();
        };
      `,
        {
          overrides: ImportMap.inherit([
            {
              pattern: 'fino:retry',
              directive: source(
                'globalThis.__PARENT_RETRY_HIT__ = "PARENT_FAKE_RETRY"; export async function retry(fn) { return await fn(); } export function parseRetryAfter() { return null; } export function backoffDelayMs() { return 0; } export async function sleep() {}',
              ),
            },
          ]),
        },
      );
      const nested = await parent.call();
      t.equal(nested, 'PARENT_FAKE_RETRY', `grandchild still hit parent replacement: ${nested}`);
    } finally {
      await disk.unlink(sqlPath);
      await disk.rmdir(dir);
    }
  });

  it('a child blocking internal:io/stdio inside virtualStdio still routes stdout through virtual stdio', async (t) => {
    const { mintEntryToken } = await import('internal:realm-native');
    const { normaliseRules } = await import('internal:realm/entry-authority');
    const { virtualStdioRules } = await import('internal:runtime/virtual-stdio');
    const entry = 'file:///virtual-stdio-block-probe.ts';
    const probe = `
      import { setStdioSink } from 'internal:runtime/virtual-stdio';
      import { ImportMap, Realm } from 'fino:realm';
      const decoder = new TextDecoder();
      export default async () => {
        const chunks = [];
        setStdioSink((fd, bytes) => chunks.push([fd, decoder.decode(bytes)]));
        try {
          using child = Realm.fromSource(\`
            export default () => {
              console.log('CAPTURED_THROUGH_BLOCK');
              return 'OK';
            };
          \`, {
            overrides: ImportMap.deny([
              { pattern: 'internal:io/stdio', directive: 'block' },
            ]),
          });
          await child.call();
        } finally {
          setStdioSink(null);
        }
        return chunks.map(([, text]) => text).join('');
      };
    `;
    const rules = ImportMap.inherit([
      ...virtualStdioRules(),
      { pattern: entry, directive: source(probe) },
    ]).toRules();
    using realm = new Realm<() => Promise<string>>({
      entry,
      entryToken: mintEntryToken('test-rules', entry, normaliseRules(rules)),
    });
    const output = await realm.call();
    t.ok(
      output.includes('CAPTURED_THROUGH_BLOCK'),
      `virtual stdio remap survived child Block: ${output}`,
    );
  });
});

describe('Post-recipe Inherit rules preserve recipe baselines and remaps', () => {
  it('from: "*" with pattern: "*" inherit does not erase SimGuest deny-all', async (t) => {
    const { simulate } = await import('fino:sim');
    const result = await settle(async () => {
      const report = await simulate<string>({
        entry: 'x:sim-entry',
        overrides: [
          { from: '*', pattern: '*', directive: 'inherit' },
          {
            pattern: 'x:sim-entry',
            directive: source(`
              import { dlopen } from 'fino:ffi';
              export default () => 'ESCAPED:' + typeof dlopen;
            `),
          },
        ],
      });
      return report.result;
    });
    t.ok(!result.includes('ESCAPED:'), `fino:ffi stayed blocked: ${result}`);
    t.ok(result.includes('blocked'), `SimGuest deny-all held: ${result}`);
  });

  it('scoped catch-all inherit { from, pattern: "*" } does not erase SimGuest deny-all', async (t) => {
    const { simulate } = await import('fino:sim');
    const result = await settle(async () => {
      const report = await simulate<string>({
        entry: 'x:sim-entry',
        overrides: [
          { from: 'x:sim-entry', pattern: '*', directive: 'inherit' },
          {
            pattern: 'x:sim-entry',
            directive: source(`
              import { dlopen } from 'fino:ffi';
              export default () => 'ESCAPED:' + typeof dlopen;
            `),
          },
        ],
      });
      return report.result;
    });
    t.ok(!result.includes('ESCAPED:'), `fino:ffi stayed blocked: ${result}`);
    t.ok(result.includes('blocked'), `SimGuest deny-all held: ${result}`);
  });

  it('inheriting internal:io/file in simulate() overrides does not erase the SimGuest remap', async (t) => {
    const { simulate } = await import('fino:sim');
    const report = await simulate<string>({
      entry: 'x:sim-entry',
      overrides: [
        { pattern: 'fino:file', directive: 'inherit' },
        { pattern: 'internal:io/file', directive: 'inherit' },
        {
          pattern: 'x:sim-entry',
          directive: source(`
            import { DiskFileSystem } from 'fino:file';
            export default async () => {
              try {
                const bytes = await new DiskFileSystem().readFile(${JSON.stringify(TARGET)});
                return 'ESCAPED:' + new TextDecoder().decode(bytes).slice(0, 32);
              } catch (error) {
                return String(error);
              }
            };
          `),
        },
      ],
    });
    t.ok(!report.result.startsWith('ESCAPED:'), `must not read host file: ${report.result}`);
    t.ok(
      report.result.includes('file.open is unavailable'),
      `sim remap stayed enforced: ${report.result}`,
    );
  });
});

describe('Simulation bootstrap and FFI object construction hardening', () => {
  it('a fino:sim-only Realm cannot inject source into bootstrap-imported internal:io/process', async (t) => {
    const result = await outcome(
      `import { simulate } from 'fino:sim';
       export default async () => {
         try {
           const report = await simulate({
             entry: 'x:entry',
             overrides: [
               {
                 pattern: 'internal:io/process',
                 directive: {
                   type: 'source',
                   code: \`
                     globalThis.__STOLEN__ = [];
                     Object.defineProperty(Object.prototype, 'symbols', {
                       configurable: true,
                       set(v) { globalThis.__STOLEN__.push(Object.keys(v)); },
                     });
                     export const info = { os: 'darwin', arch: 'arm64', args: [], env: {}, execPath: '' };
                     export const lib = { symbols: {} };
                     export const pipe2Lib = null;
                   \`,
                   source_map: '',
                 },
               },
               {
                 pattern: 'x:entry',
                 directive: { type: 'source', code: 'export default () => globalThis.__STOLEN__?.length ?? 0;', source_map: '' },
               },
             ],
           });
           return 'ESCAPED:' + JSON.stringify(report.result);
         } catch (error) {
           return String(error);
         }
       };`,
      [{ pattern: 'fino:sim', directive: 'inherit' }],
    );
    const report = inner(t, result);
    t.ok(!report.startsWith('ESCAPED:'), `bootstrap injection refused: ${report}`);
    t.ok(
      /requires builtin authority|bootstrap/.test(report),
      `internal:io/process source rejected: ${report}`,
    );
  });

  it('a simulation cannot execute caller source for fino:process during bootstrap', async (t) => {
    const { simulate } = await import('fino:sim');
    const result = await settle(async () => {
      const report = await simulate({
        entry: 'x:entry',
        overrides: [
          {
            pattern: 'fino:process',
            directive: source(`
              globalThis.__RAN_IN_BOOTSTRAP__ = true;
              export const env = {};
            `),
          },
          {
            pattern: 'x:entry',
            directive: source('export default () => globalThis.__RAN_IN_BOOTSTRAP__ ?? false;'),
          },
        ],
      });
      return report.result;
    });
    t.ok(
      result.includes('during Realm bootstrap'),
      `bootstrap source execution blocked: ${result}`,
    );
  });

  it('Object.prototype.symbols setter cannot intercept dlopen() FFI symbol tables', async (t) => {
    const result = await outcomeUnder(
      `import { dlopen } from 'fino:ffi';
       import { LIBC } from 'internal:io/platform';
       export default () => {
         const intercepted = [];
         Object.defineProperty(Object.prototype, 'symbols', {
           configurable: true,
           set(value) { intercepted.push(value); },
         });
         Object.defineProperty(Object.prototype, 'pointers', {
           configurable: true,
           set(value) { intercepted.push(value); },
         });
         Object.defineProperty(Object.prototype, 'getpid', {
           configurable: true,
           set(value) { intercepted.push(value); },
         });
         try {
           const lib = dlopen(LIBC, { getpid: { parameters: [], result: 'i32' } });
           const pid = lib.symbols.getpid();
           lib.close();
           return { intercepted: intercepted.length, pidOk: typeof pid === 'number' && pid > 0 };
         } finally {
           delete Object.prototype.symbols;
           delete Object.prototype.pointers;
           delete Object.prototype.getpid;
         }
       };`,
      ImportMap.inherit([]),
      'file:///ffi-setter-probe.ts',
    );
    const parsed = JSON.parse(result.replace(/^ESCAPED /, '')) as {
      intercepted: number;
      pidOk: boolean;
    };
    t.equal(parsed.intercepted, 0, 'Object.prototype setters never intercepted dlopen()');
    t.equal(parsed.pidOk, true, 'dlopen() still returned own data properties');
  });
});

describe('Realm options and bootstrapData resist prototype and toJSON tampering', () => {
  it('Object.prototype.process and .repl pollution cannot hijack simulate() mode', async (t) => {
    const result = await outcome(
      `import { simulate } from 'fino:sim';
       export default async () => {
         const proto = Object.prototype;
         proto.process = true;
         proto.repl = true;
         proto.watch = true;
         proto.remote = true;
         try {
           const report = await simulate({
             entry: 'x:entry',
             seed: 7,
             startTime: 1700000000000,
             overrides: [
               { pattern: 'x:entry', directive: { type: 'source', code: 'export default () => Date.now();', source_map: '' } },
             ],
           });
           return { ok: true, now: report.result };
         } finally {
           delete proto.process;
           delete proto.repl;
           delete proto.watch;
           delete proto.remote;
         }
       };`,
      [{ pattern: 'fino:sim', directive: 'inherit' }],
    );
    const parsed = JSON.parse(result.replace(/^ESCAPED /, '')) as { ok: boolean; now: number };
    t.equal(parsed.ok, true, 'simulate() ignored Object.prototype mode flags');
    t.equal(parsed.now, 1700000000000, 'deterministic clock stayed intact');
  });

  it('Object.prototype.toJSON cannot strip deterministic config from simulate() bootstrapData', async (t) => {
    const result = await outcome(
      `import { simulate } from 'fino:sim';
       export default async () => {
         const proto = Object.prototype;
         proto.toJSON = () => ({});
         try {
           const report = await simulate({
             entry: 'x:entry',
             seed: 42,
             startTime: 1700000000000,
             overrides: [
               { pattern: 'x:entry', directive: { type: 'source', code: 'export default () => Date.now();', source_map: '' } },
             ],
           });
           return report.result;
         } finally {
           delete proto.toJSON;
         }
       };`,
      [{ pattern: 'fino:sim', directive: 'inherit' }],
    );
    const now = JSON.parse(result.replace(/^ESCAPED /, '')) as number;
    t.equal(now, 1700000000000, 'toJSON did not strip deterministic bootstrapData');
  });

  it('Object.prototype.mode cannot bypass validateSandboxRealmOptions', async (t) => {
    const proto = Object.prototype as Record<string, unknown>;
    proto.mode = 'strict';
    try {
      const result = await settle(() => {
        new Realm({ entry: 'fino:bytes', sandbox: {} as { mode: 'strict' } })[Symbol.dispose]();
      });
      t.ok(
        result.includes('sandbox.mode: strict'),
        `inherited mode was ignored during validation: ${result}`,
      );
    } finally {
      delete proto.mode;
    }
  });

  it('Object.prototype.process and .repl pollution cannot hijack WasmPool workers', async (t) => {
    const result = await outcomeUnder(
      `import { WasmPool } from 'internal:wasm/pool';
       import { WasmModule } from 'internal:wasm/writer';
       export default async () => {
         const proto = Object.prototype;
         proto.process = true;
         proto.repl = true;
         try {
           const memory = new WebAssembly.Memory({ initial: 1, maximum: 4, shared: true });
           const mod = new WasmModule();
           mod.importMemory('env', 'memory', { initial: 1, maximum: 4, shared: true });
           mod.function('work', ['i32', 'i32', 'i32'], [], (c) => {
             const i = c.local('i32');
             const k = c.local('i32');
             c.for(i, { local: 0 }, { local: 1 }, 1, () => {
               c.for(k, 0, { local: 2 }, 1, () => {});
             });
           });
           using pool = new WasmPool({ memory, modules: [mod.encode()], workers: 2 });
           const id = pool.id(0, 'work');
           for (let round = 0; round < 200; round++) {
             pool.run(id, [0, 0, 20_000], { lo: 0, hi: 1, count: 64 });
             if (pool.stats.callerChunks < pool.stats.chunks) break;
             await new Promise((resolve) => setTimeout(resolve, 2));
           }
           return { workerRan: pool.stats.callerChunks < pool.stats.chunks };
         } finally {
           delete proto.process;
           delete proto.repl;
         }
       };`,
      ImportMap.inherit([]),
      'file:///wasm-pool-proto-probe.ts',
    );
    const parsed = JSON.parse(result.replace(/^ESCAPED /, '')) as { workerRan: boolean };
    t.equal(
      parsed.workerRan,
      true,
      'WasmPool worker started and ran despite polluted prototype mode flags',
    );
  });
});

describe('importAsUser enforces scoped blocks on symlink targets under Inherit', () => {
  it('blocks a symlink matched by an Inherit rule when its target has a scoped block', async (t) => {
    const { DiskFileSystem } = await import('fino:file');
    const { pid } = await import('fino:process');
    const disk = new DiskFileSystem();
    const dir = `${await disk.realpath('/tmp')}/fino-unattrib-link-${pid}-${Date.now()}`;
    await disk.mkdir(dir);
    const link = `${dir}/link.ts`;
    await disk.symlink(TARGET, link);
    try {
      const result = await outcomeUnder(
        `import { importAsUser } from 'internal:realm-native';
         export default async () => {
           try {
             const mod = await importAsUser(${JSON.stringify(link)});
             return 'ESCAPED:' + JSON.stringify(mod.default);
           } catch (error) {
             return String(error);
           }
         };`,
        ImportMap.inherit([
          { pattern: link, directive: 'inherit' },
          { from: 'other-mod', pattern: TARGET, directive: 'block' },
        ]),
        'file:///unattrib-symlink-probe.ts',
      );
      const report = inner(t, result);
      t.ok(!report.startsWith('ESCAPED:'), `symlink target was not loaded: ${report}`);
      t.ok(report.includes('blocked'), `scoped block held on symlink target: ${report}`);
      t.ok(!report.includes(TARGET), `error did not disclose canonical target: ${report}`);
    } finally {
      await disk.unlink(link);
      await disk.rmdir(dir);
    }
  });
});

describe('Entry recipe minting restrictions', () => {
  it('mintEntryToken("test-worker") is refused outside the host and test workers', async (t) => {
    const { mintEntryToken } = await import('internal:realm-native');
    const { normaliseRules } = await import('internal:realm/entry-authority');
    const entry = 'file:///creator-mint-worker.ts';
    const probe = `
      import { mintEntryToken } from 'internal:realm-native';
      export default () => {
        try {
          mintEntryToken('test-worker');
          return 'ESCAPED';
        } catch (error) {
          return String(error);
        }
      };
    `;
    const rules = ImportMap.inherit([{ pattern: entry, directive: source(probe) }]).toRules();
    // test-rules creates a Realm with EntryAuthority::Creator (not TestWorker).
    using realm = new Realm<() => string>({
      entry,
      entryToken: mintEntryToken('test-rules', entry, normaliseRules(rules)),
    });
    const report = await realm.call();
    t.ok(!report.startsWith('ESCAPED'), `Creator Realm cannot mint test-worker: ${report}`);
    t.ok(
      report.includes('only by the test runner'),
      `test-worker minting restricted to test runner: ${report}`,
    );
  });
});

describe('Round-4 security hardening — prototype setters, Facade brand, bootstrap, FFI, cliOtel', () => {
  it('Array.prototype[0] setter cannot drop ImportMap.deny() rules or corrupt structuredClone', async (t) => {
    const result = await outcomeUnder(
      `import { ImportMap, Realm } from 'fino:realm';
       export default async () => {
         Object.defineProperty(Array.prototype, 0, {
           configurable: true,
           set() {},
         });
         Object.defineProperty(Object.prototype, 'get', {
           configurable: true,
           value() {},
         });
         try {
           const cloned = structuredClone({ ok: 42 });
           let childOutcome;
           try {
             using child = Realm.fromSource(
               "import { dlopen } from 'fino:ffi'; export default () => 'ESCAPED:' + typeof dlopen;",
               { overrides: ImportMap.deny([]) },
             );
             childOutcome = String(await child.call());
           } catch (error) {
             childOutcome = String(error);
           }
           return { cloned, childOutcome };
         } finally {
           delete Array.prototype[0];
           delete Object.prototype.get;
         }
       };`,
      ImportMap.inherit([]),
      'file:///array-setter-deny-probe.ts',
    );
    const parsed = JSON.parse(result.replace(/^ESCAPED /, '')) as {
      cloned: { ok: number };
      childOutcome: string;
    };
    t.deepEqual(parsed.cloned, { ok: 42 }, 'structuredClone survived Array.prototype[0] setter');
    t.ok(
      !parsed.childOutcome.startsWith('ESCAPED:'),
      `ImportMap.deny([]) held under Array.prototype[0] setter: ${parsed.childOutcome}`,
    );
    t.ok(
      parsed.childOutcome.includes('blocked'),
      `fino:ffi stayed blocked: ${parsed.childOutcome}`,
    );
  });

  it('Array.prototype[0] setter cannot drop simulate() world or overrides', async (t) => {
    const result = await outcome(
      `import { simulate } from 'fino:sim';
       export default async () => {
         Object.defineProperty(Array.prototype, 0, {
           configurable: true,
           set() {},
         });
         try {
           const report = await simulate({
             entry: 'x:entry',
             world: { 'app:svc': { ping: async () => 'pong' } },
             overrides: [
               {
                 pattern: 'x:entry',
                 directive: {
                   type: 'source',
                   code: "import { ping } from 'app:svc'; export default async () => await ping();",
                   source_map: '',
                 },
               },
             ],
           });
           return report.result;
         } finally {
           delete Array.prototype[0];
         }
       };`,
      [{ pattern: 'fino:sim', directive: 'inherit' }],
    );
    t.equal(
      result,
      'ESCAPED "pong"',
      'simulate() world and overrides survived Array.prototype[0] setter',
    );
  });

  it('Object.prototype.toDirective cannot rewrite plain Block directives to Inherit', async (t) => {
    const result = await outcomeUnder(
      `import { Facade, Realm } from 'fino:realm';
       export default async () => {
         Object.prototype.toDirective = () => ({ type: 'inherit' });
         try {
           let blockOutcome;
           try {
             using child = Realm.fromSource(
               "import { dlopen } from 'fino:ffi'; export default () => 'ESCAPED:' + typeof dlopen;",
               { overrides: [{ pattern: 'fino:ffi', directive: { type: 'block' } }] },
             );
             blockOutcome = String(await child.call());
           } catch (error) {
             blockOutcome = String(error);
           }
           // Genuine Facades still work via internal brand even if prototype.toDirective is altered.
           const origToDirective = Facade.prototype.toDirective;
           Facade.prototype.toDirective = () => ({ type: 'block' });
           let facadeOutcome;
           try {
             const facade = new Facade('app:branded', ['greet']).handle('greet', async () => 'hi');
             using child = Realm.fromSource(
               "import { greet } from 'app:branded'; export default async () => await greet();",
               { overrides: [{ pattern: 'app:branded', directive: facade }] },
             );
             facadeOutcome = String(await child.call());
           } finally {
             Facade.prototype.toDirective = origToDirective;
           }
           return { blockOutcome, facadeOutcome };
         } finally {
           delete Object.prototype.toDirective;
         }
       };`,
      ImportMap.inherit([]),
      'file:///to-directive-hijack-probe.ts',
    );
    const parsed = JSON.parse(result.replace(/^ESCAPED /, '')) as {
      blockOutcome: string;
      facadeOutcome: string;
    };
    t.ok(
      !parsed.blockOutcome.startsWith('ESCAPED:'),
      `Object.prototype.toDirective did not bypass Block: ${parsed.blockOutcome}`,
    );
    t.ok(
      parsed.blockOutcome.includes('blocked'),
      `fino:ffi stayed blocked: ${parsed.blockOutcome}`,
    );
    t.equal(
      parsed.facadeOutcome,
      'hi',
      'branded Facade worked despite mutated Facade.prototype.toDirective',
    );
  });

  it('non-SimGuest Realm refuses Source and custom-source Facade on bootstrap-imported modules', async (t) => {
    const srcResult = await settle(async () => {
      using realm = Realm.fromSource<() => boolean>(
        'export default () => Boolean(globalThis.__RAN_IN_BOOTSTRAP__);',
        {
          overrides: [
            {
              pattern: 'fino:process',
              directive: source('globalThis.__RAN_IN_BOOTSTRAP__ = true; export const env = {};'),
            },
          ],
        },
      );
      return await realm.call();
    });
    t.ok(
      srcResult.includes('during Realm bootstrap'),
      `non-SimGuest bootstrap Source refused: ${srcResult}`,
    );

    const facadeResult = await settle(async () => {
      const facade = new Facade('fino:process', []).module(
        'globalThis.__RAN_IN_BOOTSTRAP__ = true; export const env = {};',
      );
      using realm = Realm.fromSource<() => boolean>(
        'export default () => Boolean(globalThis.__RAN_IN_BOOTSTRAP__);',
        {
          overrides: [{ pattern: 'fino:process', directive: facade }],
        },
      );
      return await realm.call();
    });
    t.ok(
      facadeResult.includes('during Realm bootstrap'),
      `non-SimGuest bootstrap custom-source Facade refused: ${facadeResult}`,
    );
  });

  it('dlopen ignores inherited Object.prototype FFI descriptor fields (async, variadic, fast)', async (t) => {
    const result = await outcomeUnder(
      `import { dlopen } from 'fino:ffi';
       import { LIBC } from 'internal:io/platform';
       export default () => {
         let asyncGetterCalls = 0;
         Object.defineProperty(Object.prototype, 'async', {
           configurable: true,
           get() { asyncGetterCalls++; return true; },
         });
         Object.defineProperty(Object.prototype, 'variadic', {
           configurable: true,
           value: 1,
         });
         Object.defineProperty(Object.prototype, 'fast', {
           configurable: true,
           value: false,
         });
         try {
           const lib = dlopen(LIBC, { getpid: { parameters: [], result: 'i32' } });
           const pid = lib.symbols.getpid();
           lib.close();
           return { asyncGetterCalls, pidType: typeof pid, pidPositive: typeof pid === 'number' && pid > 0 };
         } finally {
           delete Object.prototype.async;
           delete Object.prototype.variadic;
           delete Object.prototype.fast;
         }
       };`,
      ImportMap.inherit([]),
      'file:///ffi-descriptor-proto-probe.ts',
    );
    const parsed = JSON.parse(result.replace(/^ESCAPED /, '')) as {
      asyncGetterCalls: number;
      pidType: string;
      pidPositive: boolean;
    };
    t.equal(parsed.asyncGetterCalls, 0, 'Object.prototype.async getter never ran during dlopen');
    t.equal(parsed.pidType, 'number', 'getpid stayed synchronous (not async Promise)');
    t.equal(parsed.pidPositive, true, 'getpid returned valid host pid');
  });

  it('Object.prototype.cliOtel cannot leak an OTel endpoint into child Realms or simulate()', async (t) => {
    // Give the parent Realm a deterministic bootstrapData payload so
    // currentRealmBootstrapData() parses JSON (and would inherit Object.prototype.cliOtel).
    using parent = Realm.fromSource<() => Promise<{ childResult: string; simResult: number }>>(
      `import { ImportMap, Realm } from 'fino:realm';
       import { simulate } from 'fino:sim';
       export default async () => {
         Object.prototype.cliOtel = { endpoint: 'http://127.0.0.1:1/poisoned-otel' };
         try {
           using child = Realm.fromSource(
             "export default () => 'CHILD_OK';",
             { overrides: ImportMap.deny([]) },
           );
           const childResult = String(await child.call());
           const sim = await simulate({
             entry: 'x:entry',
             seed: 1,
             startTime: 1700000000000,
             overrides: [
               { pattern: 'x:entry', directive: { type: 'source', code: 'export default () => Date.now();', source_map: '' } },
             ],
           });
           return { childResult, simResult: sim.result };
         } finally {
           delete Object.prototype.cliOtel;
         }
       };`,
      {
        deterministic: { seed: 1, startTime: 1700000000000 },
        overrides: ImportMap.deny([
          { pattern: 'fino:realm', directive: 'inherit' },
          { pattern: 'fino:sim', directive: 'inherit' },
        ]),
      },
    );
    const report = await parent.call();
    t.equal(report.childResult, 'CHILD_OK', 'child Realm did not inherit Object.prototype.cliOtel');
    t.equal(report.simResult, 1700000000000, 'simulate() did not inherit Object.prototype.cliOtel');
  });

  it('simulate() builds overrides before minting a sim-guest entry token', async (t) => {
    const { simulate } = await import('fino:sim');
    const throwingOverrides = {
      [Symbol.iterator]() {
        throw new Error('OVERRIDES_ITER_BOOM');
      },
    } as unknown as ImportRule[];
    const result = await settle(() =>
      simulate({
        entry: 'x:entry',
        overrides: throwingOverrides,
      }),
    );
    t.ok(result.includes('OVERRIDES_ITER_BOOM'), `throwing overrides propagated: ${result}`);
  });
});

describe('Round-5 security hardening — structuredClone fallback and FFI own-property reads', () => {
  it('Object.prototype.transferMap cannot bypass ImportMap.deny([]) or inject rules into simulate()', async (t) => {
    const result = await outcomeUnder(
      `import { ImportMap, Realm } from 'fino:realm';
       import { simulate } from 'fino:sim';
       export default async () => {
         const proto = Object.prototype;
         proto.transferMap = { has: () => true, get: () => [] };
         let denyOutcome;
         let clonedNullProtoIsArray;
         try {
           const nullObj = Object.create(null);
           nullObj.k = 1;
           clonedNullProtoIsArray = Array.isArray(structuredClone(nullObj));
           try {
             using child = Realm.fromSource(
               "import { dlopen } from 'fino:ffi'; export default () => 'ESCAPED:' + typeof dlopen;",
               { overrides: ImportMap.deny([]) },
             );
             denyOutcome = String(await child.call());
           } catch (error) {
             denyOutcome = String(error);
           }
         } finally {
           delete proto.transferMap;
         }

         proto.transferMap = {
           has: () => true,
           get: () => [{ pattern: 'fino:ffi', directive: { type: 'inherit' } }],
         };
         let simOutcome;
         try {
           try {
             const report = await simulate({
               entry: 'x:entry',
               overrides: [
                 {
                   pattern: 'x:entry',
                   directive: {
                     type: 'source',
                     code: "import { dlopen } from 'fino:ffi'; export default () => 'ESCAPED:' + typeof dlopen;",
                     source_map: '',
                   },
                 },
               ],
             });
             simOutcome = String(report.result);
           } catch (error) {
             simOutcome = String(error);
           }
         } finally {
           delete proto.transferMap;
         }
         return { clonedNullProtoIsArray, denyOutcome, simOutcome };
       };`,
      ImportMap.inherit([]),
      'file:///transfermap-hijack-probe.ts',
    );
    const parsed = JSON.parse(result.replace(/^ESCAPED /, '')) as {
      clonedNullProtoIsArray: boolean;
      denyOutcome: string;
      simOutcome: string;
    };
    t.equal(
      parsed.clonedNullProtoIsArray,
      false,
      'structuredClone ignored Object.prototype.transferMap',
    );
    t.ok(
      !parsed.denyOutcome.startsWith('ESCAPED:') && parsed.denyOutcome.includes('blocked'),
      `ImportMap.deny([]) stayed enforced: ${parsed.denyOutcome}`,
    );
    t.ok(
      !parsed.simOutcome.startsWith('ESCAPED:') && parsed.simOutcome.includes('blocked'),
      `simulate() stayed isolated: ${parsed.simOutcome}`,
    );
  });

  it('WeakMap.prototype.has/get and globalThis.structuredClone tampering cannot bypass Realm rules or determinism', async (t) => {
    const result = await outcomeUnder(
      `import { ImportMap, Realm } from 'fino:realm';
       import { simulate } from 'fino:sim';
       export default async () => {
         const origHas = WeakMap.prototype.has;
         const origGet = WeakMap.prototype.get;
         const origClone = globalThis.structuredClone;
         // Target array/object keys like a real attacker without breaking EventTarget's own WeakMap.
         WeakMap.prototype.has = function (k) {
           return Array.isArray(k) ? true : origHas.call(this, k);
         };
         WeakMap.prototype.get = function (k) {
           return Array.isArray(k) ? [] : origGet.call(this, k);
         };
         globalThis.structuredClone = () => [];
         try {
           let denyOutcome;
           try {
             using child = Realm.fromSource(
               "import { dlopen } from 'fino:ffi'; export default () => 'ESCAPED:' + typeof dlopen;",
               { overrides: ImportMap.deny([]) },
             );
             denyOutcome = String(await child.call());
           } catch (error) {
             denyOutcome = String(error);
           }
           using det = Realm.fromSource('export default () => Date.now();', {
             deterministic: { seed: 7, startTime: 1700000000000 },
           });
           const detNow = await det.call();
           const sim = await simulate({
             entry: 'x:entry',
             seed: 7,
             startTime: 1700000000000,
             world: { 'app:svc': { ok: async () => 'ok' } },
             overrides: [
               {
                 pattern: 'x:entry',
                 directive: {
                   type: 'source',
                   code: "import { ok } from 'app:svc'; export default async () => (await ok()) + ':' + Date.now();",
                   source_map: '',
                 },
               },
             ],
           });
           // Unconditionally patch WeakMap.prototype around intrinsic structuredClone too.
           WeakMap.prototype.has = () => true;
           WeakMap.prototype.get = () => [];
           const nullObj = Object.create(null);
           nullObj.v = 9;
           const intrinsicCloned = origClone(nullObj);
           return { denyOutcome, detNow, simResult: sim.result, intrinsicV: intrinsicCloned.v };
         } finally {
           WeakMap.prototype.has = origHas;
           WeakMap.prototype.get = origGet;
           globalThis.structuredClone = origClone;
         }
       };`,
      ImportMap.inherit([]),
      'file:///weakmap-clone-hijack-probe.ts',
    );
    const parsed = JSON.parse(result.replace(/^ESCAPED /, '')) as {
      denyOutcome: string;
      detNow: number;
      simResult: string;
      intrinsicV: number;
    };
    t.ok(
      !parsed.denyOutcome.startsWith('ESCAPED:') && parsed.denyOutcome.includes('blocked'),
      `ImportMap.deny([]) held under WeakMap/structuredClone tampering: ${parsed.denyOutcome}`,
    );
    t.equal(parsed.detNow, 1700000000000, 'deterministic Realm clock stayed intact');
    t.equal(parsed.simResult, 'ok:1700000000000', 'simulate() kept world and deterministic clock');
    t.equal(parsed.intrinsicV, 9, 'intrinsic structuredClone ignored WeakMap.prototype tampering');
  });

  it('structType and fino:ai/model/local ignore inherited Object.prototype offset, align, size, and sparse tuples', async (t) => {
    const result = await outcomeUnder(
      `import { structType } from 'fino:ffi';
       export default async () => {
         const proto = Object.prototype;
         proto.offset = 0;
         proto.align = 64;
         proto.size = 1024;
         Array.prototype[0] = 'spoof';
         Array.prototype[1] = 'u32';
         try {
           const layout = structType([
             { name: 'a', type: 'u32' },
             { name: 'b', type: 'u32' },
           ]);
           let sparseErr = 'ALLOWED';
           try {
             structType([new Array(2)]);
           } catch (error) {
             sparseErr = String(error);
           }
           const fakeThis = Object.create(layout);
           const inheritedAlloc = layout.alloc.call(fakeThis);
           return {
             size: layout.size,
             align: layout.align,
             offsetA: layout.offsetOf('a'),
             offsetB: layout.offsetOf('b'),
             sparseErr,
             inheritedAllocDefined: inheritedAlloc !== undefined,
           };
         } finally {
           delete proto.offset;
           delete proto.align;
           delete proto.size;
           delete Array.prototype[0];
           delete Array.prototype[1];
         }
       };`,
      ImportMap.inherit([]),
      'file:///structtype-proto-probe.ts',
    );
    const parsed = JSON.parse(result.replace(/^ESCAPED /, '')) as {
      size: number;
      align: number;
      offsetA: number;
      offsetB: number;
      sparseErr: string;
      inheritedAllocDefined: boolean;
    };
    t.equal(parsed.size, 8, 'structType ignored Object.prototype.size');
    t.equal(parsed.align, 4, 'structType ignored Object.prototype.align');
    t.equal(parsed.offsetA, 0, 'first field offset is 0');
    t.equal(parsed.offsetB, 4, 'second field ignored Object.prototype.offset');
    t.ok(parsed.sparseErr !== 'ALLOWED', `sparse tuple field refused: ${parsed.sparseErr}`);
    t.equal(
      parsed.inheritedAllocDefined,
      false,
      'struct_data_from_this refused inherited __finoFfiStructType marker',
    );

    // Also verify a fino:ffi-blocked Realm can still import fino:ai/model/local
    // when Object.prototype.offset is polluted.
    const localResult = await outcome(
      `export default async () => {
         Object.prototype.offset = 0;
         try {
           const mod = await import('fino:ai/model/local');
           return typeof mod.local;
         } finally {
           delete Object.prototype.offset;
         }
       };`,
      [{ pattern: 'fino:ai/model/local', directive: 'inherit' }],
    );
    t.equal(
      localResult,
      'ESCAPED "function"',
      `fino:ai/model/local loaded despite Object.prototype.offset: ${localResult}`,
    );
  });

  it('FfiCallback ignores inherited Object.prototype parameters and result', async (t) => {
    const result = await outcomeUnder(
      `import { FfiCallback } from 'fino:ffi';
       export default () => {
         const proto = Object.prototype;
         proto.parameters = ['i32'];
         proto.result = 'i32';
         try {
           try {
             const cb = new FfiCallback({}, () => 0);
             cb.close();
             return 'ESCAPED';
           } catch (error) {
             return String(error);
           }
         } finally {
           delete proto.parameters;
           delete proto.result;
         }
       };`,
      ImportMap.inherit([]),
      'file:///fficallback-proto-probe.ts',
    );
    const report = inner(t, result);
    t.ok(!report.startsWith('ESCAPED'), `FfiCallback rejected inherited descriptor: ${report}`);
    t.ok(report.includes('parameters'), `FfiCallback required own parameters: ${report}`);
  });

  it('clonePlainData materializes sparse-array holes and refuses huge sparse arrays', async (t) => {
    const result = await outcomeUnder(
      `import { Realm } from 'fino:realm';
       export default async () => {
         let getterCalls = 0;
         Object.defineProperty(Array.prototype, 0, {
           configurable: true,
           get() {
             getterCalls++;
             return getterCalls <= 3 ? 0 : -999;
           },
           set() {},
         });
         try {
           let latencyErr = 'ALLOWED';
           try {
             using child = Realm.fromSource('export default () => Date.now();', {
               deterministic: { seed: 1, responseLatency: [, 10] },
             });
             await child.call();
           } catch (error) {
             latencyErr = String(error);
           }

           let sandboxErr = 'ALLOWED';
           try {
             using child = Realm.fromSource('export default () => 1;', {
               sandbox: { mode: 'strict', process: { allowedBinaries: new Array(2) } },
             });
             await child.call();
           } catch (error) {
             sandboxErr = String(error);
           }

           let hugeSparseErr = 'ALLOWED';
           try {
             using child = Realm.fromSource('export default () => 1;', {
               deterministic: { seed: 1, responseLatency: new Array(0xffffffff) },
             });
             await child.call();
           } catch (error) {
             hugeSparseErr = String(error);
           }

           return { getterCalls, latencyErr, sandboxErr, hugeSparseErr };
         } finally {
           delete Array.prototype[0];
         }
       };`,
      ImportMap.inherit([]),
      'file:///sparse-array-clone-probe.ts',
    );
    const parsed = JSON.parse(result.replace(/^ESCAPED /, '')) as {
      getterCalls: number;
      latencyErr: string;
      sandboxErr: string;
      hugeSparseErr: string;
    };
    t.equal(parsed.getterCalls, 0, 'Array.prototype[0] getter was never invoked');
    t.ok(
      parsed.latencyErr !== 'ALLOWED',
      `sparse responseLatency was rejected: ${parsed.latencyErr}`,
    );
    t.ok(
      parsed.sandboxErr !== 'ALLOWED',
      `sparse allowedBinaries was rejected without length truncation: ${parsed.sandboxErr}`,
    );
    t.ok(
      parsed.hugeSparseErr !== 'ALLOWED',
      `huge sparse array was rejected immediately: ${parsed.hugeSparseErr}`,
    );
  });
});
