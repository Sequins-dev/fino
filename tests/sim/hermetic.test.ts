/** Hermetic boundaries of the public simulation harness. */
import { describe, it } from 'fino:test/test';
import { DiskFileSystem } from 'fino:file';
import { FakeFs, simulate } from 'fino:sim';

const AMBIENT_ESCAPE_PROBE = new URL('./fixtures/ambient-escape-probe.ts', import.meta.url)
  .pathname;
const UNDECLARED_IMPORT_PROBE = new URL('./fixtures/undeclared-import-probe.ts', import.meta.url)
  .pathname;
const NATIVE_IO_PROBE = new URL('./fixtures/native-io-probe.ts', import.meta.url).pathname;
const HOST_ORACLE_PROBE = new URL('./fixtures/host-oracle-probe.ts', import.meta.url).pathname;
const INHERITED_HOST_MODULES = [
  'fino:file',
  'fino:net/socket',
  'fino:process',
  'fino:tty',
  'fino:test/pty',
].map((pattern) => ({ pattern, directive: 'inherit' as const }));

describe('simulation hermeticity', { exclusive: true }, () => {
  it('rejects ambient capabilities that bypass Facades and the journal', async (t) => {
    const report = await simulate({ entry: AMBIENT_ESCAPE_PROBE, seed: 'hermetic' });
    const results = report.result as Record<string, string>;

    t.match(results.fetch, /fetch requires a Facade at fino:net\/fetch/);
    for (const name of [
      'WebSocket',
      'WebTransport',
      'EventSource',
      'BroadcastChannel',
      'SharedArrayBuffer',
    ]) {
      t.equal(results[name], `fino:sim — ${name} is unavailable in a simulation`);
    }
  });

  it('grants no host effects through an inherited high-level module', async (t) => {
    const report = await simulate<Record<string, unknown>>({
      entry: NATIVE_IO_PROBE,
      overrides: INHERITED_HOST_MODULES,
    });
    t.deepEqual(
      report.result.observed,
      { env: 0, pid: 1, argv: [], execPath: '', cwd: '/', tty: false },
      'process metadata is virtual, not observed from the host',
    );
    t.equal(report.result.file, 'fino:sim — file.open is unavailable in a simulation');
    t.equal(report.result.socket, 'fino:sim — socket.socket is unavailable in a simulation');
    t.equal(
      report.result.interfaces,
      'fino:sim — socket.if_nameindex is unavailable in a simulation',
    );
    t.equal(report.result.process, 'fino:sim — process.pipe is unavailable in a simulation');
    t.equal(report.result.pty, 'fino:sim — pty.posix_openpt is unavailable in a simulation');
  });

  it('lets a harness admit a virtual device by replacing one I/O family', async (t) => {
    const report = await simulate<Record<string, { tty: boolean }>>({
      entry: NATIVE_IO_PROBE,
      overrides: [
        ...INHERITED_HOST_MODULES,
        {
          pattern: 'internal:io/terminal',
          directive: {
            type: 'source',
            code: 'export const lib = { symbols: { isatty: () => 1 } }; export const modeLib = null;',
            source_map: '',
          },
        },
      ],
    });
    t.equal(report.result.observed!.tty, true, 'the replacement terminal family is used');
    t.match(String(report.result.file), /file\.open is unavailable/, 'other families stay closed');
  });

  it('blocks undeclared host modules by default', async (t) => {
    const report = await simulate({ entry: UNDECLARED_IMPORT_PROBE });
    t.deepEqual(report.result, [], 'filesystem, process, and nested Realm imports stay blocked');
  });
});

describe('simulation filesystem view', { exclusive: true }, () => {
  it('lists and resolves only through the virtual filesystem', async (t) => {
    const disk = new DiskFileSystem();
    const hostDir = `${await disk.realpath('/tmp')}/fino-sim-oracle-${crypto.randomUUID()}`;
    await disk.mkdir(hostDir);
    await disk.writeFile(`${hostDir}/present.ts`, new TextEncoder().encode('export {};'));
    try {
      const fs = new FakeFs({ '/etc/virtual.conf': 'virtual' });
      const report = await simulate<Record<string, unknown>>({
        entry: HOST_ORACLE_PROBE,
        args: [hostDir],
        world: fs.world(),
      });
      const result = report.result;
      t.deepEqual(result.virtual, ['virtual.conf'], 'DirEntry lists the virtual /etc');
      t.match(String(result.detached), /has no filesystem that can list it/);
      const blocked = (name: string) => `Import of '${hostDir}/${name}' is blocked in this Realm`;
      t.equal(result.resolveExisting, blocked('present.ts'), 'existing host file is refused');
      t.equal(result.resolveMissing, blocked('absent.ts'), 'missing host file reads the same');
      t.equal(result.importExisting, blocked('present.ts'));
      t.equal(result.importMissing, blocked('absent.ts'));
    } finally {
      await disk.unlink(`${hostDir}/present.ts`);
      await disk.rmdir(hostDir);
    }
  });
});
