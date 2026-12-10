/**
 * internal:security/sandbox/validate — shared sandbox capability probing,
 * policy validation, and strict-enforcement preflight checks.
 *
 * Both child-process sandboxes (`fino:process`) and dedicated-thread Linux
 * sandbox Realms (`internal:realm/drivers/sandbox`) validate their requested
 * policy through this module before spawning or creating a thread. Keeping the
 * schema checks, coarse-network enforcement rule, and host capability probes
 * here ensures both boundaries enforce identical validation semantics.
 *
 * Host probing touches syscalls and `TextEncoder`, which are not available at
 * module evaluation time, so default platform probes are computed lazily on
 * first use and cached. Callers and tests may supply a `SandboxHostProbe`
 * override to evaluate Linux or macOS capability and preflight rules
 * deterministically.
 *
 * @internal
 */
import { os } from 'internal:process';
import { ArrayIsArray, RegExpPrototypeExec } from 'internal:primordials';
import { cgroupCpuAvailable } from './cgroup.ts';
import { landlockAvailable } from './landlock.ts';
import { seatbeltAvailable } from './seatbelt.ts';
import { seccompAvailable } from './seccomp.ts';

/**
 * Sandbox options for a child process.
 *
 * This type describes the requested policy. It is not the same thing as the
 * enforced policy. Always inspect `Process.sandboxReport` after construction to
 * see which categories were actually enforced by the selected backend.
 */
export interface ProcessSandboxOptions {
  /**
   * Requested sandbox mode.
   *
   * `strict` is a security-boundary request and fails closed unless a strict
   * backend can enforce the policy before child code runs. `bestEffort` is not a
   * security boundary; it only reports the platform/backend subsets that were
   * enforced.
   */
  mode: 'strict' | 'bestEffort';
  /**
   * Resource limits requested for the child and descendants.
   */
  resources?: ProcessSandboxResources;
  /**
   * Filesystem access policy requested for the child.
   */
  filesystem?: ProcessSandboxFilesystem;
  /**
   * Network access policy requested for the child.
   */
  network?: ProcessSandboxNetwork;
  /**
   * Process creation and execution policy requested for the child.
   */
  process?: ProcessSandboxProcessPolicy;
  /**
   * Syscall policy requested for the child.
   */
  syscalls?: ProcessSandboxSyscalls;
}

/**
 * Resource limits requested for a sandboxed process.
 */
export interface ProcessSandboxResources {
  /**
   * Maximum resident or cgroup memory in bytes when the backend supports an
   * enforcing memory limit.
   */
  memoryBytes?: number;
  /**
   * Maximum process count when the backend supports PID-count limits.
   */
  pids?: number;
  /**
   * CPU quota as a fraction where `1` means one full CPU.
   */
  cpu?: number;
}

/**
 * Filesystem policy requested for a sandboxed process.
 */
export interface ProcessSandboxFilesystem {
  /**
   * Writable absolute paths requested inside the sandbox view.
   */
  writable?: string[];
  /**
   * Readonly absolute paths requested inside the sandbox view.
   */
  readonly?: string[];
}

/**
 * Network policy requested for a sandboxed process.
 */
export interface ProcessSandboxNetwork {
  /**
   * Outbound connect rules.
   */
  outbound?: ProcessSandboxNetworkRule[];
  /**
   * Inbound bind/listen rules.
   */
  inbound?: ProcessSandboxNetworkRule[];
}

/**
 * A single network policy rule.
 */
export interface ProcessSandboxNetworkRule {
  /**
   * Whether matching traffic should be allowed or denied.
   */
  action: 'allow' | 'deny';
  /**
   * Destination host, IP, CIDR, or `*`, depending on backend support.
   */
  destination?: string;
  /**
   * TCP or UDP port.
   */
  port?: number;
  /**
   * Network protocol covered by the rule.
   */
  protocol?: 'tcp' | 'udp';
}

/**
 * Process creation policy requested for a sandboxed process.
 */
export interface ProcessSandboxProcessPolicy {
  /**
   * Whether the child may fork or clone additional processes.
   */
  allowFork?: boolean;
  /**
   * Whether the child may exec a different binary after startup.
   */
  allowExec?: boolean;
  /**
   * Executable basenames or paths allowed by an enforcing backend.
   */
  allowedBinaries?: string[];
}

