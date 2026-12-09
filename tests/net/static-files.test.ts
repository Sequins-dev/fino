/**
 * Tests for staticFiles() in fino:net/http/app: injectable FileSystem,
 * validators and conditional requests (RFC 9110 §13), byte ranges (§14), and
 * media types.
 */
import { describe, it } from 'fino:test/test';
import { App, staticFiles } from 'fino:net/http/app';
import { MemoryFileSystem } from 'fino:file/memory';
import { DiskFileSystem } from 'fino:file';

const BODY = '0123456789abcdefghij';

function memoryApp(options: Parameters<typeof staticFiles>[1] = {}) {
  let now = Date.UTC(2026, 0, 2, 3, 4, 5);
  const fs = new MemoryFileSystem({
    files: {
      '/site/index.html': '<h1>home</h1>',
      '/site/data.txt': BODY,
      '/site/blob.unknownext': 'x',
      '/site/dir/nested.css': 'body{}',
      '/site/docs/index.html': '<h1>docs</h1>',
      '/site/.env': 'SECRET=1',
      '/site/.git/config': '[core]',
      '/secret/key.txt': 'outside the root',
    },
    now: () => now,
  });
  const app = new App();
  app.layer(staticFiles('/site', { fs, ...options }));
  app.get('/fallthrough').handle(() => new Response('downstream') as never);
  const send = async (
    path: string,
    init: { method?: string; headers?: Record<string, string> } = {},
  ) =>
    (await app.handle(
      new Request(`http://local${path}`, {
        method: init.method ?? 'GET',
        headers: init.headers ?? {},
      }) as never,
    )) as unknown as Response;
  return { app, fs, send, touch: () => (now += 5_000) };
}

/** Read a property, binding methods so private-field access hits the real object. */
function bound(target: object, prop: string | symbol): unknown {
  const value = Reflect.get(target, prop, target);
  return typeof value === 'function' ? value.bind(target) : value;
}

