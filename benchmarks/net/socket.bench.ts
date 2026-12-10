/**
 * Benchmarks for fino:net/socket (low-level syscall wrappers)
 *
 * Run with: cargo run -- --bench benchmarks/socket.bench.mjs
 *
 * These benchmarks cover the sync low-level operations (socket creation, address
 * encoding/decoding), plus a loopback TCP ping-pong that measures one
 * readiness-driven round trip through the event loop.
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
  encodeAddr,
  decodeAddr,
  AF_INET,
  AF_INET6,
  AF_UNIX,
  SOCK_STREAM,
  SOCK_DGRAM,
} from 'fino:net/socket';
import { bench } from 'fino:bench';
import * as loop from 'internal:runtime/loop';
bench('socket() + close()', (b) => {
  b.group('by family', (g) => {
    g.measure('TCP IPv4', () => {
      const fd = socket(AF_INET, SOCK_STREAM);
      close(fd);
    });
    g.measure('TCP IPv6', () => {
      const fd = socket(AF_INET6, SOCK_STREAM);
      close(fd);
    });
    g.measure('UDP IPv4', () => {
      const fd = socket(AF_INET, SOCK_DGRAM);
      close(fd);
    });
  });
});
bench('encodeAddr', (b) => {
  b.measure('IPv4 loopback', () =>
    encodeAddr({
      family: 'ipv4',
      ip: '127.0.0.1',
      port: 8080,
    }),
  );
  b.measure('IPv4 external', () =>
    encodeAddr({
      family: 'ipv4',
      ip: '93.184.216.34',
      port: 443,
    }),
  );
  b.measure('IPv6 loopback', () =>
    encodeAddr({
      family: 'ipv6',
      ip: '::1',
      port: 8080,
    }),
  );
  b.measure('IPv6 full', () =>
    encodeAddr({
      family: 'ipv6',
      ip: '2001:db8::1',
      port: 443,
    }),
  );
});
// Note: decodeAddr is omitted — it calls ArrayBuffer.slice() internally on each
// iteration, which triggers a Boa GC assertion under sustained allocation pressure.
// Track https://github.com/boa-dev/boa/issues for GC fixes.

/** A connected loopback TCP pair: the client and the server's accepted end. */
async function connectedPair(): Promise<{ server: number; client: number; peer: number }> {
  const server = socket(AF_INET, SOCK_STREAM);
  bind(server, { family: 'ipv4', ip: '127.0.0.1', port: 0 });
  listen(server, 1);
  setNonblocking(server);
  const address = getsockname(server);
  if (address.family !== 'ipv4' || !('port' in address)) throw new Error('expected IPv4');
  const client = socket(AF_INET, SOCK_STREAM);
  setNonblocking(client);
  connect(client, { family: 'ipv4', ip: '127.0.0.1', port: address.port });
  await loop.readable(server);
  const accepted = accept(server);
  if (accepted === null) throw new Error('accept() returned null');
  setNonblocking(accepted.fd);
  await loop.writable(client);
  return { server, client, peer: accepted.fd };
}
const PING = new Uint8Array([1]);
/**
 * Wait for `fd` to become readable, then drain the one-byte message. Loopback
 * delivery is immediate, so always waiting first keeps the readiness path —
 * registration, wake, and dispatch — in every measured round trip.
 */
async function receiveOne(fd: number): Promise<void> {
  for (;;) {
    await loop.readable(fd);
    const data = recv(fd, 1, 0);
    if (data instanceof Uint8Array && data.byteLength === 1) return;
    if (data === null) throw new Error('peer closed during ping-pong');
  }
}
bench('TCP loopback ping-pong', (b) => {
  b.measure('1-byte round trip (readable wait each way)', {
    setup: connectedPair,
    async fn({ client, peer }) {
      send(client, PING, 0);
      await receiveOne(peer);
      send(peer, PING, 0);
      await receiveOne(client);
    },
    teardown({ server, client, peer }) {
      close(peer);
      close(client);
      close(server);
    },
  });
});
