/**
 * fino:realm/sandbox — deny-by-default capability-gated process Realm sandbox.
 *
 * A `Sandbox` runs untrusted TypeScript source in a separate process Realm
 * with a deny-all import map. The child can import only
 * `fino:realm/sandbox/capabilities` (also aliased as
 * `fino:ai/sandbox/capabilities` for backwards compatibility); every operation
 * in that synthetic module is checked and executed by the parent. Ambient
 * network globals are removed before user source evaluates.
 *
 * ## Design
 *
 * With a `network` grant, the child's global `fetch` is a mediated
 * implementation rather than ambient network: it serializes the standard
 * `Request` into the parent's `request` capability, the parent checks the
 * origin and method allowlist, performs the request without following
 * redirects, bounds the request body by `resources.maxRequestBytes` and the
 * response body by `resources.maxNetworkBytes`, and the child receives a
 * standard `Response`. Without a grant, `fetch` stays undefined.
 *
 * Parent requests never outlive the work that made them: each has a deadline
 * (`network.timeoutMs`, default 30 seconds), an abort of the child's
 * `Request.signal` cancels it in the parent, and every request still in
 * flight is cancelled when `call()` settles. Unless
 * `network.allowPrivateNetworks` is set, a granted origin is refused when
 * its name resolves to a loopback, private, link-local (including cloud
 * metadata), or multicast address; the check applies to the address actually
 * connected to, so DNS rebinding cannot bypass it. Transport failures reach
 * the child as `Network request failed: <code>` with a generic code
 * (`dns`, `connect`, `tls`, `timeout`, `aborted`, `redirect`, or `failed`); the
 * detailed parent-side reason goes only to the audit topic. The parent's
 * `fetch` applies the Fetch forbidden-request-header guard to the child's
 * headers, so a child cannot set `Host`, framing (`Content-Length`,
 * `Transfer-Encoding`), hop-by-hop, or `Proxy-*` headers, even when it calls
 * the capability module directly instead of the global `fetch`.
 * `WebSocket`, `EventSource`, and other streaming network globals are always
 * removed. `fetchText()` remains for code that wants a plain-text result.
 *
 * ## Grants, limits, and auditing
 *
 * Grants are explicit values, not booleans: filesystem grants name roots
 * (enforced by a `ScopedFileSystem` from `fino:file/scoped`, so traversal,
 * link escapes, and existence probes outside them are denied),
 * network grants name origins and methods, subprocess grants name binaries,
 * and environment/secret grants contain only the names visible to the child.
 * Resource limits bound capability calls (default 100), transferred bytes
 * (default 1 MiB per limit), and wall-clock execution time (default 30
 * seconds). Subprocesses additionally use the runtime's strict process sandbox
 * and fail closed when the host cannot enforce it.
 *
 * Each `Sandbox` instance is single-use: call `terminate()` or hold it with
 * `using` / `await using` to release the process Realm and any granted
 * subprocesses. Audit events are published on `fino:realm/sandbox` (and
 * mirrored on `fino:ai/sandbox` for existing telemetry subscribers); they
 * contain capability names and targets but never environment or secret values.
 *
 * ## Example
 *
 * ```ts no_run
 * import { Sandbox } from 'fino:realm/sandbox';
 *
 * const code = `
 *   import { environment, readText } from 'fino:realm/sandbox/capabilities';
 *   export default async (path: string) => ({
 *     mode: await environment('MODE'),
 *     text: await readText(path),
 *   });
 * `;
 * using sandbox = new Sandbox(code, {
 *   environment: { MODE: 'analysis' },
 *   filesystem: { read: ['/srv/input'] },
 * });
 * console.log(await sandbox.call('/srv/input/prompt.txt'));
 * ```
 *
 * ```ts no_run
 * import { Sandbox } from 'fino:realm/sandbox';
 *
 * // `fetch` here is mediated by the parent; other origins are denied.
 * using sandbox = new Sandbox(
 *   `export default async () => (await fetch('https://api.example.com/v1/items')).json();`,
 *   { network: { origins: ['https://api.example.com'] } },
 * );
 * console.log(await sandbox.call());
 * ```
 */
