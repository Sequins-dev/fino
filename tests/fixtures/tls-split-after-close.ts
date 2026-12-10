// Reads from and writes to the split halves of a TlsSocket after the socket
// itself was closed. close() frees the shared SSL object, so the halves must
// report EOF and a write error instead of passing the freed pointer to
// OpenSSL. The parent runs this with malloc scribbling enabled, which turns
// such a use-after-free into a crash instead of silent stale reads.
import { TlsSocket, createTlsServerContext } from 'fino:net/tls';
import { Socket } from 'fino:net/socket';
import { argv } from 'fino:process';

const [cert, key] = [argv.at(-2)!, argv.at(-1)!];
const context = createTlsServerContext({ cert, key });
const listener = Socket.listen({ family: 'ipv4', ip: '127.0.0.1', port: 0 });
const port = (listener.address as { port: number }).port;
const served = (async () => {
  const tcp = await listener.accept();
  const peer = await TlsSocket.accept(tcp!.fd, context.ctx);
  const [, writer] = peer.split();
  await writer.write(new TextEncoder().encode('hello'));
  await writer.flush();
  return peer;
})();
const client = await TlsSocket.connect(
  { family: 'ipv4', ip: '127.0.0.1', port },
  { hostname: 'localhost', rejectUnauthorized: false },
);
const [reader, writer] = client.split();
const first = await reader.read();
const text = first.done ? '' : new TextDecoder().decode(first.value);
client.close();
const afterClose = await reader.read();
let writeError = 'none';
try {
  await writer.write(new TextEncoder().encode('late'));
  await writer.flush();
} catch (error) {
  writeError = (error as Error).message;
}
console.log(`${text} done=${afterClose.done} write=${writeError}`);
(await served).close();
listener.close();
