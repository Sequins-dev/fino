/**
 * Focused tests for `internal:security/sandbox/validate`:
 * capability probing, policy schema validation, coarse network rule rejection,
 * strict host preflight checks, and Realm sandbox policy validation.
 */
import { describe, it } from 'fino:test/test';
import {
  assertCoarseNetworkRules,
  buildSandboxCapabilities,
  resolveSandboxReport,
  validateSandboxOptions,
  validateSandboxRealmOptions,
  validateStrictSandboxSupported,
  type SandboxHostProbe,
} from 'internal:security/sandbox/validate';

function makeProbe(overrides: Partial<SandboxHostProbe> = {}): SandboxHostProbe {
  return {
    platform: 'linux',
    landlockAvailable: () => true,
    seccompAvailable: () => true,
    cgroupCpuAvailable: () => true,
    seatbeltAvailable: () => false,
    ...overrides,
  };
}

describe('internal:security/sandbox/validate — schema validation', () => {
  it('accepts a well-formed policy across all categories', (t) => {
    t.doesNotThrow(() =>
      validateSandboxOptions({
        mode: 'strict',
        resources: { memoryBytes: 1024, pids: 8, cpu: 0.5 },
        filesystem: { readonly: ['/usr'], writable: ['/tmp/work'] },
        network: {
          outbound: [{ action: 'deny', destination: '*', port: 443, protocol: 'tcp' }],
          inbound: [{ action: 'deny' }],
        },
        process: { allowFork: false, allowExec: false, allowedBinaries: ['/bin/echo'] },
        syscalls: { mode: 'denylist', names: ['getpid'] },
      }),
    );
  });

  it('rejects invalid numeric, path, network, process, and syscall fields', (t) => {
    t.throws(
      () => validateSandboxOptions({ mode: 'strict', resources: { memoryBytes: 1.5 } }),
      /memoryBytes must be a positive integer/,
    );
    t.throws(
      () => validateSandboxOptions({ mode: 'strict', resources: { pids: 0 } }),
      /pids must be a positive integer/,
    );
    t.throws(
      () => validateSandboxOptions({ mode: 'strict', resources: { cpu: Number.NaN } }),
      /cpu must be a positive finite number/,
    );
    t.throws(
      () => validateSandboxOptions({ mode: 'strict', filesystem: { readonly: ['relative/path'] } }),
      /must be an absolute path/,
    );
    t.throws(
      () => validateSandboxOptions({ mode: 'strict', filesystem: { writable: ['/tmp/\0bad'] } }),
      /must not contain null bytes or newlines/,
    );
    t.throws(
      () =>
        validateSandboxOptions({
          mode: 'strict',
          network: { outbound: [{ action: 'allow', port: 70000 }] },
        }),
      /port must be an integer from 1 to 65535/,
    );
    t.throws(
      () =>
        validateSandboxOptions({
          mode: 'strict',
          network: { inbound: [{ action: 'deny', protocol: 'icmp' as 'tcp' }] },
        }),
      /protocol must be 'tcp' or 'udp'/,
    );
    t.throws(
      () =>
        validateSandboxOptions({
          mode: 'strict',
          process: { allowFork: 'no' as unknown as boolean },
        }),
      /allowFork must be a boolean/,
    );
    t.throws(
      () =>
        validateSandboxOptions({
          mode: 'strict',
          syscalls: { mode: 'block' as 'denylist', names: ['getpid'] },
        }),
      /syscalls\.mode must be 'allowlist' or 'denylist'/,
    );
  });
});

describe('internal:security/sandbox/validate — coarse network rules', () => {
  it('permits coarse allow/deny rules and rejects destination, port, and protocol filters', (t) => {
    t.doesNotThrow(() =>
      assertCoarseNetworkRules([{ action: 'deny', destination: '*' }, { action: 'allow' }], 'net'),
    );
    t.throws(
      () => assertCoarseNetworkRules([{ action: 'allow', destination: '1.1.1.1' }], 'net'),
      /net\[0\]\.destination '1\.1\.1\.1' requires filtered egress/,
    );
    t.throws(
      () => assertCoarseNetworkRules([{ action: 'allow', port: 80 }], 'net'),
      /net\[0\]\.port requires filtered egress/,
    );
    t.throws(
      () => assertCoarseNetworkRules([{ action: 'allow', protocol: 'udp' }], 'net'),
      /net\[0\]\.protocol requires filtered egress/,
    );
    t.throws(
      () =>
        assertCoarseNetworkRules(
          [{ action: 'allow', port: 80 }],
          'custom',
          (path, field) => `denied ${path}:${field}`,
        ),
      /denied custom\[0\]:port/,
    );
  });
});