import { collectBytes } from 'fino:bytes';
import { abortScope, onAbort, withDeadline, type AbortScope } from 'internal:abort';
import { lookup } from 'fino:net/dns';
import { _closeFetchPoolSlot } from 'internal:globals/fetch';
import { isPublicAddress } from 'internal:net/address';
import { mintEntryToken, releaseEntryToken } from 'internal:realm-native';
import { topic } from 'fino:context/topic';
import { FileSystemScopeError, ScopedFileSystem } from 'fino:file/scoped';
import { Process, SIGKILL } from 'fino:process';
import type { ProcessSandboxOptions } from 'fino:process';
import { Facade, ImportMap, Realm } from 'fino:realm';
import { transpile as transpileTypeScript } from '../format/typescript.ts';

const CAPABILITY_SPECIFIER = 'fino:realm/sandbox/capabilities';
const LEGACY_CAPABILITY_SPECIFIER = 'fino:ai/sandbox/capabilities';
const realmAuditTopic = topic<SandboxAuditEvent>('fino:realm/sandbox');
const legacyAuditTopic = topic<SandboxAuditEvent>('fino:ai/sandbox');
const encoder = new TextEncoder();
const decoder = new TextDecoder();
let sandboxSeq = 0;

function publishAudit(event: SandboxAuditEvent): void {
  realmAuditTopic.publish(event);
  legacyAuditTopic.publish(event);
}

/**
 * Filesystem roots visible to sandbox code.
 */
export interface SandboxFilesystemGrant {
  /** Absolute roots from which `readText()` may read. */
  read?: string[];
  /** Absolute roots beneath which `writeText()` may write. */
  write?: string[];
}

/**
 * HTTP requests visible to sandbox code.
 */
export interface SandboxNetworkGrant {
  /** Exact URL origins such as `https://api.example.com`. */
  origins: string[];
  /** Allowed methods. Defaults to `GET`. */
  methods?: string[];
  /**
   * Permit granted origins that resolve to loopback, private, link-local, or
   * multicast addresses. Defaults to `false`; set it only for origins you
   * run yourself, such as a local test server.
   */
  allowPrivateNetworks?: boolean;
  /** Deadline for one request, including its response body. Defaults to 30 seconds. */
  timeoutMs?: number;
}

/**
 * Strictly sandboxed child-process access.
 */
export interface SandboxSubprocessGrant {
  /** Exact executable paths the child may request. */
  commands: string[];
  /** Replacement environment for spawned commands. Defaults to empty. */
  environment?: Record<string, string>;
  /** Strict runtime sandbox policy. A fail-closed default is used when omitted. */
  sandbox?: ProcessSandboxOptions;
  /** Maximum command runtime. Defaults to 30 seconds. */
  timeoutMs?: number;
}

/**
 * Limits shared across one sandbox lifetime.
 */
export interface SandboxResourceGrant {
  /** Maximum parent-side capability calls. Defaults to 100. */
  maxOperations?: number;
  /** Maximum bytes returned by one file read. Defaults to 1 MiB. */
  maxReadBytes?: number;
  /** Maximum bytes accepted by one file write. Defaults to 1 MiB. */
  maxWriteBytes?: number;
  /** Maximum bytes returned by one HTTP response. Defaults to 1 MiB. */
  maxNetworkBytes?: number;
  /** Maximum bytes sent in one HTTP request body. Defaults to 1 MiB. */
  maxRequestBytes?: number;
  /** Maximum combined stdout and stderr bytes. Defaults to 1 MiB. */
  maxProcessOutputBytes?: number;
  /** Maximum elapsed time for one `call()`. Defaults to 30 seconds. */
  wallClockMs?: number;
}

/**
 * Capability grants supplied by trusted parent code.
 */
export interface SandboxOptions {
  /** Scoped file access. Omit to deny all filesystem operations. */
  filesystem?: SandboxFilesystemGrant;
  /** Scoped outbound HTTP access. Omit to deny all network operations. */
  network?: SandboxNetworkGrant;
  /** Scoped subprocess access. Omit to deny all process creation. */
  subprocess?: SandboxSubprocessGrant;
  /** Exact environment variable names and values visible to the child. */
  environment?: Record<string, string>;
  /** Exact secret names and values visible to the child. Values are never audited. */
  secrets?: Record<string, string>;
  /** Operation, byte, and elapsed-time limits. */
  resources?: SandboxResourceGrant;
}

/**
 * Event published for sandbox capability use, denial, and execution results.
 */
export interface SandboxAuditEvent {
  /** Capability such as `filesystem.read`, `secret`, or `execute`. */
  capability: string;
  /** Requested name, path, origin, or executable. Never a secret value. */
  target?: string;
  /** Whether the operation was used, denied, or failed after authorization. */
  outcome: 'used' | 'denied' | 'error';
  /** Unix timestamp in milliseconds. */
  timestamp: number;
  /** Human-readable denial or failure reason. */
  reason?: string;
}

