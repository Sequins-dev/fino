import { describe, it } from 'fino:test/test';
import { ImportMap, Realm } from 'fino:realm';
import { DiskFileSystem } from 'fino:file';
import { getSourceMap } from 'internal:loader-hooks';

const fs = new DiskFileSystem();
const encodeUtf8 = (text: string) => new TextEncoder().encode(text);

async function withTempDir(fn: (dir: string) => Promise<void>): Promise<void> {
  const tmpRoot = await fs.realpath('/tmp');
  const dir = `${tmpRoot}/fino-loader-startup-${crypto.randomUUID()}`;
  await fs.mkdir(dir);
  try {
    await fn(dir);
  } finally {
    for (const entry of await fs.readdir(dir)) {
      await fs.unlink(`${dir}/${entry.name}`);
    }
    await fs.rmdir(dir);
  }
}

describe('Loader startup, lazy source maps, lazy MDX/SQL transpilers, and bytecode cache', () => {
  it('maps stack traces and exposes getSourceMap lazily for transpiled .ts modules', async (t) => {
    await withTempDir(async (dir) => {
      const tsPath = `${dir}/boom.ts`;
      const source = [
        'export interface Payload {',
        '  id: number;',
        '  label: string;',
        '}',
        'export type Mapper<T> = (value: T) => T;',
        'export function failAtKnownLine(p: Payload): never {',
        '  const label: string = p.label;',
        '  throw new Error(`lazy-map:${p.id}:${label}`);',
        '}',
        '',
      ].join('\n');
      await fs.writeFile(tsPath, encodeUtf8(source));

      const mod = (await import(`file://${tsPath}`)) as {
        failAtKnownLine: (p: { id: number; label: string }) => never;
      };

      let caught: Error | undefined;
      try {
        mod.failAtKnownLine({ id: 7, label: 'ok' });
      } catch (err) {
        caught = err as Error;
      }

      t.ok(caught instanceof Error, 'imported .ts module threw expected error');
      t.equal(caught!.message, 'lazy-map:7:ok');
      const stack = caught!.stack ?? '';
      t.ok(
        stack.includes(`${tsPath}:8:`),
        `expected stack trace to map to original line 8, got:\n${stack}`,
      );

      const rawMap = getSourceMap(`file://${tsPath}`);
      t.ok(typeof rawMap === 'string' && rawMap.length > 0, 'getSourceMap lazily decodes JSON');
      const parsed = JSON.parse(rawMap!) as { version: number; mappings: string };
      t.equal(parsed.version, 3, 'lazy source map is valid v3 JSON');
      t.ok(typeof parsed.mappings === 'string' && parsed.mappings.length > 0);
    });
  });

  it('defers loading fino:format/mdx and fino:database/sql until a .mdx or .sql module is imported', async (t) => {
    // Replacing fino:format/mdx and fino:database/sql with ImportMap.source(...)
    // would fail during bootstrap if internal:loader eagerly imported either
    // builtin (custom Source rules cannot execute during Realm bootstrap).
    const lazyRealm = Realm.fromSource(
      `
        export default function run(x: number): number {
          return x * 2;
        }
      `,
      {
        overrides: ImportMap.inherit([
          {
            pattern: 'fino:format/mdx',
            directive: {
              type: 'source',
              code: 'throw new Error("mdx must not load eagerly");',
              source_map: '',
            },
          },
          {
            pattern: 'fino:database/sql',
            directive: {
              type: 'source',
              code: 'throw new Error("sql must not load eagerly");',
              source_map: '',
            },
          },
        ]),
      },
    );
    t.equal(
      await lazyRealm.call(21),
      42,
      'Realm executes .ts without eagerly loading fino:format/mdx or fino:database/sql',
    );

    // Importing actual .mdx and .sql modules lazily loads both transpilers on demand.
    await withTempDir(async (dir) => {
      const mdxPath = `${dir}/doc.mdx`;
      await fs.writeFile(
        mdxPath,
        encodeUtf8('export const title = "Lazy MDX";\n\n# Hello\n\nParagraph text.\n'),
      );
      const mdxMod = (await import(`file://${mdxPath}`)) as {
        title: string;
        default: unknown;
      };
      t.equal(mdxMod.title, 'Lazy MDX', 'MDX module lazily transpiled and exported named binding');
      t.equal(typeof mdxMod.default, 'function', 'MDX module exported default component');

      const sqlPath = `${dir}/queries.sql`;
      await fs.writeFile(
        sqlPath,
        encodeUtf8(
          '-- function getUser(id: number)\nSELECT id, name FROM users WHERE id = {{ id }}\n',
        ),
      );
      const sqlMod = (await import(`file://${sqlPath}`)) as {
        getUser?: (id: number) => {
          kind: 'sql';
          values: unknown[];
          text(dialect: 'sqlite' | 'postgres'): string;
        };
      };
      t.equal(typeof sqlMod.getUser, 'function', 'SQL module lazily transpiled and exported fn');
      const frag = sqlMod.getUser!(42);
      t.equal(frag.kind, 'sql', 'SQL module returns a SqlFragment');
      t.ok(frag.text('sqlite').includes('SELECT id, name FROM users'), 'SQL query text preserved');
      t.deepEqual(frag.values, [42], 'SQL query parameter bound');
    });
  });

  it('executes embedded builtins consistently across multiple Realms with shared V8 bytecode cache', async (t) => {
    const source = `
      import { encodeHex, decodeHex } from 'fino:bytes';
      export default function roundTrip(label: string): string {
        const bytes = new TextEncoder().encode(label);
        const hex = encodeHex(bytes);
        return new TextDecoder().decode(decodeHex(hex));
      }
    `;
    const realms = Array.from({ length: 6 }, () => Realm.fromSource(source));
    const results = await Promise.all(realms.map((realm, i) => realm.call(`realm-${i}`)));
    t.deepEqual(
      results,
      ['realm-0', 'realm-1', 'realm-2', 'realm-3', 'realm-4', 'realm-5'],
      'every Realm executed cached builtin bytecode identically',
    );
  });
});
