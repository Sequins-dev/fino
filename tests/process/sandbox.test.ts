/**
 * Process sandbox honesty tests: backend naming, pre-spawn rejection
 * of policy that cannot be enforced, and platform-appropriate report wording.
 */
import { describe, it } from 'fino:test/test';
import { DiskFileSystem } from 'fino:file';
import { os, pid, Process, processSandboxCapabilities } from 'fino:process';
const fs = new DiskFileSystem();
async function exists(path: string): Promise<boolean> {
  return fs.stat(path).then(
    () => true,
    () => false,
  );
}
function joinChunks(chunks: Uint8Array[]): string {
  const total = chunks.reduce((n, c) => n + c.byteLength, 0);
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    merged.set(c, offset);
    offset += c.byteLength;
  }
  return new TextDecoder().decode(merged);
}
describe('sandbox backend naming', () => {
  it('lists linuxNative and never the retired linuxSandboxd label', (t) => {
    const capabilities = processSandboxCapabilities();
    t.ok(
      capabilities.backends.some((backend) => backend.name === 'linuxNative'),
      'linuxNative backend is listed',
    );
    t.ok(
      capabilities.backends.every((backend) => !String(backend.name).includes('Sandboxd')),
      'no daemon-implying backend names remain',
    );
    t.ok(
      capabilities.backends.every((backend) => !backend.reason.includes('Sandboxd')),
      'no daemon-implying backend reasons remain',
    );
  });
  it('words backend availability reasons for the current platform', (t) => {
    const capabilities = processSandboxCapabilities();
    const linuxNative = capabilities.backends.find((backend) => backend.name === 'linuxNative');
    const seatbelt = capabilities.backends.find((backend) => backend.name === 'macosSeatbelt');
    t.ok(linuxNative !== undefined && seatbelt !== undefined, 'both platform backends are listed');
    if (os === 'linux') {
      t.equal(linuxNative!.available, true, 'linuxNative is available on Linux');
      t.equal(seatbelt!.available, false, 'Seatbelt is unavailable on Linux');
    } else if (os === 'darwin') {
      t.equal(linuxNative!.available, false, 'linuxNative is unavailable on macOS');
      t.ok(
        !linuxNative!.reason.includes('probed Linux enforcement features'),
        'macOS does not claim live Linux enforcement',
      );
    }
  });
});
describe('strict sandbox pre-spawn network rejection', () => {
  it('rejects outbound rules carrying destination detail before spawning', (t) => {
    t.throws(
      () =>
        new Process('/bin/echo', ['x'], {
          sandbox: {
            mode: 'strict',
            network: {
              outbound: [{ action: 'allow', destination: 'example.com' }],
            },
          },
        }),
      /filtered egress/,
      'hostname destinations are rejected pre-spawn',
    );
    t.throws(
      () =>
        new Process('/bin/echo', ['x'], {
          sandbox: {
            mode: 'strict',
            network: {
              outbound: [{ action: 'deny', destination: '10.0.0.0/8' }],
            },
          },
        }),
      /filtered egress/,
      'CIDR destinations are rejected pre-spawn',
    );
  });
  it('rejects rules carrying port or protocol detail before spawning', (t) => {
    t.throws(
      () =>
        new Process('/bin/echo', ['x'], {
          sandbox: {
            mode: 'strict',
            network: {
              outbound: [{ action: 'allow', destination: '*', port: 443 }],
            },
          },
        }),
      /sandbox\.network\.outbound\[0\]\.port/,
      'port detail is rejected pre-spawn',
    );
    t.throws(
      () =>
        new Process('/bin/echo', ['x'], {
          sandbox: {
            mode: 'strict',
            network: {
              inbound: [{ action: 'deny', destination: '*', protocol: 'tcp' }],
            },
          },
        }),
      /sandbox\.network\.inbound\[0\]\.protocol/,
      'protocol detail is rejected pre-spawn',
    );
  });
  it('still accepts coarse allow/deny-all rules in strict mode', async (t) => {
    const capabilities = processSandboxCapabilities();
    const options = {
      sandbox: {
        mode: 'strict' as const,
        network: {
          outbound: [{ action: 'deny' as const, destination: '*' }],
        },
      },
    };
    if (!capabilities.strictAvailable) {
      t.throws(
        () => new Process('/bin/echo', ['coarse'], options),
        /strict sandbox/,
        'coarse rules still fail closed without a strict backend',
      );
      return;
    }
    const proc = new Process('/bin/echo', ['coarse'], options);
    await proc.stdin.close();
    for await (const _ of proc.stdout) {
    }
    for await (const _ of proc.stderr) {
    }
    const { code } = await proc.wait();
    t.equal(code, 0, 'coarse deny-all strict spawn still works');
  });
  it('leaves best-effort mode free to record fine-grained rules unenforced', async (t) => {
    const proc = new Process('/bin/echo', ['best-effort'], {
      sandbox: {
        mode: 'bestEffort',
        network: {
          outbound: [{ action: 'allow', destination: 'example.com', port: 443, protocol: 'tcp' }],
        },
      },
    });
    t.equal(await proc.ready, proc.sandboxReport, 'best-effort is ready at construction');
    t.equal(proc.sandboxReport.securityBoundary, false, 'best-effort is not a boundary');
    t.ok(
      proc.sandboxReport.unsupported.some((entry) => entry.category === 'network'),
      'network policy is reported unenforced',
    );
    await proc.stdin.close();
    for await (const _ of proc.stdout) {
    }
    for await (const _ of proc.stderr) {
    }
    const { code } = await proc.wait();
    t.equal(code, 0);
  });
});
describe('strict sandbox launcher preserves the Process contract', () => {
  it('resolves paths inside a confined filesystem grant', async (t) => {
    const capabilities = processSandboxCapabilities();
    if (!capabilities.strictAvailable) return;
    const realpath = (await exists('/bin/realpath')) ? '/bin/realpath' : '/usr/bin/realpath';
    if (!(await exists(realpath))) return;
    // Canonicalizing a path stats every ancestor directory, so granting only a
    // nested directory must still let the confined child resolve paths in it.
    const base = `${await fs.realpath('/tmp')}/fino-sandbox-${pid}-${Date.now()}`;
    const grant = `${base}/granted`;
    const file = `${grant}/file.txt`;
    await fs.mkdir(base);
    await fs.mkdir(grant);
    await fs.writeFile(file, new TextEncoder().encode('contents'));
    try {
      const systemRoots =
        os === 'darwin'
          ? ['/bin', '/usr', '/System', '/Library']
          : ['/bin', '/usr', '/lib', '/lib64', '/etc'];
      const readonly = [grant];
      for (const root of systemRoots) if (await exists(root)) readonly.push(root);
      const proc = new Process(realpath, [file], {
        sandbox: { mode: 'strict', filesystem: { readonly } },
      });
      const out: Uint8Array[] = [];
      const err: Uint8Array[] = [];
      await Promise.all([
        (async () => {
          for await (const chunk of proc.stdout) out.push(chunk);
        })(),
        (async () => {
          for await (const chunk of proc.stderr) err.push(chunk);
        })(),
      ]);
      const { code } = await proc.wait();
      t.equal(code, 0, `confined realpath succeeds (stderr: ${joinChunks(err).trim()})`);
      t.equal(joinChunks(out).trim(), file, 'prints the canonical path');
    } finally {
      await fs.unlink(file);
      await fs.rmdir(grant);
      await fs.rmdir(base);
    }
  });
  it('streams stdin to stdout under a strict sandbox', async (t) => {
    const capabilities = processSandboxCapabilities();
    if (!capabilities.strictAvailable) return;
    const proc = new Process('/bin/cat', [], { sandbox: { mode: 'strict' } });
    await proc.stdin.write(new TextEncoder().encode('round-trip\n'));
    await proc.stdin.close();
    const chunks: Uint8Array[] = [];
    for await (const chunk of proc.stdout) chunks.push(chunk);
    for await (const _ of proc.stderr) {
    }
    const { code } = await proc.wait();
    t.equal(code, 0, 'strict cat exits cleanly');
    t.equal(joinChunks(chunks).trim(), 'round-trip', 'strict child round-trips stdin to stdout');
  });
  it('reports a strict security boundary and installed enforcement', async (t) => {
    const capabilities = processSandboxCapabilities();
    if (!capabilities.strictAvailable) return;
    // Coarse network denial is enforceable on every strict backend, so this
    // exercises the report without depending on Landlock or cgroups.
    const proc = new Process('/bin/echo', ['ok'], {
      sandbox: { mode: 'strict', network: { outbound: [{ action: 'deny', destination: '*' }] } },
    });
    t.throws(
      () => proc.sandboxReport,
      /await proc\.ready/,
      'the constructor returns before the launcher reports',
    );
    const report = await proc.ready;
    t.equal(proc.sandboxReport, report, 'the report is available once ready');
    t.equal(proc.sandboxReport.mode, 'strict', 'report mode is strict');
    t.equal(
      proc.sandboxReport.backend,
      os === 'linux' ? 'linuxNative' : 'macosSeatbelt',
      'backend matches platform',
    );
    t.equal(proc.sandboxReport.securityBoundary, true, 'strict spawn is a security boundary');
    t.ok(
      proc.sandboxReport.enforced.some((entry) => entry.category === 'network'),
      'network policy is enforced',
    );
    // The report describes only mechanisms that could exist on this platform.
    const forbidden = os === 'linux' ? /Seatbelt/ : /Landlock|seccomp|cgroup/;
    t.ok(
      proc.sandboxReport.enforced.every((entry) => !forbidden.test(entry.reason)),
      'no cross-platform mechanism wording',
    );
    await proc.stdin.close();
    for await (const _ of proc.stdout) {
    }
    for await (const _ of proc.stderr) {
    }
    await proc.wait();
  });
  it('kills a strict-sandboxed process tree promptly', async (t) => {
    const capabilities = processSandboxCapabilities();
    if (!capabilities.strictAvailable) return;
    const proc = new Process('/bin/sh', ['-c', 'sleep 30 & wait'], { sandbox: { mode: 'strict' } });
    await proc.ready;
    const started = performance.now();
    proc.kill();
    await proc.stdin.close();
    for await (const _ of proc.stdout) {
    }
    for await (const _ of proc.stderr) {
    }
    const { code, signal } = await proc.wait();
    t.ok(code !== 0 || signal !== null, 'killed strict child does not exit zero');
    t.ok(performance.now() - started < 5_000, 'sandbox descendants release inherited pipes');
  });
  it('kills a strict-sandboxed process before its sandbox reports', async (t) => {
    const capabilities = processSandboxCapabilities();
    if (!capabilities.strictAvailable) return;
    const proc = new Process('/bin/sh', ['-c', 'sleep 30 & wait'], { sandbox: { mode: 'strict' } });
    const started = performance.now();
    proc.kill();
    // Depending on how far the launcher got, the signal aborts its setup or
    // reaches the started command; either way it must not run on.
    await proc.ready.catch(() => {});
    await proc.stdin.close();
    for await (const _ of proc.stdout) {
    }
    for await (const _ of proc.stderr) {
    }
    const { code, signal } = await proc.wait();
    t.ok(code !== 0 || signal !== null, 'a process killed during setup does not exit zero');
    t.ok(performance.now() - started < 5_000, 'the launcher and its descendants are gone');
  });
  it('surfaces a failed sandbox setup through ready and wait', async (t) => {
    const capabilities = processSandboxCapabilities();
    if (!capabilities.strictAvailable) return;
    const missing = `/tmp/fino-missing-cwd-${pid}-${Date.now()}`;
    const proc = new Process('/bin/echo', ['never'], {
      cwd: missing,
      sandbox: { mode: 'strict' },
    });
    await t.rejects(() => proc.ready, /chdir/, 'ready rejects with the failed stage');
    t.throws(() => proc.sandboxReport, /setup failed/, 'no report exists for a failed setup');
    const out: Uint8Array[] = [];
    for await (const chunk of proc.stdout) out.push(chunk);
    for await (const _ of proc.stderr) {
    }
    t.equal(joinChunks(out), '', 'the command never ran');
    await t.rejects(() => proc.wait(), /chdir/, 'wait rejects after reaping the launcher');
  });
  it('makes ordinary processes ready at construction', async (t) => {
    const proc = new Process('/bin/echo', ['plain']);
    t.equal(await proc.ready, proc.sandboxReport, 'ready resolves with the report');
    t.equal(proc.sandboxReport.mode, 'none', 'no sandbox was requested');
    await proc.stdin.close();
    for await (const _ of proc.stdout) {
    }
    for await (const _ of proc.stderr) {
    }
    t.equal((await proc.wait()).code, 0, 'the process runs normally');
  });
});