describe('internal:security/sandbox/validate — capability probing and strict preflight', () => {
  it('reports Linux capabilities and omits filesystem when Landlock is absent', (t) => {
    const caps = buildSandboxCapabilities(
      makeProbe({
        platform: 'linux',
        landlockAvailable: () => false,
        cgroupCpuAvailable: () => false,
      }),
    );
    t.equal(caps.strictAvailable, true);
    const linux = caps.backends.find((b) => b.name === 'linuxNative')!;
    const mac = caps.backends.find((b) => b.name === 'macosSeatbelt')!;
    t.equal(linux.available, true);
    t.ok(!linux.supported.includes('filesystem'), 'filesystem omitted without Landlock');
    t.equal(mac.available, false);
    t.equal(
      caps.features.find((f) => f.name === 'cgroup-cpu')?.available,
      false,
      'cgroup-cpu reflects probe',
    );
  });

  it('fails closed on missing Linux kernel features', (t) => {
    t.throws(
      () =>
        validateStrictSandboxSupported(
          { mode: 'strict', filesystem: { readonly: ['/usr'] } },
          makeProbe({ landlockAvailable: () => false }),
        ),
      /Landlock LSM/,
    );
    t.throws(
      () =>
        validateStrictSandboxSupported(
          { mode: 'strict', syscalls: { mode: 'denylist', names: ['getpid'] } },
          makeProbe({ seccompAvailable: () => false }),
        ),
      /seccomp/,
    );
    t.throws(
      () =>
        validateStrictSandboxSupported(
          { mode: 'strict', resources: { cpu: 0.5 } },
          makeProbe({ cgroupCpuAvailable: () => false }),
        ),
      /cgroup v2 cpu controller/,
    );
  });

  it('reports macOS Seatbelt capabilities and rejects Linux-only categories on macOS', (t) => {
    const darwinOk = makeProbe({ platform: 'darwin', seatbeltAvailable: () => true });
    const caps = buildSandboxCapabilities(darwinOk);
    t.equal(caps.strictAvailable, true);
    t.equal(caps.backends.find((b) => b.name === 'macosSeatbelt')?.available, true);
    t.throws(
      () =>
        validateStrictSandboxSupported(
          { mode: 'strict', syscalls: { mode: 'denylist', names: ['getpid'] } },
          darwinOk,
        ),
      /Linux seccomp/,
    );
    t.throws(
      () =>
        validateStrictSandboxSupported({ mode: 'strict', process: { allowFork: false } }, darwinOk),
      /Linux seccomp/,
    );
    t.throws(
      () =>
        validateStrictSandboxSupported(
          { mode: 'strict' },
          makeProbe({ platform: 'darwin', seatbeltAvailable: () => false }),
        ),
      /not available on this platform/,
    );
  });

  it('resolves none and bestEffort reports accurately', (t) => {
    const none = resolveSandboxReport(undefined);
    t.equal(none.mode, 'none');
    t.equal(none.securityBoundary, false);

    const best = resolveSandboxReport({
      mode: 'bestEffort',
      resources: { memoryBytes: 4096 },
      network: { outbound: [{ action: 'deny', destination: 'example.com' }] },
    });
    t.equal(best.mode, 'bestEffort');
    t.equal(best.securityBoundary, false);
    t.deepEqual(
      best.unsupported.map((entry) => entry.category),
      ['resources', 'network'],
    );
    t.throws(
      () => resolveSandboxReport({ mode: 'invalid' as 'strict' }),
      /Unsupported sandbox mode/,
    );
  });
});

describe('internal:security/sandbox/validate — Realm sandbox validation', () => {
  it('validates Linux sandbox Realm options and shares coarse network rules', (t) => {
    t.doesNotThrow(() =>
      validateSandboxRealmOptions(
        {
          sandbox: {
            mode: 'strict',
            resources: { cpu: 0.5, pids: 16, cpus: '0-3,6' },
            filesystem: { readonly: ['/usr'] },
            network: { outbound: [{ action: 'deny' }] },
            process: { allowExec: false, allowFork: false, allowedBinaries: [] },
            syscalls: { mode: 'denylist', names: ['getpid'] },
          },
        },
        'linux',
      ),
    );
    t.throws(
      () =>
        validateSandboxRealmOptions(
          {
            sandbox: {
              mode: 'strict',
              network: {
                outbound: [{ action: 'allow', destination: 'example.com' } as { action: 'allow' }],
              },
            },
          },
          'linux',
        ),
      /fino:realm — sandbox\.network\.outbound\[0\] requires filtered networking/,
    );
    t.throws(
      () =>
        validateSandboxRealmOptions(
          { sandbox: { mode: 'strict', resources: { cpus: 'bad' } } },
          'linux',
        ),
      /Linux CPU list format/,
    );
    t.throws(
      () => validateSandboxRealmOptions({ sandbox: { mode: 'strict' } }, 'darwin'),
      /require Linux/,
    );
  });
});
