/**
 * Tests for engine-agnostic model file resolution (internal:model/source),
 * the hub behavior it relies on, and the local-model runtime helpers.
 */
import { describe, it } from 'fino:test/test';
import { DiskFileSystem } from 'fino:file';
import { join } from 'fino:file/path';
import { cwd } from 'fino:process';
import { HubClient, IntegrityError } from 'fino:model/hub';
import { ensureDir } from 'internal:model/hub/cache';
import { resolveModelFile, sharedHubClient } from 'internal:model/source';
import {
  decodeGeneration,
  selectContextReset,
  type SymbolOpener,
} from 'internal:ai/model/local-runtime';

const fs = new DiskFileSystem();
const encoder = new TextEncoder();

async function tempDir(label: string): Promise<string> {
  const dir = join('/tmp', `fino-model-source-${label}-${Date.now()}-${Math.random()}`).toString();
  await ensureDir(dir);
  return dir;
}

async function sha256Hex(bytes: Uint8Array<ArrayBuffer>): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  return [...digest].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/** A hub serving `files` from `owner/repo`, counting requests by kind. */
function hubTransport(files: Record<string, Uint8Array<ArrayBuffer>>, commit = 'c'.repeat(40)) {
  const requests: string[] = [];
  let down = false;
  const fetch = async (input: string) => {
    if (down) throw new TypeError('network unreachable');
    requests.push(input);
    const url = new URL(input);
    if (url.pathname.startsWith('/api/models/')) {
      return Response.json({
        sha: commit,
        siblings: Object.entries(files).map(([name, bytes]) => ({
          rfilename: name,
          size: bytes.byteLength,
        })),
      });
    }
    const name = decodeURIComponent(url.pathname.split('/').pop() ?? '');
    const bytes = files[name];
    if (bytes) {
      // Yield so concurrent callers overlap with an in-flight transfer.
      await new Promise((resolve) => setTimeout(resolve, 5));
      return new Response(bytes, { headers: { 'content-length': String(bytes.byteLength) } });
    }
    return new Response('not found', { status: 404 });
  };
  return {
    requests,
    fetch,
    fileRequests: () => requests.filter((url) => url.includes('/resolve/')).length,
    goOffline: () => {
      down = true;
    },
  };
}

const throwingHub = {
  download() {
    throw new Error('the hub must not be consulted');
  },
} as unknown as HubClient;
const throwingFetch = () => {
  throw new Error('the network must not be touched');
};

describe('resolveModelFile: local paths', () => {
  it('returns a plain string path without touching a hub, cache, or network', async (t) => {
    const path = await resolveModelFile('/models/tiny.gguf', {
      hub: throwingHub,
      fetch: throwingFetch as never,
      cacheDir: '/nonexistent/cache',
    });
    t.equal(path, '/models/tiny.gguf');
  });

  it('returns a { path } source the same way and still applies accept', async (t) => {
    const accepted: string[] = [];
    const path = await resolveModelFile(
      { path: '/models/tiny.gguf' },
      {
        hub: throwingHub,
        fetch: throwingFetch as never,
        accept: (name) => void accepted.push(name),
      },
    );
    t.equal(path, '/models/tiny.gguf');
    t.deepEqual(accepted, ['/models/tiny.gguf']);
    await t.rejects(
      () =>
        resolveModelFile('/models/tiny.bin', {
          accept: () => {
            throw new Error('not gguf');
          },
        }),
      /not gguf/,
    );
    await t.rejects(() => resolveModelFile({ path: '' }), TypeError);
  });
});

