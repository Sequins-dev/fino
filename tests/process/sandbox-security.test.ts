/**
 * Security regression tests for OS process sandboxing:
 * - C2: Linux seccomp-BPF architecture and x32 ABI validation
 * - H4: Empty filesystem policy confinement on Landlock and Seatbelt
 * - H5: io_uring syscall denial and honest directional network reporting
 */
import { describe, it } from 'fino:test/test';
import { DiskFileSystem } from 'fino:file';
import { os, pid, Process, processSandboxCapabilities } from 'fino:process';
import { planLandlock } from 'internal:security/sandbox/landlock';
import { seccompInstalledRecords } from 'internal:security/sandbox/launcher';
import { planSeccomp, syscallNumber, type SandboxPolicy } from 'internal:security/sandbox/plan';
import { buildReport } from 'internal:security/sandbox/report';
import { generateSeatbeltProfile } from 'internal:security/sandbox/seatbelt';
import {
  AUDIT_ARCH_AARCH64,
  AUDIT_ARCH_X86_64,
  buildSeccompFilter,
  prepareSeccomp,
  X32_SYSCALL_BIT,
  type SeccompInstruction,
} from 'internal:security/sandbox/seccomp';

const BPF_LD_W_ABS = 0x20;
const BPF_JMP_JEQ_K = 0x15;
const BPF_JMP_JGE_K = 0x35;
const BPF_RET_K = 0x06;
const SECCOMP_RET_ALLOW = 0x7fff0000;
const SECCOMP_RET_ERRNO_EPERM = 0x00050001;
const SECCOMP_RET_KILL_PROCESS = 0x80000000;
const AUDIT_ARCH_I386 = 0x40000003;
const AUDIT_ARCH_ARM = 0x40000028;

/** Minimal classic-BPF interpreter over `struct seccomp_data { nr, arch }`. */
function evalSeccompBpf(
  instructions: readonly SeccompInstruction[],
  archValue: number,
  nrValue: number,
): number {
  let acc = 0;
  let pc = 0;
  for (let steps = 0; steps < 10_000; steps++) {
    const insn = instructions[pc];
    if (insn === undefined) throw new Error(`BPF program ran off end at pc=${pc}`);
    if (insn.code === BPF_LD_W_ABS) {
      if (insn.k === 0) acc = nrValue >>> 0;
      else if (insn.k === 4) acc = archValue >>> 0;
      else throw new Error(`unexpected seccomp_data offset ${insn.k}`);
      pc += 1;
    } else if (insn.code === BPF_JMP_JEQ_K) {
      pc += 1 + (acc === insn.k >>> 0 ? insn.jt : insn.jf);
    } else if (insn.code === BPF_JMP_JGE_K) {
      pc += 1 + (acc >= insn.k >>> 0 ? insn.jt : insn.jf);
    } else if (insn.code === BPF_RET_K) {
      return insn.k >>> 0;
    } else {
      throw new Error(`unsupported BPF opcode 0x${insn.code.toString(16)}`);
    }
  }
  throw new Error('BPF interpreter exceeded step bound');
}

