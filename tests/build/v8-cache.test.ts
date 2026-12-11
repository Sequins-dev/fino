/**
 * Focused regression tests for scripts/v8-cache.sh and scripts/v8-ninja-wrapper.sh.
 */
import { describe, it } from 'fino:test/test';
import { DiskFileSystem } from 'fino:file';
import { dirname, join } from 'fino:file/path';
import { cwd, env, pid, Process } from 'fino:process';

const fs = new DiskFileSystem();
const encoder = new TextEncoder();
const decoder = new TextDecoder();

const repoRoot = cwd();
const cacheScript = join(repoRoot, 'scripts', 'v8-cache.sh').toString();
const ninjaWrapper = join(repoRoot, 'scripts', 'v8-ninja-wrapper.sh').toString();

const SCRUBBED_ENV_KEYS = new Set([
  'CARGO_ENCODED_RUSTFLAGS',
  'CARGO_MANIFEST_DIR',
  'CI',
  'CLANG_BASE_PATH',
  'DISABLE_CLANG',
  'EXTRA_GN_ARGS',
  'FINO_V8_CACHE',
  'FINO_V8_CACHE_DIR',
  'GITHUB_ACTIONS',
  'GN_ARGS',
  'HOST',
  'LIBCLANG_PATH',
  'OUT_DIR',
  'PROFILE',
  'RUSTY_V8_ARCHIVE',
  'RUSTY_V8_SRC_BINDING_PATH',
  'TARGET',
  'V8_FORCE_DEBUG',
  'V8_FROM_SOURCE',
]);

interface CommandResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

function pjoin(...parts: string[]): string {
  return join(...parts).toString();
}

async function ensureDir(path: string): Promise<void> {
  if (!path || path === '/') return;
  try {
    await fs.stat(path);
    return;
  } catch {
    // Create missing parent chain first.
  }
  const parent = dirname(path).toString();
  if (parent && parent !== path) {
    await ensureDir(parent);
  }
  try {
    await fs.mkdir(path);
  } catch {
    await fs.stat(path);
  }
}

async function pathExists(path: string): Promise<boolean> {
  try {
    await fs.lstat(path);
    return true;
  } catch {
    return false;
  }
}

async function removeTree(path: string): Promise<void> {
  let info;
  try {
    info = await fs.lstat(path);
  } catch {
    return;
  }
  if (info.isDirectory()) {
    const entries = await fs.readdir(path);
    for (const entry of entries) {
      await removeTree(entry.path.toString());
    }
    await fs.rmdir(path);
  } else {
    await fs.unlink(path);
  }
}

function buildCleanEnv(overrides: Record<string, string | undefined> = {}): Record<string, string> {
  const result: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) {
    if (value !== undefined && !SCRUBBED_ENV_KEYS.has(key)) {
      result[key] = value;
    }
  }
  for (const [key, value] of Object.entries(overrides)) {
    if (value === undefined) {
      delete result[key];
    } else {
      result[key] = value;
    }
  }
  return result;
}