describe('resolveModelFile: hub sources', () => {
  it('writes no lockfile unless one is configured', async (t) => {
    const cacheDir = await tempDir('nolock');
    const transport = hubTransport({ 'tiny.gguf': encoder.encode('weights') });
    const lock = `${cwd().replace(/\/$/, '')}/models.lock`;
    const before = await fs.stat(lock).then(
      () => true,
      () => false,
    );
    await resolveModelFile(
      { repo: 'owner/repo', file: 'tiny.gguf' },
      { cacheDir, endpoint: 'http://hub.test', fetch: transport.fetch as never },
    );
    const after = await fs.stat(lock).then(
      () => true,
      () => false,
    );
    t.equal(after, before, 'resolving a model does not create ./models.lock');
    t.equal(sharedHubClient({ cacheDir }).lockfilePath, null);
  });

  it('loads a cached file offline without a lockfile', async (t) => {
    const cacheDir = await tempDir('offline');
    const transport = hubTransport({ 'tiny.gguf': encoder.encode('weights') });
    const make = (offline = false) =>
      new HubClient({
        endpoint: 'http://hub.test',
        cacheDir,
        lockfile: null,
        token: null,
        fetch: transport.fetch as never,
        offline,
      });
    const first = await make().download({ repo: 'owner/repo' }, 'tiny.gguf');
    transport.goOffline();
    const viaOutage = await make().download({ repo: 'owner/repo' }, 'tiny.gguf');
    t.equal(viaOutage.path, first.path, 'a network outage falls back to the cached revision');
    const viaOffline = await make(true).download({ repo: 'owner/repo' }, 'tiny.gguf');
    t.equal(viaOffline.path, first.path, 'offline mode finds the cached revision');
    await t.rejects(
      () => make(true).download({ repo: 'owner/other' }, 'tiny.gguf'),
      /offline/,
      'an uncached repository still fails clearly offline',
    );
  });

  it('does not fall back to the cache on a 4xx', async (t) => {
    const cacheDir = await tempDir('notfound');
    const transport = hubTransport({ 'tiny.gguf': encoder.encode('weights') });
    const hub = new HubClient({
      endpoint: 'http://hub.test',
      cacheDir,
      lockfile: null,
      token: null,
      fetch: transport.fetch as never,
    });
    await hub.download({ repo: 'owner/repo' }, 'tiny.gguf');
    const gone = new HubClient({
      endpoint: 'http://hub.test',
      cacheDir,
      lockfile: null,
      token: null,
      fetch: (async () => new Response('gone', { status: 404 })) as never,
    });
    await t.rejects(() => gone.download({ repo: 'owner/repo' }, 'tiny.gguf'), /HTTP 404/);
  });

  it('downloads a file once for concurrent callers', async (t) => {
    const cacheDir = await tempDir('dedupe');
    const transport = hubTransport({ 'tiny.gguf': encoder.encode('weights'.repeat(1000)) });
    const hub = new HubClient({
      endpoint: 'http://hub.test',
      cacheDir,
      lockfile: null,
      token: null,
      fetch: transport.fetch as never,
    });
    const files = await Promise.all([
      hub.download({ repo: 'owner/repo' }, 'tiny.gguf'),
      hub.download({ repo: 'owner/repo' }, 'tiny.gguf'),
      hub.download({ repo: 'owner/repo' }, 'tiny.gguf'),
    ]);
    t.equal(transport.fileRequests(), 1, 'one transfer serves every caller');
    t.ok(files.every((file) => file.path === files[0]!.path));
    t.equal(sharedHubClient({ cacheDir }), sharedHubClient({ cacheDir }), 'clients are shared');
  });

  it('keeps a shared download alive while another caller still waits', async (t) => {
    const cacheDir = await tempDir('abort');
    const transport = hubTransport({ 'tiny.gguf': encoder.encode('weights') });
    const hub = new HubClient({
      endpoint: 'http://hub.test',
      cacheDir,
      lockfile: null,
      token: null,
      fetch: transport.fetch as never,
    });
    const controller = new AbortController();
    const quitter = hub.download({ repo: 'owner/repo' }, 'tiny.gguf', {
      signal: controller.signal,
    });
    const stayer = hub.download({ repo: 'owner/repo' }, 'tiny.gguf');
    controller.abort(new Error('caller gave up'));
    await t.rejects(() => quitter, /caller gave up/);
    const file = await stayer;
    t.equal(new TextDecoder().decode(await fs.readFile(file.path)), 'weights');
  });

  it('reuses a file from the pre-hub cache layout without a request', async (t) => {
    const legacy = await tempDir('legacy');
    const dir = join(legacy, 'owner__repo', 'main').toString();
    await ensureDir(dir);
    await fs.writeFile(join(dir, 'tiny.gguf').toString(), encoder.encode('old weights'));
    const path = await resolveModelFile(
      { repo: 'owner/repo', file: 'tiny.gguf' },
      { hub: throwingHub, legacyCacheDir: legacy },
    );
    t.equal(path, join(dir, 'tiny.gguf').toString());
  });
});

describe('resolveModelFile: { url, sha256 } sources', () => {
  function urlTransport(bytes: Uint8Array<ArrayBuffer>) {
    const requests: string[] = [];
    const fetch = async (input: string) => {
      requests.push(input);
      return new Response(bytes, { headers: { 'content-length': String(bytes.byteLength) } });
    };
    return { requests, fetch };
  }

  it('downloads, verifies, and caches by digest', async (t) => {
    const cacheDir = await tempDir('url');
    const bytes = encoder.encode('gguf payload');
    const sha256 = await sha256Hex(bytes);
    const transport = urlTransport(bytes);
    const source = { url: 'https://models.example/v1/tiny.gguf', sha256: sha256.toUpperCase() };
    const path = await resolveModelFile(source, { cacheDir, fetch: transport.fetch as never });
    t.equal(new TextDecoder().decode(await fs.readFile(path)), 'gguf payload');
    t.ok(path.includes(sha256), 'stored content-addressed');
    const again = await resolveModelFile(source, { cacheDir, fetch: throwingFetch as never });
    t.equal(again, path, 'a cached digest needs no request');
    t.equal(transport.requests.length, 1);
  });

  it('refuses bytes that do not match the digest and caches nothing', async (t) => {
    const cacheDir = await tempDir('url-bad');
    const transport = urlTransport(encoder.encode('tampered'));
    const sha256 = await sha256Hex(encoder.encode('expected'));
    await t.rejects(
      () =>
        resolveModelFile(
          { url: 'https://models.example/tiny.gguf', sha256 },
          { cacheDir, fetch: transport.fetch as never },
        ),
      IntegrityError,
    );
    const stillMissing = await fs.stat(join(cacheDir, 'blobs').toString()).then(
      () => true,
      () => false,
    );
    t.equal(stillMissing, false, 'no blob is committed for unverified bytes');
  });

  it('requires a sha256 and an http(s) URL, and applies accept', async (t) => {
    const fetch = throwingFetch as never;
    await t.rejects(
      () => resolveModelFile({ url: 'https://x.test/a.gguf', sha256: '' }, { fetch }),
      /sha256/,
    );
    await t.rejects(
      () => resolveModelFile({ url: 'https://x.test/a.gguf' } as never, { fetch }),
      /sha256/,
    );
    await t.rejects(
      () => resolveModelFile({ url: 'file:///etc/passwd', sha256: 'a'.repeat(64) }, { fetch }),
      /http\(s\)/,
    );
    await t.rejects(
      () =>
        resolveModelFile(
          { url: 'https://x.test/a.bin', sha256: 'a'.repeat(64) },
          {
            fetch,
            accept: () => {
              throw new Error('not gguf');
            },
          },
        ),
      /not gguf/,
    );
  });
});

