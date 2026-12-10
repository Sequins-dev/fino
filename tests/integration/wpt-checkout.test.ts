import { describe, it } from 'fino:test/test';
import { DiskFileSystem } from 'fino:file';
import { join } from 'fino:file/path';
import { pid, Process } from 'fino:process';
import { ensureWptCheckout, hasWptCheckout, wptCheckoutDir } from './fixtures/wpt/checkout.ts';

const fs = new DiskFileSystem();
const encoder = new TextEncoder();
const decoder = new TextDecoder();

async function runGit(args: string[], cwdPath: string): Promise<string> {
  const proc = new Process('git', args, { cwd: cwdPath });
  proc.stdin.close();
  let stdout = '';
  let stderr = '';
  const readOut = (async () => {
    for await (const chunk of proc.stdout) stdout += decoder.decode(chunk, { stream: true });
    stdout += decoder.decode();
  })();
  const readErr = (async () => {
    for await (const chunk of proc.stderr) stderr += decoder.decode(chunk, { stream: true });
    stderr += decoder.decode();
  })();
  const [, , status] = await Promise.all([readOut, readErr, proc.wait()]);
  if (status.code !== 0) {
    throw new Error(`git ${args.join(' ')} failed: ${stderr || stdout}`);
  }
  return stdout.trim();
}

async function removeTree(path: string): Promise<void> {
  let stat;
  try {
    stat = await fs.lstat(path);
  } catch {
    return;
  }
  if (!stat.isDirectory()) {
    await fs.unlink(path);
    return;
  }
  const dir = await fs.dir(path);
  for (const child of await dir.entries()) {
    await removeTree(child.path.toString());
  }
  await fs.rmdir(path);
}

describe('WPT shared cache checkout', () => {
  it('resolves FINO_WPT_DIR, XDG_CACHE_HOME, HOME, and fallback paths', (t) => {
    t.equal(
      wptCheckoutDir(
        { FINO_WPT_DIR: '/custom/wpt/', XDG_CACHE_HOME: '/xdg', HOME: '/home' },
        'abc',
      ),
      '/custom/wpt',
    );
    t.equal(wptCheckoutDir({ XDG_CACHE_HOME: '/xdg/', HOME: '/home' }, 'abc'), '/xdg/fino/wpt/abc');
    t.equal(wptCheckoutDir({ HOME: '/home/' }, 'abc'), '/home/.cache/fino/wpt/abc');
    t.equal(wptCheckoutDir({}, 'abc'), '/tmp/fino-cache/wpt/abc');
  });

  it('fetches pinned commit shallowly into shared cache and reuses it', async (t) => {
    const base = `/tmp/fino-wpt-checkout-test-${pid}-${crypto.randomUUID()}`;
    const originRepo = join(base, 'origin').toString();
    const cacheRoot = join(base, 'cache').toString();
    await fs.mkdir(base, 0o755);
    await fs.mkdir(originRepo, 0o755);
    await fs.mkdir(join(originRepo, 'resources').toString(), 0o755);

    try {
      await runGit(['init', '-q'], originRepo);
      await runGit(['config', 'user.email', 'test@fino.dev'], originRepo);
      await runGit(['config', 'user.name', 'Fino Test'], originRepo);
      await fs.writeFile(
        join(originRepo, 'resources/testharness.js').toString(),
        encoder.encode('// commit 1\n'),
      );
      await runGit(['add', '.'], originRepo);
      await runGit(['commit', '-q', '-m', 'first'], originRepo);
      const firstCommit = await runGit(['rev-parse', 'HEAD'], originRepo);

      await fs.writeFile(
        join(originRepo, 'resources/testharness.js').toString(),
        encoder.encode('// commit 2\n'),
      );
      await runGit(['add', '.'], originRepo);
      await runGit(['commit', '-q', '-m', 'second'], originRepo);

      const dir = await ensureWptCheckout({
        vars: { XDG_CACHE_HOME: cacheRoot },
        repo: `file://${originRepo}`,
        commit: firstCommit,
      });

      t.equal(dir, `${cacheRoot}/fino/wpt/${firstCommit}`);
      t.equal(await hasWptCheckout(dir), true);
      t.equal(
        decoder.decode(await fs.readFile(join(dir, 'resources/testharness.js').toString())),
        '// commit 1\n',
      );
      t.equal(await runGit(['rev-list', '--count', 'HEAD'], dir), '1');

      // Reuses cached checkout without touching the origin repo again.
      await removeTree(originRepo);
      const reused = await ensureWptCheckout({
        vars: { XDG_CACHE_HOME: cacheRoot },
        repo: `file://${originRepo}`,
        commit: firstCommit,
      });
      t.equal(reused, dir);

      // Explicit FINO_WPT_DIR that is missing testharness.js fails clearly instead of overwriting.
      let err: unknown = null;
      try {
        await ensureWptCheckout({
          vars: { FINO_WPT_DIR: join(base, 'missing').toString() },
          repo: `file://${originRepo}`,
          commit: firstCommit,
        });
      } catch (e) {
        err = e;
      }
      t.ok(err instanceof Error && err.message.includes('FINO_WPT_DIR='));
    } finally {
      await removeTree(base);
    }
  });
});