/**
 * Syscall policy requested for a sandboxed process.
 */
export interface ProcessSandboxSyscalls {
  /**
   * Syscall policy mode.
   */
  mode: 'allowlist' | 'denylist';
  /**
   * Syscall names in the selected policy mode.
   */
  names: string[];
}

/**
 * Effective sandbox report attached to each `Process`.
 *
 * A report is intentionally separate from the requested `sandbox` options so
 * callers can distinguish intent from enforcement. Best-effort mode is never a
 * security boundary.
 */
export interface ProcessSandboxReport {
  /**
   * Requested mode, or `none` when no sandbox was requested.
   */
  mode: 'none' | 'strict' | 'bestEffort';
  /**
   * Backend selected for the spawn.
   */
  backend: 'none' | 'linuxNative' | 'macosSeatbelt';
  /**
   * Whether the process is protected by a security boundary.
   */
  securityBoundary: boolean;
  /**
   * Policy categories supported by the selected backend.
   */
  supported: ProcessSandboxCapability[];
  /**
   * Policy categories that were enforced.
   */
  enforced: ProcessSandboxCapability[];
  /**
   * Requested categories that were not enforced.
   */
  unsupported: ProcessSandboxCapability[];
  /**
   * Backend and platform diagnostics that explain capability decisions.
   */
  diagnostics: string[];
  /**
   * Claimed behavior for denied operations.
   */
  violationBehavior: ProcessSandboxViolationBehavior[];
}

/**
 * Per-category sandbox capability status.
 */
export interface ProcessSandboxCapability {
  /**
   * Policy category covered by this report entry.
   */
  category: 'resources' | 'filesystem' | 'network' | 'process' | 'syscalls';
  /**
   * Human-readable explanation suitable for diagnostics.
   */
  reason: string;
}

/**
 * Denial behavior reported for an enforced sandbox category.
 */
export interface ProcessSandboxViolationBehavior {
  /**
   * Policy category covered by this behavior.
   */
  category: ProcessSandboxCapability['category'];
  /**
   * Observable behavior when the backend denies an operation.
   */
  behavior: 'kill' | 'eperm' | 'denySpawn' | 'auditOnly';
  /**
   * Human-readable explanation suitable for diagnostics.
   */
  reason: string;
}

/**
 * Sandbox capability summary for the current runtime process.
 */
export interface ProcessSandboxCapabilities {
  /**
   * Platform identifier used by the current runtime.
   */
  platform: string;
  /**
   * Whether `ProcessOptions.sandbox.mode = 'strict'` can currently enforce a
   * security boundary.
   */
  strictAvailable: boolean;
  /**
   * Whether reporting-only best-effort sandbox metadata can be attached to a
   * spawned process.
   */
  bestEffortAvailable: boolean;
  /**
   * Backends known to this runtime and their current availability.
   */
  backends: ProcessSandboxBackendCapability[];
  /**
   * Native platform features probed by the host runtime before JS startup.
   */
  features: ProcessSandboxNativeFeature[];
}

/**
 * Native sandbox-related host capability.
 */
export interface ProcessSandboxNativeFeature {
  /**
   * Stable feature name.
   */
  name: string;
  /**
   * Whether the feature appeared available at startup.
   */
  available: boolean;
  /**
   * Human-readable explanation for the feature state.
   */
  reason: string;
}

/**
 * Availability details for a sandbox backend.
 */
export interface ProcessSandboxBackendCapability {
  /**
   * Backend name used by `ProcessSandboxReport.backend`.
   */
  name: ProcessSandboxReport['backend'];
  /**
   * Whether the backend can currently be selected.
   */
  available: boolean;
  /**
   * Human-readable reason for the current availability state.
   */
  reason: string;
  /**
   * Policy categories this backend can enforce when available.
   */
  supported: ProcessSandboxCapability['category'][];
}

/**
 * Strict Linux policy installed on a dedicated sandbox Realm thread.
 *
 * Uses cgroup v2 threaded controllers for CPU/cpuset/pids, Landlock for
 * filesystem rules, and seccomp for coarse syscall/network/process policy.
 */
export type RealmSandboxOptions = Omit<
  ProcessSandboxOptions,
  'mode' | 'resources' | 'network' | 'process'
