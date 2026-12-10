/**
 * Re-arm a read watch after its readiness fired but before the completion was
 * dispatched, then close the socket and report what the peer sees.
 *
 * The second `readable()` joins the still-pending first waiter, so the one
 * completion resolves both while the re-add leaves a registration behind with
 * no waiter. Closing the socket must still release it, or the registration's
 * descriptor reference (a borrowed dup on the process controller, a poll on
 * io_uring) keeps the connection open and the peer never sees EOF.
 */
import {
  socket,
  close,
  bind,
  listen,
  accept,
  connect,
  getsockname,
  setNonblocking,
  send,
  recv,
  AF_INET,
  SOCK_STREAM,
} from 'fino:net/socket';
import * as loop from 'internal:runtime/loop';

/** Whether this Realm routes readiness through the process controller. */
async function usesProcessReadiness(): Promise<boolean> {
  // A computed specifier: the native module has no type declarations here.
  const specifier = 'internal:scheduler-native';
  const native = (await import(specifier)) as { usesProcessReadiness(): boolean };
  return native.usesProcessReadiness();
}

/** Block this thread without load, so the controller can fire and route. */
const stall = (ms: number) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

/** Settle `work`, or 'timeout' after `ms`; the deadline never outlives it. */
async function within<T>(work: Promise<T>, ms: number): Promise<T | 'timeout'> {
  const deadline = loop.timeout(ms);
  try {
    return await Promise.race([work, deadline.then(() => 'timeout' as const)]);
  } finally {
    deadline.cancel();
  }
}

/** Poll `client` until the peer's close shows as EOF, or give up after `ms`. */
async function awaitEof(client: number, ms: number): Promise<'EOF' | 'open'> {
  const deadline = performance.now() + ms;
  for (;;) {
    if (recv(client, 1, 0) === null) return 'EOF';
    if (performance.now() >= deadline) return 'open';
    await within(loop.readable(client), 50);
    loop.removeRead(client);
  }
}

export default async function rearmThenClose(): Promise<{
  processReadiness: boolean;
  settled: string;
  peer: string;
}> {
  const server = socket(AF_INET, SOCK_STREAM);
  bind(server, { family: 'ipv4', ip: '127.0.0.1', port: 0 });
  listen(server, 1);
  setNonblocking(server);
  const { port } = getsockname(server) as { port: number };
  const client = socket(AF_INET, SOCK_STREAM);
  setNonblocking(client);
  connect(client, { family: 'ipv4', ip: '127.0.0.1', port });
  await within(loop.readable(server), 2_000);
  const accepted = accept(server);
  close(server);
  if (accepted === null) throw new Error('accept() returned null');
  const peer = accepted.fd;
  setNonblocking(peer);
  try {
    const first = loop.readable(peer);
    send(client, new Uint8Array([1]), 0);
    // Let the readiness fire (and, when pooled, be routed back) undispatched.
    stall(300);
    recv(peer, 1, 0);
    const second = loop.readable(peer);
    const settled = await within(Promise.all([first, second]), 2_000);
    // Let the controller install the late re-add before the close.
    await loop.timeout(200);
    close(peer);
    return {
      processReadiness: await usesProcessReadiness(),
      settled: settled === 'timeout' ? 'timeout' : 'both',
      peer: await awaitEof(client, 2_000),
    };
  } finally {
    close(client);
  }
}
