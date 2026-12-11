/**
 * internal:net/address — canonical IPv4/IPv6 text parsing, formatting, and
 * reachability classification.
 *
 * Pure-JS IP address helpers shared across networking, DNS, mDNS, HTTP, and
 * sandbox policy modules:
 *
 * - `stripIpv6Brackets()` strips matching `[...]` URI/host brackets.
 * - `parseIpv4()`, `parseIpv6()`, and `parseIp()` parse IPv4 dotted-quad or
 *   IPv6 text (with `::` compression, embedded IPv4 tail, optional `[...]`
 *   brackets, and `%zone` suffix) into 4 or 16 raw bytes.
 * - `isIpv4Literal()` and `isIpv6Literal()` test whether text is a valid IPv4
 *   or IPv6 literal.
 * - `ipv4ToInt()` converts dotted-quad IPv4 text to an unsigned 32-bit integer.
 * - `formatIPv6()` formats 16 bytes into RFC 5952 canonical IPv6 text (including
 *   IPv4-mapped `::ffff:a.b.c.d`).
 * - `ipv6ToPtrName()` turns an IPv6 address into its `.ip6.arpa` PTR name.
 * - `isPublicAddress()` reports whether an address is globally routable
 *   unicast, keeping requests away from loopback, private networks, link-local
 *   services such as cloud metadata endpoints (`169.254.169.254`,
 *   `fd00:ec2::254`), and multicast. IPv6 forms that carry an IPv4 address
 *   (mapped `::ffff:a.b.c.d`, IPv4-compatible `::a.b.c.d`, NAT64
 *   `64:ff9b::/96`, and 6to4 `2002::/16`) are judged by the IPv4 address they
 *   carry. Local-use NAT64 `64:ff9b:1::/48` (RFC 8215) is never public.
 *
 * ```ts no_run
 * import { formatIPv6, isPublicAddress, ipv4ToInt } from 'internal:net/address';
 *
 * isPublicAddress('93.184.216.34'); // true
 * isPublicAddress('::ffff:127.0.0.1'); // false
 * ipv4ToInt('192.168.1.1'); // 0xc0a80101
 * formatIPv6(new Uint8Array(16)); // '::'
 * ```
 *
 * Learn more:
 * - RFC 5952 (Canonical IPv6 text representation): https://www.rfc-editor.org/rfc/rfc5952
 * - RFC 3596 (DNS Extensions to Support IPv6 / `.ip6.arpa`): https://www.rfc-editor.org/rfc/rfc3596
 *
 * @internal
 */

