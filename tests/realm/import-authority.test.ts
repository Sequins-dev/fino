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
  t.ok(/blocked|escalates|must be a internal:guest/.test(result), `${what} is denied: ${result}`);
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

  it('a source entry under the default fino:realm/source specifier is user code', async (t) => {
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
         return typeof m.LIBC;
       };`,
      [{ pattern: 'fino:module', directive: 'inherit' }],
    );
    assertBlocked(t, result, 'SyntheticModule export-name injection');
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
      const result = await settle(() => {
        const realm = new Realm({ entry });
        realm[Symbol.dispose]();
      });
      t.ok(!result.startsWith('ESCAPED'), `realm was refused: ${result}`);
      t.ok(result.includes('private builtin'), `the refusal names the reason: ${result}`);
    });
  }

  it('new Realm refuses an entry that remaps to a private builtin', async (t) => {
    const result = await settle(() => {
      const realm = new Realm({
        entry: 'x:entry',
        overrides: [
          { pattern: 'x:entry', directive: { type: 'remap', target: 'internal:guest/io/file' } },
        ],
      });
      realm[Symbol.dispose]();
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
             const realm = new Realm({ entry: ${JSON.stringify(entry)} });
             realm[Symbol.dispose]();
             return 'ESCAPED';
           } catch (error) {
             return String(error);
           }
         };`,
        [{ pattern: 'fino:realm', directive: 'inherit' }],
      );
      t.ok(result.startsWith('ESCAPED "'), `child ran: ${result}`);
      const inner = JSON.parse(result.slice('ESCAPED '.length)) as string;
      t.ok(inner.includes('blocked for the caller'), `entry was refused: ${inner}`);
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
    const result = await settle(() => {
      const realm = new Realm({ entry: 'fino:bytes' });
      realm[Symbol.dispose]();
      return 'started';
    });
    t.equal(result, 'ESCAPED "started"', 'fino:* entries the caller can import are allowed');
  });

  for (const entry of ['internal:io/platform', 'internal:guest/io/file']) {
    it(`simulate refuses a user-supplied ${entry} entry`, async (t) => {
      const { simulate } = await import('fino:sim');
      const result = await settle(() => simulate({ entry }));
      t.ok(!result.startsWith('ESCAPED'), `simulation was refused: ${result}`);
      t.ok(result.includes('private builtin'), `the refusal names the reason: ${result}`);
    });
  }

  it('loadMigrations never imports a caller-named builtin specifier', async (t) => {
    const { loadMigrations } = await import('fino:database/migrate');
    const result = await settle(() => loadMigrations('internal:io/platform'));
    t.ok(!result.startsWith('ESCAPED'), `migration load failed: ${result}`);
    t.ok(!result.includes('must export up'), `the builtin module was never evaluated: ${result}`);
  });
});
