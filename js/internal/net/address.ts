/**
 * internal:net/address — classify IP address text by reachability.
 *
 * `parseIp()` turns IPv4 dotted-quad or IPv6 text (with `::` compression, an
 * embedded IPv4 tail, or a `%zone` suffix) into its 4 or 16 bytes.
 * `isPublicAddress()` reports whether an address is globally routable
 * unicast, which callers use to keep requests made on behalf of untrusted
 * code away from loopback, private networks, link-local services such as
 * cloud metadata endpoints (`169.254.169.254`, `fd00:ec2::254`), and
 * multicast. IPv6 forms that carry an IPv4 address (mapped `::ffff:a.b.c.d`,
 * IPv4-compatible `::a.b.c.d`, NAT64 `64:ff9b::/96`, and 6to4 `2002::/16`) are
 * judged by the IPv4 address they carry. Local-use NAT64 `64:ff9b:1::/48`
 * (RFC 8215) only exists inside a network, so it is never public.
 *
 * ```ts no_run
 * import { isPublicAddress } from 'internal:net/address';
 *
 * isPublicAddress('93.184.216.34'); // true
 * isPublicAddress('::ffff:127.0.0.1'); // false
 * ```
 *
 * @internal
 */

/** Parse IPv4 or IPv6 text into 4 or 16 bytes, or `null` when it is neither. */
export function parseIp(text: string): Uint8Array | null {
  return text.includes(':') ? parseIpv6(text) : parseIpv4(text);
}

function parseIpv4(text: string): Uint8Array | null {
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

function parseIpv6(input: string): Uint8Array | null {
  const text = input.replace(/^\[|\]$/g, '').replace(/%.*$/, '');
  const halves = text.split('::');
  if (halves.length > 2) return null;
  const groups = (half: string): number[] | null => {
    if (half === '') return [];
    const out: number[] = [];
    const pieces = half.split(':');
    for (let i = 0; i < pieces.length; i++) {
      const piece = pieces[i]!;
      if (i === pieces.length - 1 && piece.includes('.')) {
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
  const head = groups(halves[0]!);
  const tail = halves.length === 2 ? groups(halves[1]!) : [];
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
