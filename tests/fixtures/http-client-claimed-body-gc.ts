// Run with FINO_ALLOW_NATIVES_SYNTAX=1 so it can force garbage collection.
// Keeps only a response's body iterator, or the Response from
// toFetchResponse(), drops the HttpResponse, and collects garbage between
// chunks. The body must keep streaming: something can still read it.
import { HttpClient } from 'fino:net/http/client';
import { serveHttp } from 'fino:net/http/server';
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const collect = new Function('%CollectGarbage(0)') as () => void;

const server = serveHttp(
  { port: 0 },
  (async () =>
    new Response({
      [Symbol.asyncIterator]: async function* () {
        for (let i = 0; i < 5; i++) {
          yield new TextEncoder().encode(`c${i};`);
          await sleep(30);
        }
      },
    } as never)) as never,
);
const client = new HttpClient({
  baseUrl: `http://127.0.0.1:${server.port}`,
  timeouts: { unreadBodyTimeoutMs: Infinity },
});

async function claimBody(style: string): Promise<AsyncIterable<Uint8Array>> {
  const response = await client.request('/');
  if (style === 'fetch') return response.toFetchResponse().body as never;
  return response.body!;
}

for (const style of ['body', 'fetch']) {
  const body = await claimBody(style);
  collect();
  let text = '';
  try {
    for await (const chunk of body) {
      text += new TextDecoder().decode(chunk);
      collect();
      await sleep(20);
      collect();
    }
    console.log(`${style} ok ${text}`);
  } catch (error) {
    console.log(`${style} failed after "${text}": ${String(error)}`);
  }
}
await client.close();
await server.close();