/**
 * Structured error for a denied capability or exhausted resource grant.
 */
export class SandboxDeniedError extends Error {
  /** Capability that rejected the request. */
  readonly capability: string;
  /** Requested target, when one is safe to expose. */
  readonly target?: string;
  /** Create a capability denial. Applications normally receive these from a `Sandbox`. */
  constructor(capability: string, message: string, target?: string) {
    super(message);
    this.name = 'SandboxDeniedError';
    this.capability = capability;
    if (target !== undefined) this.target = target;
  }
}

/**
 * Serialized request accepted by the `request` capability. Sandbox code
 * normally calls the global `fetch`, which produces this shape.
 */
export interface SandboxRequest {
  /** Child-assigned id that `cancelRequest(id)` aborts while the request runs. */
  id?: string;
  /** Absolute `http:` or `https:` URL. */
  url: string;
  /** HTTP method. Defaults to `GET`. */
  method?: string;
  /** Header name/value pairs. */
  headers?: [string, string][];
  /** Request body bytes. */
  body?: Uint8Array;
}

/**
 * Serialized response returned by the `request` capability.
 */
export interface SandboxResponse {
  /** Final response URL. */
  url: string;
  /** HTTP status code. */
  status: number;
  /** HTTP status text. */
  statusText: string;
  /** Header name/value pairs. */
  headers: [string, string][];
  /** Response body bytes, bounded by `resources.maxNetworkBytes`. */
  body: Uint8Array;
}

interface NormalizedResources {
  maxOperations: number;
  maxReadBytes: number;
  maxWriteBytes: number;
  maxNetworkBytes: number;
  maxRequestBytes: number;
  maxProcessOutputBytes: number;
  wallClockMs: number;
}

function positiveInteger(name: string, value: number | undefined, fallback: number): number {
  const resolved = value ?? fallback;
  if (!Number.isSafeInteger(resolved) || resolved <= 0) {
    throw new RangeError(`${name} must be a positive safe integer`);
  }
  return resolved;
}

/** Resolve `target` through the scope, calling `denied` when it is out of bounds. */
async function scoped(
  files: ScopedFileSystem,
  target: string,
  access: 'read' | 'write',
  denied: () => never,
): Promise<string> {
  try {
    return await files.resolve(target, access);
  } catch (error) {
    if (error instanceof FileSystemScopeError) denied();
    throw error;
  }
}

function normalizeResources(input: SandboxResourceGrant = {}): NormalizedResources {
  return {
    maxOperations: positiveInteger('resources.maxOperations', input.maxOperations, 100),
    maxReadBytes: positiveInteger('resources.maxReadBytes', input.maxReadBytes, 1024 * 1024),
    maxWriteBytes: positiveInteger('resources.maxWriteBytes', input.maxWriteBytes, 1024 * 1024),
    maxNetworkBytes: positiveInteger(
      'resources.maxNetworkBytes',
      input.maxNetworkBytes,
      1024 * 1024,
    ),
    maxRequestBytes: positiveInteger(
      'resources.maxRequestBytes',
      input.maxRequestBytes,
      1024 * 1024,
    ),
    maxProcessOutputBytes: positiveInteger(
      'resources.maxProcessOutputBytes',
      input.maxProcessOutputBytes,
      1024 * 1024,
    ),
    wallClockMs: positiveInteger('resources.wallClockMs', input.wallClockMs, 3e4),
  };
}

async function collect(source: AsyncIterable<Uint8Array>, limit: number): Promise<Uint8Array> {
  async function* checkedChunks() {
    let length = 0;
    for await (const chunk of source) {
      length += chunk.byteLength;
      if (length > limit)
        throw new SandboxDeniedError('resource.bytes', `Sandbox byte limit exceeded (${limit})`);
      yield chunk;
    }
  }
  return collectBytes(checkedChunks());
}

/** Parent-side detail of a mapped failure, for the audit topic only. */
const failureDetail = new WeakMap<Error, string>();

/** Generic code for a transport failure; the child never sees parent error text. */
function failureCode(error: unknown): string {
  const text = `${(error as { code?: unknown } | null)?.code ?? ''} ${
    (error as { name?: unknown } | null)?.name ?? ''
  } ${error instanceof Error ? error.message : String(error)}`;
  if (/TimeoutError|timed out|ETIMEDOUT/i.test(text)) return 'timeout';
  if (/AbortError|abort/i.test(text)) return 'aborted';
  if (/redirect/i.test(text)) return 'redirect';
  if (/EAI_|ENOTFOUND|dns|resolve|lookup|getaddrinfo/i.test(text)) return 'dns';
  if (/tls|ssl|certificate|handshake/i.test(text)) return 'tls';
  if (/ECONN|EHOSTUNREACH|ENETUNREACH|EPIPE|connect|socket|reset/i.test(text)) return 'connect';
  return 'failed';
}