> & {
  /** Sandbox Realm policy is always strict and fails closed. */
  mode: 'strict';
  /** Thread-compatible cgroup v2 resource controls. */
  resources?: Omit<ProcessSandboxResources, 'memoryBytes'> & {
    /** Memory is a cgroup domain controller and cannot govern one thread. */
    memoryBytes?: never;
    /** Linux CPU list assigned through cgroup v2 cpuset, for example `0-3,6`. */
    cpus?: string;
  };
  /** Coarse seccomp network policy without destination, port, or protocol filters. */
  network?: {
    outbound?: Array<Pick<ProcessSandboxNetworkRule, 'action'>>;
    inbound?: Array<Pick<ProcessSandboxNetworkRule, 'action'>>;
  };
  /** Process creation is always disabled for an in-process sandbox Realm. */
  process?: {
    allowFork?: false;
    allowExec?: false;
    allowedBinaries?: [];
  };
};

/**
 * Injectable host capability probe used by capability reporting and strict
 * sandbox preflight checks.
 *
 * @internal
 */
export interface SandboxHostProbe {
  platform: string;
  landlockAvailable(): boolean;
  seccompAvailable(): boolean;
  cgroupCpuAvailable(): boolean;
  seatbeltAvailable(): boolean;
}

const _defaultHostProbe: SandboxHostProbe = {
  platform: os,
  landlockAvailable,
  seccompAvailable,
  cgroupCpuAvailable,
  seatbeltAvailable,
};

const _emptySandboxReport: ProcessSandboxReport = {
  mode: 'none',
  backend: 'none',
  securityBoundary: false,
  supported: [],
  enforced: [],
  unsupported: [],
  diagnostics: [],
  violationBehavior: [],
};

// Sandbox mechanism availability is probed directly through the enforcement
// modules — no native daemon probe. Each feature reflects a real syscall/tool
// check on the current host.
function probeSandboxFeatures(probe: SandboxHostProbe): ProcessSandboxNativeFeature[] {
  if (probe.platform === 'linux') {
    const landlock = probe.landlockAvailable();
    const seccomp = probe.seccompAvailable();
    const cgroupCpu = probe.cgroupCpuAvailable();
    return [
      {
        name: 'landlock',
        available: landlock,
        reason: landlock ? 'Landlock LSM is enabled' : 'Landlock LSM is not enabled on this kernel',
      },
      {
        name: 'seccomp',
        available: seccomp,
        reason: seccomp
          ? 'seccomp filtering is available'
          : 'seccomp is not available on this kernel',
      },
      {
        name: 'cgroup-cpu',
        available: cgroupCpu,
        reason: cgroupCpu
          ? 'a delegated cgroup v2 cpu controller is available'
          : 'no delegated cgroup v2 cpu controller',
      },
    ];
  }
  const seatbelt = probe.seatbeltAvailable();
  return [
    {
      name: 'macos-seatbelt',
      available: seatbelt,
      reason: seatbelt ? 'sandbox-exec can apply Seatbelt profiles' : 'sandbox-exec is unavailable',
    },
  ];
}

// Probing touches syscalls and TextEncoder, which are not available at module
// evaluation, so default host features are computed lazily on first use and cached.
let _sandboxFeaturesCache: ProcessSandboxNativeFeature[] | undefined;

function sandboxFeatures(
  probe: SandboxHostProbe = _defaultHostProbe,
): ProcessSandboxNativeFeature[] {
  if (probe === _defaultHostProbe) {
    if (_sandboxFeaturesCache === undefined) _sandboxFeaturesCache = probeSandboxFeatures(probe);
    return _sandboxFeaturesCache;
  }
  return probeSandboxFeatures(probe);
}

function nativeSandboxFeatureAvailable(
  name: string,
  probe: SandboxHostProbe = _defaultHostProbe,
): boolean {
  return sandboxFeatures(probe).some((feature) => feature.name === name && feature.available);
}

function linuxStrictSupportedCategories(
  probe: SandboxHostProbe,
): ProcessSandboxCapability['category'][] {
  return [
    'resources',
    ...(probe.platform === 'linux' && probe.landlockAvailable() ? ['filesystem' as const] : []),
    'network',
    'process',
    'syscalls',
  ];
}