function concatBytes(chunks: Uint8Array[]): Uint8Array {
  let total = 0;
  for (const chunk of chunks) total += chunk.byteLength;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

async function runCommand(
  executable: string,
  args: string[],
  options: {
    env?: Record<string, string | undefined>;
    cwd?: string;
    stdinText?: string;
  } = {},
): Promise<CommandResult> {
  const proc = new Process(executable, args, {
    env: buildCleanEnv(options.env),
    cwd: options.cwd ?? repoRoot,
  });
  if (options.stdinText !== undefined) {
    await proc.stdin.write(encoder.encode(options.stdinText));
  }
  proc.stdin.close();

  const stdoutChunks: Uint8Array[] = [];
  const stderrChunks: Uint8Array[] = [];
  const [status] = await Promise.all([
    proc.wait(),
    (async () => {
      for await (const chunk of proc.stdout) stdoutChunks.push(chunk);
    })(),
    (async () => {
      for await (const chunk of proc.stderr) stderrChunks.push(chunk);
    })(),
  ]);

  return {
    code: status.code,
    stdout: decoder.decode(concatBytes(stdoutChunks)),
    stderr: decoder.decode(concatBytes(stderrChunks)),
  };
}

let tempCounter = 0;
async function withTempDir<T>(label: string, fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = pjoin('/tmp', `fino-v8-cache-test-${label}-${pid}-${Date.now()}-${++tempCounter}`);
  await ensureDir(dir);
  try {
    return await fn(dir);
  } finally {
    await removeTree(dir);
  }
}

async function writeExecutable(path: string, content: string): Promise<void> {
  await fs.writeFile(path, encoder.encode(content));
  await fs.chmod(path, 0o755);
}

async function readCargoDefaultGnArgs(): Promise<string> {
  const raw = decoder.decode(await fs.readFile(pjoin(repoRoot, '.cargo', 'config.toml')));
  const match = raw.match(/^\s*GN_ARGS\s*=\s*\{[^}]*\bvalue\s*=\s*"([^"]*)"/m);
  if (!match?.[1]) {
    throw new Error('Could not parse GN_ARGS from .cargo/config.toml');
  }
  return match[1];
}