describe('seccomp-BPF architecture and x32 validation (C2)', () => {
  it('validates AUDIT_ARCH_X86_64 and rejects foreign ABIs and x32 syscalls', (t) => {
    const plan = planSeccomp({
      mode: 'strict',
      network: { outbound: [{ action: 'deny' }] },
    });
    const filter = buildSeccompFilter(plan, 'x86_64');
    t.ok(filter !== null, 'compiled non-inert filter');
    const insns = filter!;

    // Verify BPF header layout: load arch (offset 4), verify AUDIT_ARCH_X86_64,
    // load nr (offset 0), reject nr >= __X32_SYSCALL_BIT.
    t.deepEqual(insns[0], { code: BPF_LD_W_ABS, jt: 0, jf: 0, k: 4 });
    t.deepEqual(insns[1], { code: BPF_JMP_JEQ_K, jt: 1, jf: 0, k: AUDIT_ARCH_X86_64 });
    t.deepEqual(insns[2], { code: BPF_RET_K, jt: 0, jf: 0, k: SECCOMP_RET_KILL_PROCESS });
    t.deepEqual(insns[3], { code: BPF_LD_W_ABS, jt: 0, jf: 0, k: 0 });
    t.deepEqual(insns[4], { code: BPF_JMP_JGE_K, jt: 0, jf: 1, k: X32_SYSCALL_BIT });
    t.deepEqual(insns[5], { code: BPF_RET_K, jt: 0, jf: 0, k: SECCOMP_RET_KILL_PROCESS });

    // Foreign 32-bit x86 ABI (int 0x80) is killed regardless of syscall nr.
    t.equal(
      evalSeccompBpf(insns, AUDIT_ARCH_I386, 102 /* i386 socketcall */),
      SECCOMP_RET_KILL_PROCESS,
      'i386 socketcall is killed',
    );
    t.equal(
      evalSeccompBpf(insns, AUDIT_ARCH_AARCH64, 39),
      SECCOMP_RET_KILL_PROCESS,
      'wrong 64-bit arch is killed',
    );
    // x32 ABI syscalls (nr >= 0x40000000) are killed on x86_64.
    t.equal(
      evalSeccompBpf(insns, AUDIT_ARCH_X86_64, X32_SYSCALL_BIT | 41),
      SECCOMP_RET_KILL_PROCESS,
      'x32 socket syscall is killed',
    );
    t.equal(
      evalSeccompBpf(insns, AUDIT_ARCH_X86_64, X32_SYSCALL_BIT),
      SECCOMP_RET_KILL_PROCESS,
      'x32 boundary syscall is killed',
    );
    // Native x86_64 syscalls follow the denylist rules.
    t.equal(
      evalSeccompBpf(insns, AUDIT_ARCH_X86_64, syscallNumber('socket', 'x86_64')!),
      SECCOMP_RET_ERRNO_EPERM,
      'x86_64 socket returns EPERM',
    );
    t.equal(
      evalSeccompBpf(insns, AUDIT_ARCH_X86_64, syscallNumber('io_uring_setup', 'x86_64')!),
      SECCOMP_RET_ERRNO_EPERM,
      'x86_64 io_uring_setup returns EPERM',
    );
    t.equal(
      evalSeccompBpf(insns, AUDIT_ARCH_X86_64, syscallNumber('getpid', 'x86_64')!),
      SECCOMP_RET_ALLOW,
      'benign x86_64 syscall is allowed',
    );
  });

  it('validates AUDIT_ARCH_AARCH64 and rejects foreign ABIs without x32 check', (t) => {
    const plan = {
      defaultAction: 'kill' as const,
      rules: [{ syscall: 'exit_group', action: 'allow' as const }],
    };
    const filter = buildSeccompFilter(plan, 'aarch64');
    t.ok(filter !== null, 'compiled aarch64 allowlist filter');
    const insns = filter!;

    t.deepEqual(insns[0], { code: BPF_LD_W_ABS, jt: 0, jf: 0, k: 4 });
    t.deepEqual(insns[1], { code: BPF_JMP_JEQ_K, jt: 1, jf: 0, k: AUDIT_ARCH_AARCH64 });
    t.deepEqual(insns[2], { code: BPF_RET_K, jt: 0, jf: 0, k: SECCOMP_RET_KILL_PROCESS });
    t.deepEqual(insns[3], { code: BPF_LD_W_ABS, jt: 0, jf: 0, k: 0 });
    // No x32 JGE check on aarch64; instruction 4 checks the first rule directly.
    t.equal(insns[4]!.code, BPF_JMP_JEQ_K);

    t.equal(
      evalSeccompBpf(insns, AUDIT_ARCH_ARM, syscallNumber('exit_group', 'aarch64')!),
      SECCOMP_RET_KILL_PROCESS,
      '32-bit ARM compat ABI is killed even for an allowed nr',
    );
    t.equal(
      evalSeccompBpf(insns, AUDIT_ARCH_AARCH64, syscallNumber('exit_group', 'aarch64')!),
      SECCOMP_RET_ALLOW,
      'allowlisted aarch64 syscall passes',
    );
    t.equal(
      evalSeccompBpf(insns, AUDIT_ARCH_AARCH64, syscallNumber('socket', 'aarch64')!),
      SECCOMP_RET_KILL_PROCESS,
      'unlisted aarch64 syscall is killed',
    );
  });

  it('uses EPERM for arch/x32 mismatch in errno-default Realm mode and keeps inert plans null', (t) => {
    const errnoFilter = buildSeccompFilter(
      { defaultAction: 'errno', rules: [{ syscall: 'getpid', action: 'allow' }] },
      'x86_64',
    )!;
    t.equal(
      evalSeccompBpf(errnoFilter, AUDIT_ARCH_I386, 39),
      SECCOMP_RET_ERRNO_EPERM,
      'errno-default mode returns EPERM on foreign arch instead of killing host process',
    );
    t.equal(
      evalSeccompBpf(errnoFilter, AUDIT_ARCH_X86_64, X32_SYSCALL_BIT | 39),
      SECCOMP_RET_ERRNO_EPERM,
      'errno-default mode returns EPERM on x32 bit',
    );
    t.equal(
      buildSeccompFilter({ defaultAction: 'allow', rules: [] }, 'x86_64'),
      null,
      'empty default-allow plan remains inert (null)',
    );
    t.equal(
      prepareSeccomp({ defaultAction: 'none', rules: [] }),
      null,
      'none plan remains inert (null)',
    );
    t.throws(
      () => buildSeccompFilter({ defaultAction: 'kill', rules: [] }, 'riscv64'),
      /unsupported architecture/,
      'unknown architecture fails closed',
    );
  });
});