function macosStrictSupportedCategories(
  probe: SandboxHostProbe,
): ProcessSandboxCapability['category'][] {
  return nativeSandboxFeatureAvailable('macos-seatbelt', probe)
    ? ['resources', 'filesystem', 'network', 'process']
    : [];
}

/**
 * Build a sandbox capability summary for `probe` (defaults to the current host).
 *
 * @internal
 */
export function buildSandboxCapabilities(
  probe: SandboxHostProbe = _defaultHostProbe,
): ProcessSandboxCapabilities {
  const isLinux = probe.platform === 'linux';
  const macos = macosStrictSupportedCategories(probe);
  const seatbeltOk = nativeSandboxFeatureAvailable('macos-seatbelt', probe);
  return {
    platform: probe.platform,
    strictAvailable: isLinux || macos.length > 0,
    bestEffortAvailable: true,
    backends: [
      {
        name: 'none',
        available: true,
        reason: 'reporting-only backend; no sandbox policy is enforced',
        supported: [],
      },
      {
        name: 'linuxNative',
        available: isLinux,
        reason: isLinux
          ? 'in-process Linux strict sandbox spawn path is available for probed Linux enforcement features'
          : 'linuxNative requires Linux',
        supported: linuxStrictSupportedCategories(probe),
      },
      {
        name: 'macosSeatbelt',
        available: macos.length > 0,
        reason:
          probe.platform === 'darwin'
            ? seatbeltOk
              ? 'sandbox-exec can apply Seatbelt profiles'
              : 'macOS Seatbelt probe failed; strict sandbox fails closed'
            : 'macosSeatbelt requires macOS',
        supported: macos,
      },
    ],
    features: sandboxFeatures(probe),
  };
}

/**
 * Report sandbox backend capabilities for the current runtime.
 *
 * This function does not spawn a process and does not imply enforcement. It is
 * intended for feature detection and diagnostics before choosing
 * `ProcessOptions.sandbox`. `strictAvailable` reflects whether an enforcing
 * backend can be selected on this host; `bestEffort` is always available as
 * reporting metadata only.
 *
 * ```ts no_run
 * import { processSandboxCapabilities } from 'fino:process';
 *
 * const caps = processSandboxCapabilities();
 * if (!caps.strictAvailable) console.log(caps.backends);
 * ```
 */
export function processSandboxCapabilities(): ProcessSandboxCapabilities {
  return buildSandboxCapabilities();
}

/**
 * List requested sandbox categories that were not enforced by `posix_spawnp`.
 *
 * @internal
 */
export function requestedSandboxCategories(
  sandbox: ProcessSandboxOptions,
): ProcessSandboxCapability[] {
  const unsupported: ProcessSandboxCapability[] = [];
  if (sandbox.resources !== undefined) {
    unsupported.push({
      category: 'resources',
      reason: 'resource limits require a sandbox backend; this spawn used posix_spawnp',
    });
  }
  if (sandbox.filesystem !== undefined) {
    unsupported.push({
      category: 'filesystem',
      reason: 'filesystem policy requires an enforcing sandbox backend',
    });
  }
  if (sandbox.network !== undefined) {
    unsupported.push({
      category: 'network',
      reason: 'network policy requires an enforcing sandbox backend',
    });
  }
  if (sandbox.process !== undefined) {
    unsupported.push({
      category: 'process',
      reason: 'process policy requires an enforcing sandbox backend',
    });
  }
  if (sandbox.syscalls !== undefined) {
    unsupported.push({
      category: 'syscalls',
      reason: 'syscall policy requires an enforcing sandbox backend',
    });
  }
  return unsupported;
}

function assertSandboxNumber(value: unknown, path: string, integer = false): void {
  if (
    typeof value !== 'number' ||
    !Number.isFinite(value) ||
    value <= 0 ||
    (integer && !Number.isInteger(value))
  ) {
    throw new Error(`${path} must be a positive ${integer ? 'integer' : 'finite number'}`);
  }
}

function assertSandboxString(value: unknown, path: string): void {
  if (typeof value !== 'string' || value.length === 0) {
    throw new Error(`${path} must be a non-empty string`);
  }
  if (value.includes('\0') || value.includes('\n')) {
    throw new Error(`${path} must not contain null bytes or newlines`);
  }
}