describe('decodeGeneration', () => {
  function stepper(chunks: number[][]) {
    let at = 0;
    return {
      async next() {
        return at < chunks.length ? new Uint8Array(chunks[at++]!) : null;
      },
    };
  }
  const bytes = (text: string) => [...encoder.encode(text)];

  it('emits only complete code points when tokens split multibyte characters', async (t) => {
    const all = bytes('café ☕ 日本');
    // One byte per token splits every multibyte character.
    const pieces: string[] = [];
    const result = await decodeGeneration(stepper(all.map((b) => [b])), {
      maxTokens: 100,
      stopSequences: [],
      onPiece: (piece) => void pieces.push(piece),
    });
    t.equal(result.text, 'café ☕ 日本');
    t.equal(pieces.join(''), 'café ☕ 日本');
    t.ok(
      pieces.every((piece) => !piece.includes('�')),
      'no replacement characters are streamed',
    );
    t.equal(result.outputTokens, all.length);
    t.equal(result.stopReason, 'end_turn');
  });

  it('matches non-ASCII stop sequences across token boundaries', async (t) => {
    const all = bytes('hello ☕ world');
    const result = await decodeGeneration(stepper(all.map((b) => [b])), {
      maxTokens: 100,
      stopSequences: ['☕'],
    });
    t.equal(result.stopReason, 'stop_sequence');
    t.equal(result.text, 'hello ');
  });

  it('flushes a code point cut off by maxTokens as a replacement character', async (t) => {
    const all = bytes('a☕');
    const result = await decodeGeneration(stepper(all.map((b) => [b])), {
      maxTokens: 2,
      stopSequences: [],
    });
    t.equal(result.stopReason, 'max_tokens');
    t.equal(result.text, 'a�');
  });

  it('checks the abort signal before every token', async (t) => {
    const controller = new AbortController();
    let reads = 0;
    const source = {
      async next() {
        reads++;
        if (reads === 2) controller.abort(new Error('halt'));
        return new Uint8Array([97]);
      },
    };
    await t.rejects(
      () =>
        decodeGeneration(source, {
          maxTokens: 10,
          stopSequences: [],
          signal: controller.signal,
        }),
      /halt/,
    );
    t.equal(reads, 2);
  });
});

describe('selectContextReset', () => {
  function opener(available: Record<string, (...args: unknown[]) => unknown>): SymbolOpener {
    return (symbols) => {
      const bound: Record<string, (...args: unknown[]) => unknown> = {};
      for (const name of Object.keys(symbols)) {
        const fn = available[name];
        if (!fn) throw new Error(`symbol ${name} not found`);
        bound[name] = fn;
      }
      return { symbols: bound };
    };
  }

  it('prefers the memory API', (t) => {
    const calls: unknown[][] = [];
    const reset = selectContextReset(
      opener({
        llama_get_memory: (ctx) => `mem:${String(ctx)}`,
        llama_memory_clear: (...args) => void calls.push(args),
        llama_kv_self_clear: () => calls.push(['wrong']),
      }),
    )!;
    reset('ctx');
    t.deepEqual(calls, [['mem:ctx', true]]);
  });

  it('falls back to the older KV clear calls in order', (t) => {
    const calls: string[] = [];
    selectContextReset(
      opener({
        llama_kv_self_clear: (ctx) => void calls.push(`self:${String(ctx)}`),
        llama_kv_cache_clear: () => void calls.push('cache'),
      }),
    )!('c1');
    selectContextReset(
      opener({ llama_kv_cache_clear: (ctx) => void calls.push(`cache:${String(ctx)}`) }),
    )!('c2');
    t.deepEqual(calls, ['self:c1', 'cache:c2']);
    t.equal(selectContextReset(opener({})), null);
  });
});
