/**
 * Benchmarks for fino:net/http/websocket and RFC 6455 wire framing.
 *
 * Covers `maskInPlace`, `encodeFrame` (64B–64KiB masked/unmasked),
 * `permessage-deflate` raw deflate/inflate, and loopback WebSocket echo.
 *
 * Run with: ./target/release/fino bench benchmarks/net/http/websocket.bench.ts
 */
import { Response } from 'internal:net/http/wire';
import { CloseEvent, ErrorEvent, MessageEvent, WebSocketConnection } from 'fino:net/http/websocket';
import { serve } from 'fino:net/http/server';
import { OP_BINARY, OP_TEXT, encodeFrame, maskInPlace } from 'internal:net/http/ws-codec';
import {
  ZlibRawMessageInflater,
  zlibDeflateRawMessage,
} from '../../../js/internal/compress/zlib.ts';
import { bench } from 'fino:bench';

const MASK_KEY = new Uint8Array([0x37, 0xfa, 0x21, 0x3d]);
const PAYLOAD_64B = new Uint8Array(64).fill(0x61);
const PAYLOAD_4K = new Uint8Array(4096).fill(0x62);
const PAYLOAD_64K = new Uint8Array(65536).fill(0x63);
const DEFLATE_SRC_4K = new TextEncoder().encode(
  '{"event":"tick","price":123.45,"vol":99}\n'.repeat(100),
);
const DEFLATED_4K = zlibDeflateRawMessage(DEFLATE_SRC_4K);
const WS_TEXT_MSG = '{"type":"ping","seq":42,"payload":"hello-websocket-benchmark"}';

bench('net/http websocket codec', (b) => {
  const maskBuf4k = new Uint8Array(4096).fill(0x5a);
  const maskBuf64k = new Uint8Array(65536).fill(0x5a);

  b.measure('event & connection construction', () => {
    new CloseEvent('close', { code: 1000, reason: 'normal' });
    new ErrorEvent('error', { error: new Error('boom') });
    return new WebSocketConnection();
  });

  b.measure('maskInPlace 4KiB', () => maskInPlace(maskBuf4k, MASK_KEY));
  b.measure('maskInPlace 64KiB', () => maskInPlace(maskBuf64k, MASK_KEY));

  b.measure('encodeFrame 64B masked', () =>
    encodeFrame(OP_TEXT, PAYLOAD_64B, true, true, 0, MASK_KEY),
  );
  b.measure('encodeFrame 4KiB unmasked', () => encodeFrame(OP_BINARY, PAYLOAD_4K, false));
  b.measure('encodeFrame 4KiB masked', () =>
    encodeFrame(OP_BINARY, PAYLOAD_4K, true, true, 0, MASK_KEY),
  );
  b.measure('encodeFrame 64KiB masked', () =>
    encodeFrame(OP_BINARY, PAYLOAD_64K, true, true, 0, MASK_KEY),
  );

  b.measure('permessage-deflate deflate 4KiB', () => zlibDeflateRawMessage(DEFLATE_SRC_4K));
  b.measure('permessage-deflate inflate 4KiB', {
    setup: () => new ZlibRawMessageInflater(),
    fn: (inflater) => inflater.inflateMessage(DEFLATED_4K),
    teardown: (inflater) => inflater.close(),
  });
});

bench('net/http websocket loopback echo', (b) => {
  b.measure('WS text echo round trip', {
    async setup() {
      const server = serve({ port: 0, hostname: '127.0.0.1' }, async (incoming) => {
        if (incoming.kind === 'websocket') {
          const ws = await incoming.accept();
          ws.addEventListener('message', (ev) => {
            const data = (ev as MessageEvent).data;
            if (typeof data === 'string' || data instanceof Uint8Array) {
              void ws.send(data);
            }
          });
          return;
        }
        await incoming.reject(new Response('not ws', { status: 400 }));
      });
      await server.ready;

      const client = WebSocketConnection.connect(`ws://127.0.0.1:${server.port}/echo`);
      await new Promise<void>((resolve, reject) => {
        client.addEventListener('open', () => resolve(), { once: true });
        client.addEventListener('error', (e) => reject(e), { once: true });
      });

      let resolveEcho: ((data: unknown) => void) | null = null;
      client.addEventListener('message', (ev) => {
        const r = resolveEcho;
        resolveEcho = null;
        if (r) r((ev as MessageEvent).data);
      });

      const echo = (msg: string | Uint8Array): Promise<unknown> =>
        new Promise((resolve) => {
          resolveEcho = resolve;
          void client.send(msg);
        });

      await echo('warmup');
      return { server, client, echo };
    },
    async fn({ echo }) {
      const reply = await echo(WS_TEXT_MSG);
      if (reply !== WS_TEXT_MSG) throw new Error('unexpected WS text echo');
    },
    async teardown({ server, client }) {
      await client.close(1000, 'bench done').catch(() => {});
      await server.close();
    },
  });

  b.measure('WS 64KiB binary echo round trip', {
    async setup() {
      const server = serve({ port: 0, hostname: '127.0.0.1' }, async (incoming) => {
        if (incoming.kind === 'websocket') {
          const ws = await incoming.accept();
          ws.addEventListener('message', (ev) => {
            const data = (ev as MessageEvent).data;
            if (typeof data === 'string' || data instanceof Uint8Array) {
              void ws.send(data);
            }
          });
          return;
        }
        await incoming.reject(new Response('not ws', { status: 400 }));
      });
      await server.ready;

      const client = WebSocketConnection.connect(`ws://127.0.0.1:${server.port}/echo`);
      await new Promise<void>((resolve, reject) => {
        client.addEventListener('open', () => resolve(), { once: true });
        client.addEventListener('error', (e) => reject(e), { once: true });
      });

      let resolveEcho: ((data: unknown) => void) | null = null;
      client.addEventListener('message', (ev) => {
        const r = resolveEcho;
        resolveEcho = null;
        if (r) r((ev as MessageEvent).data);
      });

      const echo = (msg: Uint8Array): Promise<Uint8Array> =>
        new Promise((resolve) => {
          resolveEcho = (d) => resolve(d as Uint8Array);
          void client.send(msg);
        });

      await echo(PAYLOAD_64B);
      return { server, client, echo };
    },
    async fn({ echo }) {
      const reply = await echo(PAYLOAD_64K);
      if (reply.byteLength !== PAYLOAD_64K.byteLength) throw new Error('short WS binary echo');
    },
    async teardown({ server, client }) {
      await client.close(1000, 'bench done').catch(() => {});
      await server.close();
    },
  });
});
