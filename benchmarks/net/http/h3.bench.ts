/**
 * Benchmarks for HTTP/3 header/capsule/datagram framing and loopback transport.
 *
 * Run with: ./target/release/fino bench benchmarks/net/http/h3.bench.ts
 */
import {
  fetch as h3Fetch,
  h3Available,
  requireH3,
  serve as h3Serve,
} from '../../../js/net/http/h3.ts';
import {
  Http3CapsuleParser,
  decodeHttpDatagram,
  decodeQuicVarint,
  encodeCloseWebTransportSessionCapsule,
  encodeHttpDatagram,
  encodeQuicVarint,
} from 'internal:net/http/h3/webtransport';
import { buildNvArray } from 'internal:ffi/marshal';
import { quicAvailable } from 'fino:net/quic';
import { bench } from 'fino:bench';

const CERT_PATH = new URL('../../../tests/net/fixtures/test.crt', import.meta.url).pathname;
const KEY_PATH = new URL('../../../tests/net/fixtures/test.key', import.meta.url).pathname;

const H3_HEADERS: [string, string][] = [
  [':method', 'GET'],
  [':scheme', 'https'],
  [':authority', 'localhost'],
  [':path', '/api/v1/stream'],
  ['accept', 'application/json'],
  ['user-agent', 'fino-h3-bench'],
];

const DATAGRAM_PAYLOAD = new Uint8Array(1024).fill(0x55);
const ENCODED_DATAGRAM = encodeHttpDatagram(4, DATAGRAM_PAYLOAD);
const CAPSULE_BYTES = encodeCloseWebTransportSessionCapsule(0, 'normal close');

bench('net/http h3 framing & capability', (b) => {
  b.measure('buildNvArray (6 H3 headers)', () => buildNvArray(H3_HEADERS));

  b.measure('encodeQuicVarint + decodeQuicVarint', () => {
    const encoded = encodeQuicVarint(1073741823);
    return decodeQuicVarint(encoded, 0);
  });

  b.measure('encodeHttpDatagram (1KiB)', () => encodeHttpDatagram(4, DATAGRAM_PAYLOAD));
  b.measure('decodeHttpDatagram (1KiB)', () => decodeHttpDatagram(ENCODED_DATAGRAM));

  b.measure('Http3CapsuleParser parse close capsule', () => {
    const parser = new Http3CapsuleParser();
    return parser.push(CAPSULE_BYTES);
  });

  b.measure('requireH3 unavailable failure path', () => {
    if (h3Available) {
      void requireH3();
      return;
    }
    try {
      requireH3();
      throw new Error('requireH3 unexpectedly succeeded while unavailable');
    } catch (err) {
      if (String((err as Error).message ?? err).includes('unexpectedly succeeded')) throw err;
    }
  });
});

if (!quicAvailable || !h3Available) {
  console.log('SKIP: QUIC/HTTP/3 libraries not found; H3 loopback benchmarks were not registered');
} else {
  bench('net/http h3 loopback', (b) => {
    b.measure('H3 GET JSON', {
      async setup() {
        const server = await h3Serve(
          {
            port: 0,
            hostname: '127.0.0.1',
            certificateFile: CERT_PATH,
            privateKeyFile: KEY_PATH,
          },
          () =>
            new Response('{"ok":true,"proto":"h3"}', {
              headers: { 'content-type': 'application/json' },
            }),
        );
        return { server, url: `https://127.0.0.1:${server.port}/ping` };
      },
      async fn({ url }) {
        const res = await h3Fetch(url, { quic: { verifyPeer: false } });
        await res.text();
      },
      async teardown({ server }) {
        await server.close();
      },
    });
  });
}
