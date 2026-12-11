/** Focused tests for `internal:net/raw-socket` (`RawSocket`). */
import { describe, it } from 'fino:test/test';
import {
  AF_INET,
  RawSocket,
  SOCK_DGRAM,
  SOCK_STREAM,
  SOL_SOCKET,
  SO_REUSEADDR,
  createDatagramSendBatch,
  decodeAddr,
  encodeAddr,
  type IPv4Address,
  type IPv6Address,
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

  it('pure-TS encodeAddr/decodeAddr round-trips IPv4 and IPv6 addresses and rejects malformed literals', (t) => {
    const v4Cases: IPv4Address[] = [
      { family: 'ipv4', ip: '0.0.0.0', port: 0 },
      { family: 'ipv4', ip: '127.0.0.1', port: 443 },
      { family: 'ipv4', ip: '192.168.10.254', port: 65535 },
    ];
    for (const addr of v4Cases) {
      const encoded = encodeAddr(addr);
      const decoded = decodeAddr(encoded.buf) as IPv4Address;
      t.deepEqual(decoded, addr);
    }

    const v6Cases: Array<[IPv6Address, string]> = [
      [{ family: 'ipv6', ip: '::1', port: 8443 }, '::1'],
      [{ family: 'ipv6', ip: '::', port: 0 }, '::'],
      [{ family: 'ipv6', ip: '2001:db8::1', port: 53 }, '2001:db8::1'],
      [{ family: 'ipv6', ip: 'fe80::1', port: 5353 }, 'fe80::1'],
    ];
    for (const [addr, expectedIp] of v6Cases) {
      const encoded = encodeAddr(addr);
      const decoded = decodeAddr(encoded.buf) as IPv6Address;
      t.equal(decoded.family, 'ipv6');
      t.equal(decoded.ip, expectedIp);
      t.equal(decoded.port, addr.port);
    }

    // Strict IPv4 rejection: out-of-range octets, leading zeros, missing octets.
    t.throws(() => encodeAddr({ family: 'ipv4', ip: '256.0.0.1', port: 80 }));
    t.throws(() => encodeAddr({ family: 'ipv4', ip: '01.2.3.4', port: 80 }));
    t.throws(() => encodeAddr({ family: 'ipv4', ip: '1.2.3', port: 80 }));
    t.throws(() => encodeAddr({ family: 'ipv6', ip: 'not-an-ip', port: 80 }));
  });

  it('DatagramSendBatch caches destination encodings and sends multiple datagrams across reuses', (t) => {
    using server = RawSocket.open(AF_INET, SOCK_DGRAM, 0)
      .setNonblocking()
      .setsockopt(SOL_SOCKET, SO_REUSEADDR, true)
      .bind({ family: 'ipv4', ip: '127.0.0.1', port: 0 });
    const bound = server.getsockname() as IPv4Address;
    using client = RawSocket.open(AF_INET, SOCK_DGRAM, 0).setNonblocking();

    const batch = createDatagramSendBatch(8);
    t.ok(batch !== null, 'createDatagramSendBatch supported on this platform');
    if (batch === null) return;
    const enc = new TextEncoder();
    const first = batch.send(client.fd, [
      { data: enc.encode('one'), dest: bound },
      { data: enc.encode('two'), dest: bound },
    ]);
    t.equal(first?.sent, 2);

    const second = batch.send(client.fd, [{ data: enc.encode('three'), dest: bound }]);
    t.equal(second?.sent, 1);

    const dec = new TextDecoder();
    const got: string[] = [];
    for (let attempt = 0; attempt < 50 && got.length < 3; attempt++) {
      const rec = server.recvfrom(1024);
      if (typeof rec === 'object') got.push(dec.decode(rec.data));
    }
    t.deepEqual(got.sort(), ['one', 'three', 'two']);
  });
});