describe('empty filesystem sandbox policy confinement (H4)', () => {
  it('distinguishes undefined filesystem from empty lists in Landlock planning', (t) => {
    const unconstrained = planLandlock(undefined, undefined);
    t.equal(unconstrained.fsConfined, false, 'undefined filesystem leaves FS unconstrained');
    t.equal(unconstrained.execScoped, false);

    const emptyArrays = planLandlock({ readonly: [], writable: [] }, undefined);
    t.equal(
      emptyArrays.fsConfined,
      true,
      'explicit empty readonly/writable arrays engage Landlock FS confinement',
    );
    t.deepEqual(emptyArrays.readonly, []);
    t.deepEqual(emptyArrays.writable, []);

    const emptyObject = planLandlock({}, undefined);
    t.equal(
      emptyObject.fsConfined,
      true,
      'empty filesystem object engages Landlock FS confinement',
    );
  });

  it('omits (allow file-read*) in Seatbelt when filesystem is explicitly empty', (t) => {
    const unconstrained = generateSeatbeltProfile(undefined, undefined, null);
    t.ok(
      unconstrained.includes('(allow file-read*)\n'),
      'undefined filesystem keeps unconstrained read baseline',
    );

    const emptyArrays = generateSeatbeltProfile({ readonly: [], writable: [] }, undefined, null);
    t.equal(
      emptyArrays.includes('(allow file-read*)\n'),
      false,
      'explicit empty filesystem policy must NOT emit (allow file-read*)',
    );

    const emptyObject = generateSeatbeltProfile({}, undefined, null);
    t.equal(
      emptyObject.includes('(allow file-read*)\n'),
      false,
      'empty filesystem object must NOT emit (allow file-read*)',
    );
  });

  it('denies reading user files under Seatbelt when filesystem lists are empty', async (t) => {
    if (os !== 'darwin') return;
    if (!processSandboxCapabilities().strictAvailable) return;
    const fs = new DiskFileSystem();
    const target = `/private/tmp/fino-empty-fs-${pid}-${Date.now()}.txt`;
    await fs.writeFile(target, new TextEncoder().encode('SECRET\n'));
    try {
      const proc = new Process('/bin/cat', [target], {
        sandbox: {
          mode: 'strict',
          filesystem: { readonly: [], writable: [] },
          process: { allowedBinaries: ['/bin/cat'] },
        },
      });
      await proc.ready;
      t.equal(proc.sandboxReport.securityBoundary, true, 'empty FS policy is enforced');
      t.ok(
        proc.sandboxReport.enforced.some((e) => e.category === 'filesystem'),
        'report records filesystem enforcement',
      );
      proc.stdin.close();
      const chunks: Uint8Array[] = [];
      for await (const c of proc.stdout) chunks.push(c);
      for await (const _ of proc.stderr) {
      }
      const { code } = await proc.wait();
      t.notEqual(code, 0, 'reading a file outside granted roots fails under empty FS policy');
      t.equal(chunks.length, 0, 'file contents are not leaked');
    } finally {
      await fs.unlink(target);
    }
  });
});