function assertSandboxAbsolutePath(value: unknown, path: string): void {
  assertSandboxString(value, path);
  if (!(value as string).startsWith('/')) {
    throw new Error(`${path} must be an absolute path`);
  }
}

function assertSandboxStringArray(
  value: unknown,
  path: string,
  validate: (entry: unknown, entryPath: string) => void,
): void {
  if (!ArrayIsArray(value)) throw new Error(`${path} must be an array`);
  for (let i = 0; i < value.length; i++) validate(value[i], `${path}[${i}]`);
}

function validateSandboxNetworkRules(value: unknown, path: string): void {
  if (value === undefined) return;
  if (!ArrayIsArray(value)) throw new Error(`${path} must be an array`);
  for (let i = 0; i < value.length; i++) {
    const rulePath = `${path}[${i}]`;
    const rule = value[i] as ProcessSandboxNetworkRule;
    if (rule == null || typeof rule !== 'object') throw new Error(`${rulePath} must be an object`);
    if (rule.action !== 'allow' && rule.action !== 'deny')
      throw new Error(`${rulePath}.action must be 'allow' or 'deny'`);
    if (rule.destination !== undefined)
      assertSandboxString(rule.destination, `${rulePath}.destination`);
    if (rule.port !== undefined) {
      if (
        typeof rule.port !== 'number' ||
        !Number.isInteger(rule.port) ||
        rule.port < 1 ||
        rule.port > 65535
      ) {
        throw new Error(`${rulePath}.port must be an integer from 1 to 65535`);
      }
    }
    if (rule.protocol !== undefined && rule.protocol !== 'tcp' && rule.protocol !== 'udp') {
      throw new Error(`${rulePath}.protocol must be 'tcp' or 'udp'`);
    }
  }
}

/**
 * Reject network rules that request per-destination, per-port, or per-protocol
 * filtering when only coarse allow/deny enforcement is available.
 *
 * @internal
 */
export function assertCoarseNetworkRules(
  rules: ProcessSandboxNetworkRule[] | undefined,
  path: string,
  formatError?: (
    rulePath: string,
    field: 'destination' | 'port' | 'protocol',
    rule: ProcessSandboxNetworkRule,
  ) => string,
): void {
  if (rules === undefined) return;
  for (let i = 0; i < rules.length; i++) {
    const rule = rules[i]!;
    const rulePath = `${path}[${i}]`;
    if (rule.destination !== undefined && rule.destination !== '*') {
      throw new Error(
        formatError
          ? formatError(rulePath, 'destination', rule)
          : `${rulePath}.destination '${rule.destination}' requires filtered egress, which is not yet supported; strict mode only enforces coarse allow/deny of all network access`,
      );
    }
    if (rule.port !== undefined) {
      throw new Error(
        formatError
          ? formatError(rulePath, 'port', rule)
          : `${rulePath}.port requires filtered egress, which is not yet supported; strict mode only enforces coarse allow/deny of all network access`,
      );
    }
    if (rule.protocol !== undefined) {
      throw new Error(
        formatError
          ? formatError(rulePath, 'protocol', rule)
          : `${rulePath}.protocol requires filtered egress, which is not yet supported; strict mode only enforces coarse allow/deny of all network access`,
      );
    }
  }
}

/**
 * Validate the structural schema of a sandbox policy object.
 *
 * @internal
 */
