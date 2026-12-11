/**
 * internal:net/dns-wire - DNS packet helpers shared by DNS-family modules.
 *
 * This module is intentionally internal. Public code should use
 * `fino:net/dns` and `fino:net/mdns`; these helpers expose raw packet
 * encoding, decoding, and parser behavior for runtime modules and focused
 * protocol tests.
 *
 * @internal
 */
import { decodeUtf8, encodeUtf8 } from 'internal:encoding';
import { formatIPv6, ipv6ToPtrName, isIpv4Literal, isIpv6Literal } from 'internal:net/address';
import { encodeIdnaLabel } from 'internal:net/punycode';
import { pooledRandomUint32 } from 'internal:security/random-pool';
import type { DnsRecordData, DnsResourceRecord, DnsResponse, DnsServer } from '../../net/dns.ts';

const QTYPE_A = 1;
const QTYPE_NS = 2;
const QTYPE_CNAME = 5;
const QTYPE_SOA = 6;
const QTYPE_PTR = 12;
const QTYPE_MX = 15;
const QTYPE_TXT = 16;
const QTYPE_DS = 43;
const QTYPE_RRSIG = 46;
const QTYPE_NSEC = 47;
const QTYPE_DNSKEY = 48;
const QTYPE_AAAA = 28;
const QTYPE_SRV = 33;
const QTYPE_OPT = 41;
const QTYPE_NSEC3 = 50;
const QTYPE_NSEC3PARAM = 51;

export const RECORD_TYPES = {
  A: QTYPE_A,
  NS: QTYPE_NS,
  CNAME: QTYPE_CNAME,
  SOA: QTYPE_SOA,
  PTR: QTYPE_PTR,
  MX: QTYPE_MX,
  TXT: QTYPE_TXT,
  AAAA: QTYPE_AAAA,
  SRV: QTYPE_SRV,
  DS: QTYPE_DS,
  RRSIG: QTYPE_RRSIG,
  NSEC: QTYPE_NSEC,
  DNSKEY: QTYPE_DNSKEY,
  NSEC3: QTYPE_NSEC3,
  NSEC3PARAM: QTYPE_NSEC3PARAM,
};

/** Public resolvers used when `/etc/resolv.conf` names no usable nameserver. */
export const DEFAULT_SERVERS = [
  {
    ip: '8.8.8.8',
    family: 'ipv4',
    port: 53,
  },
  {
    ip: '8.8.4.4',
    family: 'ipv4',
    port: 53,
  },
] satisfies DnsServer[];

