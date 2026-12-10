/** Focused tests for `internal:net/raw-socket` (`RawSocket`). */
import { describe, it } from 'fino:test/test';
import {
  AF_INET,
  RawSocket,
  SOCK_DGRAM,
  SOCK_STREAM,
  SOL_SOCKET,
  SO_REUSEADDR,
  type IPv4Address,
} from 'internal:net/raw-socket';

describe('internal:net/raw-socket RawSocket', () => {
  it('rejects negative or non-integer file descriptors', (t) => {
    t.throws(() => RawSocket.fromFd(-1), /invalid file descriptor/i);
    t.throws(() => RawSocket.fromFd(1.5), /invalid file descriptor/i);
  });

  it('exchanges UDP datagrams over loopback and disposes idempotently', (t) => {
    using server = RawSocket.open(AF_INET, SOCK_DGRAM, 0)
      .setNonblocking()
      .setsockopt(SOL_SOCKET, SO_REUSEADDR, true)
      .bind({ family: 'ipv4', ip: '127.0.0.1', port: 0 });

    const bound = server.getsockname() as IPv4Address;
    t.equal(bound.family, 'ipv4');
    t.ok(bound.port > 0, 'assigned ephemeral UDP port');

    const reuseBuf = server.getsockopt(SOL_SOCKET, SO_REUSEADDR, 4);
    t.ok(new DataView(reuseBuf).getInt32(0, true) !== 0, 'SO_REUSEADDR is enabled');

    using client = RawSocket.open(AF_INET, SOCK_DGRAM, 0).setNonblocking();
    const payload = new TextEncoder().encode('raw-socket-ping');
    const sent = client.sendto(payload, bound);
    t.equal(sent, payload.byteLength);

    let received: ReturnType<RawSocket['recvfrom']> = -1;
    for (let i = 0; i < 50 && typeof received === 'number'; i++) {
      received = server.recvfrom(1024);
    }
    t.ok(typeof received === 'object', 'received datagram on loopback');
    if (typeof received === 'object') {
      t.equal(new TextDecoder().decode(received.data), 'raw-socket-ping');
      t.equal(received.addr.family, 'ipv4');
    }

    client.close();
    t.equal(client.closed, true);
    // Repeated close is a no-op.
    client.close();
    t.throws(() => client.intoFd(), /already closed/i);
  });

  it('detaches fd ownership via intoFd() without closing the descriptor', (t) => {
    const raw = RawSocket.open(AF_INET, SOCK_STREAM, 0)
      .setNonblocking()
      .bind({ family: 'ipv4', ip: '127.0.0.1', port: 0 })
      .listen(8);

    const fd = raw.intoFd();
    t.equal(raw.closed, true);
    t.ok(fd >= 0);

    // Re-wrap the detached fd to verify it is still open and bound, then dispose.
    using adopted = RawSocket.fromFd(fd);
    const addr = adopted.getsockname() as IPv4Address;
    t.equal(addr.family, 'ipv4');
    t.ok(addr.port > 0);
  });
});
