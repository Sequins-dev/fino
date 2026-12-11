/**
 * Real upstream Web Platform Tests integration.
 *
 * The schedule is generated from the pinned upstream WPT commit fetched on
 * demand into a shared cache checkout (`$XDG_CACHE_HOME/fino/wpt/<sha>` or
 * `FINO_WPT_DIR`); test bodies are never copied into this repository. Runnable
 * `.any.js` files execute in isolated Fino child processes after loading
 * upstream `resources/testharness.js`.
 */
import { after, before, describe, it } from 'fino:test/test';
import { Process, cwd, env, execPath } from 'fino:process';
import { ensureWptCheckout } from './fixtures/wpt/checkout.ts';
import { WPT_MANIFEST } from './fixtures/wpt/manifest.generated.ts';
import {
  isServerGatedSkipReason,
  resolveWptServerMode,
  startWptServer,
  type WptServerHandle,
} from './fixtures/wpt/server.ts';
import { specSuiteSkipReason, specSuitesEnabled } from './spec-gate.ts';
import type { WptManifestEntry } from './fixtures/wpt/manifest.ts';
const decoder = new TextDecoder();
const setupMessage = [
  'Real WPT checkout is unavailable or the generated manifest is empty.',
  'Run with network access (or set FINO_WPT_DIR) and regenerate the manifest if needed:',
  '  ./target/release/fino tests/integration/fixtures/wpt/generate-manifest.ts',
].join('\n');
async function collect(readable: AsyncIterable<Uint8Array>): Promise<string> {
  let out = '';
  for await (const chunk of readable) out += decoder.decode(chunk);
  return out;
}
function timeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    promise,
    new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        reject(new Error(`${label} timed out after ${ms}ms`));
      }, ms);
    }),
  ]).finally(() => {
    if (timer !== undefined) clearTimeout(timer);
  });
}
async function runWpt(
  wptRoot: string,
  entry: WptManifestEntry,
  subtest: string | null,
  variant: string,
  serverOrigin: string | null = null,
): Promise<void> {
  const childEnv: Record<string, string | undefined> = {
    ...env,
    FINO_WPT_DIR: wptRoot,
  };
  if (serverOrigin !== null) {
    childEnv.FINO_WPT_ORIGIN = serverOrigin;
    childEnv.FINO_WPT_SERVER = '1';
  }
  const proc = new Process(
    execPath,
    ['tests/integration/fixtures/wpt/runner-child.ts', entry.path, subtest ?? '', variant],
    { cwd: cwd(), env: childEnv as Record<string, string> },
  );
  proc.stdin.close();
  const stdout = collect(proc.stdout);
  const stderr = collect(proc.stderr);
  const status = await timeout(proc.wait(), 1e4, `WPT ${entry.path}`);
  const out = (await stdout).trim();
  const err = await stderr;
  if (status.code !== 0) {
    let message = out;
    try {
      const parsed = JSON.parse(out.split(/\r?\n/).at(-1) ?? '{}');
      message = parsed.message ?? JSON.stringify(parsed.results ?? parsed);
    } catch {
      if (err.trim().length > 0) message = err.trim();
    }
    throw new Error(message);
  }
}
let wptRoot: string | null = null;
let checkoutError: Error | null = null;
if (specSuitesEnabled) {
  try {
    wptRoot = await ensureWptCheckout();
  } catch (err) {
    checkoutError = err instanceof Error ? err : new Error(String(err));
  }
}
const hasCheckout = wptRoot !== null;
const hasManifest = WPT_MANIFEST.entries.length > 0;
const categoryFilter = env.FINO_WPT_CATEGORY;
const pathFilter = env.FINO_WPT_PATH;
const fileLevel = env.FINO_WPT_FILE_LEVEL === '1';
const serverMode = resolveWptServerMode(env);
const deferredCategories = new Map<string, string>();
function selectedEntries(): WptManifestEntry[] {
  let entries = WPT_MANIFEST.entries;
  if (categoryFilter !== undefined && categoryFilter.length > 0) {
    const selected = new Set(
      categoryFilter
        .split(',')
        .map((part) => part.trim())
        .filter((part) => part.length > 0),
    );
    entries = entries.filter((entry) => selected.has(entry.category));
  }
  if (pathFilter !== undefined && pathFilter.length > 0) {
    entries = entries.filter((entry) => entry.path.includes(pathFilter));
  }
  return entries;
}
describe('upstream WPT web globals', () => {
  if (!specSuitesEnabled) {
    it('preflight', { skip: specSuiteSkipReason }, () => {});
  } else if (!hasCheckout || !hasManifest) {
    it('preflight', () => {
      throw checkoutError ?? new Error(setupMessage);
    });
  } else {
    const resolvedWptRoot = wptRoot!;
    const entries = selectedEntries();
    let activeServer: WptServerHandle | null = null;
    if (serverMode.enabled) {
      before(async () => {
        activeServer = await startWptServer({ wptRoot: resolvedWptRoot, vars: env });
      });
      after(async () => {
        if (activeServer !== null) {
          await activeServer.stop();
          activeServer = null;
        }
      });
    }
    if (entries.length === 0) {
      it('preflight', () => {
        throw new Error(
          `No WPT entries matched FINO_WPT_CATEGORY=${categoryFilter ?? ''} FINO_WPT_PATH=${pathFilter ?? ''}`,
        );
      });
    }
    for (const entry of entries) {
      const variants = entry.variants.length === 0 ? [''] : entry.variants;
      const variantSuffix = (variant: string) => (variant.length === 0 ? '' : ` ${variant}`);
      const deferredReason = deferredCategories.get(entry.category);
      const unlockedByServer =
        serverMode.enabled && !entry.runnable && isServerGatedSkipReason(entry.reason);
      const skipReason =
        deferredReason ??
        (entry.runnable || unlockedByServer ? false : (entry.reason ?? 'not runnable in Fino'));
      describe(`${entry.category} ${entry.path}`, { skip: skipReason }, () => {
        if (fileLevel || entry.subtests.length === 0) {
          for (const variant of variants) {
            it(`file${variantSuffix(variant)}`, async () => {
              await runWpt(resolvedWptRoot, entry, null, variant, activeServer?.origin ?? null);
            });
          }
        } else {
          for (const subtest of entry.subtests) {
            for (const variant of variants) {
              it(`${subtest.name}${variantSuffix(variant)}`, async () => {
                await runWpt(
                  resolvedWptRoot,
                  entry,
                  subtest.name,
                  variant,
                  activeServer?.origin ?? null,
                );
              });
            }
          }
        }
      });
    }
  }
});
