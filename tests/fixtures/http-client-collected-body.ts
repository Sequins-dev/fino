// Run with FINO_ALLOW_NATIVES_SYNTAX=1 so it can force garbage collection.
// Drops an HttpResponse whose stalled body holds the only connection slot
// (with the unread-body timeout disabled), collects garbage, and prints
// whether a queued request then proceeds.
import { HttpClient } from 'fino:net/http/client';
import { serveHttp } from 'fino:net/http/server';
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

const collect = new Function('%CollectGarbage(0)') as () => void;
const gate = Promise.withResolvers<void>();
const server = serveHttp({ port: 0 }, (async (request: Request) => {
  if (new URL(request.url).pathname === '/queued') return new Response('ok');
  return new Response({
    [Symbol.asyncIterator]: async function* () {
      yield new TextEncoder().encode('first');
      await gate.promise;
    },
  } as never);
}) as never);
const client = new HttpClient({
  baseUrl: `http://127.0.0.1:${server.port}`,
  connections: 1,
  timeouts: { unreadBodyTimeoutMs: Infinity },
});
const session = await client.session('/');

async function dropUnreadResponse(): Promise<void> {
  const response = await session.request({ path: '/stalled' });
  console.log(`dropped ${response.status}`);
}

await dropUnreadResponse();
let proceeded = false;
const queued = session.request({ path: '/queued' }).then(async (response) => {
  proceeded = (await response.text()) === 'ok';
});
for (let i = 0; i < 20 && !proceeded; i++) {
  collect();
  await sleep(50);
}
let timer = 0;
const bound = new Promise<void>((resolve) => {
  timer = setTimeout(resolve, 5_000);
});
await Promise.race([queued, bound]);
clearTimeout(timer);
console.log(proceeded ? 'queued request proceeded' : 'queued request stayed stranded');
gate.resolve();
await client.close();
await server.close();
