// Serves HTTP/3 on an ephemeral port, prints the port, and answers every
// request with a body larger than HttpClient's read-ahead window that never
// finishes. The parent kills this process so the connection vanishes without
// a CONNECTION_CLOSE, leaving only the QUIC idle timeout to notice.
import { serveHttp } from 'fino:net/http/server';
import { argv } from 'fino:process';

const [cert, key] = [argv.at(-2)!, argv.at(-1)!];
for (let attempt = 0; ; attempt++) {
  const server = serveHttp(
    { port: 0, hostname: '127.0.0.1', tls: { cert, key }, h3: true } as never,
    (() =>
      new Response({
        [Symbol.asyncIterator]: async function* () {
          yield new Uint8Array(256 * 1024);
          await new Promise(() => {});
        },
      } as never)) as never,
  );
  try {
    await (server as unknown as { ready: Promise<void> }).ready;
    console.log(`port ${server.port}`);
    break;
  } catch (error) {
    await server.close();
    // The UDP port may already be taken for the TCP port picked.
    if (attempt >= 4 || !/address already in use/i.test(String(error))) throw error;
  }
}
await new Promise(() => {});
