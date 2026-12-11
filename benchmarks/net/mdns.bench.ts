/**
 * Benchmarks for fino:net/mdns
 *
 * Covers mDNS wire query/response encoding & parsing (PTR/SRV/TXT/A) and
 * loopback unicast query + cache hit throughput using `Mdns`.
 *
 * Run with: ./target/release/fino bench benchmarks/net/mdns.bench.ts
 */
import { Mdns } from 'fino:net/mdns';
import * as sock from 'fino:net/socket';
import * as loop from 'internal:runtime/loop';
import {
  RECORD_TYPES,
  _buildQuery,
  _decodeName,
  _encodeName,
  _parseResponse,
} from 'internal:net/dns-wire';
import { bench } from 'fino:bench';

function writeU16(out: number[], value: number): void {
  out.push((value >> 8) & 255, value & 255);
}

function writeU32(out: number[], value: number): void {
  out.push((value >>> 24) & 255, (value >>> 16) & 255, (value >>> 8) & 255, value & 255);
}

function encodeTxt(entries: string[]): number[] {
  const enc = new TextEncoder();
  const out: number[] = [];
  for (const entry of entries) {
    const b = enc.encode(entry);
    out.push(b.byteLength, ...b);
  }
  return out;
}

function buildMdnsResponse(query: Uint8Array): Uint8Array {
  const { nextOffset } = _decodeName(query, 12);
  const question = query.subarray(12, nextOffset + 4);
  const out: number[] = [];
  writeU16(out, 0);
  writeU16(out, 0x8400);
  writeU16(out, 1);
  writeU16(out, 4);
  writeU16(out, 0);
  writeU16(out, 0);
  out.push(...question);

  // 1. PTR record
  const ptrTarget = _encodeName('fino-node._http._tcp.local');
  out.push(0xc0, 0x0c);
  writeU16(out, RECORD_TYPES.PTR);
  writeU16(out, 1);
  writeU32(out, 120);
  writeU16(out, ptrTarget.byteLength);
  out.push(...ptrTarget);

  // 2. SRV record
  const srvName = _encodeName('fino-node._http._tcp.local');
  const srvTarget = _encodeName('fino-node.local');
  const srvRdata: number[] = [];
  writeU16(srvRdata, 0);
  writeU16(srvRdata, 0);
  writeU16(srvRdata, 8080);
  srvRdata.push(...srvTarget);
  out.push(...srvName);
  writeU16(out, RECORD_TYPES.SRV);
  writeU16(out, 0x8001);
  writeU32(out, 120);
  writeU16(out, srvRdata.length);
  out.push(...srvRdata);

  // 3. TXT record
  const txtRdata = encodeTxt(['path=/api', 'version=1.0', 'proto=h2']);
  out.push(...srvName);
  writeU16(out, RECORD_TYPES.TXT);
  writeU16(out, 0x8001);
  writeU32(out, 120);
  writeU16(out, txtRdata.length);
  out.push(...txtRdata);

  // 4. A record
  out.push(...srvTarget);
  writeU16(out, RECORD_TYPES.A);
  writeU16(out, 0x8001);
  writeU32(out, 120);
  writeU16(out, 4);
  out.push(127, 0, 0, 1);

  return new Uint8Array(out);
}

function startLoopbackResponder(): {
  address: sock.Address;
  stop: () => Promise<void>;
} {
  const fd = sock.socket(sock.AF_INET, sock.SOCK_DGRAM, 0);
  sock.bind(fd, { family: 'ipv4', ip: '127.0.0.1', port: 0 });
  sock.setNonblocking(fd);
  const rawAddress = sock.getsockname(fd);
  if (rawAddress.family !== 'ipv4' || !('ip' in rawAddress)) {
    throw new Error('expected IPv4 loopback address');
  }
  const address: sock.Address = rawAddress;
  let closed = false;
  const done = (async () => {
    while (!closed) {
      const ready = await loop.readable(fd).then(
        () => true,
        () => false,
      );
      if (!ready || closed) break;
      const packet = sock.recvfrom(fd, 4096);
      if (typeof packet === 'number') continue;
      sock.sendto(fd, buildMdnsResponse(packet.data), packet.addr as sock.Address);
    }
  })();
  return {
    address,
    async stop() {
      if (closed) return;
      closed = true;
      loop.closeWatched(fd, sock.close);
      await done.catch(() => {});
    },
  };
}

const SAMPLE_QUERY = _buildQuery(0, '_http._tcp.local', RECORD_TYPES.PTR);
const SAMPLE_RESPONSE = buildMdnsResponse(SAMPLE_QUERY);

bench('net/mdns wire codec', (b) => {
  b.measure('encode PTR query (_http._tcp.local)', () =>
    _buildQuery(0, '_http._tcp.local', RECORD_TYPES.PTR),
  );
  b.measure('parse 4-record DNS-SD response (PTR+SRV+TXT+A)', () =>
    _parseResponse(SAMPLE_RESPONSE),
  );
});

bench('net/mdns loopback query & cache', (b) => {
  b.measure('Mdns.query() cache hit', {
    async setup() {
      const responder = startLoopbackResponder();
      const mdns = new Mdns();
      await mdns.query('_http._tcp.local', 'PTR', {
        server: responder.address,
        bindAddress: { family: 'ipv4', ip: '127.0.0.1', port: 0 },
        settleMs: 1,
        timeoutMs: 1000,
        cache: true,
      });
      await responder.stop();
      return { mdns, addr: responder.address };
    },
    async fn({ mdns, addr }) {
      const records = await mdns.query('_http._tcp.local', 'PTR', {
        server: addr,
        cache: true,
      });
      if (records.length === 0) throw new Error('expected cached mDNS records');
    },
    async teardown({ mdns }) {
      await mdns.close();
    },
  });

  b.measure('Mdns.query() uncached loopback unicast round trip', {
    setup() {
      const responder = startLoopbackResponder();
      const mdns = new Mdns();
      return { responder, mdns };
    },
    async fn({ responder, mdns }) {
      const records = await mdns.query('_http._tcp.local', 'PTR', {
        server: responder.address,
        bindAddress: { family: 'ipv4', ip: '127.0.0.1', port: 0 },
        settleMs: 0,
        timeoutMs: 1000,
        cache: false,
      });
      if (records.length === 0) throw new Error('expected loopback mDNS records');
    },
    async teardown({ responder, mdns }) {
      await responder.stop();
      await mdns.close();
    },
  });
});
