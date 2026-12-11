import { DiskFileSystem } from 'fino:file';
import { cwd, exit } from 'fino:process';
import { dirname, join, relative } from 'fino:file/path';
import { WPT_CATEGORIES } from './categories.ts';
import { ensureWptCheckout, WPT_COMMIT } from './checkout.ts';
import type { WptManifest, WptManifestEntry, WptManifestSubtest } from './manifest.ts';
const fs = new DiskFileSystem();
const decoder = new TextDecoder();
const encoder = new TextEncoder();
let root = '';
async function readText(path: string): Promise<string> {
  return decoder.decode(await fs.readFile(path));
}
const outPath = join(cwd(), 'tests/integration/fixtures/wpt/manifest.generated.ts').toString();
function classify(path: string): string {
  if (path.endsWith('.any.js')) return '.any.js';
  if (path.endsWith('.worker.js')) return '.worker.js';
  if (path.endsWith('.window.js')) return '.window.js';
  if (path.endsWith('.https.html')) return '.https.html';
  if (path.endsWith('.html')) return '.html';
  if (path.endsWith('.js')) return '.js';
  return 'unknown';
}
function discoverMeta(source: string): {
  variants: string[];
  scripts: string[];
  globals: string[];
} {
  const variants: string[] = [];
  const scripts: string[] = [];
  const globals: string[] = [];
  for (const line of source.split(/\r?\n/)) {
    const match = /^\/\/\s*META:\s*([^=]+)=(.*)$/.exec(line.trim());
    if (match === null) continue;
    const key = match[1]!.trim();
    const value = match[2]!.trim();
    if (key === 'variant') variants.push(value);
    if (key === 'script') scripts.push(value);
    if (key === 'global')
      globals.push(
        ...value
          .split(',')
          .map((part) => part.trim())
          .filter((part) => part.length > 0),
      );
  }
  return {
    variants,
    scripts,
    globals,
  };
}
function discoverSubtests(source: string): WptManifestSubtest[] {
  const subtests: WptManifestSubtest[] = [];
  const pattern = /\b(test|promise_test|async_test)\s*\(/g;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(source)) !== null) {
    const kind = match[1] as WptManifestSubtest['kind'];
    const call = readCallArguments(source, pattern.lastIndex);
    if (call === null) continue;
    pattern.lastIndex = call.end;
    const name = readStringExpression(call.args[1] ?? '');
    if (name !== null)
      subtests.push({
        kind,
        name,
      });
  }
  return subtests;
}
function readCallArguments(
  source: string,
  start: number,
): {
  args: string[];
  end: number;
} | null {
  const args: string[] = [];
  let argStart = start;
  let parenDepth = 1;
  let braceDepth = 0;
  let bracketDepth = 0;
  let quote: string | null = null;
  let escaped = false;
  for (let i = start; i < source.length; i++) {
    const ch = source[i]!;
    if (quote !== null) {
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') {
      quote = ch;
      continue;
    }
    if (ch === '(') parenDepth++;
    else if (ch === ')') parenDepth--;
    else if (ch === '{') braceDepth++;
    else if (ch === '}') braceDepth--;
    else if (ch === '[') bracketDepth++;
    else if (ch === ']') bracketDepth--;
    if (parenDepth === 0) {
      args.push(source.slice(argStart, i).trim());
      return {
        args,
        end: i + 1,
      };
    }
    if (ch === ',' && parenDepth === 1 && braceDepth === 0 && bracketDepth === 0) {
      args.push(source.slice(argStart, i).trim());
      argStart = i + 1;
    }
  }
  return null;
}
function readStringExpression(expression: string): string | null {
  const parts: string[] = [];
  let rest = expression.trim();
  while (rest.length > 0) {
    const match = /^(['"`])((?:\\.|(?!\1)[\s\S])*)\1/.exec(rest);
    if (match === null) return null;
    if (match[1] === '`' && /\$\{/.test(match[2]!)) return null;
    parts.push(decodeStringLiteral(match[2]!));
    rest = rest.slice(match[0].length).trim();
    if (rest.length === 0) break;
    if (!rest.startsWith('+')) return null;
    rest = rest.slice(1).trim();
  }
  return parts.length === 0 ? null : parts.join('');
}
function decodeStringLiteral(raw: string): string {
  return raw
    .replace(/\\n/g, '\n')
    .replace(/\\r/g, '\r')
    .replace(/\\t/g, '	')
    .replace(/\\(['"`\\])/g, '$1');
}
function usesOnlyLocalFetchFixtures(path: string): boolean {
  return (
    path.startsWith('urlpattern/') ||
    path === 'url/url-constructor.any.js' ||
    path === 'url/url-origin.any.js' ||
    path === 'url/url-setters.any.js' ||
    path === 'url/IdnaTestV2.any.js' ||
    path === 'url/IdnaTestV2-removed.any.js' ||
    path === 'html/webappapis/atob/base64.any.js'
  );
}
const WEBCRYPTO_RUNNABLE_PATHS = new Set([
  'WebCryptoAPI/crypto_key_cached_slots.https.any.js',
  'WebCryptoAPI/derive_bits_keys/cfrg_curves_bits_curve25519.https.any.js',
  'WebCryptoAPI/derive_bits_keys/cfrg_curves_keys_curve25519.https.any.js',
  'WebCryptoAPI/derive_bits_keys/derive_key_and_encrypt.https.any.js',
  'WebCryptoAPI/derive_bits_keys/derived_bits_length.https.any.js',
  'WebCryptoAPI/derive_bits_keys/ecdh_bits.https.any.js',
  'WebCryptoAPI/derive_bits_keys/ecdh_keys.https.any.js',
  'WebCryptoAPI/derive_bits_keys/hkdf.https.any.js',
  'WebCryptoAPI/derive_bits_keys/pbkdf2.https.any.js',
  'WebCryptoAPI/digest/digest.https.any.js',
  'WebCryptoAPI/encrypt_decrypt/aes_cbc.https.any.js',
  'WebCryptoAPI/encrypt_decrypt/aes_ctr.https.any.js',
  'WebCryptoAPI/encrypt_decrypt/aes_gcm.https.any.js',
  'WebCryptoAPI/encrypt_decrypt/aes_gcm_256_iv.https.any.js',
  'WebCryptoAPI/encrypt_decrypt/rsa_oaep.https.any.js',
  'WebCryptoAPI/generateKey/failures_AES-CBC.https.any.js',
  'WebCryptoAPI/generateKey/failures_AES-CTR.https.any.js',
  'WebCryptoAPI/generateKey/failures_AES-GCM.https.any.js',
  'WebCryptoAPI/generateKey/failures_AES-KW.https.any.js',
  'WebCryptoAPI/generateKey/failures_ECDH.https.any.js',
  'WebCryptoAPI/generateKey/failures_ECDSA.https.any.js',
  'WebCryptoAPI/generateKey/failures_Ed25519.https.any.js',
  'WebCryptoAPI/generateKey/failures_HMAC.https.any.js',
  'WebCryptoAPI/generateKey/failures_RSA-OAEP.https.any.js',
  'WebCryptoAPI/generateKey/failures_RSA-PSS.https.any.js',
  'WebCryptoAPI/generateKey/failures_RSASSA-PKCS1-v1_5.https.any.js',
  'WebCryptoAPI/generateKey/failures_X25519.https.any.js',
  'WebCryptoAPI/generateKey/successes_AES-CBC.https.any.js',
  'WebCryptoAPI/generateKey/successes_AES-CTR.https.any.js',
  'WebCryptoAPI/generateKey/successes_AES-GCM.https.any.js',
  'WebCryptoAPI/generateKey/successes_AES-KW.https.any.js',
  'WebCryptoAPI/generateKey/successes_ECDH.https.any.js',
  'WebCryptoAPI/generateKey/successes_ECDSA.https.any.js',
  'WebCryptoAPI/generateKey/successes_Ed25519.https.any.js',
  'WebCryptoAPI/generateKey/successes_HMAC.https.any.js',
  'WebCryptoAPI/generateKey/successes_RSA-OAEP.https.any.js',
  'WebCryptoAPI/generateKey/successes_RSA-PSS.https.any.js',
  'WebCryptoAPI/generateKey/successes_RSASSA-PKCS1-v1_5.https.any.js',
  'WebCryptoAPI/generateKey/successes_X25519.https.any.js',
  'WebCryptoAPI/getRandomValues.any.js',
  'WebCryptoAPI/idlharness.https.any.js',
  'WebCryptoAPI/import_export/crashtests/importKey-unsettled-promise.https.any.js',
  'WebCryptoAPI/import_export/ec_importKey_failures_ECDH.https.any.js',
  'WebCryptoAPI/import_export/ec_importKey_failures_ECDSA.https.any.js',
  'WebCryptoAPI/import_export/okp_importKey_Ed25519.https.any.js',
  'WebCryptoAPI/import_export/okp_importKey_X25519.https.any.js',
  'WebCryptoAPI/import_export/okp_importKey_failures_Ed25519.https.any.js',
  'WebCryptoAPI/import_export/okp_importKey_failures_X25519.https.any.js',
  'WebCryptoAPI/import_export/rsa_importKey.https.any.js',
  'WebCryptoAPI/import_export/symmetric_importKey.https.any.js',
  'WebCryptoAPI/normalize-algorithm-name.https.any.js',
  'WebCryptoAPI/randomUUID.https.any.js',
  'WebCryptoAPI/serialization/aes-cbc.https.any.js',
  'WebCryptoAPI/serialization/aes-ctr.https.any.js',
  'WebCryptoAPI/serialization/aes-gcm.https.any.js',
  'WebCryptoAPI/serialization/aes-kw.https.any.js',
  'WebCryptoAPI/serialization/ecdh.https.any.js',
  'WebCryptoAPI/serialization/ecdsa.https.any.js',
  'WebCryptoAPI/serialization/ed25519.https.any.js',
  'WebCryptoAPI/serialization/hmac.https.any.js',
  'WebCryptoAPI/serialization/rsa-oaep.https.any.js',
  'WebCryptoAPI/serialization/rsa-pss.https.any.js',
  'WebCryptoAPI/serialization/rsassa-pkcs1-v1_5.https.any.js',
  'WebCryptoAPI/serialization/x25519.https.any.js',
  'WebCryptoAPI/sign_verify/ecdsa.https.any.js',
  'WebCryptoAPI/sign_verify/eddsa_curve25519.https.any.js',
  'WebCryptoAPI/sign_verify/hmac.https.any.js',
  'WebCryptoAPI/sign_verify/rsa_pkcs.https.any.js',
  'WebCryptoAPI/sign_verify/rsa_pss.https.any.js',
  'WebCryptoAPI/wrapKey_unwrapKey/wrapKey_unwrapKey.https.any.js',
]);
function unsupportedWebCryptoWpt(path: string, type: string): boolean {
  return (
    path.startsWith('WebCryptoAPI/') && type === '.any.js' && !WEBCRYPTO_RUNNABLE_PATHS.has(path)
  );
}
function needsWptServer(path: string, source: string): boolean {
  if (usesOnlyLocalFetchFixtures(path)) return false;
  return (
    /\bfetch\s*\(\s*['"`]\/(?!media\/)/.test(source) ||
    /\bfetch\s*\(\s*['"`](?:resources\/|\.{1,2}\/)/.test(source) ||
    /\bfetch\s*\(\s*['"`](?![A-Za-z][A-Za-z0-9+.-]*:)/.test(source) ||
    /\bfetch\s*\(\s*RESOURCES_DIR\b/.test(source) ||
    /\bnew\s+EventSource\s*\(\s*['"`](?:resources\/|\.{1,2}\/|\/)/.test(source) ||
    /\bRESOURCES_DIR\b/.test(source) ||
    /\bget_host_info\s*\(/.test(source) ||
    /\{\{host\}\}/.test(source) ||
    /\bweb-platform\.test\b/.test(source) ||
    /['"`]\.\.\/resources\//.test(source) ||
    /\bfetch\s*\(\s*location\.href\b/.test(source) ||
    /\bnew\s+XMLHttpRequest\b/.test(source) ||
    /\/fetch\/api\/resources\//.test(source) ||
    /\?pipe=sub\b/.test(source)
  );
}
function resolveMetaScriptPath(basePath: string, specifier: string): string {
  if (specifier === '/resources/WebIDLParser.js') {
    return join(root, 'resources/webidl2/lib/webidl2.js').toString();
  }
  return specifier.startsWith('/')
    ? join(root, specifier.slice(1)).toString()
    : join(dirname(basePath).toString(), specifier).toString();
}
function runnableStatus(
  path: string,
  type: string,
  source: string,
  missingScripts: string[],
  metaGlobals: string[],
): {
  runnable: boolean;
  reason: string | null;
} {
  if (path.includes('.sub.'))
    return {
      runnable: false,
      reason: 'requires WPT server .sub preprocessing',
    };
  if (missingScripts.length > 0)
    return {
      runnable: false,
      reason: `requires missing WPT META script ${missingScripts[0]}`,
    };
  if (
    metaGlobals.length > 0 &&
    metaGlobals.every((global) => global !== 'window') &&
    metaGlobals.some((global) => /worker/i.test(global))
  ) {
    return {
      runnable: false,
      reason: 'requires Worker test environment',
    };
  }
  if (path === 'url/IdnaTestV2.any.js' || path === 'url/IdnaTestV2-removed.any.js') {
    return {
      runnable: true,
      reason: null,
    };
  }
  if (path === 'html/webappapis/structured-clone/structured-clone.any.js') {
    return {
      runnable: false,
      reason: 'requires HTML structuredClone conformance for full battery-of-tests cases',
    };
  }
  if (metaGlobals.length > 0 && metaGlobals.every((global) => global === 'window')) {
    return {
      runnable: false,
      reason: 'requires document/window navigation',
    };
  }
  if (/\/owning-type(?:-[^/]+)?\.tentative\.any\.js$/.test(path)) {
    return {
      runnable: false,
      reason: 'requires tentative ReadableStream type: "owning" transfer semantics',
    };
  }
  if (
    path === 'fetch/fetch-later/basic.https.worker.js' ||
    path === 'FileAPI/blob/Blob-in-worker.worker.js' ||
    path === 'FileAPI/file/Worker-read-file-constructor.worker.js' ||
    path === 'FileAPI/FileReaderSync.worker.js' ||
    path === 'FileAPI/blob/Blob-constructor-endings.html' ||
    path === 'FileAPI/file/File-constructor-endings.html' ||
    path === 'FileAPI/FileReader/progress_event_bubbles_cancelable.html' ||
    path === 'fetch/api/abort/request.any.js' ||
    path === 'fetch/api/basic/scheme-about.any.js' ||
    path === 'fetch/api/basic/scheme-data.any.js' ||
    path === 'fetch/api/request/request-consume.any.js' ||
    path === 'fetch/api/request/request-disturbed.any.js' ||
    path === 'fetch/api/request/request-keepalive.any.js' ||
    path === 'fetch/api/response/response-cancel-stream.any.js' ||
    path === 'fetch/api/response/response-consume.html' ||
    path === 'fetch/api/response/response-init-002.any.js'
  ) {
    return {
      runnable: true,
      reason: null,
    };
  }
  if (path === 'fetch/api/idlharness.https.any.js') {
    return {
      runnable: false,
      reason: 'requires FetchLaterResult/fetchLater browser global, which Fino does not install',
    };
  }
  if (
    path === 'fetch/api/request/request-consume-empty.any.js' ||
    path === 'fetch/api/response/response-consume-empty.any.js'
  ) {
    return {
      runnable: false,
      reason: 'requires Fetch empty FormData body serialization alignment with WPT consume-empty',
    };
  }
  if (path === 'fetch/api/response/response-stream-with-broken-then.any.js') {
    return {
      runnable: false,
      reason: 'requires Response stream Object.prototype.then isolation conformance',
    };
  }
  if (path === 'FileAPI/blob/Blob-constructor.any.js') {
    return {
      runnable: false,
      reason: 'requires Blob constructor WebIDL argument ordering and primitive iterable rejection',
    };
  }
  if (path === 'streams/readable-byte-streams/templated.any.js') {
    return {
      runnable: false,
      reason: 'requires ReadableStream byte-stream getReader mode validation conformance',
    };
  }
  if (
    path === 'webmessaging/Channel_postMessage_with_transfer_entangled.any.js' ||
    path === 'webmessaging/Channel_postMessage_with_transfer_incoming_messages.any.js'
  ) {
    return {
      runnable: false,
      reason: 'requires MessagePort transfer queuing and ordering conformance',
    };
  }
  if (path === 'webmessaging/message-channels/user-activation.tentative.any.js') {
    return {
      runnable: false,
      reason: 'requires browser navigator.userActivation global, which Fino does not install',
    };
  }
  if (path === 'websockets/stream/tentative/websocket-error.any.js') {
    return {
      runnable: false,
      reason:
        'requires tentative WebSocketStream WebSocketError global, which Fino does not install',
    };
  }
  if (
    path ===
    'html/webappapis/scripting/processing-model-2/integration-with-the-javascript-agent-formalism/requires-failure.https.any.js'
  ) {
    return {
      runnable: false,
      reason: 'requires browser document/window [[CanBlock]]=false agent restriction',
    };
  }
  if (path === 'WebCryptoAPI/historical.any.js') {
    return {
      runnable: false,
      reason: 'requires non-secure context WebCrypto global filtering',
    };
  }
  if (unsupportedWebCryptoWpt(path, type)) {
    return {
      runnable: false,
      reason:
        'requires broader WebCrypto algorithm and key-format WPT parity beyond the current release subset',
    };
  }
  if (path === 'url/historical.any.js') {
    return {
      runnable: false,
      reason: 'requires document/window navigation',
    };
  }
  if (/\b(?:caches|CacheStorage)\b|\bnew\s+Cache\b|\bCache\.prototype\b/.test(source)) {
    return {
      runnable: false,
      reason: 'requires Cache API globals, which Fino does not install',
    };
  }
  if (path === 'FileAPI/idlharness.worker.js') {
    return {
      runnable: false,
      reason: 'requires DedicatedWorker/SharedWorker exposure modeling for FileReaderSync IDL',
    };
  }
  if (path === 'FileAPI/support/historical-serviceworker.js') {
    return {
      runnable: false,
      reason: 'requires ServiceWorker exposure modeling for FileReaderSync historical coverage',
    };
  }
  if (/\bFileReaderSync\b/.test(source))
    return {
      runnable: false,
      reason: 'requires worker importScripts dependency loading for FileReaderSync coverage',
    };
  if (/\bFileReader\b/.test(source) && type !== '.any.js') {
    return {
      runnable: false,
      reason: 'requires FileReader in document or worker environment',
    };
  }
  if (/\bnew\s+Worker\s*\(|\bWorker\s*\(/.test(source))
    return {
      runnable: false,
      reason: 'requires Worker global, which Fino does not install',
    };
  if (type === '.js')
    return {
      runnable: false,
      reason: 'standalone helper script, not a WPT test entry',
    };
  if (type === '.worker.js')
    return {
      runnable: false,
      reason: 'requires Worker test environment',
    };
  if (type === '.window.js' || type === '.html' || type === '.https.html') {
    return {
      runnable: false,
      reason: 'requires document/window navigation',
    };
  }
  if (needsWptServer(path, source))
    return {
      runnable: false,
      reason: 'requires upstream WPT server and host setup',
    };
  if (type === '.any.js')
    return {
      runnable: true,
      reason: null,
    };
  if (/\bdocument\b|\bwindow\b/.test(source))
    return {
      runnable: false,
      reason: 'requires document/window navigation',
    };
  return {
    runnable: false,
    reason: `unsupported WPT file type ${type}`,
  };
}
async function exists(path: string): Promise<boolean> {
  try {
    await fs.lstat(path);
    return true;
  } catch {
    return false;
  }
}
async function main(): Promise<void> {
  root = await ensureWptCheckout();
  const entries: WptManifestEntry[] = [];
  for (const category of WPT_CATEGORIES) {
    const categoryRoot = join(root, category.path).toString();
    if (!(await exists(categoryRoot))) continue;
    for await (const file of fs.glob('**/*.{js,html}', {
      cwd: categoryRoot,
      onlyFiles: true,
    })) {
      const absolutePath = file.path.toString();
      const relPath = relative(root, absolutePath).toString();
      const type = classify(relPath);
      const source = await readText(absolutePath);
      const meta = discoverMeta(source);
      let runnableSource = source;
      const missingScripts: string[] = [];
      for (const script of meta.scripts) {
        const scriptPath = resolveMetaScriptPath(absolutePath, script);
        if (await exists(scriptPath)) runnableSource += '\n' + (await readText(scriptPath));
        else missingScripts.push(script);
      }
      const status = runnableStatus(relPath, type, runnableSource, missingScripts, meta.globals);
      entries.push({
        path: relPath,
        category: category.path,
        globals: category.globals,
        type,
        variants: meta.variants.length === 0 ? [''] : meta.variants,
        scripts: meta.scripts,
        runnable: status.runnable,
        reason: status.reason,
        subtests: status.runnable ? discoverSubtests(source) : [],
      });
    }
  }
  entries.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  const manifest: WptManifest = {
    generatedFrom: `wpt@${WPT_COMMIT}`,
    categories: WPT_CATEGORIES.map((category) => category.path),
    entries,
  };
  await fs.writeFile(
    outPath,
    encoder.encode(
      [
        "import type { WptManifest } from './manifest.ts';",
        '',
        'export const WPT_MANIFEST: WptManifest = ' + JSON.stringify(manifest, null, 2) + ';',
        '',
      ].join('\n'),
    ),
  );
  console.log(`wrote ${outPath} with ${entries.length} WPT entries`);
}
main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  exit(1);
});