describe('scripts/v8-cache.sh', () => {
  it('computes deterministic keys sensitive to profile, GN_ARGS, and build env', async (t) => {
    await withTempDir('keys', async (tmp) => {
      const cacheRoot = pjoin(tmp, 'cache');
      const baseEnv = { FINO_V8_CACHE_DIR: cacheRoot };

      const key1 = await runCommand(cacheScript, ['key'], { env: baseEnv });
      const key2 = await runCommand(cacheScript, ['key'], { env: baseEnv });
      t.equal(key1.code, 0, `key exit 0: ${key1.stderr}`);
      t.equal(key2.code, 0, `second key exit 0: ${key2.stderr}`);
      const debugKey = key1.stdout.trim();
      t.match(debugKey, /^[0-9a-f]{64}$/, 'key is a 64-hex SHA-256 digest');
      t.equal(key2.stdout.trim(), debugKey, 'key is deterministic across invocations');

      const dirRes = await runCommand(cacheScript, ['dir'], { env: baseEnv });
      t.equal(dirRes.code, 0);
      t.equal(dirRes.stdout.trim(), pjoin(cacheRoot, debugKey), 'dir joins cache root and key');

      const releaseRes = await runCommand(cacheScript, ['key', '--release'], { env: baseEnv });
      t.equal(releaseRes.code, 0);
      t.notEqual(releaseRes.stdout.trim(), debugKey, '--release changes the cache key');

      const gnArgsRes = await runCommand(cacheScript, ['key'], {
        env: { ...baseEnv, GN_ARGS: 'is_debug=true v8_enable_sandbox=true' },
      });
      t.equal(gnArgsRes.code, 0);
      t.notEqual(gnArgsRes.stdout.trim(), debugKey, 'GN_ARGS override changes the cache key');

      const extraGnRes = await runCommand(cacheScript, ['key'], {
        env: { ...baseEnv, EXTRA_GN_ARGS: 'v8_enable_verify_heap=true' },
      });
      t.equal(extraGnRes.code, 0);
      t.notEqual(extraGnRes.stdout.trim(), debugKey, 'EXTRA_GN_ARGS changes the cache key');

      const targetRes = await runCommand(cacheScript, ['key'], {
        env: { ...baseEnv, TARGET: 'x86_64-unknown-linux-musl' },
      });
      t.equal(targetRes.code, 0);
      t.notEqual(targetRes.stdout.trim(), debugKey, 'cross TARGET changes the cache key');

      const rustflagsRes = await runCommand(cacheScript, ['key'], {
        env: { ...baseEnv, CARGO_ENCODED_RUSTFLAGS: '-Zsanitizer=address' },
      });
      t.equal(rustflagsRes.code, 0);
      t.notEqual(
        rustflagsRes.stdout.trim(),
        debugKey,
        'CARGO_ENCODED_RUSTFLAGS changes the cache key',
      );

      // Inside Cargo, native builds set HOST == TARGET, default GN_ARGS from
      // .cargo/config.toml, and empty CARGO_ENCODED_RUSTFLAGS. Verify key parity.
      const defaultGnArgs = await readCargoDefaultGnArgs();
      const cargoNativeRes = await runCommand(cacheScript, ['key'], {
        env: {
          ...baseEnv,
          HOST: 'aarch64-apple-darwin',
          TARGET: 'aarch64-apple-darwin',
          GN_ARGS: defaultGnArgs,
          CARGO_ENCODED_RUSTFLAGS: '',
        },
      });
      t.equal(cargoNativeRes.code, 0);
      t.equal(
        cargoNativeRes.stdout.trim(),
        debugKey,
        'native Cargo build env produces the exact same key as outside Cargo',
      );
    });
  });

  it('handles miss, partial cache, seed, hit env exports, FINO_V8_CACHE=0, and exec', async (t) => {
    await withTempDir('lifecycle', async (tmp) => {
      const cacheRoot = pjoin(tmp, 'shared cache');
      const baseEnv = { FINO_V8_CACHE_DIR: cacheRoot };

      // 1. Cold miss: env prints nothing and exits 0; status reports miss.
      const missEnv = await runCommand(cacheScript, ['env'], { env: baseEnv });
      t.equal(missEnv.code, 0);
      t.equal(missEnv.stdout, '', 'env emits nothing on cache miss');

      const missStatus = await runCommand(cacheScript, ['status'], { env: baseEnv });
      t.equal(missStatus.code, 0);
      t.ok(missStatus.stdout.includes('status: miss'), 'status reports miss on empty cache');

      // exec on miss leaves V8 cache variables unset and preserves stdin/exit code.
      const missExec = await runCommand(
        cacheScript,
        [
          'exec',
          '--',
          '/bin/sh',
          '-c',
          'printf "%s|%s|%s|%s" "${V8_FROM_SOURCE:-}" "${RUSTY_V8_ARCHIVE:-}" "${RUSTY_V8_SRC_BINDING_PATH:-}" "$(cat)"',
        ],
        { env: baseEnv, stdinText: 'hello' },
      );
      t.equal(missExec.code, 0);
      t.equal(missExec.stdout, '|||hello', 'exec on miss does not inject env and preserves stdin');

      // 2. Partial cache (archive only) still counts as miss for env.
      const cacheDirRes = await runCommand(cacheScript, ['dir'], { env: baseEnv });
      const cacheDir = cacheDirRes.stdout.trim();
      await ensureDir(cacheDir);
      await fs.writeFile(pjoin(cacheDir, 'librusty_v8.a'), encoder.encode('partial-archive'));

      const partialEnv = await runCommand(cacheScript, ['env'], { env: baseEnv });
      t.equal(partialEnv.code, 0);
      t.equal(partialEnv.stdout, '', 'partial cache without src_binding.rs is a miss');

      // 3. Seed from a mock gn_out directory.
      const mockGnOut = pjoin(tmp, 'gn_out');
      await ensureDir(pjoin(mockGnOut, 'obj'));
      const archiveBytes = 'mock-librusty-v8-archive-bytes';
      const bindingBytes = '// mock src_binding.rs\npub const V8_OK: bool = true;\n';
      await fs.writeFile(pjoin(mockGnOut, 'obj', 'librusty_v8.a'), encoder.encode(archiveBytes));
      await fs.writeFile(pjoin(mockGnOut, 'src_binding.rs'), encoder.encode(bindingBytes));

      const seedRes = await runCommand(cacheScript, ['seed', mockGnOut], { env: baseEnv });
      t.equal(seedRes.code, 0, `seed succeeds: ${seedRes.stderr}`);
      t.equal(seedRes.stdout.trim(), cacheDir);

      const cachedArchive = pjoin(cacheDir, 'librusty_v8.a');
      const cachedBinding = pjoin(cacheDir, 'src_binding.rs');
      const metaPath = pjoin(cacheDir, 'meta.json');
      t.equal(decoder.decode(await fs.readFile(cachedArchive)), archiveBytes);
      t.equal(decoder.decode(await fs.readFile(cachedBinding)), bindingBytes);
      const meta = JSON.parse(decoder.decode(await fs.readFile(metaPath))) as {
        key: string;
        artifacts: Record<string, { size: number }>;
      };
      t.match(meta.key, /^[0-9a-f]{64}$/, 'meta.json records cache key');
      t.equal(meta.artifacts['librusty_v8.a']?.size, archiveBytes.length);
      t.equal(meta.artifacts['src_binding.rs']?.size, bindingBytes.length);

      // 4. Warm hit: status reports hit; env prints exact shell exports.
      const hitStatus = await runCommand(cacheScript, ['status'], { env: baseEnv });
      t.equal(hitStatus.code, 0);
      t.ok(hitStatus.stdout.includes('status: hit'), 'status reports hit after seed');
      t.ok(hitStatus.stdout.includes(cachedArchive), 'status includes librusty_v8.a path');
      t.ok(hitStatus.stdout.includes(cachedBinding), 'status includes src_binding.rs path');

      const hitEnv = await runCommand(cacheScript, ['env'], { env: baseEnv });
      t.equal(hitEnv.code, 0);
      t.equal(
        hitEnv.stdout,
        [
          'export V8_FROM_SOURCE=0',
          `export RUSTY_V8_ARCHIVE='${cachedArchive}'`,
          `export RUSTY_V8_SRC_BINDING_PATH='${cachedBinding}'`,
          '',
        ].join('\n'),
        'env emits exact shell export lines on hit',
      );

      // 5. FINO_V8_CACHE=0 disables hit in env and exec.
      const disabledEnv = await runCommand(cacheScript, ['env'], {
        env: { ...baseEnv, FINO_V8_CACHE: '0' },
      });
      t.equal(disabledEnv.code, 0);
      t.equal(disabledEnv.stdout, '', 'FINO_V8_CACHE=0 suppresses env exports');

      const disabledExec = await runCommand(
        cacheScript,
        [
          'exec',
          '--',
          '/bin/sh',
          '-c',
          'printf "%s|%s|%s" "${V8_FROM_SOURCE:-}" "${RUSTY_V8_ARCHIVE:-}" "${RUSTY_V8_SRC_BINDING_PATH:-}"',
        ],
        { env: { ...baseEnv, FINO_V8_CACHE: '0' } },
      );
      t.equal(disabledExec.code, 0);
      t.equal(disabledExec.stdout, '||', 'FINO_V8_CACHE=0 disables exec env injection');

      // 6. exec injects env vars on hit (with and without `--`) and propagates exit codes.
      const hitExecWithDash = await runCommand(
        cacheScript,
        [
          'exec',
          '--',
          '/bin/sh',
          '-c',
          'printf "%s|%s|%s" "$V8_FROM_SOURCE" "$RUSTY_V8_ARCHIVE" "$RUSTY_V8_SRC_BINDING_PATH"',
        ],
        { env: baseEnv },
      );
      t.equal(hitExecWithDash.code, 0);
      t.equal(
        hitExecWithDash.stdout,
        `0|${cachedArchive}|${cachedBinding}`,
        'exec -- injects V8 cache env vars on hit',
      );

      const hitExecNoDash = await runCommand(
        cacheScript,
        [
          'exec',
          '/bin/sh',
          '-c',
          'printf "%s|%s|%s" "$V8_FROM_SOURCE" "$RUSTY_V8_ARCHIVE" "$RUSTY_V8_SRC_BINDING_PATH"; exit 7',
        ],
        { env: baseEnv },
      );
      t.equal(hitExecNoDash.code, 7, 'exec propagates non-zero exit code');
      t.equal(
        hitExecNoDash.stdout,
        `0|${cachedArchive}|${cachedBinding}`,
        'exec without -- injects V8 cache env vars on hit',
      );
    });
  });
});