/** Dotted-quad IPv4 literal with every octet in 0..255 and no leading zeros. */
const CANONICAL_IPV4_LITERAL =
  /^(?:(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.){3}(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)$/;

/**
 * Strip a matching `[...]` bracket pair surrounding an IPv6 host literal.
 *
 * Returns `input` unchanged if it does not begin with `[` and end with `]`.
 */
export function stripIpv6Brackets(input: string): string {
  return input.startsWith('[') && input.endsWith(']') ? input.slice(1, -1) : input;
}

/** Parse IPv4 or IPv6 text into 4 or 16 bytes, or `null` when it is neither. */
export function parseIp(text: string): Uint8Array | null {
  return text.includes(':') ? parseIpv6(text) : parseIpv4(text);
}

/** Parse dotted-quad IPv4 text into 4 bytes, or `null` when invalid. */
export function parseIpv4(text: string): Uint8Array | null {
  const parts = text.split('.');
  if (parts.length !== 4) return null;
  const bytes = new Uint8Array(4);
  for (let i = 0; i < 4; i++) {
    const part = parts[i]!;
    if (!/^\d{1,3}$/.test(part)) return null;
    const value = Number(part);
    if (value > 255) return null;
    bytes[i] = value;
  }
  return bytes;
}

/**
 * Parse IPv6 text (with optional `[...]` brackets, `::` compression, embedded
 * IPv4 tail, or `%zone` suffix) into 16 bytes, or `null` when invalid.
 */
export function parseIpv6(input: string): Uint8Array | null {
  const text = stripIpv6Brackets(input).replace(/%.*$/, '');
  const halves = text.split('::');
  if (halves.length > 2) return null;
  const groups = (half: string, allowIpv4: boolean): number[] | null => {
    if (half === '') return [];
    const out: number[] = [];
    const pieces = half.split(':');
    for (let i = 0; i < pieces.length; i++) {
      const piece = pieces[i]!;
      if (allowIpv4 && i === pieces.length - 1 && piece.includes('.')) {
        const v4 = parseIpv4(piece);
        if (v4 === null) return null;
        out.push((v4[0]! << 8) | v4[1]!, (v4[2]! << 8) | v4[3]!);
      } else if (/^[0-9a-f]{1,4}$/i.test(piece)) {
        out.push(parseInt(piece, 16));
      } else {
        return null;
      }
    }
    return out;
  };
  const hasCompression = halves.length === 2;
  const head = groups(halves[0]!, !hasCompression);
  const tail = hasCompression ? groups(halves[1]!, true) : [];
  if (head === null || tail === null) return null;
  const missing = 8 - head.length - tail.length;
  if (halves.length === 2 ? missing < 1 : missing !== 0) return null;
  const all = [...head, ...new Array<number>(missing).fill(0), ...tail];
  const bytes = new Uint8Array(16);
  all.forEach((group, i) => {
    bytes[i * 2] = group >> 8;
    bytes[i * 2 + 1] = group & 0xff;
  });
  return bytes;
}

/** Whether `text` is a canonical dotted-quad IPv4 literal (no leading zeros). */
export function isIpv4Literal(text: string): boolean {
  return CANONICAL_IPV4_LITERAL.test(text);
}

/**
 * Whether `text` is a valid IPv6 literal (with optional `[...]` brackets and
 * optional `%zone` identifier).
 */
export function isIpv6Literal(text: string): boolean {
  return text.includes(':') && parseIpv6(text) !== null;
}

/**
 * Convert dotted-quad IPv4 text into an unsigned 32-bit integer, or `null` if
 * `ip` is not a valid IPv4 address.
 */
export function ipv4ToInt(ip: string): number | null {
  const bytes = parseIpv4(ip);
  if (bytes === null) return null;
  return ((bytes[0]! << 24) | (bytes[1]! << 16) | (bytes[2]! << 8) | bytes[3]!) >>> 0;
}

/**
 * Format 16 IPv6 address bytes into RFC 5952 canonical text representation.
 *
 * Compresses the longest run of two or more consecutive zero 16-bit groups
 * (leftmost wins on ties), emits lowercase hex without leading zeros, and
 * formats IPv4-mapped addresses (`::ffff:0:0/96`) with a dotted-quad tail.
 * Returns `''` when `bytes16` has fewer than 16 bytes.
 */
export function formatIPv6(bytes16: Uint8Array): string {
  if (bytes16.byteLength < 16) return '';
  const groups = new Array<number>(8);
  for (let i = 0; i < 8; i++) {
    groups[i] = (bytes16[i * 2]! << 8) | bytes16[i * 2 + 1]!;
  }
  // RFC 5952 §5 / inet_ntop: IPv4-mapped ::ffff:a.b.c.d
  if (
    groups[0] === 0 &&
    groups[1] === 0 &&
    groups[2] === 0 &&
    groups[3] === 0 &&
    groups[4] === 0 &&
    groups[5] === 0xffff
  ) {
    return `::ffff:${bytes16[12]}.${bytes16[13]}.${bytes16[14]}.${bytes16[15]}`;
  }
  // Find the longest run of consecutive zero groups of length >= 2.
  let bestStart = -1;
  let bestLen = 0;
  let curStart = -1;
  let curLen = 0;
  for (let i = 0; i < 8; i++) {
    if (groups[i] === 0) {
      if (curStart === -1) curStart = i;
      curLen++;
      if (curLen > bestLen) {
        bestStart = curStart;
        bestLen = curLen;
      }
    } else {
      curStart = -1;
      curLen = 0;
    }
  }
  if (bestLen < 2) {
    return groups.map((g) => g.toString(16)).join(':');
  }
  const head = groups
    .slice(0, bestStart)
    .map((g) => g.toString(16))
    .join(':');
  const tail = groups
    .slice(bestStart + bestLen)
    .map((g) => g.toString(16))
    .join(':');
  return `${head}::${tail}`;
}

/**
 * Convert an IPv6 address literal into its RFC 3596 `.ip6.arpa` PTR name.
 *
 * Accepts compressed (`::`), bracketed (`[...]`), zone-suffixed, and
 * embedded-IPv4 forms.
 */
export function ipv6ToPtrName(ip: string): string {
  const bytes = parseIpv6(ip);
  if (bytes !== null) {
    const nibbles = new Array<string>(32);
    for (let i = 0; i < 16; i++) {
      const b = bytes[i]!;
      nibbles[31 - i * 2] = (b >> 4).toString(16);
      nibbles[30 - i * 2] = (b & 0xf).toString(16);
    }
    return nibbles.join('.') + '.ip6.arpa';
  }
  // Fallback for callers passing unvalidated group lists.
  const stripped = stripIpv6Brackets(ip).replace(/%.*$/, '');
  const halves = stripped.split('::');
  let groups: string[];
  if (halves.length === 2) {
    const left = halves[0] ? halves[0].split(':') : [];
    const right = halves[1] ? halves[1].split(':') : [];
    const fill = Math.max(0, 8 - left.length - right.length);
    groups = [...left, ...Array(fill).fill('0'), ...right];
  } else {
    groups = stripped.split(':');
  }
  const hex = groups.map((g) => g.padStart(4, '0')).join('');
  return hex.toLowerCase().split('').reverse().join('.') + '.ip6.arpa';
}

function publicIpv4([a, b, c]: Uint8Array): boolean {
  if (a === 0 || a === 10 || a === 127) return false; // this network, private, loopback
  if (a === 100 && b! >= 64 && b! <= 127) return false; // shared address space (CGNAT)
  if (a === 169 && b === 254) return false; // link-local, cloud metadata
  if (a === 172 && b! >= 16 && b! <= 31) return false; // private
  if (a === 192 && b === 168) return false; // private
  if (a === 192 && b === 0 && c === 0) return false; // IETF protocol assignments
  if (a === 198 && (b === 18 || b === 19)) return false; // benchmarking
  return a! < 224; // multicast, reserved, broadcast
}

/**
 * Whether `address` is globally routable unicast. Unparseable text is not
 * public.
 */
export function isPublicAddress(address: string): boolean {
  const bytes = parseIp(address);
  if (bytes === null) return false;
  if (bytes.length === 4) return publicIpv4(bytes);
  const zeroPrefix = (n: number) => bytes.subarray(0, n).every((byte) => byte === 0);
  // Mapped ::ffff:a.b.c.d and IPv4-compatible ::a.b.c.d (including :: and ::1).
  if (zeroPrefix(10) && ((bytes[10] === 0xff && bytes[11] === 0xff) || zeroPrefix(12))) {
    return publicIpv4(bytes.subarray(12));
  }
  if (bytes[0] === 0 && bytes[1] === 0x64 && bytes[2] === 0xff && bytes[3] === 0x9b) {
    // Well-known NAT64 64:ff9b::/96 carries a routable IPv4 address.
    if (bytes.subarray(4, 12).every((byte) => byte === 0)) return publicIpv4(bytes.subarray(12));
    // Local-use NAT64 64:ff9b:1::/48 translates inside one network only.
    if (bytes[4] === 0 && bytes[5] === 1) return false;
  }
  // 6to4 2002::/16 carries an IPv4 address in bits 16..47.
  if (bytes[0] === 0x20 && bytes[1] === 0x02) return publicIpv4(bytes.subarray(2, 6));
  if ((bytes[0]! & 0xfe) === 0xfc) return false; // unique local fc00::/7
  if (bytes[0] === 0xfe && (bytes[1]! & 0xc0) === 0x80) return false; // link-local fe80::/10
  if (bytes[0] === 0xfe && (bytes[1]! & 0xc0) === 0xc0) return false; // site-local fec0::/10
  if (bytes[0] === 0xff) return false; // multicast
  return true;
}