export function _parseResolvConf(text: string): DnsServer[] {
  const servers: DnsServer[] = [];
  for (const line of text.split('\n')) {
    const trimmed = line.replace(/#.*/, '').trim();
    if (trimmed.length === 0) continue;
    const parts = trimmed.split(/\s+/);
    if (parts[0] !== 'nameserver' || !parts[1]) continue;
    const ip = parts[1];
    if (isIpv4Literal(ip)) {
      servers.push({ ip, family: 'ipv4', port: 53 });
    } else if (isIpv6Literal(ip)) {
      servers.push({ ip, family: 'ipv6', port: 53 });
    }
  }
  return servers.length > 0 ? servers : DEFAULT_SERVERS.map((server) => ({ ...server }));
}

export function _randomQueryId(): number {
  while (true) {
    const id = pooledRandomUint32() & 0xffff;
    if (id !== 0) return id;
  }
}

export function _encodeName(name: string): Uint8Array {
  if (name.endsWith('.')) name = name.slice(0, -1);
  const labels = name.split('.');
  let totalLen = 1;
  const parts = [];
  for (const label of labels) {
    if (label.length === 0) continue;
    const normalizedLabel = encodeIdnaLabel(label);
    const bytes = encodeUtf8(normalizedLabel);
    if (bytes.length > 63) throw new Error(`DNS label too long: '${label}'`);
    totalLen += 1 + bytes.length;
    parts.push(bytes);
  }
  const out = new Uint8Array(totalLen);
  let pos = 0;
  for (const bytes of parts) {
    out[pos++] = bytes.length;
    out.set(bytes, pos);
    pos += bytes.length;
  }
  return out;
}

export function _buildQuery(
  id: number,
  name: string,
  qtype: number,
  options: {
    dnssec?: boolean;
    udpPayloadSize?: number;
  } = {},
): Uint8Array {
  const encodedName = _encodeName(name);
  const addOpt = options.dnssec === true;
  const totalLen = 12 + encodedName.length + 4 + (addOpt ? 11 : 0);
  const out = new Uint8Array(totalLen);
  const view = new DataView(out.buffer);
  view.setUint16(0, id, false);
  view.setUint16(2, 256, false);
  view.setUint16(4, 1, false);
  if (addOpt) view.setUint16(10, 1, false);
  out.set(encodedName, 12);
  view.setUint16(12 + encodedName.length, qtype, false);
  view.setUint16(12 + encodedName.length + 2, 1, false);
  if (addOpt) {
    const optOffset = 12 + encodedName.length + 4;
    out[optOffset] = 0;
    view.setUint16(optOffset + 1, QTYPE_OPT, false);
    view.setUint16(optOffset + 3, options.udpPayloadSize ?? 1232, false);
    out[optOffset + 5] = 0;
    out[optOffset + 6] = 0;
    view.setUint16(optOffset + 7, 32768, false);
    view.setUint16(optOffset + 9, 0, false);
  }
  return out;
}

export function _decodeName(
  msg: Uint8Array,
  startOffset: number,
): {
  name: string;
  nextOffset: number;
} {
  const msgLen = msg.byteLength;
  const parts: string[] = [];
  let pos = startOffset;
  let hops = 0;
  let endOffset = -1;
  while (true) {
    if (pos >= msgLen) throw new Error('DNS: truncated name');
    const len = msg[pos++]!;
    if ((len & 192) === 192) {
      if (pos >= msgLen) throw new Error('DNS: truncated compression pointer');
      const lo = msg[pos++]!;
      if (endOffset === -1) endOffset = pos;
      const pointer = ((len & 63) << 8) | lo;
      if (pointer >= msgLen) throw new Error('DNS: compression pointer out of range');
      if (pointer === pos - 2 || ++hops > 128) {
        throw new Error('DNS: compression pointer loop detected');
      }
      pos = pointer;
      continue;
    }
    if ((len & 192) !== 0) throw new Error('DNS: invalid label length');
    if (len === 0) {
      if (endOffset === -1) endOffset = pos;
      break;
    }
    if (pos + len > msgLen) throw new Error('DNS: truncated label');
    parts.push(decodeUtf8(msg.subarray(pos, pos + len)));
    pos += len;
    if (hops > 0 && ++hops > 128) {
      throw new Error('DNS: compression pointer loop detected');
    }
  }
  return { name: parts.join('.'), nextOffset: endOffset };
}

function decodeTypeBitmap(bytes: Uint8Array): number[] {
  const types: number[] = [];
  let offset = 0;
  while (offset < bytes.byteLength) {
    if (offset + 2 > bytes.byteLength) throw new Error('DNS: truncated DNSSEC type bitmap');
    const window = bytes[offset++]!;
    const length = bytes[offset++]!;
    if (length === 0 || length > 32) throw new Error('DNS: invalid DNSSEC type bitmap length');
    if (offset + length > bytes.byteLength)
      throw new Error('DNS: truncated DNSSEC type bitmap window');
    for (let i = 0; i < length; i++) {
      const value = bytes[offset + i]!;
      for (let bit = 0; bit < 8; bit++) {
        if ((value & (1 << (7 - bit))) !== 0) types.push(window * 256 + i * 8 + bit);
      }
    }
    offset += length;
  }
  return types;
}

function parseResourceRecord(
  msg: Uint8Array,
  view: DataView,
  offset: number,
): {
  record: DnsResourceRecord;
  rawClass: number;
  nextOffset: number;
} {
  const { name, nextOffset: afterName } = _decodeName(msg, offset);
  if (afterName + 10 > msg.byteLength) throw new Error('DNS: truncated resource record header');
  const type = view.getUint16(afterName, false);
  const rawClass = view.getUint16(afterName + 2, false);
  const classCode = rawClass & 0x7fff;
  const cacheFlush = (rawClass & 0x8000) !== 0;
  const ttl = view.getUint32(afterName + 4, false);
  const rdlength = view.getUint16(afterName + 8, false);
  const rdataStart = afterName + 10;
  const rdataEnd = rdataStart + rdlength;
  if (rdataEnd > msg.byteLength) throw new Error('DNS: truncated resource record data');
  const rawData = msg.subarray(rdataStart, rdataEnd);
  let data: DnsRecordData;
  switch (type) {
    case QTYPE_A:
      if (rdlength !== 4) throw new Error('DNS: invalid A record length');
      data = `${msg[rdataStart]}.${msg[rdataStart + 1]}.${msg[rdataStart + 2]}.${msg[rdataStart + 3]}`;
      break;
    case QTYPE_AAAA:
      if (rdlength !== 16) throw new Error('DNS: invalid AAAA record length');
      data = formatIPv6(msg.subarray(rdataStart, rdataStart + 16));
      break;
    case QTYPE_CNAME:
    case QTYPE_NS:
    case QTYPE_PTR: {
      const decoded = _decodeName(msg, rdataStart);
      if (decoded.nextOffset > rdataEnd) {
        throw new Error('DNS: domain name exceeds record data length');
      }
      data = decoded.name;
      break;
    }
    case QTYPE_MX: {
      if (rdlength < 3) throw new Error('DNS: truncated MX record data');
      const priority = view.getUint16(rdataStart, false);
      const decoded = _decodeName(msg, rdataStart + 2);
      if (decoded.nextOffset > rdataEnd) {
        throw new Error('DNS: MX exchange name exceeds record data length');
      }
      data = { priority, exchange: decoded.name };
      break;
    }
    case QTYPE_TXT: {
      const strings: string[] = [];
      let pos = rdataStart;
      while (pos < rdataEnd) {
        const slen = msg[pos++]!;
        if (pos + slen > rdataEnd) throw new Error('DNS: truncated TXT record data');
        strings.push(decodeUtf8(msg.subarray(pos, pos + slen)));
        pos += slen;
      }
      data = strings;
      break;
    }
    case QTYPE_SOA: {
      const { name: mname, nextOffset: afterMname } = _decodeName(msg, rdataStart);
      if (afterMname > rdataEnd) throw new Error('DNS: truncated SOA record data');
      const { name: rname, nextOffset: afterRname } = _decodeName(msg, afterMname);
      if (afterRname + 20 > rdataEnd) throw new Error('DNS: truncated SOA record data');
      data = {
        nsname: mname,
        hostmaster: rname,
        serial: view.getUint32(afterRname, false),
        refresh: view.getUint32(afterRname + 4, false),
        retry: view.getUint32(afterRname + 8, false),
        expire: view.getUint32(afterRname + 12, false),
        minttl: view.getUint32(afterRname + 16, false),
      };
      break;
    }
    case QTYPE_SRV: {
      if (rdlength < 7) throw new Error('DNS: truncated SRV record data');
      const priority = view.getUint16(rdataStart, false);
      const weight = view.getUint16(rdataStart + 2, false);
      const port = view.getUint16(rdataStart + 4, false);
      const decoded = _decodeName(msg, rdataStart + 6);
      if (decoded.nextOffset > rdataEnd) {
        throw new Error('DNS: SRV target name exceeds record data length');
      }
      data = { priority, weight, port, name: decoded.name };
      break;
    }
    case QTYPE_DS: {
      if (rdlength < 4) throw new Error('DNS: truncated DS record data');
      data = {
        keyTag: view.getUint16(rdataStart, false),
        algorithm: msg[rdataStart + 2]!,
        digestType: msg[rdataStart + 3]!,
        digest: msg.slice(rdataStart + 4, rdataEnd),
      };
      break;
    }
    case QTYPE_DNSKEY: {
      if (rdlength < 4) throw new Error('DNS: truncated DNSKEY record data');
      data = {
        flags: view.getUint16(rdataStart, false),
        protocol: msg[rdataStart + 2]!,
        algorithm: msg[rdataStart + 3]!,
        publicKey: msg.slice(rdataStart + 4, rdataEnd),
      };
      break;
    }
    case QTYPE_RRSIG: {
      if (rdlength < 19) throw new Error('DNS: truncated RRSIG record data');
      const typeCovered = view.getUint16(rdataStart, false);
      const algorithm = msg[rdataStart + 2]!;
      const labels = msg[rdataStart + 3]!;
      const originalTtl = view.getUint32(rdataStart + 4, false);
      const expiration = view.getUint32(rdataStart + 8, false);
      const inception = view.getUint32(rdataStart + 12, false);
      const keyTag = view.getUint16(rdataStart + 16, false);
      const { name: signerName, nextOffset: afterSigner } = _decodeName(msg, rdataStart + 18);
      if (afterSigner > rdataEnd) throw new Error('DNS: truncated RRSIG signer name');
      data = {
        typeCovered,
        algorithm,
        labels,
        originalTtl,
        expiration,
        inception,
        keyTag,
        signerName,
        signature: msg.slice(afterSigner, rdataEnd),
      };
      break;
    }
    case QTYPE_NSEC: {
      const { name: nextDomainName, nextOffset: afterNext } = _decodeName(msg, rdataStart);
      if (afterNext > rdataEnd) throw new Error('DNS: truncated NSEC record data');
      data = { nextDomainName, types: decodeTypeBitmap(msg.subarray(afterNext, rdataEnd)) };
      break;
    }
    case QTYPE_NSEC3: {
      if (rdlength < 5) throw new Error('DNS: truncated NSEC3 record data');
      const hashAlgorithm = msg[rdataStart]!;
      const flags = msg[rdataStart + 1]!;
      const iterations = view.getUint16(rdataStart + 2, false);
      const saltLength = msg[rdataStart + 4]!;
      let pos = rdataStart + 5;
      if (pos + saltLength + 1 > rdataEnd) throw new Error('DNS: truncated NSEC3 salt');
      const salt = msg.slice(pos, pos + saltLength);
      pos += saltLength;
      const hashLength = msg[pos++]!;
      if (pos + hashLength > rdataEnd) {
        throw new Error('DNS: truncated NSEC3 next hashed owner');
      }
      const nextHashedOwnerName = msg.slice(pos, pos + hashLength);
      pos += hashLength;
      data = {
        hashAlgorithm,
        flags,
        iterations,
        salt,
        nextHashedOwnerName,
        types: decodeTypeBitmap(msg.subarray(pos, rdataEnd)),
      };
      break;
    }
    case QTYPE_NSEC3PARAM: {
      if (rdlength < 5) throw new Error('DNS: truncated NSEC3PARAM record data');
      const hashAlgorithm = msg[rdataStart]!;
      const flags = msg[rdataStart + 1]!;
      const iterations = view.getUint16(rdataStart + 2, false);
      const saltLength = msg[rdataStart + 4]!;
      if (rdataStart + 5 + saltLength !== rdataEnd) {
        throw new Error('DNS: invalid NSEC3PARAM salt length');
      }
      data = {
        hashAlgorithm,
        flags,
        iterations,
        salt: msg.slice(rdataStart + 5, rdataEnd),
      };
      break;
    }
    case QTYPE_OPT:
      data = rawData;
      break;
    default:
      data = rawData;
      break;
  }
  return {
    record: { name, type, classCode, cacheFlush, ttl, rawData, data },
    rawClass,
    nextOffset: rdataEnd,
  };
}

export function _parseResponse(msg: Uint8Array): DnsResponse {
  if (msg.byteLength < 12) throw new Error('DNS: response too short');
  const view = new DataView(msg.buffer, msg.byteOffset, msg.byteLength);
  const id = view.getUint16(0, false);
  const flags = view.getUint16(2, false);
  const qdcount = view.getUint16(4, false);
  const ancount = view.getUint16(6, false);
  const nscount = view.getUint16(8, false);
  const arcount = view.getUint16(10, false);
  const rcode = flags & 15;
  const truncated = Boolean((flags >> 9) & 1);
  let pos = 12;
  for (let i = 0; i < qdcount; i++) {
    const { nextOffset } = _decodeName(msg, pos);
    pos = nextOffset;
    if (pos + 4 > msg.byteLength) throw new Error('DNS: truncated question');
    pos += 4;
  }
  const answers: DnsResourceRecord[] = [];
  const authorities: DnsResourceRecord[] = [];
  const additionals: DnsResourceRecord[] = [];
  let edns: DnsResponse['edns'];
  for (let i = 0; i < ancount; i++) {
    const { record, nextOffset } = parseResourceRecord(msg, view, pos);
    pos = nextOffset;
    answers.push(record);
  }
  for (let i = 0; i < nscount; i++) {
    const { record, nextOffset } = parseResourceRecord(msg, view, pos);
    pos = nextOffset;
    authorities.push(record);
  }
  for (let i = 0; i < arcount; i++) {
    const { record, rawClass, nextOffset } = parseResourceRecord(msg, view, pos);
    pos = nextOffset;
    if (record.type === QTYPE_OPT) {
      const optFlags = record.ttl & 65535;
      edns = {
        udpPayloadSize: rawClass,
        dnssecOk: (optFlags & 32768) !== 0,
        extendedRcode: (record.ttl >>> 24) & 255,
        version: (record.ttl >>> 16) & 255,
        flags: optFlags,
      };
      continue;
    }
    additionals.push(record);
  }
  return { id, flags, rcode, truncated, answers, authorities, additionals, edns };
}

export function _reverseIP(ip: string): string {
  if (ip.includes(':')) return ipv6ToPtrName(ip);
  return ip.split('.').reverse().join('.') + '.in-addr.arpa';
}