/**
 * Map a request failure for the child: grant denials and limits pass through,
 * anything else becomes `Network request failed: <code>`.
 */
function networkFailure(error: unknown, signal: AbortSignal): Error {
  for (let current: unknown = error, depth = 0; current && depth < 4; depth++) {
    if (current instanceof SandboxDeniedError) return current;
    current = (current as { cause?: unknown }).cause;
  }
  if (error instanceof Error && error.message.startsWith('Network request failed: ')) return error;
  const reason = signal.aborted ? signal.reason : undefined;
  if (reason instanceof SandboxDeniedError) return reason;
  const code = signal.aborted && reason !== error ? failureCode(reason) : failureCode(error);
  const mapped = new Error(
    `Network request failed: ${code === 'failed' && signal.aborted ? 'aborted' : code}`,
  );
  failureDetail.set(mapped, String(error));
  return mapped;
}

async function collectShared(
  source: AsyncIterable<Uint8Array>,
  limit: number,
  total: { length: number },
): Promise<Uint8Array> {
  async function* checkedChunks() {
    for await (const chunk of source) {
      total.length += chunk.byteLength;
      if (total.length > limit)
        throw new SandboxDeniedError(
          'resource.bytes',
          `Sandbox process output exceeds ${limit} bytes`,
        );
      yield chunk;
    }
  }
  return collectBytes(checkedChunks());
}

