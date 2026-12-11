/** Tests for internal:net/address reachability classification. */
import { describe, it } from 'fino:test/test';
import {
  formatIPv6,
  ipv4ToInt,
  ipv6ToPtrName,
  isIpv4Literal,
  isIpv6Literal,
  isPublicAddress,
  parseIp,
  parseIpv4,
  parseIpv6,
  stripIpv6Brackets,
} from 'internal:net/address';

describe('internal:net/address', () => {
  it('strips matching IPv6 brackets without altering non-bracketed inputs', (t) => {
    t.equal(stripIpv6Brackets('[::1]'), '::1');
    t.equal(stripIpv6Brackets('[2001:db8::1]'), '2001:db8::1');
    t.equal(stripIpv6Brackets('::1'), '::1');
    t.equal(stripIpv6Brackets('[::1'), '[::1');
    t.equal(stripIpv6Brackets('example.com'), 'example.com');
  });

  it('validates IPv4 and IPv6 literals', (t) => {
    for (const ok of ['0.0.0.0', '127.0.0.1', '192.168.0.255', '255.255.255.255']) {
      t.equal(isIpv4Literal(ok), true, ok);
    }
    for (const bad of ['01.2.3.4', '1.2.3.256', '1.2.3', '1.2.3.4.5', '::1', 'localhost', '']) {
      t.equal(isIpv4Literal(bad), false, bad);
    }
    for (const ok of ['::', '::1', '[::1]', '2001:db8::1', 'fe80::1%en0', '::ffff:192.0.2.1']) {
      t.equal(isIpv6Literal(ok), true, ok);
    }
    for (const bad of [
      '127.0.0.1',
      '1::2::3',
      'gggg::1',
      '1.2.3.4::1',
      '1.2.3.4::',
      'localhost',
      '',
    ]) {
      t.equal(isIpv6Literal(bad), false, bad);
    }
  });

  it('converts IPv4 text to unsigned 32-bit integers', (t) => {
    t.equal(ipv4ToInt('0.0.0.0'), 0);
    t.equal(ipv4ToInt('127.0.0.1'), 0x7f000001);
    t.equal(ipv4ToInt('192.168.1.1'), 0xc0a80101);
    t.equal(ipv4ToInt('255.255.255.255'), 0xffffffff);
    t.equal(ipv4ToInt('256.0.0.1'), null);
    t.equal(ipv4ToInt('1.2.3'), null);
    t.equal(ipv4ToInt(''), null);
  });

  it('formats 16-byte IPv6 addresses canonically per RFC 5952', (t) => {
    t.equal(formatIPv6(parseIpv6('::')!), '::');
    t.equal(formatIPv6(parseIpv6('::1')!), '::1');
    t.equal(formatIPv6(parseIpv6('2001:0db8:0000:0000:0000:0000:0000:0001')!), '2001:db8::1');
    // RFC 5952 §4.2.2: single zero group must not be compressed.
    t.equal(formatIPv6(parseIpv6('2001:db8:0:1:1:1:1:1')!), '2001:db8:0:1:1:1:1:1');
    // RFC 5952 §4.2.3: longest zero run wins; leftmost wins on tie.
    t.equal(formatIPv6(parseIpv6('2001:0:0:1:0:0:0:1')!), '2001:0:0:1::1');
    t.equal(formatIPv6(parseIpv6('2001:db8:0:0:1:0:0:1')!), '2001:db8::1:0:0:1');
    // RFC 5952 §5: IPv4-mapped addresses use dotted-quad tail.
    t.equal(formatIPv6(parseIpv6('::ffff:192.0.2.128')!), '::ffff:192.0.2.128');
    // Truncated buffers return empty string.
    t.equal(formatIPv6(new Uint8Array(8)), '');
  });

  it('builds RFC 3596 .ip6.arpa PTR names', (t) => {
    t.equal(
      ipv6ToPtrName('::1'),
      '1.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.ip6.arpa',
    );
    t.equal(
      ipv6ToPtrName('2001:db8::567:89ab'),
      'b.a.9.8.7.6.5.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.8.b.d.0.1.0.0.2.ip6.arpa',
    );
    t.equal(
      ipv6ToPtrName('[fe80::1%en0]'),
      '1.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.8.e.f.ip6.arpa',
    );
  });

  it('parses IPv4 and IPv6 forms', (t) => {
    t.deepEqual([...parseIpv4('10.20.30.40')!], [10, 20, 30, 40]);
    t.deepEqual([...parseIp('192.0.2.1')!], [192, 0, 2, 1]);
    t.deepEqual([...parseIp('::1')!], [...new Array(15).fill(0), 1]);
    t.deepEqual([...parseIp('::ffff:10.0.0.1')!].slice(10), [0xff, 0xff, 10, 0, 0, 1]);
    t.deepEqual([...parseIp('[fe80::1%en0]')!].slice(0, 2), [0xfe, 0x80]);
    for (const bad of ['1.2.3', '1.2.3.256', '01234::', '1::2::3', 'x', '', '1:2:3:4:5:6:7:8:9']) {
      t.equal(parseIp(bad), null, bad);
    }
  });

  it('accepts globally routable unicast', (t) => {
    for (const ip of ['93.184.216.34', '8.8.8.8', '2606:4700:4700::1111', '2002:5db8:d822::1']) {
      t.equal(isPublicAddress(ip), true, ip);
    }
  });

  it('rejects loopback, private, link-local, metadata, multicast, and embedded forms', (t) => {
    for (const ip of [
      '127.0.0.1',
      '0.0.0.0',
      '10.1.2.3',
      '172.16.0.1',
      '172.31.255.255',
      '192.168.1.1',
      '100.64.0.1',
      '169.254.169.254',
      '198.18.0.1',
      '224.0.0.1',
      '255.255.255.255',
      '::',
      '::1',
      '::ffff:127.0.0.1',
      '::ffff:169.254.169.254',
      '::127.0.0.1',
      '64:ff9b::a9fe:a9fe',
      '64:ff9b:1::808:808',
      '64:ff9b:1:ffff::1',
      '2002:7f00:1::1',
      'fc00::1',
      'fd00:ec2::254',
      'fe80::1',
      'fec0::1',
      'ff02::1',
      'not-an-ip',
    ]) {
      t.equal(isPublicAddress(ip), false, ip);
    }
  });
});
