/** Locating libsqlite3: the FINO_SQLITE_LIBRARY override and the reported path. */
import { describe, it } from 'fino:test/test';
import { DiskFileSystem } from 'fino:file';
import { dirname } from 'fino:file/path';
import { env, execPath, os, pid, Process, processSandboxCapabilities } from 'fino:process';
import { sqliteLibraryPath } from 'internal:database/sqlite/bindings';

const fs = new DiskFileSystem();
const encoder = new TextEncoder();
const decoder = new TextDecoder();

async function exists(path: string): Promise<boolean> {
  return fs.stat(path).then(
    () => true,
    () => false,
  );
}

/** Run a script printing whether SQLite loaded, and return its trimmed output. */
async function probe(
  dir: string,
  environment: Record<string, string>,
  readonly?: string[],
): Promise<string> {
  const proc = new Process(execPath, ['run', 'probe.ts'], {
    cwd: dir,
    env: environment,
    ...(readonly === undefined
      ? {}
      : { sandbox: { mode: 'strict' as const, filesystem: { readonly } } }),
  });
  proc.stdin.close();
  let out = '';
  for await (const chunk of proc.stdout) out += decoder.decode(chunk);
  for await (const _ of proc.stderr) {
  }
  await proc.wait();
  return out.trim();
}

describe('fino:database/sqlite — library location', () => {
  it('falls back to the platform candidates past an unusable override', async (t) => {
    if (sqliteLibraryPath === null) return;
    const dir = `${await fs.realpath('/tmp')}/fino-sqlite-library-${pid}-${Date.now()}`;
    await fs.mkdir(dir);
    try {
      await fs.writeFile(
        `${dir}/probe.ts`,
        encoder.encode(
          "import { sqliteAvailable } from 'fino:database/sqlite';\nconsole.log(sqliteAvailable);\n",
        ),
      );
      const base = { PATH: env.PATH ?? '/usr/bin:/bin' };
      t.equal(await probe(dir, { ...base, FINO_SQLITE_LIBRARY: `${dir}/missing.dylib` }), 'true');
      if (!processSandboxCapabilities().strictAvailable || !sqliteLibraryPath.startsWith('/'))
        return;
      // Confined to the library's own directory, only the override can load it.
      const library = await fs.realpath(sqliteLibraryPath);
      const systemRoots =
        os === 'darwin'
          ? ['/bin', '/usr', '/System', '/Library']
          : ['/bin', '/usr', '/lib', '/lib64', '/etc'];
      const readonly = [dir, dirname(execPath).toString(), dirname(library).toString()];
      for (const root of systemRoots) if (await exists(root)) readonly.push(root);
      t.equal(await probe(dir, { ...base, FINO_SQLITE_LIBRARY: library }, readonly), 'true');
    } finally {
      await fs.unlink(`${dir}/probe.ts`);
      await fs.rmdir(dir);
    }
  });
});
