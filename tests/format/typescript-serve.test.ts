import { describe, it } from 'fino:test/test';
import { App } from 'fino:net/http/app';
import { transpileFiles } from 'fino:format/typescript';
import { DiskFileSystem } from 'fino:file';

const fs = new DiskFileSystem();
const textEncoder = new TextEncoder();

function writeText(path: string, text: string): Promise<void> {
  return fs.writeFile(path, textEncoder.encode(text));
}

async function tempDir(): Promise<string> {
  const dir = `/tmp/fino-transpile-${Date.now()}-${Math.random().toString(36).slice(2)}`;
  await fs.mkdir(dir, 0o700);
  return dir;
}

describe('fino:format/typescript transpileFiles', () => {
  it('serves TypeScript modules as JavaScript and refreshes after mtime changes', async (t) => {
    const root = await tempDir();
    const modulePath = `${root}/mod.ts`;
    await writeText(modulePath, 'export const value: number = 1;');
    const app = new App();
    const source = app.layer(transpileFiles(root, { prefix: '/src/' }));
    source.get('/src/:file').handle(() => new Response('fallback'));

    const first = (await app.handle(new Request('http://local/src/mod.ts'))) as Response;
    t.equal(first.headers.get('content-type'), 'text/javascript; charset=utf-8');
    t.ok((await first.text()).includes('value = 1'), 'type annotations are stripped');

    const initialMtime = (await fs.lstat(modulePath)).mtimeMs;
    await writeText(modulePath, 'export const value: number = 2;');
    const changedTime = new Date(initialMtime + 2e3);
    await fs.utimes(modulePath, changedTime, changedTime);
    t.ok(
      (await fs.lstat(modulePath)).mtimeMs !== initialMtime,
      'fixture has a distinct modification time',
    );
    const second = (await app.handle(new Request('http://local/src/mod.ts'))) as Response;
    t.ok((await second.text()).includes('value = 2'), 'mtime invalidates cache');
  });

  it('rejects traversal and non-TypeScript paths', async (t) => {
    const root = await tempDir();
    await writeText(`${root}/mod.js`, 'export const value = 1;');
    const app = new App();
    const source = app.layer(transpileFiles(root, { prefix: '/src/' }));
    source.get('/src/:file').handle(() => new Response('fallback'));

    const js = (await app.handle(new Request('http://local/src/mod.js'))) as Response;
    t.equal(await js.text(), 'fallback', 'non-TypeScript files fall through');

    // Encoded slash `%2f` preserves the traversal segment past WHATWG URL dot-segment
    // normalization so `transpileFiles` exercises its own 403 traversal guard.
    const traversal = (await app.handle(
      new Request('http://local/src/%2e%2e%2fsecret.ts'),
    )) as Response;
    t.equal(traversal.status, 403, 'path traversal is rejected');
  });

  it('confines symlinks inside root, hides dotfiles by default, and returns 400 on bad URI/NUL', async (t) => {
    const root = await tempDir();
    const outside = await tempDir();
    await writeText(`${outside}/secret.ts`, 'export const secret = 42;');
    await writeText(`${root}/.hidden.ts`, 'export const hidden = 1;');
    await fs.symlink(`${outside}/secret.ts`, `${root}/escape.ts`);

    const app = new App();
    const source = app.layer(transpileFiles(root, { prefix: '/src/' }));
    source.get('/src/:file').handle(() => new Response('fallback', { status: 404 }) as never);

    const escapeRes = (await app.handle(
      new Request('http://local/src/escape.ts') as never,
    )) as unknown as Response;
    t.equal(escapeRes.status, 403, 'symlink pointing outside root is rejected with 403');

    const dotRes = (await app.handle(
      new Request('http://local/src/.hidden.ts') as never,
    )) as unknown as Response;
    t.equal(dotRes.status, 404, 'dotfile falls through by default');

    const denyApp = new App();
    denyApp.layer(transpileFiles(root, { prefix: '/src/', dotfiles: 'deny' }));
    const dotDenyRes = (await denyApp.handle(
      new Request('http://local/src/.hidden.ts') as never,
    )) as unknown as Response;
    t.equal(dotDenyRes.status, 403, 'dotfiles: deny returns 403');

    const badPct = (await app.handle(
      new Request('http://local/src/%ZZ.ts') as never,
    )) as unknown as Response;
    t.equal(badPct.status, 400, 'malformed percent encoding returns 400 instead of 500');

    const nulByte = (await app.handle(
      new Request('http://local/src/a%00.ts') as never,
    )) as unknown as Response;
    t.equal(nulByte.status, 400, 'NUL byte returns 400');
  });
});