describe('scripts/v8-ninja-wrapper.sh local V8 cache', () => {
  async function setupNinjaFixture(tmp: string) {
    const outDir = pjoin(tmp, 'target', 'debug', 'build', 'v8-hash', 'out');
    const profileDir = pjoin(tmp, 'target', 'debug');
    const buildDir = pjoin(profileDir, 'gn_out');
    const ninjaBin = pjoin(profileDir, 'ninja_gn_binaries', 'ninja', 'ninja');
    const crateDir = pjoin(tmp, 'crate');
    const llvmRoot = pjoin(tmp, 'fake-llvm');
    const clangResource = pjoin(tmp, 'fake-clang-resource');

    await ensureDir(pjoin(profileDir, 'ninja_gn_binaries', 'ninja'));
    await ensureDir(buildDir);
    await ensureDir(pjoin(crateDir, 'third_party', 'icu', 'common'));
    await ensureDir(pjoin(llvmRoot, 'bin'));
    await ensureDir(pjoin(llvmRoot, 'lib'));
    await ensureDir(clangResource);

    await fs.writeFile(
      pjoin(crateDir, 'third_party', 'icu', 'common', 'icudtl.dat'),
      encoder.encode('icu'),
    );
    await fs.writeFile(pjoin(buildDir, 'args.gn'), encoder.encode('is_debug = false\n'));
    await writeExecutable(
      pjoin(llvmRoot, 'bin', 'clang'),
      `#!/bin/sh\nif [ "\${1:-}" = "-print-resource-dir" ]; then\n  printf '%s\\n' '${clangResource}'\nfi\n`,
    );

    return {
      outDir,
      buildDir,
      ninjaBin,
      crateDir,
      libclangPath: pjoin(llvmRoot, 'lib'),
      clangResource,
    };
  }

  it('short-circuits real_ninja on cache hit, restores archive, and sets fino-clang-resource', async (t) => {
    await withTempDir('ninja-hit', async (tmp) => {
      const cacheRoot = pjoin(tmp, 'cache');
      const fixture = await setupNinjaFixture(tmp);
      const sentinel = pjoin(tmp, 'ninja-was-invoked');

      await writeExecutable(fixture.ninjaBin, `#!/bin/sh\necho invoked > '${sentinel}'\nexit 99\n`);

      // Pre-populate the cache entry with a dummy archive.
      const cacheDirRes = await runCommand(cacheScript, ['dir'], {
        env: { FINO_V8_CACHE_DIR: cacheRoot },
      });
      t.equal(cacheDirRes.code, 0);
      const cacheDir = cacheDirRes.stdout.trim();
      await ensureDir(cacheDir);
      const cachedContent = 'cached-librusty-v8-static-archive-fixture';
      await fs.writeFile(pjoin(cacheDir, 'librusty_v8.a'), encoder.encode(cachedContent));

      const res = await runCommand(ninjaWrapper, ['-C', fixture.buildDir, 'rusty_v8'], {
        env: {
          FINO_V8_CACHE_DIR: cacheRoot,
          OUT_DIR: fixture.outDir,
          PROFILE: 'debug',
          CARGO_MANIFEST_DIR: fixture.crateDir,
          LIBCLANG_PATH: fixture.libclangPath,
        },
      });
      t.equal(res.code, 0, `wrapper exits 0 on cache hit: ${res.stderr}`);

      const restored = decoder.decode(
        await fs.readFile(pjoin(fixture.buildDir, 'obj', 'librusty_v8.a')),
      );
      t.equal(restored, cachedContent, 'restored librusty_v8.a matches cached archive');

      t.equal(await pathExists(sentinel), false, 'real_ninja was not invoked on cache hit');

      const linkTarget = await fs.readlink(pjoin(fixture.crateDir, 'fino-clang-resource'));
      t.equal(
        linkTarget,
        fixture.clangResource,
        'fino-clang-resource points to the LIBCLANG_PATH clang resource dir',
      );
    });
  });

  it('populates cache on miss and bypasses cache for -t tools, FINO_V8_CACHE=0, and CI', async (t) => {
    await withTempDir('ninja-miss', async (tmp) => {
      const cacheRoot = pjoin(tmp, 'cache');
      const fixture = await setupNinjaFixture(tmp);
      const builtContent = 'freshly-built-librusty-v8-archive';

      await writeExecutable(
        fixture.ninjaBin,
        `#!/bin/sh
if [ "\${3:-}" = "-t" ]; then
  printf 'graph-output\\n'
  exit 0
fi
mkdir -p '${fixture.buildDir}/obj'
printf '%s' '${builtContent}' > '${fixture.buildDir}/obj/librusty_v8.a'
printf 'ninja-ran\\n'
`,
      );

      // 1. Cache miss invokes real_ninja and saves librusty_v8.a to cache.
      const missRes = await runCommand(ninjaWrapper, ['-C', fixture.buildDir, 'rusty_v8'], {
        env: {
          FINO_V8_CACHE_DIR: cacheRoot,
          OUT_DIR: fixture.outDir,
          PROFILE: 'debug',
          CARGO_MANIFEST_DIR: fixture.crateDir,
        },
      });
      t.equal(missRes.code, 0, `miss run succeeds: ${missRes.stderr}`);
      t.equal(missRes.stdout.trim(), 'ninja-ran', 'real_ninja ran on cache miss');

      const cacheDir = (
        await runCommand(cacheScript, ['dir'], { env: { FINO_V8_CACHE_DIR: cacheRoot } })
      ).stdout.trim();
      t.equal(
        decoder.decode(await fs.readFile(pjoin(cacheDir, 'librusty_v8.a'))),
        builtContent,
        'cache miss populated librusty_v8.a in shared cache',
      );

      // 2. Ninja -t graph bypasses cache even when warm.
      const toolRes = await runCommand(
        ninjaWrapper,
        ['-C', fixture.buildDir, '-t', 'graph', 'rusty_v8'],
        {
          env: {
            FINO_V8_CACHE_DIR: cacheRoot,
            OUT_DIR: fixture.outDir,
            PROFILE: 'debug',
            CARGO_MANIFEST_DIR: fixture.crateDir,
          },
        },
      );
      t.equal(toolRes.code, 0);
      t.equal(toolRes.stdout.trim(), 'graph-output', '-t graph passes through to real_ninja');

      // 3. FINO_V8_CACHE=0 and CI=true bypass warm cache.
      for (const extra of [{ FINO_V8_CACHE: '0' }, { CI: 'true' }, { GITHUB_ACTIONS: 'true' }]) {
        const bypassRes = await runCommand(ninjaWrapper, ['-C', fixture.buildDir, 'rusty_v8'], {
          env: {
            FINO_V8_CACHE_DIR: cacheRoot,
            OUT_DIR: fixture.outDir,
            PROFILE: 'debug',
            CARGO_MANIFEST_DIR: fixture.crateDir,
            ...extra,
          },
        });
        t.equal(bypassRes.code, 0);
        t.equal(
          bypassRes.stdout.trim(),
          'ninja-ran',
          `bypass (${JSON.stringify(extra)}) invokes real_ninja`,
        );
      }
    });
  });
});
