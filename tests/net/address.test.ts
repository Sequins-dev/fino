/** Tests for internal:net/address reachability classification. */
import { describe, it } from 'fino:test/test';
import { isPublicAddress, parseIp } from 'internal:net/address';

describe('internal:net/address', () => {
  it('parses IPv4 and IPv6 forms', (t) => {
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