export function validateSandboxOptions(sandbox: ProcessSandboxOptions): void {
  if (sandbox.resources !== undefined) {
    const resources = sandbox.resources;
    if (resources.memoryBytes !== undefined)
      assertSandboxNumber(resources.memoryBytes, 'sandbox.resources.memoryBytes', true);
    if (resources.pids !== undefined)
      assertSandboxNumber(resources.pids, 'sandbox.resources.pids', true);
    if (resources.cpu !== undefined) assertSandboxNumber(resources.cpu, 'sandbox.resources.cpu');
  }
  if (sandbox.filesystem !== undefined) {
    const filesystem = sandbox.filesystem;
    if (filesystem.writable !== undefined)
      assertSandboxStringArray(
        filesystem.writable,
        'sandbox.filesystem.writable',
        assertSandboxAbsolutePath,
      );
    if (filesystem.readonly !== undefined)
      assertSandboxStringArray(
        filesystem.readonly,
        'sandbox.filesystem.readonly',
        assertSandboxAbsolutePath,
      );
  }
  if (sandbox.network !== undefined) {
    validateSandboxNetworkRules(sandbox.network.outbound, 'sandbox.network.outbound');
    validateSandboxNetworkRules(sandbox.network.inbound, 'sandbox.network.inbound');
  }
  if (sandbox.process !== undefined) {
    const processPolicy = sandbox.process;
    if (processPolicy.allowFork !== undefined && typeof processPolicy.allowFork !== 'boolean')
      throw new Error('sandbox.process.allowFork must be a boolean');
    if (processPolicy.allowExec !== undefined && typeof processPolicy.allowExec !== 'boolean')
      throw new Error('sandbox.process.allowExec must be a boolean');
    if (processPolicy.allowedBinaries !== undefined)
      assertSandboxStringArray(
        processPolicy.allowedBinaries,
        'sandbox.process.allowedBinaries',
        assertSandboxString,
      );
  }
  if (sandbox.syscalls !== undefined) {
    const syscalls = sandbox.syscalls;
    if (syscalls.mode !== 'allowlist' && syscalls.mode !== 'denylist')
      throw new Error("sandbox.syscalls.mode must be 'allowlist' or 'denylist'");
    assertSandboxStringArray(syscalls.names, 'sandbox.syscalls.names', assertSandboxString);
  }
}

/**
 * Fail closed before spawning if any requested strict-sandbox policy category
 * cannot be enforced on the target host.
 *
 * @internal
 */
export function validateStrictSandboxSupported(
  sandbox: ProcessSandboxOptions,
  probe: SandboxHostProbe = _defaultHostProbe,
): void {
  // Strict mode is fail-closed: if a requested category has no enforcement
  // mechanism on this host, reject before spawn rather than run a child that
  // believes it is sandboxed when it is not.
  assertCoarseNetworkRules(sandbox.network?.outbound, 'sandbox.network.outbound');
  assertCoarseNetworkRules(sandbox.network?.inbound, 'sandbox.network.inbound');
  const wantsExecScope =
    sandbox.process?.allowExec === false || (sandbox.process?.allowedBinaries?.length ?? 0) > 0;
  const wantsSeccomp =
    sandbox.syscalls !== undefined ||
    sandbox.process?.allowFork === false ||
    sandbox.network !== undefined;
  if (probe.platform !== 'linux') {
    if (probe.platform !== 'darwin' || !nativeSandboxFeatureAvailable('macos-seatbelt', probe)) {
      throw new Error('strict sandbox mode is not available on this platform');
    }
    // macOS enforces filesystem, process-exec scoping, and coarse network via
    // Seatbelt. Syscall filtering and fork denial have no Seatbelt equivalent
    // mapped to this API, so they remain Linux-only and fail closed here.
    if (sandbox.syscalls !== undefined) {
      throw new Error('strict sandbox syscalls policy requires Linux seccomp support');
    }
    if (sandbox.process?.allowFork === false) {
      throw new Error('strict sandbox process.allowFork policy requires Linux seccomp support');
    }
    return;
  }
  // Linux: probe each mechanism the policy needs and fail loudly if absent.
  if ((sandbox.filesystem !== undefined || wantsExecScope) && !probe.landlockAvailable()) {
    throw new Error(
      'strict sandbox filesystem/process-exec policy requires the Landlock LSM, which is not enabled on this kernel',
    );
  }
  if (wantsSeccomp && !probe.seccompAvailable()) {
    throw new Error(
      'strict sandbox syscalls/process/network policy requires seccomp, which is not enabled on this kernel',
    );
  }
  if (sandbox.resources?.cpu !== undefined && !probe.cgroupCpuAvailable()) {
    throw new Error(
      'strict sandbox resources.cpu requires a delegated cgroup v2 cpu controller (set FINO_SANDBOX_CGROUP_ROOT to a subtree with cpu enabled in cgroup.subtree_control); there is no rlimit equivalent for a fractional CPU quota',
    );
  }
}

/**
 * Resolve the effective non-strict sandbox report for `Process` construction.
 *
 * @internal
 */
