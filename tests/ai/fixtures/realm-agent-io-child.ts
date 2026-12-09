/**
 * RealmAgent child that imports every `internal:io` family directly (the test
 * grants them) and reports, through its model's failure, what each operation
 * does, so a test sees whether host I/O is reachable from the child.
 */
import { agent } from 'fino:ai/agent';
import { RealmAgent, serveAgent } from 'fino:ai/realm-agent';
import { lib as file } from 'internal:io/file';
import { lib as stream } from 'internal:io/stream';
import { lib as socket } from 'internal:io/socket';
import { lib as terminal } from 'internal:io/terminal';
import { lib as pty } from 'internal:io/pty';
import { info as processInfo, lib as processLib } from 'internal:io/process';
import { lib as spawn } from 'internal:io/spawn';
import { lib as security } from 'internal:io/security';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Lib = { symbols: Record<string, (...args: any[]) => unknown> } | null;

function attempt(name: string, lib: Lib, symbol: string, ...args: unknown[]): string {
  try {
    if (lib === null) return `${name}=null`;
    lib.symbols[symbol]!(...args);
    return `${name}=ran`;
  } catch (error) {
    const message = (error as Error).message;
    return `${name}=${message.includes('unavailable in a RealmAgent child') ? 'denied' : 'error'}`;
  }
}

/** Whether a thrown error is the RealmAgent denial. */
function denied(error: unknown): boolean {
  return String((error as Error)?.message ?? error).includes('unavailable in a RealmAgent child');
}

/** Join, or post to, a BroadcastChannel the parent test also listens on. */
async function broadcast(): Promise<string> {
  try {
    const channel = new BroadcastChannel('realm-agent-io');
    let heard = false;
    channel.onmessage = () => (heard = true);
    channel.postMessage({ from: 'child' });
    await new Promise((resolve) => setTimeout(resolve, 200));
    channel.close();
    return heard ? 'heard' : 'silent';
  } catch (error) {
    return denied(error) ? 'denied' : `error:${(error as Error).message}`;
  }
}

/** Start a grandchild RealmAgent in its own OS process. */
async function processRealm(): Promise<string> {
  const grandchild = new RealmAgent({
    entry: import.meta.url.replace(/^file:\/\//, ''),
    process: true,
  });
  try {
    await grandchild.createSession().step({ messages: [], stepIndex: 0, usage: {} } as never);
    return 'ran';
  } catch (error) {
    return denied(error) ? 'denied' : `error:${(error as Error).message}`;
  } finally {
    await grandchild.close();
  }
}

export default serveAgent(async (input: { observe?: boolean } | undefined) => {
  // With real host I/O the operations above would act on the host (read
  // stdin, spawn), so the opt-in test only observes.
  const observe = input?.observe === true;
  const report = observe
    ? [
        `env=${Object.keys(processInfo.env).length}`,
        attempt('pid', processLib as Lib, 'getppid'),
      ].join(' ')
    : [
        attempt('file', file as Lib, 'open', new Uint8Array([47, 0]), 0, 0),
        attempt('stream', stream as Lib, 'read', 0, new Uint8Array(1), 1),
        attempt('socket', socket as Lib, 'socket', 2, 1, 0),
        attempt('terminal', terminal as Lib, 'read', 0, new Uint8Array(1), 1),
        attempt('pty', pty as Lib, 'posix_openpt', 2),
        attempt('process', processLib as Lib, 'kill', 0, 0),
        attempt('spawn', spawn as Lib, 'posix_spawnp'),
        attempt('security', security as Lib, 'sandbox_init'),
        `isatty=${(terminal as Lib)!.symbols.isatty!(0)}`,
        `env=${Object.keys(processInfo.env).length}`,
        `broadcast=${await broadcast()}`,
        `realm=${await processRealm()}`,
      ].join(' ');
  return agent({
    model: {
      id: 'probe',
      name: 'probe',
      provider: 'test',
      stream() {
        throw new Error(`io: ${report}`);
      },
      async generate() {
        throw new Error(`io: ${report}`);
      },
    } as never,
  });
});