describe('staticFiles over an injected FileSystem', () => {
  it('serves files from a MemoryFileSystem with type, length, and validators', async (t) => {
    const { send } = memoryApp();
    const res = await send('/data.txt');
    t.equal(res.status, 200);
    t.equal(await res.text(), BODY);
    t.equal(res.headers.get('content-type'), 'text/plain; charset=utf-8');
    t.equal(res.headers.get('content-length'), String(BODY.length));
    t.equal(res.headers.get('accept-ranges'), 'bytes');
    t.ok(/^"[0-9a-f]+-[0-9a-f]+"$/.test(res.headers.get('etag') ?? ''), 'strong ETag');
    t.equal(res.headers.get('last-modified'), 'Fri, 02 Jan 2026 03:04:05 GMT');
    const index = await send('/');
    t.equal(await index.text(), '<h1>home</h1>');
    t.equal(index.headers.get('content-type'), 'text/html; charset=utf-8');
    const nested = await send('/dir/nested.css');
    t.equal(nested.headers.get('content-type'), 'text/css; charset=utf-8');
    const unknown = await send('/blob.unknownext');
    t.equal(unknown.headers.get('content-type'), 'application/octet-stream');
  });
  it('falls through for missing files, directories, and non-GET/HEAD methods', async (t) => {
    const { send } = memoryApp();
    t.equal(await (await send('/fallthrough')).text(), 'downstream');
    t.equal((await send('/missing.txt')).status, 404);
    t.equal((await send('/dir/')).status, 404, 'a directory without an index falls through');
    t.equal((await send('/data.txt', { method: 'POST' })).status, 404, 'POST is not served');
  });
  it('serves a directory index for a trailing slash and redirects the bare path', async (t) => {
    const { send } = memoryApp();
    const index = await send('/docs/');
    t.equal(index.status, 200);
    t.equal(await index.text(), '<h1>docs</h1>');
    t.equal(index.headers.get('content-type'), 'text/html; charset=utf-8');
    const bare = await send('/docs?page=2');
    t.equal(bare.status, 301, 'a directory path without its slash is redirected');
    t.equal(bare.headers.get('location'), '/docs/?page=2', 'the redirect keeps the query');
    t.equal((await send('/')).status, 200, 'the root serves its index');
    for (const path of ['//docs', '///docs', '/./docs', '/%2Fdocs']) {
      const location = (await send(path)).headers.get('location');
      t.equal(location, '/docs/', `${path} redirects to a same-origin path, never //host`);
    }
    const noIndex = memoryApp({ index: false });
    t.equal((await noIndex.send('/docs/')).status, 404, 'index: false falls through');
  });
  it('hides dotfiles by default, and can deny or allow them', async (t) => {
    const { send } = memoryApp();
    t.equal((await send('/.env')).status, 404, '/.env falls through like a missing file');
    t.equal((await send('/.git/config')).status, 404, 'a dot directory is hidden too');
    t.equal((await send('/%2Eenv')).status, 404, 'an encoded dot is decoded first');
    const deny = memoryApp({ dotfiles: 'deny' });
    t.equal((await deny.send('/.env')).status, 403);
    const allow = memoryApp({ dotfiles: 'allow' });
    const env = await allow.send('/.env');
    t.equal(env.status, 200);
    t.equal(await env.text(), 'SECRET=1');
  });
  it('confines symlinks to the root unless followSymlinks is set', async (t) => {
    const { fs, send } = memoryApp();
    await fs.symlink('/secret/key.txt', '/site/leak.txt');
    await fs.symlink('/secret', '/site/linked');
    await fs.symlink('/site/data.txt', '/site/alias.md');
    t.equal((await send('/leak.txt')).status, 403, 'a file link out of the root is refused');
    t.equal((await send('/linked/key.txt')).status, 403, 'a directory link out of the root too');
    const alias = await send('/alias.md');
    t.equal(alias.status, 200, 'a link that stays inside the root is followed');
    t.equal(await alias.text(), BODY);
    t.equal(
      alias.headers.get('content-type'),
      'text/markdown; charset=utf-8',
      'the media type follows the requested name',
    );
    const follow = memoryApp({ followSymlinks: true });
    await follow.fs.symlink('/secret/key.txt', '/site/leak.txt');
    t.equal(await (await follow.send('/leak.txt')).text(), 'outside the root');
  });
  it('fails the body when the file shrinks after it was measured', async (t) => {
    const memory = new MemoryFileSystem({ files: { '/site/data.txt': BODY } });
    // A stat taken before a concurrent truncation: it still reports 10 more bytes.
    const fs = new Proxy(memory, {
      get(target, key, receiver) {
        if (key === 'stat') {
          return async (path: string) => {
            const info = await target.stat(path);
            return new Proxy(info, {
              get: (stat, prop) => (prop === 'size' ? Number(stat.size) + 10 : bound(stat, prop)),
            });
          };
        }
        const value = Reflect.get(target, key, receiver);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
    const app = new App();
    app.layer(staticFiles('/site', { fs }));
    const res = (await app.handle(
      new Request('http://local/data.txt') as never,
    )) as unknown as Response;
    t.equal(res.headers.get('content-length'), String(BODY.length + 10));
    await t.rejects(() => res.arrayBuffer(), /shrank while it was being served/);
  });
  it('percent-decodes paths and rejects traversal outside the root', async (t) => {
    const { send, fs } = memoryApp({ prefix: '/static/' });
    await fs.writeFile('/site/two words.txt', new TextEncoder().encode('spaced'));
    t.equal(await (await send('/static/two%20words.txt')).text(), 'spaced');
    t.equal((await send('/static/..%2F..%2Fetc/passwd')).status, 403, 'encoded separators');
    t.equal((await send('/static/%2e%2e%2fsecret')).status, 403, 'encoded dot segments');
    t.equal((await send('/static/%E0%A4%A')).status, 400, 'malformed escapes');
    t.equal((await send('/static/a%00b')).status, 400, 'NUL bytes');
  });
  it('HEAD returns the GET headers without a body', async (t) => {
    const { send } = memoryApp();
    const res = await send('/data.txt', { method: 'HEAD' });
    t.equal(res.status, 200);
    t.equal(res.headers.get('content-length'), String(BODY.length));
    t.equal(res.body, null);
  });
  it('applies mimeTypes overrides and cacheControl', async (t) => {
    const { send } = memoryApp({ mimeTypes: { txt: 'text/x-custom' }, cacheControl: 'max-age=60' });
    const res = await send('/data.txt');
    t.equal(res.headers.get('content-type'), 'text/x-custom');
    t.equal(res.headers.get('cache-control'), 'max-age=60');
  });
});

describe('staticFiles conditional requests (RFC 9110 §13)', () => {
  it('answers a matching If-None-Match with 304 and the validators', async (t) => {
    const { send } = memoryApp({ cacheControl: 'no-cache' });
    const first = await send('/data.txt');
    const etag = first.headers.get('etag')!;
    await first.text();
    const revalidated = await send('/data.txt', { headers: { 'if-none-match': etag } });
    t.equal(revalidated.status, 304);
    t.equal(revalidated.headers.get('etag'), etag);
    t.equal(revalidated.headers.get('cache-control'), 'no-cache');
    t.equal(revalidated.body, null);
    const weak = await send('/data.txt', { headers: { 'if-none-match': `W/${etag}` } });
    t.equal(weak.status, 304, 'If-None-Match uses weak comparison');
  });
  it('answers If-Modified-Since with 304 until the file changes', async (t) => {
    const { send, fs, touch } = memoryApp();
    const first = await send('/data.txt');
    const lastModified = first.headers.get('last-modified')!;
    await first.text();
    t.equal(
      (await send('/data.txt', { headers: { 'if-modified-since': lastModified } })).status,
      304,
    );
    touch();
    await fs.writeFile('/site/data.txt', new TextEncoder().encode('changed'));
    const changed = await send('/data.txt', { headers: { 'if-modified-since': lastModified } });
    t.equal(changed.status, 200);
    t.equal(await changed.text(), 'changed');
    t.notEqual(changed.headers.get('etag'), first.headers.get('etag'), 'ETag tracks the change');
  });
  it('answers a failed If-Match with 412', async (t) => {
    const { send } = memoryApp();
    t.equal((await send('/data.txt', { headers: { 'if-match': '"nope"' } })).status, 412);
  });
  it('omits validators when disabled', async (t) => {
    const { send } = memoryApp({ etag: false, lastModified: false });
    const res = await send('/data.txt', { headers: { 'if-none-match': '*' } });
    t.equal(res.status, 304, "'*' still matches an existing representation");
    const plain = await send('/data.txt');
    t.equal(plain.headers.get('etag'), null);
    t.equal(plain.headers.get('last-modified'), null);
  });
});

describe('staticFiles range requests (RFC 9110 §14)', () => {
  it('serves a single range as 206 with Content-Range', async (t) => {
    const { send } = memoryApp();
    const res = await send('/data.txt', { headers: { range: 'bytes=2-5' } });
    t.equal(res.status, 206);
    t.equal(res.headers.get('content-range'), `bytes 2-5/${BODY.length}`);
    t.equal(res.headers.get('content-length'), '4');
    t.equal(await res.text(), '2345');
    const suffix = await send('/data.txt', { headers: { range: 'bytes=-3' } });
    t.equal(await suffix.text(), 'hij');
  });
  it('answers an unsatisfiable range with 416 and the complete length', async (t) => {
    const { send } = memoryApp();
    const res = await send('/data.txt', { headers: { range: 'bytes=500-' } });
    t.equal(res.status, 416);
    t.equal(res.headers.get('content-range'), `bytes */${BODY.length}`);
  });
  it('serves the full file for multi-range, HEAD, or a stale If-Range', async (t) => {
    const { send } = memoryApp();
    const multi = await send('/data.txt', { headers: { range: 'bytes=0-1, 4-5' } });
    t.equal(multi.status, 200);
    t.equal(await multi.text(), BODY);
    const head = await send('/data.txt', { method: 'HEAD', headers: { range: 'bytes=0-1' } });
    t.equal(head.status, 200, 'Range is only defined for GET');
    const stale = await send('/data.txt', { headers: { range: 'bytes=0-1', 'if-range': '"old"' } });
    t.equal(stale.status, 200);
    t.equal(await stale.text(), BODY);
    const etag = (await send('/data.txt', { method: 'HEAD' })).headers.get('etag')!;
    const fresh = await send('/data.txt', { headers: { range: 'bytes=0-1', 'if-range': etag } });
    t.equal(fresh.status, 206);
    t.equal(await fresh.text(), '01');
  });
  it('streams large files in chunks across range boundaries', async (t) => {
    const big = new Uint8Array(200_000);
    for (let i = 0; i < big.length; i++) big[i] = i % 251;
    const fs = new MemoryFileSystem({ files: { '/site/big.bin': big } });
    const app = new App();
    app.layer(staticFiles('/site', { fs }));
    const res = (await app.handle(
      new Request('http://local/big.bin', { headers: { range: 'bytes=70000-150000' } }) as never,
    )) as unknown as Response;
    t.equal(res.status, 206);
    const bytes = new Uint8Array(await res.arrayBuffer());
    t.equal(bytes.byteLength, 80_001);
    t.deepEqual(bytes, big.subarray(70_000, 150_001));
  });
});

describe('staticFiles over a real listener', () => {
  it('sends 206 and HEAD lengths on the wire from a disk directory', async (t) => {
    const disk = new DiskFileSystem();
    const root = `/tmp/fino-static-${Math.floor(Math.random() * 1e9)}`;
    await disk.mkdir(root);
    await disk.writeFile(`${root}/data.txt`, new TextEncoder().encode(BODY));
    await disk.writeFile(`${root}-secret.txt`, new TextEncoder().encode('outside'));
    await disk.symlink(`${root}-secret.txt`, `${root}/escape.txt`);
    const app = new App();
    app.layer(staticFiles(root));
    const server = app.listen({ port: 0, hostname: '127.0.0.1' });
    try {
      const url = `http://127.0.0.1:${server.port}/data.txt`;
      const ranged = await fetch(url, { headers: { range: 'bytes=10-' } });
      t.equal(ranged.status, 206);
      t.equal(await ranged.text(), BODY.slice(10));
      const head = await fetch(url, { method: 'HEAD' });
      t.equal(head.status, 200);
      t.equal(head.headers.get('content-length'), String(BODY.length));
      t.equal(await head.text(), '');
      const escape = await fetch(`http://127.0.0.1:${server.port}/escape.txt`);
      t.equal(escape.status, 403, 'a disk symlink out of the root is refused');
      await escape.text();
    } finally {
      await server.close();
      await disk.unlink(`${root}/escape.txt`);
      await disk.unlink(`${root}-secret.txt`);
      await disk.unlink(`${root}/data.txt`);
      await disk.rmdir(root);
    }
  });
});
