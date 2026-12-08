/**
 * Benchmarks for the HTTP/2 and HTTP/3 body queue (an adapter over the shared
 * `fino:stream` Channel) and the QUIC accept-queue pattern (`trySend`/`take`).
 *
 * Run with: ./target/release/fino bench benchmarks/net/http/body-queue.bench.ts
 */
import { bench } from 'fino:bench';
import { HttpBodyQueue } from 'internal:net/http/stream';
import { Channel } from 'fino:stream';

const CHUNKS = 1000;
const chunk = new Uint8Array(1024);

bench('http body queue', (b) => {
  b.measure('HttpBodyQueue buffered 1k chunks', async () => {
    const body = new HttpBodyQueue();
    for (let i = 0; i < CHUNKS; i++) body.push(chunk);
    body.close();
    let n = 0;
    for await (const c of body) n += c.byteLength;
    return n;
  });
  b.measure('HttpBodyQueue hand-off 1k chunks', async () => {
    const body = new HttpBodyQueue();
    const it = body[Symbol.asyncIterator]();
    let n = 0;
    for (let i = 0; i < CHUNKS; i++) {
      const next = it.next();
      body.push(chunk);
      n += (await next).value!.byteLength;
    }
    return n;
  });
  b.measure('QUIC accept queue buffered 1k', async () => {
    const queue = new Channel<number>({ highWaterMark: Infinity });
    for (let i = 0; i < CHUNKS; i++) queue.trySend(i);
    let n = 0;
    for (let i = 0; i < CHUNKS; i++) n += await queue.take();
    return n;
  });
  b.measure('QUIC accept queue hand-off 1k', async () => {
    const queue = new Channel<number>({ highWaterMark: Infinity });
    let n = 0;
    for (let i = 0; i < CHUNKS; i++) {
      const next = queue.take();
      queue.trySend(i);
      n += await next;
    }
    return n;
  });
});
