/**
 * fino:ai/sandbox — backwards-compatible re-export of `fino:realm/sandbox`.
 *
 * The deny-by-default process-Realm capability sandbox lives in
 * `fino:realm/sandbox` as `Sandbox` and `SandboxOptions`. This module
 * re-exports the full surface and aliases `Sandbox` as `AISandbox` (and
 * `SandboxOptions` as `AISandboxOptions`) so existing `fino:ai/sandbox`
 * callers, `fino:ai/sandbox/capabilities` child imports, and `fino:ai/sandbox`
 * audit topic subscribers continue working unchanged.
 *
 * Prefer importing `Sandbox` from `fino:realm/sandbox` in new code.
 *
 * ```ts no_run
 * import { AISandbox } from 'fino:ai/sandbox';
 *
 * using sandbox = new AISandbox(
 *   `import { environment } from 'fino:ai/sandbox/capabilities';
 *    export default () => environment('MODE');`,
 *   { environment: { MODE: 'analysis' } },
 * );
 * console.log(await sandbox.call());
 * ```
 */
export { Sandbox, Sandbox as AISandbox, SandboxDeniedError } from 'fino:realm/sandbox';
export type {
  SandboxAuditEvent,
  SandboxFilesystemGrant,
  SandboxNetworkGrant,
  SandboxOptions,
  SandboxOptions as AISandboxOptions,
  SandboxRequest,
  SandboxResourceGrant,
  SandboxResponse,
  SandboxSubprocessGrant,
} from 'fino:realm/sandbox';