describe('io_uring seccomp denial and directional network reporting (H5)', () => {
  it('denies io_uring_setup/enter/register and msg socket syscalls when network or spawn is restricted', (t) => {
    const netPlan = planSeccomp({
      mode: 'strict',
      network: { outbound: [{ action: 'deny' }] },
    });
    const netDenied = new Set(
      netPlan.rules.filter((r) => r.action === 'errno').map((r) => r.syscall),
    );
    for (const name of [
      'socket',
      'connect',
      'sendmsg',
      'recvmsg',
      'sendmmsg',
      'recvmmsg',
      'io_uring_setup',
      'io_uring_enter',
      'io_uring_register',
    ]) {
      t.ok(netDenied.has(name), `network denial includes ${name}`);
    }

    const forkPlan = planSeccomp({ mode: 'strict', process: { allowFork: false } });
    const forkDenied = new Set(
      forkPlan.rules.filter((r) => r.action === 'errno').map((r) => r.syscall),
    );
    t.ok(forkDenied.has('io_uring_setup'), 'allowFork: false denies io_uring_setup');
    t.ok(forkDenied.has('io_uring_enter'), 'allowFork: false denies io_uring_enter');
    t.ok(forkDenied.has('io_uring_register'), 'allowFork: false denies io_uring_register');

    const execPlan = planSeccomp({ mode: 'strict', process: { allowExec: false } });
    const execDenied = new Set(
      execPlan.rules.filter((r) => r.action === 'errno').map((r) => r.syscall),
    );
    t.ok(execDenied.has('io_uring_setup'), 'allowExec: false denies io_uring_setup');

    const allowlistPlan = planSeccomp({
      mode: 'strict',
      syscalls: { mode: 'allowlist', names: ['getpid', 'socket', 'io_uring_setup'] },
      network: { outbound: [] },
    });
    const allowedNames = new Set(allowlistPlan.rules.map((r) => r.syscall));
    t.equal(allowedNames.has('getpid'), true, 'benign allowlisted syscall retained');
    t.equal(
      allowedNames.has('socket'),
      false,
      'socket stripped from allowlist when network denied',
    );
    t.equal(
      allowedNames.has('io_uring_setup'),
      false,
      'io_uring_setup stripped from allowlist when network denied',
    );
  });

  it('does not claim seccomp network enforcement or securityBoundary for mixed directional policies', (t) => {
    const mixed: SandboxPolicy = {
      mode: 'strict',
      network: {
        outbound: [{ action: 'deny' }],
        inbound: [{ action: 'allow' }],
      },
    };
    const mixedPlan = planSeccomp(mixed);
    const mixedFilter = buildSeccompFilter(mixedPlan, 'x86_64');
    t.equal(mixedFilter, null, 'mixed directional network policy installs no seccomp filter');
    const mixedInstalled = seccompInstalledRecords(mixed, mixedFilter !== null);
    t.equal(
      mixedInstalled.some((r) => r.category === 'network'),
      false,
      'mixed directional policy does not record seccomp network enforcement',
    );
    const mixedReport = buildReport(mixed, mixedInstalled, 'linuxNative', ['network']);
    t.equal(
      mixedReport.securityBoundary,
      false,
      'mixed directional policy is not a Linux seccomp securityBoundary',
    );
    t.ok(
      mixedReport.unsupported.some((u) => u.category === 'network'),
      'mixed directional network policy appears in unsupported',
    );

    // Even when seccomp IS installed for another category (allowFork: false),
    // mixed directional network must still NOT be reported as enforced.
    const mixedWithFork: SandboxPolicy = {
      mode: 'strict',
      process: { allowFork: false },
      network: {
        outbound: [{ action: 'deny' }],
        inbound: [{ action: 'allow' }],
      },
    };
    const mixedForkFilter = buildSeccompFilter(planSeccomp(mixedWithFork), 'x86_64');
    t.ok(mixedForkFilter !== null, 'seccomp installed for allowFork: false');
    const mixedForkInstalled = seccompInstalledRecords(mixedWithFork, true);
    t.ok(
      mixedForkInstalled.some((r) => r.category === 'process'),
      'process fork denial is recorded',
    );
    t.equal(
      mixedForkInstalled.some((r) => r.category === 'network'),
      false,
      'network is NOT falsely recorded as enforced alongside fork denial',
    );
    const mixedForkReport = buildReport(mixedWithFork, mixedForkInstalled, 'linuxNative', [
      'process',
      'network',
    ]);
    t.equal(
      mixedForkReport.securityBoundary,
      false,
      'partial enforcement is not a securityBoundary',
    );

    // Full network denial IS honestly reported as enforced.
    const deniedAll: SandboxPolicy = {
      mode: 'strict',
      network: {
        outbound: [{ action: 'deny' }],
        inbound: [{ action: 'deny' }],
      },
    };
    const deniedFilter = buildSeccompFilter(planSeccomp(deniedAll), 'x86_64');
    t.ok(deniedFilter !== null, 'full network denial compiles a seccomp filter');
    const deniedReport = buildReport(
      deniedAll,
      seccompInstalledRecords(deniedAll, true),
      'linuxNative',
      ['network'],
    );
    t.equal(deniedReport.securityBoundary, true, 'full network denial is a securityBoundary');
    t.ok(
      deniedReport.enforced.some((e) => e.category === 'network'),
      'full network denial is recorded as enforced',
    );
  });
});