export function resolveSandboxReport(
  sandbox: ProcessSandboxOptions | undefined,
  probe: SandboxHostProbe = _defaultHostProbe,
): ProcessSandboxReport {
  if (sandbox === undefined) return _emptySandboxReport;
  if (sandbox.mode !== 'strict' && sandbox.mode !== 'bestEffort') {
    throw new Error(`Unsupported sandbox mode: ${String(sandbox.mode)}`);
  }
  validateSandboxOptions(sandbox);
  if (sandbox.mode === 'strict') {
    validateStrictSandboxSupported(sandbox, probe);
    throw new Error('strict sandbox mode must use native sandbox spawn');
  }
  return {
    mode: 'bestEffort',
    backend: 'none',
    securityBoundary: false,
    supported: [],
    enforced: [],
    unsupported: requestedSandboxCategories(sandbox),
    diagnostics: [
      'No sandbox backend is active; child spawned through posix_spawnp with reporting-only best-effort sandbox metadata',
    ],
    violationBehavior: [],
  };
}

const LINUX_CPU_LIST_RE = /^\d+(?:-\d+)?(?:,\d+(?:-\d+)?)*$/;

/**
 * Validate options for a dedicated-thread Linux sandbox Realm before
 * authorizing or creating the thread.
 *
 * Composes structural sandbox validation and coarse network checks with
 * Realm-thread isolation constraints (strict-only, no process-wide memory
 * limits, no fork/exec, Linux-only).
 *
 * @internal
 */
export function validateSandboxRealmOptions(
  opts: {
    sandbox?: RealmSandboxOptions;
    watch?: boolean;
    repl?: boolean;
    otlpEndpoint?: string | false;
  },
  platform: string = os,
): void {
  const sandbox = opts.sandbox;
  if (sandbox === undefined) return;
  if (sandbox.mode !== 'strict') {
    throw new Error('fino:realm — sandbox Realms require sandbox.mode: strict');
  }
  if (opts.watch) {
    throw new Error('fino:realm — watch is not supported with sandbox Realms');
  }
  if (opts.repl) {
    throw new Error('fino:realm — repl is not supported with sandbox Realms');
  }
  if (typeof opts.otlpEndpoint === 'string') {
    throw new Error(
      'fino:realm — otlpEndpoint is not supported with sandbox Realms because telemetry background work is process-global',
    );
  }
  if (sandbox.resources?.memoryBytes !== undefined) {
    throw new Error(
      'fino:realm — sandbox.resources.memoryBytes is process-wide and cannot be isolated to a Realm thread',
    );
  }
  if (
    sandbox.resources?.cpus !== undefined &&
    (typeof sandbox.resources.cpus !== 'string' ||
      RegExpPrototypeExec(LINUX_CPU_LIST_RE, sandbox.resources.cpus) === null)
  ) {
    throw new Error(
      'fino:realm — sandbox.resources.cpus must use the Linux CPU list format, for example 0-3,6',
    );
  }
  const processPolicy = sandbox.process as
    | { allowExec?: boolean; allowFork?: boolean; allowedBinaries?: unknown[] }
    | undefined;
  if (processPolicy?.allowExec === true) {
    throw new Error(
      'fino:realm — sandbox.process.allowExec must be false because exec replaces the host process',
    );
  }
  if ((processPolicy?.allowedBinaries?.length ?? 0) > 0) {
    throw new Error(
      'fino:realm — sandbox.process.allowedBinaries is unavailable because sandbox Realm exec is always denied',
    );
  }
  if (processPolicy?.allowFork === true) {
    throw new Error(
      'fino:realm — sandbox.process.allowFork must be false because fork copies the host process',
    );
  }
  validateSandboxOptions(sandbox as ProcessSandboxOptions);
  const formatRealmNetworkError = (rulePath: string) =>
    `fino:realm — ${rulePath} requires filtered networking; sandbox Realms currently enforce only coarse allow/deny`;
  assertCoarseNetworkRules(
    sandbox.network?.outbound as ProcessSandboxNetworkRule[] | undefined,
    'sandbox.network.outbound',
    formatRealmNetworkError,
  );
  assertCoarseNetworkRules(
    sandbox.network?.inbound as ProcessSandboxNetworkRule[] | undefined,
    'sandbox.network.inbound',
    formatRealmNetworkError,
  );
  if (platform !== 'linux') {
    throw new Error('fino:realm — sandbox Realms require Linux');
  }
}