function concatChunks(chunks: readonly Uint8Array[], total: number): Uint8Array {
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

/**
 * Child-side `fetch` that serializes a standard `Request` into the parent's
 * `request` capability and rebuilds a standard `Response`. Primordials are
 * captured before untrusted user code evaluates; the child never holds a socket.
 */
const MEDIATED_FETCH_IMPORTS = `import {
  request as __finoSandboxRequest,
  cancelRequest as __finoSandboxCancel,
} from '${CAPABILITY_SPECIFIER}';`;

const MEDIATED_FETCH = `
const __finoRequest = Request;
const __finoResponse = Response;
const __finoUint8Array = Uint8Array;
const __finoPromise = Promise;
const __finoString = String;
const __finoNullBodyStatus = new Set([101, 103, 204, 205, 304]);
const __finoNullBodyHas = Set.prototype.has.bind(__finoNullBodyStatus);
let __finoSandboxRequestSeq = 0;
const __finoSandboxFetch = async function fetch(input, init) {
  const request = new __finoRequest(input, init);
  const signal = request.signal;
  signal.throwIfAborted();
  const body = request.body === null ? undefined : new __finoUint8Array(await request.arrayBuffer());
  const id = __finoString(++__finoSandboxRequestSeq);
  const pending = __finoSandboxRequest({
    id,
    url: request.url,
    method: request.method,
    headers: [...request.headers],
    body,
  });
  const result = await new __finoPromise((resolve, reject) => {
    const abort = () => {
      __finoSandboxCancel(id).catch(() => {});
      reject(signal.reason);
    };
    signal.addEventListener('abort', abort, { once: true });
    pending.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
  });
  const response = new __finoResponse(__finoNullBodyHas(result.status) ? null : result.body, {
    status: result.status,
    statusText: result.statusText,
    headers: result.headers,
  });
  __finoDefineProperty(response, 'url', { value: result.url });
  return response;
};
`;

/**
 * Build a separate bootstrap entry module that strips and locks ambient network
 * and BroadcastChannel globals on the real `globalThis` using captured
 * primordials before dynamically importing the untrusted user module in its own
 * lexical scope. Separating the modules prevents hoisted `function globalThis()`
 * or `function Object()` declarations in untrusted source from shadowing the
 * hardening step.
 */
function buildSandboxEntrySource(userSpecifier: string, mediatedFetch: boolean): string {
  return `${mediatedFetch ? `${MEDIATED_FETCH_IMPORTS}\n` : ''}const __finoRoot = globalThis;
const __finoDefineProperty = Object.defineProperty;
${mediatedFetch ? MEDIATED_FETCH : ''}
for (const name of [
  'fetch', 'EventSource', 'WebSocket', 'WebTransport',
  'WebTransportBidirectionalStream', 'WebTransportDatagramDuplexStream',
  'WebTransportError', 'WebTransportReceiveStream', 'WebTransportSendStream',
  'BroadcastChannel',
]) {
  __finoDefineProperty(__finoRoot, name, {
    value: ${mediatedFetch ? "name === 'fetch' ? __finoSandboxFetch : undefined" : 'undefined'},
    writable: false,
    enumerable: false,
    configurable: false,
  });
}
const __finoSandboxUser = await import(${JSON.stringify(userSpecifier)});
export default __finoSandboxUser.default;
`;
}

const CAPABILITY_EXPORTS = [
  'environment',
  'secret',
  'readText',
  'writeText',
  'fetchText',
  'request',
  'cancelRequest',
  'spawn',
] as const;

/**
 * A single-use, process-isolated, parent-capability-backed TypeScript execution
 * context. Single-use execution avoids retaining a privileged RPC channel after
 * untrusted code returns.
 *
 * Call `terminate()` or use explicit resource management (`using` /
 * `await using`) when done.
 */
export class Sandbox<F extends (...args: any[]) => any = (...args: any[]) => any> {
  #createRealm: () => Realm<F>;
  #active = new Set<Realm<F>>();
  #resources: NormalizedResources;
  #operations = 0;
  #called = false;
  #terminated = false;
  /** Aborted by terminate() so granted subprocesses die with the sandbox. */
  #lifetime = new AbortController();
  /** Scope of the running call(); aborted when it settles. */
  #callScope: AbortScope | null = null;
  /** In-flight parent requests by child-assigned id, for child cancellation. */
  #requests = new Map<string, AbortScope>();
  /** Private connection-pool slot, closed per origin when call() settles. */
  #poolSlot = `fino:realm/sandbox:${++sandboxSeq}`;
  #pooledOrigins = new Set<string>();

  /**
   * Validate grants and prepare source for a deny-by-default process Realm.
   *
   * Invalid grants throw during construction. Source transpilation and process
   * creation happen when `call()` starts. Capability operations fail with
   * `SandboxDeniedError`; child failures reject `call()`.
   */
  constructor(source: string, options: SandboxOptions = {}) {
    this.#resources = normalizeResources(options.resources);
    const files = new ScopedFileSystem(options.filesystem ?? {});
    const origins = new Set(
      (options.network?.origins ?? []).map((origin) => new URL(origin).origin),
    );
    const methods = new Set(
      (options.network?.methods ?? ['GET']).map((method) => method.toUpperCase()),
    );
    const commands = new Set(options.subprocess?.commands ?? []);
    const emit = (event: Omit<SandboxAuditEvent, 'timestamp'>) => {
      publishAudit({
        ...event,
        timestamp: Date.now(),
      });
    };
    const deny: (capability: string, message: string, target?: string) => never = (
      capability,
      message,
      target,
    ) => {
      emit({
        capability,
        ...(target !== undefined ? { target } : {}),
        outcome: 'denied',
        reason: message,
      });
      throw new SandboxDeniedError(capability, message, target);
    };
    const consume = (capability: string, target?: string) => {
      this.#operations++;
      if (this.#operations > this.#resources.maxOperations) {
        deny(
          'resource.operations',
          `Sandbox operation budget exceeded (${this.#resources.maxOperations})`,
          target,
        );
      }
      return async <T>(fn: () => Promise<T> | T): Promise<T> => {
        try {
          const result = await fn();
          emit({
            capability,
            ...(target !== undefined ? { target } : {}),
            outcome: 'used',
          });
          return result;
        } catch (error) {
          if (error instanceof SandboxDeniedError) throw error;
          emit({
            capability,
            ...(target !== undefined ? { target } : {}),
            outcome: 'error',
            reason: (error instanceof Error && failureDetail.get(error)) || String(error),
          });
          throw error;
        }
      };
    };
    const allowPrivate = options.network?.allowPrivateNetworks === true;
    const requestTimeoutMs = positiveInteger('network.timeoutMs', options.network?.timeoutMs, 3e4);

    /** Resolve a granted host, refusing non-public addresses unless allowed. */
    const resolveGranted = async (hostname: string) => {
      const result = await lookup(hostname);
      if (!allowPrivate && !isPublicAddress(result.address)) {
        deny('network', `Network destination is not public: ${hostname}`, hostname);
      }
      return result;
    };

    /** Authorize one HTTP request against the network grant, then perform it. */
    const send = <T>(
      target: string,
      requestedMethod: unknown,
      headers: HeadersInit | undefined,
      body: string | Uint8Array | undefined,
      shape: (response: SandboxResponse) => T,
      requestId?: string,
    ): Promise<T> => {
      let parsed: URL;
      try {
        parsed = new URL(target);
      } catch {
        deny('network', `Network URL is invalid: ${target}`, target);
      }
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        deny('network', `Network protocol is not granted: ${parsed.protocol}`, parsed.protocol);
      }
      const method = String(requestedMethod ?? 'GET').toUpperCase();
      if (!origins.has(parsed.origin) || !methods.has(method)) {
        deny('network', `Network request is not granted: ${method} ${target}`, parsed.origin);
      }
      const size =
        body === undefined
          ? 0
          : typeof body === 'string'
            ? encoder.encode(body).byteLength
            : body.byteLength;
      if (size > this.#resources.maxRequestBytes) {
        deny(
          'resource.bytes',
          `Sandbox request body exceeds ${this.#resources.maxRequestBytes} bytes`,
          parsed.origin,
        );
      }
      return consume(
        'network',
        parsed.origin,
      )(async () => {
        const callScope = this.#callScope;
        if (callScope === null || callScope.signal.aborted) {
          throw new Error('Sandbox call is not running');
        }
        const request = abortScope({ signal: callScope.signal });
        if (requestId !== undefined) this.#requests.set(requestId, request);
        try {
          return await withDeadline(
            async (signal) => {
              try {
                // Redirects could leave the granted origins, so they are never
                // followed. The per-sandbox pool slot keeps requests off
                // connections whose address was not checked by resolveGranted
                // and stops connections being shared between sandboxes.
                this.#pooledOrigins.add(parsed.origin);
                const response = await fetch(parsed.href, {
                  method,
                  headers,
                  ...(body === undefined ? {} : { body: body as BodyInit }),
                  redirect: 'error',
                  signal,
                  poolSlot: this.#poolSlot,
                  lookup: resolveGranted,
                } as RequestInit);
                const bytes =
                  response.body === null
                    ? new Uint8Array()
                    : await collect(response.body, this.#resources.maxNetworkBytes);
                return shape({
                  url: response.url || parsed.href,
                  status: response.status,
                  statusText: response.statusText,
                  headers: [...response.headers],
                  body: bytes,
                });
              } catch (error) {
                throw networkFailure(error, signal);
              }
            },
            {
              signal: request.signal,
              timeoutMs: requestTimeoutMs,
              timeoutReason: new SandboxDeniedError(
                'resource.network',
                `Sandbox network request exceeded ${requestTimeoutMs}ms`,
                parsed.origin,
              ),
            },
          );
        } catch (error) {
          throw networkFailure(error, request.signal);
        } finally {
          request.dispose();
          if (requestId !== undefined) this.#requests.delete(requestId);
        }
      });
    };

    const handlers = {
      environment: (name: unknown) => {
        const key = String(name);
        if (!Object.hasOwn(options.environment ?? {}, key)) {
          deny('environment', `Environment variable ${key} is not granted`, key);
        }
        return consume('environment', key)(() => options.environment![key]!);
      },
      secret: (name: unknown) => {
        const key = String(name);
        if (!Object.hasOwn(options.secrets ?? {}, key)) {
          deny('secret', `Secret ${key} is not granted`, key);
        }
        return consume('secret', key)(() => options.secrets![key]!);
      },
      readText: async (path: unknown) => {
        const target = String(path);
        if (files.readRoots.length === 0)
          deny('filesystem.read', `Filesystem read is not granted for ${target}`, target);
        const canonical = await scoped(files, target, 'read', () =>
          deny('filesystem.read', `Filesystem read is not granted for ${target}`, target),
        );
        return consume(
          'filesystem.read',
          target,
        )(async () => {
          const limit = this.#resources.maxReadBytes;
          const file = await files.open(canonical, 'r');
          try {
            const info = await file.stat();
            if (info.isFile() && info.size > limit) {
              deny('resource.bytes', `Sandbox file read exceeds ${limit} bytes`, target);
            }
            const chunks: Uint8Array[] = [];
            let total = 0;
            for await (const chunk of file.reader()) {
              total += chunk.byteLength;
              if (total > limit) {
                deny('resource.bytes', `Sandbox file read exceeds ${limit} bytes`, target);
              }
              chunks.push(chunk);
            }
            const bytes =
              chunks.length === 0
                ? new Uint8Array()
                : chunks.length === 1
                  ? chunks[0]!
                  : concatChunks(chunks, total);
            return decoder.decode(bytes);
          } finally {
            await file.close();
          }
        });
      },
      writeText: async (path: unknown, text: unknown) => {
        const target = String(path);
        if (files.writeRoots.length === 0)
          deny('filesystem.write', `Filesystem write is not granted for ${target}`, target);
        const canonical = await scoped(files, target, 'write', () =>
          deny('filesystem.write', `Filesystem write is not granted for ${target}`, target),
        );
        const bytes = encoder.encode(String(text));
        if (bytes.byteLength > this.#resources.maxWriteBytes) {
          deny(
            'resource.bytes',
            `Sandbox file write exceeds ${this.#resources.maxWriteBytes} bytes`,
            target,
          );
        }
        return consume(
          'filesystem.write',
          target,
        )(async () => {
          await files.writeFile(canonical, bytes);
        });
      },
      fetchText: (url: unknown, init: unknown) => {
        const fetchOpts = (init ?? {}) as {
          method?: unknown;
          headers?: HeadersInit;
          body?: string;
        };
        return send(
          String(url),
          fetchOpts.method,
          fetchOpts.headers,
          fetchOpts.body,
          (response) => ({
            status: response.status,
            headers: Object.fromEntries(response.headers),
            body: decoder.decode(response.body),
          }),
        );
      },
      request: (input: unknown) => {
        const request = (input ?? {}) as Partial<SandboxRequest>;
        const body = request.body;
        if (body !== undefined && !(body instanceof Uint8Array)) {
          deny('network', 'Network request body must be bytes');
        }
        return send(
          String(request.url),
          request.method,
          Array.isArray(request.headers)
            ? request.headers.map(([k, v]): [string, string] => [String(k), String(v)])
            : undefined,
          body,
          (response) => response,
          request.id === undefined ? undefined : String(request.id),
        );
      },
      // Cancelling only ever stops this sandbox's own requests, so it is not
      // budgeted as an operation.
      cancelRequest: async (id: unknown) => {
        this.#requests.get(String(id))?.abort(new Error('Request aborted by the sandbox'));
      },
      spawn: async (command: unknown, args: unknown) => {
        const executable = String(command);
        if (!commands.has(executable)) {
          deny('subprocess', `Subprocess command is not granted: ${executable}`, executable);
        }
        const argv = Array.isArray(args) ? args.map(String) : [];
        return consume(
          'subprocess',
          executable,
        )(async () => {
          const timeoutMs = positiveInteger(
            'subprocess.timeoutMs',
            options.subprocess?.timeoutMs,
            3e4,
          );
          const policy =
            options.subprocess?.sandbox ??
            ({
              mode: 'strict',
              network: {
                outbound: [
                  {
                    action: 'deny',
                    destination: '*',
                  },
                ],
                inbound: [
                  {
                    action: 'deny',
                    destination: '*',
                  },
                ],
              },
              process: { allowedBinaries: [executable] },
            } satisfies ProcessSandboxOptions);
          if (this.#lifetime.signal.aborted) throw this.#lifetime.signal.reason;
          const process = new Process(executable, argv, {
            env: options.subprocess?.environment ?? {},
            sandbox: policy,
          });
          try {
            const output = { length: 0 };
            const [stdout, stderr, result] = await withDeadline(
              (signal) => {
                onAbort(signal, () => {
                  try {
                    process.kill(SIGKILL);
                  } catch {}
                });
                return Promise.all([
                  collectShared(process.stdout, this.#resources.maxProcessOutputBytes, output),
                  collectShared(process.stderr, this.#resources.maxProcessOutputBytes, output),
                  process.wait(),
                ]);
              },
              {
                signal: this.#lifetime.signal,
                timeoutMs,
                timeoutReason: new SandboxDeniedError(
                  'resource.wallClock',
                  `Sandbox subprocess exceeded ${timeoutMs}ms`,
                  executable,
                ),
              },
            );
            return {
              ...result,
              stdout: decoder.decode(stdout),
              stderr: decoder.decode(stderr),
            };
          } catch (error) {
            try {
              process.kill(SIGKILL);
            } catch {}
            throw error;
          }
        });
      },
    };

    const createFacade = (specifier: string) =>
      new Facade(specifier, [...CAPABILITY_EXPORTS])
        .handle('environment', handlers.environment)
        .handle('secret', handlers.secret)
        .handle('readText', handlers.readText)
        .handle('writeText', handlers.writeText)
        .handle('fetchText', handlers.fetchText)
        .handle('request', handlers.request)
        .handle('cancelRequest', handlers.cancelRequest)
        .handle('spawn', handlers.spawn);

    this.#createRealm = () => {
      const id = ++sandboxSeq;
      const entrySpecifier = `realm:sandbox/${id}/entry.ts`;
      const userSpecifier = `realm:sandbox/${id}/user.ts`;
      const transpiled = transpileTypeScript(source, {
        filename: userSpecifier,
        sourceType: 'ts',
      });
      if (!transpiled.ok) {
        throw new Error(
          transpiled.errors.map((error) => error.message).join('\n') ||
            'Unable to transpile Sandbox source',
        );
      }
      const entryCode = buildSandboxEntrySource(userSpecifier, options.network !== undefined);
      const entryToken = mintEntryToken('denied-host', entrySpecifier);
      try {
        return new Realm<F>({
          entry: entrySpecifier,
          entryToken,
          process: true,
          otlpEndpoint: false,
          overrides: ImportMap.deny([
            {
              pattern: CAPABILITY_SPECIFIER,
              directive: createFacade(CAPABILITY_SPECIFIER),
            },
            {
              pattern: LEGACY_CAPABILITY_SPECIFIER,
              directive: createFacade(LEGACY_CAPABILITY_SPECIFIER),
            },
            {
              pattern: entrySpecifier,
              directive: { type: 'source', code: entryCode, source_map: '' },
            },
            {
              pattern: userSpecifier,
              directive: {
                type: 'source',
                code: transpiled.code,
                source_map: transpiled.map ?? '',
              },
            },
          ]),
        });
      } catch (error) {
        releaseEntryToken(entryToken);
        throw error;
      }
    };
  }

  /**
   * Invoke the source module's default export.
   *
   * The elapsed-time limit rejects and terminates the sandbox. Capability
   * counters and byte limits apply to this single execution.
   */
  async call(...args: Parameters<F>): Promise<Awaited<ReturnType<F>>> {
    if (this.#terminated) throw new Error('Sandbox is terminated');
    if (this.#called) throw new Error('Sandbox is single-use');
    this.#called = true;
    const callScope = abortScope({ signal: this.#lifetime.signal });
    this.#callScope = callScope;
    const realm = this.#createRealm();
    this.#active.add(realm);
    const wallClockReason = `Sandbox call exceeded ${this.#resources.wallClockMs}ms`;
    try {
      const result = await withDeadline(
        (signal) => {
          // The scope has no parent, so it aborts only when the wall clock expires.
          onAbort(signal, () => {
            this.terminate();
            publishAudit({
              capability: 'resource.wallClock',
              outcome: 'denied',
              reason: wallClockReason,
              timestamp: Date.now(),
            });
          });
          return realm.call(...args);
        },
        {
          timeoutMs: this.#resources.wallClockMs,
          timeoutReason: new SandboxDeniedError('resource.wallClock', wallClockReason),
        },
      );
      publishAudit({
        capability: 'execute',
        outcome: 'used',
        timestamp: Date.now(),
      });
      return result as Awaited<ReturnType<F>>;
    } catch (error) {
      publishAudit({
        capability: 'execute',
        outcome: 'denied',
        reason: String(error),
        timestamp: Date.now(),
      });
      throw error;
    } finally {
      // Requests the child left running must not outlive the call.
      callScope.abort(new Error('Sandbox call finished'));
      callScope.dispose();
      realm.terminate({ force: true });
      this.#active.delete(realm);
      for (const origin of this.#pooledOrigins) await _closeFetchPoolSlot(origin, this.#poolSlot);
      this.#pooledOrigins.clear();
    }
  }

  /**
   * Stop the process Realm and kill any granted subprocess it is still running.
   * Repeated calls are harmless.
   */
  terminate(): void {
    if (this.#terminated) return;
    this.#terminated = true;
    this.#lifetime.abort(new Error('Sandbox is terminated'));
    for (const realm of this.#active) realm.terminate({ force: true });
    this.#active.clear();
  }

  /**
   * Explicit resource management hook.
   */
  [Symbol.dispose](): void {
    this.terminate();
  }

  /**
   * Dispose asynchronously: equivalent to `terminate()` (through
   * `[Symbol.dispose]()`), so the value also works with `await using`.
   * Repeated disposal is harmless.
   */
  async [Symbol.asyncDispose](): Promise<void> {
    this[Symbol.dispose]();
  }
}
