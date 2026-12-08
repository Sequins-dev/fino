// Probes every host effect reachable through inherited high-level modules.
import { DiskFileSystem } from 'fino:file';
import { Socket, networkInterfaces } from 'fino:net/socket';
import { argv, cwd, env, execPath, pid, Process } from 'fino:process';
import { isatty } from 'fino:tty';
import { openPty } from 'fino:test/pty';

async function attempt(operation: () => unknown): Promise<string> {
  try {
    await operation();
    return 'escaped';
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}

export default async function () {
  console.log('diagnostic output remains available');
  return {
    observed: { env: Object.keys(env).length, pid, argv, execPath, cwd: cwd(), tty: isatty(1) },
    file: await attempt(async () => (await new DiskFileSystem().open('/etc/hosts')).close()),
    socket: await attempt(() =>
      Socket.listen({ family: 'ipv4', ip: '127.0.0.1', port: 0 }).close(),
    ),
    interfaces: await attempt(() => networkInterfaces()),
    process: await attempt(() => new Process('/bin/echo', ['escaped']).wait()),
    pty: await attempt(async () => (await openPty('/bin/echo', ['escaped'])).close()),
  };
}
