/**
 * Tests for fino:dns — Resolver, lookup, wire protocol helpers.
 */
import { describe, it, before, after } from 'fino:test/test';
import { Resolver, lookup, RECORD_TYPES as PUBLIC_RECORD_TYPES } from 'fino:net/dns';
import {
  RECORD_TYPES,
  _encodeName,
  _buildQuery,
  _decodeName,
  _parseResponse,
  _parseResolvConf,
  _randomQueryId,
  _reverseIP,
} from 'internal:net/dns-wire';
import { dlopen } from 'fino:ffi';
import { env, os } from 'fino:process';
import * as sock from 'fino:net/socket';
import * as loop from 'internal:runtime/loop';
import { Socket } from 'fino:net/socket';
type DnsErrorLike = {
  message?: string;
  code?: string;
};
const libc = os === 'darwin' ? '/usr/lib/libSystem.B.dylib' : 'libc.so.6';
const nativeSocket = dlopen(libc, {
  bind: {
    parameters: ['i32', 'buffer', 'u32'],
    result: 'i32',
  },
});
function bindIpv4Native(fd: number, ip: string, port: number): void {
  if (ip !== '127.0.0.1') throw new Error(`unsupported fixture bind IP: ${ip}`);
  const sockaddr = new Uint8Array(16);
  const dv = new DataView(sockaddr.buffer);
  if (os === 'darwin') {
    dv.setUint8(0, 16);
    dv.setUint8(1, sock.AF_INET);
  } else {
    dv.setUint16(0, sock.AF_INET, true);
  }
  dv.setUint16(2, port, false);
  dv.setUint32(4, 2130706433, false);
  const rc = nativeSocket.symbols.bind(fd, sockaddr, 16) as number;
  if (rc < 0) throw new Error('native bind failed');
}
type LocalDnsRecord = {
  type: number;
  ttl?: number;
  data:
    | string
    | string[]
    | Uint8Array
    | {
        exchange: string;
        priority: number;
      };
};
function concatBytes(parts: Uint8Array[]): Uint8Array {
  let total = 0;
  for (const part of parts) total += part.byteLength;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.byteLength;
  }
  return out;
}
function writeU16(value: number): Uint8Array {
  const out = new Uint8Array(2);
  new DataView(out.buffer).setUint16(0, value, false);
  return out;
}
function writeU32(value: number): Uint8Array {
  const out = new Uint8Array(4);
  new DataView(out.buffer).setUint32(0, value, false);
  return out;
}
function ipv4Bytes(ip: string): Uint8Array {
  return new Uint8Array(ip.split('.').map((part) => Number(part)));
}
function ipv6Bytes(ip: string): Uint8Array {
  if (ip !== '2001:db8::42') throw new Error(`unsupported fixture IPv6: ${ip}`);
  return new Uint8Array([32, 1, 13, 184, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 66]);
}
function txtBytes(parts: string[]): Uint8Array {
  const encoder = new TextEncoder();
  return concatBytes(
    parts.map((part) => {
      const encoded = encoder.encode(part);
      return concatBytes([new Uint8Array([encoded.byteLength]), encoded]);
    }),
  );
}
function recordRdata(record: LocalDnsRecord): Uint8Array {
  if (record.type === RECORD_TYPES.A) return ipv4Bytes(record.data as string);
  if (record.type === RECORD_TYPES.AAAA) return ipv6Bytes(record.data as string);
  if (
    record.type === RECORD_TYPES.NS ||
    record.type === RECORD_TYPES.PTR ||
    record.type === RECORD_TYPES.CNAME
  ) {
    return _encodeName(record.data as string);
  }
  if (record.type === RECORD_TYPES.TXT) return txtBytes(record.data as string[]);
  if (record.type === RECORD_TYPES.MX) {
    const mx = record.data as {
      exchange: string;
      priority: number;
    };
    return concatBytes([writeU16(mx.priority), _encodeName(mx.exchange)]);
  }
  if (record.data instanceof Uint8Array) return record.data;
  throw new Error(`unsupported fixture record type ${record.type}`);
}
function bitmapWindow(types: number[]): Uint8Array {
  let max = 0;
  for (const type of types) max = Math.max(max, type & 255);
  const bitmap = new Uint8Array((max >> 3) + 1);
  for (const type of types) {
    const offset = type & 255;
    bitmap[offset >> 3] |= 1 << (7 - (offset & 7));
  }
  return concatBytes([new Uint8Array([0, bitmap.byteLength]), bitmap]);
}
function buildDnsResponse(
  query: Uint8Array,
  records: LocalDnsRecord[],
  opts: {
    rcode?: number;
    truncated?: boolean;
  } = {},
): Uint8Array {
  const { nextOffset } = _decodeName(query, 12);
  const questionEnd = nextOffset + 4;
  const question = query.slice(12, questionEnd);
  const out: number[] = [];
  const push16 = (value: number) => {
    out.push((value >> 8) & 255, value & 255);
  };
  const push32 = (value: number) => {
    out.push((value >>> 24) & 255, (value >>> 16) & 255, (value >>> 8) & 255, value & 255);
  };
  const queryView = new DataView(query.buffer, query.byteOffset, query.byteLength);
  push16(queryView.getUint16(0, false));
  push16(33152 | (opts.truncated ? 512 : 0) | (opts.rcode ?? 0));
  push16(1);
  push16(opts.rcode ? 0 : records.length);
  push16(0);
  push16(0);
  out.push(...question);
  if (!opts.rcode) {
    for (const record of records) {
      const rdata = recordRdata(record);
      out.push(192, 12);
      push16(record.type);
      push16(1);
      push32(record.ttl ?? 60);
      push16(rdata.byteLength);
      out.push(...rdata);
    }
  }
  return new Uint8Array(out);
}
function parseQuestion(query: Uint8Array): {
  name: string;
  type: number;
} {
  const decoded = _decodeName(query, 12);
  const view = new DataView(query.buffer, query.byteOffset, query.byteLength);
  return {
    name: decoded.name,
    type: view.getUint16(decoded.nextOffset, false),
  };
}
class LocalDnsServer {
  #udpFd = -1;
  #tcpServer: ReturnType<typeof Socket.listen> | null = null;
  #closed = false;
  #records = new Map<string, LocalDnsRecord[]>();
  #truncateOnceFor = new Set<string>();
  #malformedTcpFor = new Set<string>();
  #queryCounts = new Map<string, number>();
  readonly family: 'ipv4' | 'ipv6';
  readonly ip: string;
  readonly port: number;
  constructor(
    records: Record<string, LocalDnsRecord[]>,
    truncateOnceFor: string[] = [],
    options: {
      family?: 'ipv4' | 'ipv6';
      malformedTcpFor?: string[];
    } = {},
  ) {
    this.family = options.family ?? 'ipv4';
    this.ip = this.family === 'ipv6' ? '::1' : '127.0.0.1';
    for (const [key, value] of Object.entries(records)) this.#records.set(key, value);
    for (const key of truncateOnceFor) this.#truncateOnceFor.add(key);
    for (const key of options.malformedTcpFor ?? []) this.#malformedTcpFor.add(key);
    let boundPort = 0;
    let lastError: unknown = null;
    for (let i = 0; i < 20; i++) {
      const port = 2e4 + Math.floor(Math.random() * 2e4);
      const udpFd = sock.socket(
        this.family === 'ipv6' ? sock.AF_INET6 : sock.AF_INET,
        sock.SOCK_DGRAM,
        0,
      );
      try {
        if (this.family === 'ipv4') bindIpv4Native(udpFd, '127.0.0.1', port);
        else
          sock.bind(udpFd, {
            family: 'ipv6',
            ip: '::1',
            port,
          });
        const tcpServer = Socket.listen({
          family: this.family,
          ip: this.ip,
          port,
        });
        this.#udpFd = udpFd;
        this.#tcpServer = tcpServer;
        boundPort = port;
        break;
      } catch (err) {
        lastError = err;
        sock.close(udpFd);
      }
    }
    if (boundPort === 0)
      throw lastError instanceof Error ? lastError : new Error('failed to bind local DNS fixture');
    sock.setNonblocking(this.#udpFd);
    this.port = boundPort;
    this.#serveUdp();
    this.#serveTcp();
  }
  address(): string {
    return this.family === 'ipv6' ? `[::1]:${this.port}` : `127.0.0.1:${this.port}`;
  }
  close(): void {
    this.#closed = true;
    if (this.#udpFd >= 0) {
      loop.removeRead(this.#udpFd);
      sock.close(this.#udpFd);
    }
    this.#tcpServer?.close();
    this.#udpFd = -1;
    this.#tcpServer = null;
  }
  async #serveUdp(): Promise<void> {
    try {
      while (!this.#closed) {
        await loop.readable(this.#udpFd);
        if (this.#closed) return;
        const recv = sock.recvfrom(this.#udpFd, 4096);
        if (typeof recv === 'number') continue;
        const response = this.#responseFor(recv.data, true);
        sock.sendto(this.#udpFd, response, recv.addr as sock.Address);
      }
    } catch (_) {
      if (!this.#closed) throw _;
    }
  }
  async #serveTcp(): Promise<void> {
    const server = this.#tcpServer!;
    try {
      while (!this.#closed) {
        const conn = await server.accept();
        if (conn === null) return;
        this.#handleTcp(conn);
      }
    } catch (_) {
      if (!this.#closed) throw _;
    }
  }
  async #handleTcp(conn: Socket): Promise<void> {
    const [reader, writer] = conn.split();
    try {
      const lenBytes = await reader.readExactly(2);
      if (!lenBytes) return;
      const len = new DataView(lenBytes.buffer, lenBytes.byteOffset, lenBytes.byteLength).getUint16(
        0,
        false,
      );
      const query = await reader.readExactly(len);
      if (!query) return;
      const question = parseQuestion(query);
      if (this.#malformedTcpFor.has(`${question.name}:${question.type}`)) {
        await writer.write(new Uint8Array([0, 4, 1, 2]));
        return;
      }
      const response = this.#responseFor(query, false);
      const framed = new Uint8Array(2 + response.byteLength);
      new DataView(framed.buffer).setUint16(0, response.byteLength, false);
      framed.set(response, 2);
      await writer.write(framed);
    } finally {
      await writer.close();
      await reader.close();
    }
  }
  #responseFor(query: Uint8Array, udp: boolean): Uint8Array {
    const question = parseQuestion(query);
    const key = `${question.name}:${question.type}`;
    this.#queryCounts.set(key, (this.#queryCounts.get(key) ?? 0) + 1);
    const records = this.#records.get(key);
    if (!records) return buildDnsResponse(query, [], { rcode: 3 });
    if (udp && this.#truncateOnceFor.delete(key))
      return buildDnsResponse(query, [], { truncated: true });
    return buildDnsResponse(query, records);
  }
  queryCount(name: string, type: number): number {
    return this.#queryCounts.get(`${name}:${type}`) ?? 0;
  }
}
describe('Wire protocol', () => {
  it('fino:net/dns shares the single internal:net/dns-wire codec', (t) => {
    // The resolver once carried a private copy of the wire codec; the public
    // record-type table must be the shared one so both cannot drift apart.
    t.equal(PUBLIC_RECORD_TYPES, RECORD_TYPES);
  });
  it('_encodeName — multi-label', (t) => {
    const out = _encodeName('example.com');
    t.equal(out[0], 7, 'first label length = 7');
    t.equal(out[8], 3, 'second label length = 3');
    t.equal(out[12], 0, 'root label');
    t.equal(out.length, 13, 'total length');
  });
  it('_encodeName — single label', (t) => {
    const out = _encodeName('localhost');
    t.equal(out[0], 9, 'label length = 9');
    t.equal(out[10], 0, 'root label');
    t.equal(out.length, 11, 'total length');
  });
  it('_encodeName — strips trailing dot', (t) => {
    const a = _encodeName('example.com');
    const b = _encodeName('example.com.');
    t.equal(a.length, b.length, 'same length with/without trailing dot');
    for (let i = 0; i < a.length; i++) {
      t.equal(a[i], b[i], `byte ${i} matches`);
    }
  });
  it('_encodeName — IDNA labels are encoded as ASCII A-labels', (t) => {
    const out = _encodeName('café.example');
    const expected = _encodeName('xn--caf-dma.example');
    t.deepEqual(
      Array.from(out),
      Array.from(expected),
      'unicode label is punycoded before wire encoding',
    );
  });
  it('_buildQuery — header fields', (t) => {
    const pkt = _buildQuery(4660, 'example.com', RECORD_TYPES.A);
    const view = new DataView(pkt.buffer);
    t.equal(view.getUint16(0, false), 4660, 'ID');
    t.equal(view.getUint16(2, false), 256, 'flags (RD=1)');
    t.equal(view.getUint16(4, false), 1, 'QDCOUNT = 1');
    t.equal(view.getUint16(6, false), 0, 'ANCOUNT = 0');
    t.equal(view.getUint16(8, false), 0, 'NSCOUNT = 0');
    t.equal(view.getUint16(10, false), 0, 'ARCOUNT = 0');
  });
  it('_buildQuery — question section QTYPE and QCLASS', (t) => {
    const pkt = _buildQuery(1, 'example.com', RECORD_TYPES.A);
    const nameBytes = _encodeName('example.com');
    const view = new DataView(pkt.buffer);
    const qtypeOff = 12 + nameBytes.length;
    t.equal(view.getUint16(qtypeOff, false), RECORD_TYPES.A, 'QTYPE = A');
    t.equal(view.getUint16(qtypeOff + 2, false), 1, 'QCLASS = IN');
  });
  it('_buildQuery — DNSSEC adds EDNS OPT with DO bit', (t) => {
    const pkt = _buildQuery(4660, 'example.com', RECORD_TYPES.A, { dnssec: true });
    const view = new DataView(pkt.buffer, pkt.byteOffset, pkt.byteLength);
    const nameBytes = _encodeName('example.com');
    const optOffset = 12 + nameBytes.length + 4;
    t.equal(view.getUint16(10, false), 1, 'ARCOUNT = 1');
    t.equal(pkt[optOffset], 0, 'OPT owner is root');
    t.equal(view.getUint16(optOffset + 1, false), 41, 'TYPE = OPT');
    t.equal(view.getUint16(optOffset + 3, false), 1232, 'UDP payload size defaults to 1232');
    t.equal((view.getUint16(optOffset + 7, false) & 32768) !== 0, true, 'DO bit is set');
    t.equal(view.getUint16(optOffset + 9, false), 0, 'no EDNS options');
  });
  it('_randomQueryId returns non-zero 16-bit transaction IDs', (t) => {
    for (let i = 0; i < 128; i++) {
      const id = _randomQueryId();
      t.ok(Number.isInteger(id), 'query ID is an integer');
      t.ok(id >= 1 && id <= 65535, 'query ID stays in DNS transaction range');
    }
  });
  it('_decodeName — simple name (no compression)', (t) => {
    const encoded = _encodeName('foo.bar');
    const { name, nextOffset } = _decodeName(encoded, 0);
    t.equal(name, 'foo.bar', 'decoded name');
    t.equal(nextOffset, encoded.length, 'nextOffset at end');
  });
  it('_decodeName — compression pointer', (t) => {
    const encoded = _encodeName('example.com');
    const msg = new Uint8Array(12 + encoded.length + 2);
    msg.set(encoded, 12);
    msg[12 + encoded.length] = 192;
    msg[12 + encoded.length + 1] = 12;
    const { name } = _decodeName(msg, 12 + encoded.length);
    t.equal(name, 'example.com', 'pointer resolves to correct name');
  });
  it('_decodeName — rejects truncated compression pointers', (t) => {
    t.throws(() => _decodeName(new Uint8Array([192]), 0), /truncated compression pointer/i);
  });
  it('_decodeName — rejects compression pointer loops', (t) => {
    const selfLoop = new Uint8Array([192, 0]);
    t.throws(() => _decodeName(selfLoop, 0), /pointer loop/i);

    // Two-node mutual pointer cycle: offset 0 -> 2, offset 2 -> 0.
    const twoNodeCycle = new Uint8Array([192, 2, 192, 0]);
    t.throws(() => _decodeName(twoNodeCycle, 0), /pointer loop/i);

    // Pointer chain exceeding max hop limit (130 chained pointers -> root label at 260).
    const chain = new Uint8Array(261);
    for (let i = 0; i < 130; i++) {
      const target = (i + 1) * 2;
      chain[i * 2] = 0xc0 | ((target >> 8) & 0x3f);
      chain[i * 2 + 1] = target & 0xff;
    }
    chain[260] = 0;
    t.throws(() => _decodeName(chain, 0), /pointer loop/i);
  });
  it('_parseResponse — synthetic A record response', (t) => {
    const qname = _encodeName('example.com');
    const totalLen = 12 + qname.length + 4 + qname.length + 4 + 2 + 4 + 2 + 4;
    const msg = new Uint8Array(totalLen);
    const view = new DataView(msg.buffer);
    view.setUint16(0, 43981, false);
    view.setUint16(2, 33152, false);
    view.setUint16(4, 1, false);
    view.setUint16(6, 1, false);
    let off = 12;
    msg.set(qname, off);
    off += qname.length;
    view.setUint16(off, RECORD_TYPES.A, false);
    off += 2;
    view.setUint16(off, 1, false);
    off += 2;
    msg.set(qname, off);
    off += qname.length;
    view.setUint16(off, RECORD_TYPES.A, false);
    off += 2;
    view.setUint16(off, 1, false);
    off += 2;
    view.setUint32(off, 300, false);
    off += 4;
    view.setUint16(off, 4, false);
    off += 2;
    msg[off] = 93;
    msg[off + 1] = 184;
    msg[off + 2] = 216;
    msg[off + 3] = 34;
    const parsed = _parseResponse(msg);
    t.equal(parsed.id, 43981, 'ID matches');
    t.equal(parsed.rcode, 0, 'RCODE = 0');
    t.equal(parsed.answers.length, 1, 'one answer');
    t.equal(parsed.answers[0]!.data, '93.184.216.34', 'A record data');
    t.equal(parsed.answers[0]!.ttl, 300, 'TTL');
    t.deepEqual(Array.from(parsed.answers[0]!.rawData), [93, 184, 216, 34], 'raw RDATA preserved');
  });
  it('_parseResponse — rejects domain-name RRs whose name exceeds rdlength', (t) => {
    const qname = _encodeName('example.com');
    const targetName = _encodeName('target.example.com');
    const makeTruncatedRrPacket = (qtype: number, prefixBytes: number[]): Uint8Array => {
      const fullRdata = new Uint8Array(prefixBytes.length + targetName.length);
      fullRdata.set(prefixBytes, 0);
      fullRdata.set(targetName, prefixBytes.length);
      // Advertise rdlength shorter than fullRdata, while leaving the real bytes
      // in the packet so _decodeName would read past rdataEnd without a check.
      const claimedRdlength = prefixBytes.length + 3;
      const totalLen = 12 + qname.length + 4 + qname.length + 10 + fullRdata.length;
      const msg = new Uint8Array(totalLen);
      const view = new DataView(msg.buffer);
      view.setUint16(0, 0x1234, false);
      view.setUint16(2, 0x8180, false);
      view.setUint16(4, 1, false);
      view.setUint16(6, 1, false);
      let off = 12;
      msg.set(qname, off);
      off += qname.length;
      view.setUint16(off, qtype, false);
      off += 2;
      view.setUint16(off, 1, false);
      off += 2;
      msg.set(qname, off);
      off += qname.length;
      view.setUint16(off, qtype, false);
      off += 2;
      view.setUint16(off, 1, false);
      off += 2;
      view.setUint32(off, 60, false);
      off += 4;
      view.setUint16(off, claimedRdlength, false);
      off += 2;
      msg.set(fullRdata, off);
      return msg;
    };
    t.throws(
      () => _parseResponse(makeTruncatedRrPacket(RECORD_TYPES.CNAME, [])),
      /exceeds record data length/i,
      'CNAME past rdataEnd rejected',
    );
    t.throws(
      () => _parseResponse(makeTruncatedRrPacket(RECORD_TYPES.NS, [])),
      /exceeds record data length/i,
      'NS past rdataEnd rejected',
    );
    t.throws(
      () => _parseResponse(makeTruncatedRrPacket(RECORD_TYPES.PTR, [])),
      /exceeds record data length/i,
      'PTR past rdataEnd rejected',
    );
    t.throws(
      () => _parseResponse(makeTruncatedRrPacket(RECORD_TYPES.MX, [0, 10])),
      /exceeds record data length/i,
      'MX exchange past rdataEnd rejected',
    );
    t.throws(
      () => _parseResponse(makeTruncatedRrPacket(RECORD_TYPES.SRV, [0, 10, 0, 5, 0, 80])),
      /exceeds record data length/i,
      'SRV target past rdataEnd rejected',
    );
  });
  it('_parseResponse — preserves class code and mDNS cache-flush bit', (t) => {
    const query = _buildQuery(0x1234, 'printer.local', RECORD_TYPES.A);
    const msg = buildDnsResponse(query, [
      {
        type: RECORD_TYPES.A,
        data: '192.168.1.44',
        ttl: 120,
      },
    ]);
    const view = new DataView(msg.buffer, msg.byteOffset, msg.byteLength);
    const questionEnd = _decodeName(query, 12).nextOffset + 4;
    const answerClassOffset = questionEnd + 2 + 2;
    view.setUint16(answerClassOffset, 0x8001, false);
    const parsed = _parseResponse(msg);
    t.equal(parsed.answers[0]!.classCode, 1, 'classCode masks off the cache-flush bit');
    t.equal(parsed.answers[0]!.cacheFlush, true, 'cacheFlush reports the high class bit');
  });
  it('_parseResponse — DNSSEC records and OPT metadata', (t) => {
    const qname = _encodeName('example.com');
    const records: LocalDnsRecord[] = [
      {
        type: RECORD_TYPES.DS,
        data: concatBytes([writeU16(20326), new Uint8Array([8, 2]), new Uint8Array(32).fill(170)]),
      },
      {
        type: RECORD_TYPES.DNSKEY,
        data: concatBytes([writeU16(257), new Uint8Array([3, 8, 1, 0, 1, 3, 1, 0, 1])]),
      },
      {
        type: RECORD_TYPES.RRSIG,
        data: concatBytes([
          writeU16(RECORD_TYPES.A),
          new Uint8Array([8, 2]),
          writeU32(300),
          writeU32(4102444800),
          writeU32(4099852800),
          writeU16(20326),
          _encodeName('example.com'),
          new Uint8Array([1, 2, 3, 4]),
        ]),
      },
      {
        type: RECORD_TYPES.NSEC,
        data: concatBytes([
          _encodeName('next.example.com'),
          bitmapWindow([RECORD_TYPES.A, RECORD_TYPES.RRSIG, RECORD_TYPES.NSEC]),
        ]),
      },
      {
        type: RECORD_TYPES.NSEC3,
        data: concatBytes([
          new Uint8Array([1, 0]),
          writeU16(2),
          new Uint8Array([1, 170, 2, 187, 204]),
          bitmapWindow([RECORD_TYPES.AAAA, RECORD_TYPES.RRSIG]),
        ]),
      },
      {
        type: RECORD_TYPES.NSEC3PARAM,
        data: new Uint8Array([1, 0, 0, 2, 1, 170]),
      },
    ];
    const questionLen = qname.length + 4;
    let rrBytes = 0;
    const rdatas = records.map(recordRdata);
    for (const rdata of rdatas) rrBytes += 2 + 2 + 2 + 4 + 2 + rdata.byteLength;
    const totalLen = 12 + questionLen + rrBytes + 11;
    const msg = new Uint8Array(totalLen);
    const view = new DataView(msg.buffer);
    view.setUint16(0, 48879, false);
    view.setUint16(2, 33152, false);
    view.setUint16(4, 1, false);
    view.setUint16(6, records.length, false);
    view.setUint16(10, 1, false);
    let off = 12;
    msg.set(qname, off);
    off += qname.length;
    view.setUint16(off, RECORD_TYPES.A, false);
    off += 2;
    view.setUint16(off, 1, false);
    off += 2;
    for (let i = 0; i < records.length; i++) {
      const record = records[i]!;
      const rdata = rdatas[i]!;
      msg[off++] = 192;
      msg[off++] = 12;
      view.setUint16(off, record.type, false);
      off += 2;
      view.setUint16(off, 1, false);
      off += 2;
      view.setUint32(off, record.ttl ?? 300, false);
      off += 4;
      view.setUint16(off, rdata.byteLength, false);
      off += 2;
      msg.set(rdata, off);
      off += rdata.byteLength;
    }
    msg[off++] = 0;
    view.setUint16(off, 41, false);
    off += 2;
    view.setUint16(off, 1232, false);
    off += 2;
    msg[off++] = 0;
    msg[off++] = 0;
    view.setUint16(off, 32768, false);
    off += 2;
    view.setUint16(off, 0, false);
    const parsed = _parseResponse(msg);
    t.equal(parsed.edns?.dnssecOk, true, 'EDNS DO parsed');
    t.equal(parsed.edns?.udpPayloadSize, 1232, 'EDNS UDP payload size parsed');
    t.equal(
      (
        parsed.answers[0]!.data as {
          keyTag?: number;
        }
      ).keyTag,
      20326,
      'DS key tag parsed',
    );
    t.equal(
      (
        parsed.answers[1]!.data as {
          algorithm?: number;
        }
      ).algorithm,
      8,
      'DNSKEY algorithm parsed',
    );
    t.equal(
      (
        parsed.answers[2]!.data as {
          signerName?: string;
        }
      ).signerName,
      'example.com',
      'RRSIG signer parsed',
    );
    t.deepEqual(
      (
        parsed.answers[3]!.data as {
          types?: number[];
        }
      ).types,
      [RECORD_TYPES.A, RECORD_TYPES.RRSIG, RECORD_TYPES.NSEC],
      'NSEC bitmap parsed',
    );
    t.deepEqual(
      (
        parsed.answers[4]!.data as {
          types?: number[];
        }
      ).types,
      [RECORD_TYPES.AAAA, RECORD_TYPES.RRSIG],
      'NSEC3 bitmap parsed',
    );
    t.equal(
      (
        parsed.answers[5]!.data as {
          iterations?: number;
        }
      ).iterations,
      2,
      'NSEC3PARAM parsed',
    );
  });
  it('_parseResponse — rejects truncated packets', (t) => {
    t.throws(() => _parseResponse(new Uint8Array([0, 1, 2])), /response too short/i);
  });
  it('_parseResponse — rejects truncated resource records', (t) => {
    const qname = _encodeName('example.com');
    const msg = new Uint8Array(12 + qname.length + 4 + 2);
    const view = new DataView(msg.buffer);
    view.setUint16(0, 43981, false);
    view.setUint16(2, 33152, false);
    view.setUint16(4, 1, false);
    view.setUint16(6, 1, false);
    let off = 12;
    msg.set(qname, off);
    off += qname.length;
    view.setUint16(off, RECORD_TYPES.A, false);
    off += 2;
    view.setUint16(off, 1, false);
    off += 2;
    msg[off] = 192;
    msg[off + 1] = 12;
    t.throws(() => _parseResponse(msg), /resource record/i);
  });
  it('_reverseIP — IPv4', (t) => {
    t.equal(_reverseIP('1.2.3.4'), '4.3.2.1.in-addr.arpa', 'IPv4 reverse');
    t.equal(_reverseIP('8.8.8.8'), '8.8.8.8.in-addr.arpa', 'Google DNS reverse name');
  });
  it('_reverseIP — IPv6', (t) => {
    const result = _reverseIP('2001:db8::1');
    t.ok(result.endsWith('.ip6.arpa'), 'ends with .ip6.arpa');
    t.ok(result.startsWith('1.'), 'first nibble is trailing 1');
  });
  it('_parseResolvConf parses comments, whitespace, IPv4, and IPv6 nameservers', (t) => {
    const servers = _parseResolvConf(`
      # primary resolver
      nameserver 192.0.2.53
      search example.test
      nameserver 2001:db8::53 # inline comment

      nameserver    198.51.100.7
    `);
    t.deepEqual(
      servers.map((server) => `${server.family}:${server.ip}:${server.port}`),
      ['ipv4:192.0.2.53:53', 'ipv6:2001:db8::53:53', 'ipv4:198.51.100.7:53'],
      'valid nameserver lines are parsed in order',
    );
  });
  it('_parseResolvConf falls back for empty or malformed config', (t) => {
    t.deepEqual(
      _parseResolvConf('').map((server) => server.ip),
      ['8.8.8.8', '8.8.4.4'],
      'empty config uses fallback servers',
    );
    t.deepEqual(
      _parseResolvConf('nameserver\nnameserver not-an-ip\nnameserver 192.0.2.1:53').map(
        (server) => server.ip,
      ),
      ['8.8.8.8', '8.8.4.4'],
      'malformed config uses fallback servers',
    );
  });
});
describe('Integration', { exclusive: true }, () => {
  let dns: LocalDnsServer;
  before(() => {
    dns = new LocalDnsServer(
      {
        [`example.test:${RECORD_TYPES.A}`]: [
          {
            type: RECORD_TYPES.A,
            data: '127.0.0.42',
          },
        ],
        [`xn--caf-dma.example.test:${RECORD_TYPES.A}`]: [
          {
            type: RECORD_TYPES.A,
            data: '127.0.0.43',
          },
        ],
        [`cache.example.test:${RECORD_TYPES.A}`]: [
          {
            type: RECORD_TYPES.A,
            ttl: 1,
            data: '127.0.0.44',
          },
        ],
        [`ipv6.example.test:${RECORD_TYPES.AAAA}`]: [
          {
            type: RECORD_TYPES.AAAA,
            data: '2001:db8::42',
          },
        ],
        [`example.test:${RECORD_TYPES.MX}`]: [
          {
            type: RECORD_TYPES.MX,
            data: {
              exchange: 'mail.example.test',
              priority: 10,
            },
          },
        ],
        [`example.test:${RECORD_TYPES.NS}`]: [
          {
            type: RECORD_TYPES.NS,
            data: 'ns1.example.test',
          },
        ],
        [`example.test:${RECORD_TYPES.TXT}`]: [
          {
            type: RECORD_TYPES.TXT,
            data: ['v=spf1', 'include:example.test'],
          },
        ],
        [`42.0.0.127.in-addr.arpa:${RECORD_TYPES.PTR}`]: [
          {
            type: RECORD_TYPES.PTR,
            data: 'ptr.example.test',
          },
        ],
        [`large.example.test:${RECORD_TYPES.A}`]: [
          {
            type: RECORD_TYPES.A,
            data: '127.0.0.99',
          },
        ],
        [`alias.example.test:${RECORD_TYPES.A}`]: [
          {
            type: RECORD_TYPES.CNAME,
            data: 'target.example.test',
          },
        ],
        [`target.example.test:${RECORD_TYPES.A}`]: [
          {
            type: RECORD_TYPES.A,
            data: '127.0.0.77',
          },
        ],
        [`cname0.example.test:${RECORD_TYPES.A}`]: [
          {
            type: RECORD_TYPES.CNAME,
            data: 'cname1.example.test',
          },
        ],
        [`cname1.example.test:${RECORD_TYPES.A}`]: [
          {
            type: RECORD_TYPES.CNAME,
            data: 'cname2.example.test',
          },
        ],
        [`cname2.example.test:${RECORD_TYPES.A}`]: [
          {
            type: RECORD_TYPES.CNAME,
            data: 'cname3.example.test',
          },
        ],
        [`cname3.example.test:${RECORD_TYPES.A}`]: [
          {
            type: RECORD_TYPES.CNAME,
            data: 'cname4.example.test',
          },
        ],
        [`cname4.example.test:${RECORD_TYPES.A}`]: [
          {
            type: RECORD_TYPES.CNAME,
            data: 'cname5.example.test',
          },
        ],
        [`cname5.example.test:${RECORD_TYPES.A}`]: [
          {
            type: RECORD_TYPES.CNAME,
            data: 'cname6.example.test',
          },
        ],
        [`cname6.example.test:${RECORD_TYPES.A}`]: [
          {
            type: RECORD_TYPES.CNAME,
            data: 'cname7.example.test',
          },
        ],
        [`cname7.example.test:${RECORD_TYPES.A}`]: [
          {
            type: RECORD_TYPES.CNAME,
            data: 'cname8.example.test',
          },
        ],
        [`cname8.example.test:${RECORD_TYPES.A}`]: [
          {
            type: RECORD_TYPES.CNAME,
            data: 'cname9.example.test',
          },
        ],
        [`cname9.example.test:${RECORD_TYPES.A}`]: [
          {
            type: RECORD_TYPES.CNAME,
            data: 'cname10.example.test',
          },
        ],
        [`cname10.example.test:${RECORD_TYPES.A}`]: [
          {
            type: RECORD_TYPES.CNAME,
            data: 'cname11.example.test',
          },
        ],
      },
      [`large.example.test:${RECORD_TYPES.A}`],
    );
  });
  after(() => {
    dns.close();
  });
  function localResolver(): Resolver {
    const resolver = new Resolver({
      timeout: 500,
      retries: 0,
    });
    resolver.setServers([dns.address()]);
    return resolver;
  }
  it('resolver.resolve4 — local fixture', async (t) => {
    const addrs = await localResolver().resolve4('example.test');
    t.ok(Array.isArray(addrs) && addrs.length > 0, 'got at least one A record');
    t.ok(
      addrs.every((a) => typeof a === 'string' && /^\d+\.\d+\.\d+\.\d+$/.test(a)),
      'all are IPv4 strings',
    );
    t.equal(addrs[0], '127.0.0.42', 'resolved fixture address');
  });
  it('resolver.resolve4 — IDNA hostname queries use A-label wire names', async (t) => {
    const addrs = await localResolver().resolve4('café.example.test');
    t.deepEqual(addrs, ['127.0.0.43'], 'unicode query resolves through punycoded fixture name');
  });
  it('resolver.resolve4 — sends a fresh query instead of caching by answer TTL', async (t) => {
    const resolver = localResolver();
    t.deepEqual(
      await resolver.resolve4('cache.example.test'),
      ['127.0.0.44'],
      'first query resolves',
    );
    t.deepEqual(
      await resolver.resolve4('cache.example.test'),
      ['127.0.0.44'],
      'second query resolves',
    );
    t.equal(
      dns.queryCount('cache.example.test', RECORD_TYPES.A),
      2,
      'each resolve sends a network query',
    );
  });
  it('resolver.resolve4 — dnssec rejects unsigned local fixture', async (t) => {
    const resolver = new Resolver({
      timeout: 500,
      retries: 0,
      dnssec: true,
    });
    resolver.setServers([dns.address()]);
    await t.rejects(
      () => resolver.resolve4('example.test'),
      (err) =>
        (
          err as {
            code?: string;
          }
        ).code === 'EDNSSEC',
      'unsigned fixture is rejected with EDNSSEC when DNSSEC is enabled',
    );
  });
  it('resolver.resolve6 — local fixture', async (t) => {
    const addrs = await localResolver().resolve6('ipv6.example.test');
    t.ok(Array.isArray(addrs) && addrs.length > 0, 'got at least one AAAA record');
    t.ok(
      addrs.every((a) => typeof a === 'string' && a.includes(':')),
      'all contain colons (IPv6)',
    );
    t.equal(addrs[0], '2001:db8::42', 'resolved fixture IPv6 address');
  });
  it('resolver.resolveMx — local fixture', async (t) => {
    const records = await localResolver().resolveMx('example.test');
    const first = records[0] as
      | {
          exchange?: string;
          priority?: number;
        }
      | undefined;
    t.ok(Array.isArray(records) && records.length > 0, 'got MX records');
    t.equal(first?.exchange, 'mail.example.test', 'has exchange field');
    t.equal(first?.priority, 10, 'has priority field');
  });
  it('resolver.resolveNs — local fixture', async (t) => {
    const ns = await localResolver().resolveNs('example.test');
    t.ok(Array.isArray(ns) && ns.length > 0, 'got NS records');
    t.deepEqual(ns, ['ns1.example.test'], 'all are domain strings');
  });
  it('resolver.resolveTxt — local fixture', async (t) => {
    const txt = await localResolver().resolveTxt('example.test');
    t.ok(Array.isArray(txt), 'TXT result is an array');
    t.deepEqual(txt, [['v=spf1', 'include:example.test']], 'TXT chunks are preserved');
  });
  it('resolver — NXDOMAIN throws with err.code === ENOTFOUND', async (t) => {
    let caughtErr: unknown;
    try {
      await localResolver().resolve4('missing.example.test');
      t.fail('expected NXDOMAIN to throw');
    } catch (err) {
      caughtErr = err;
    }
    t.ok(caughtErr instanceof Error, 'NXDOMAIN throws an Error instance');
    const e = caughtErr as {
      code?: string;
      message?: string;
    };
    t.equal(e.code, 'ENOTFOUND', 'err.code is exactly "ENOTFOUND" (not just in the message)');
    t.ok((e.message ?? '').length > 0, 'error message is non-empty: ' + e.message);
  });
  it('resolver — dnssec NXDOMAIN without denial proof throws EDNSSEC', async (t) => {
    const resolver = new Resolver({
      timeout: 500,
      retries: 0,
      dnssec: true,
    });
    resolver.setServers([dns.address()]);
    await t.rejects(
      () => resolver.resolve4('missing.example.test'),
      (err) =>
        (
          err as {
            code?: string;
          }
        ).code === 'EDNSSEC',
      'DNSSEC NXDOMAIN without NSEC/NSEC3 proof rejects as bogus',
    );
  });
  it('resolver.setServers — overrides servers and resolves', async (t) => {
    const resolver = new Resolver();
    resolver.setServers([dns.address()]);
    t.deepEqual(resolver.getServers(), [dns.address()], 'getServers returns overridden servers');
    const addrs = await resolver.resolve4('example.test');
    t.ok(Array.isArray(addrs) && addrs.length > 0, 'still resolves with custom server');
  });
  it('resolver.getServers brackets IPv6 nameservers with non-default ports', (t) => {
    const resolver = new Resolver();
    resolver.setServers(['[2001:db8::53]:5353']);
    t.deepEqual(
      resolver.getServers(),
      ['[2001:db8::53]:5353'],
      'IPv6 server with custom port is bracketed',
    );
  });
  it('resolver.resolve4 — follows CNAME chains to an address', async (t) => {
    const addrs = await localResolver().resolve4('alias.example.test');
    t.deepEqual(addrs, ['127.0.0.77'], 'CNAME target address is returned');
  });
  it('resolver.resolve4 — rejects excessive CNAME hops', async (t) => {
    await t.rejects(
      () => localResolver().resolve4('cname0.example.test'),
      (err) =>
        (
          err as {
            code?: string;
          }
        ).code === 'ENODATA',
      'CNAME hop limit rejects loops or excessive chains',
    );
  });
  it('resolver.reverse — local fixture', async (t) => {
    const names = await localResolver().reverse('127.0.0.42');
    t.ok(Array.isArray(names) && names.length > 0, 'got PTR records');
    t.deepEqual(names, ['ptr.example.test'], 'got fixture PTR record');
  });
  it('resolver falls back to TCP when UDP response is truncated', async (t) => {
    const addrs = await localResolver().resolve4('large.example.test');
    t.deepEqual(addrs, ['127.0.0.99'], 'TCP fallback returns full answer');
  });
  it('resolver retries the next server after malformed TCP fallback', async (t) => {
    const key = `fallback.example.test:${RECORD_TYPES.A}`;
    const broken = new LocalDnsServer(
      {
        [key]: [
          {
            type: RECORD_TYPES.A,
            data: '127.0.0.1',
          },
        ],
      },
      [key],
      { malformedTcpFor: [key] },
    );
    const healthy = new LocalDnsServer({
      [key]: [
        {
          type: RECORD_TYPES.A,
          data: '127.0.0.88',
        },
      ],
    });
    try {
      const resolver = new Resolver({
        timeout: 500,
        retries: 0,
      });
      resolver.setServers([broken.address(), healthy.address()]);
      t.deepEqual(
        await resolver.resolve4('fallback.example.test'),
        ['127.0.0.88'],
        'next server resolves after malformed TCP response',
      );
    } finally {
      broken.close();
      healthy.close();
    }
  });
  it('resolver.resolve4 — resolves through an IPv6 loopback nameserver', async (t) => {
    const ipv6Dns = new LocalDnsServer(
      {
        [`v6ns.example.test:${RECORD_TYPES.A}`]: [
          {
            type: RECORD_TYPES.A,
            data: '127.0.0.66',
          },
        ],
      },
      [],
      { family: 'ipv6' },
    );
    try {
      const resolver = new Resolver({
        timeout: 500,
        retries: 0,
      });
      resolver.setServers([ipv6Dns.address()]);
      t.deepEqual(
        await resolver.resolve4('v6ns.example.test'),
        ['127.0.0.66'],
        'IPv6 nameserver returns local fixture answer',
      );
    } finally {
      ipv6Dns.close();
    }
  });
  // Live resolver checks are opt-in, as documented by fino:net/dns.
  it(
    'lookup — example.com family 4',
    {
      skip: env.FINO_DNS_LIVE !== '1' && 'set FINO_DNS_LIVE=1 to test the configured live resolver',
    },
    async (t) => {
      const result = await lookup('example.com');
      t.ok(typeof result.address === 'string', 'has address');
      t.equal(result.family, 4, 'family = 4');
      t.ok(/^\d+\.\d+\.\d+\.\d+$/.test(result.address), 'address is IPv4');
    },
  );
  it('lookup — localhost resolves without DNS I/O', async (t) => {
    const result = await lookup('localhost');
    t.equal(result.address, '127.0.0.1', 'default lookup returns IPv4 loopback');
    t.equal(result.family, 4, 'default localhost family is IPv4');
    const ipv6 = await lookup('localhost', { family: 6 });
    t.equal(ipv6.address, '::1', 'family 6 lookup returns IPv6 loopback');
    t.equal(ipv6.family, 6, 'IPv6 localhost family is 6');
  });
  it('lookup — IPv6 literal family 6', async (t) => {
    const result = await lookup('2001:4860:4860::8888', { family: 6 });
    t.ok(typeof result.address === 'string', 'has address');
    t.equal(result.family, 6, 'family = 6');
    t.ok(result.address.includes(':'), 'address is IPv6');
  });
  it('resolver — an aborted query releases its socket and timer at once', async (t) => {
    // The same never-answering local server as the timeout test below. With a
    // long timeout and retries, an abandoned query would otherwise hold a UDP
    // socket and a timer for `timeout * (retries + 1)` after the caller left,
    // which is exactly what kept a closed EventSource's Realm alive.
    const libc = os === 'darwin' ? '/usr/lib/libSystem.B.dylib' : 'libc.so.6';
    const ffi = dlopen(libc, {
      socket: { parameters: ['i32', 'i32', 'i32'], result: 'i32' },
      bind: { parameters: ['i32', 'buffer', 'u32'], result: 'i32' },
      close: { parameters: ['i32'], result: 'i32' },
      getsockname: { parameters: ['i32', 'buffer', 'buffer'], result: 'i32' },
    });
    const AF_INET = 2,
      SOCK_DGRAM = 2;
    const sinkFd = ffi.symbols.socket(AF_INET, SOCK_DGRAM, 0) as number;
    const sockaddr = new Uint8Array(16);
    const dv = new DataView(sockaddr.buffer);
    dv.setUint8(0, 16);
    dv.setUint8(1, AF_INET);
    dv.setUint16(2, 0, false);
    dv.setUint32(4, 2130706433, false);
    ffi.symbols.bind(sinkFd, sockaddr, 16);
    const addrOut = new Uint8Array(16);
    const lenBuf = new Uint8Array(4);
    new DataView(lenBuf.buffer).setUint32(0, 16, true);
    ffi.symbols.getsockname(sinkFd, addrOut, lenBuf);
    const port = new DataView(addrOut.buffer).getUint16(2, false);
    const resolver = new Resolver({ timeoutMs: 30_000, retries: 3 });
    resolver.setServers([`127.0.0.1:${port}`]);
    const before = loop._activeHandleCounts();
    const controller = new AbortController();
    try {
      const pending = resolver.resolve('example.com', 'A', { signal: controller.signal });
      // Poll for the query to reach its readable() wait before abandoning it;
      // on a cold resolver it only starts after server discovery. The timer is
      // the observable, not the read count: registering the query socket
      // replaces the loop's own wake-pipe watch, so `reads` need not grow.
      let during = loop._activeHandleCounts();
      for (
        let waited = 0;
        waited < 4000 && during.referencedTimers <= before.referencedTimers;
        waited += 25
      ) {
        await loop.timeout(25);
        during = loop._activeHandleCounts();
      }
      t.ok(
        during.referencedTimers > before.referencedTimers,
        'the in-flight query holds the loop open',
      );
      const started = performance.now();
      controller.abort();
      await t.rejects(
        () => pending,
        (err) => (err as DnsErrorLike).code === 'ABORT_ERR',
        'the abandoned query rejects with ABORT_ERR',
      );
      t.ok(
        performance.now() - started < 5_000,
        'it rejects immediately rather than serving out the 30s timeout',
      );
      const after = loop._activeHandleCounts();
      t.equal(
        after.referencedTimers,
        before.referencedTimers,
        'the query timer is cancelled rather than left to expire',
      );
    } finally {
      ffi.symbols.close(sinkFd);
    }
  });
  it('resolver — an already-aborted signal never opens a socket', async (t) => {
    const resolver = new Resolver({ timeoutMs: 30_000, retries: 3 });
    const controller = new AbortController();
    controller.abort();
    const before = loop._activeHandleCounts();
    await t.rejects(
      () => resolver.resolve('example.com', 'A', { signal: controller.signal }),
      (err) => (err as DnsErrorLike).code === 'ABORT_ERR',
      'the query rejects before any I/O',
    );
    t.equal(
      loop._activeHandleCounts().referencedTimers,
      before.referencedTimers,
      'no query timer was ever armed',
    );
  });
  it('resolver — timeout with unreachable server', async (t) => {
    // Bind a local UDP socket that receives queries but never responds.
    // Using 192.0.2.1:53 fails on macOS where mDNSResponder intercepts all
    // port-53 traffic and returns real DNS answers.
    const libc = os === 'darwin' ? '/usr/lib/libSystem.B.dylib' : 'libc.so.6';
    const ffi = dlopen(libc, {
      socket: {
        parameters: ['i32', 'i32', 'i32'],
        result: 'i32',
      },
      bind: {
        parameters: ['i32', 'buffer', 'u32'],
        result: 'i32',
      },
      close: {
        parameters: ['i32'],
        result: 'i32',
      },
      getsockname: {
        parameters: ['i32', 'buffer', 'buffer'],
        result: 'i32',
      },
    });
    const AF_INET = 2,
      SOCK_DGRAM = 2;
    const sinkFd = ffi.symbols.socket(AF_INET, SOCK_DGRAM, 0) as number;
    t.ok(sinkFd >= 0, 'sink socket created');
    const sockaddr = new Uint8Array(16);
    const dv = new DataView(sockaddr.buffer);
    dv.setUint8(0, 16);
    dv.setUint8(1, AF_INET);
    dv.setUint16(2, 0, false);
    dv.setUint32(4, 2130706433, false);
    ffi.symbols.bind(sinkFd, sockaddr, 16);
    const addrOut = new Uint8Array(16);
    const lenBuf = new Uint8Array(4);
    new DataView(lenBuf.buffer).setUint32(0, 16, true);
    ffi.symbols.getsockname(sinkFd, addrOut, lenBuf);
    const port = new DataView(addrOut.buffer).getUint16(2, false);
    try {
      // timeoutMs is the canonical option; timeout is its deprecated alias.
      // Both must override the 5s default, so each attempt ends well before it.
      for (const options of [{ timeoutMs: 300 }, { timeout: 300 }]) {
        const resolver = new Resolver({ ...options, retries: 0 });
        resolver.setServers([`127.0.0.1:${port}`]);
        const started = performance.now();
        await t.rejects(
          () => resolver.resolve4('example.com'),
          (err) => {
            const e = err as DnsErrorLike;
            return /timeout|ETIMEOUT/i.test((e.message ?? '') + ' ' + (e.code ?? ''));
          },
          'throws timeout error for unreachable server',
        );
        t.ok(
          performance.now() - started < 3_000,
          `${Object.keys(options)[0]} bounds the attempt instead of the 5s default`,
        );
      }
    } finally {
      ffi.symbols.close(sinkFd);
    }
  });
});
