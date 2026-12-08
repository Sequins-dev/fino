/**
 * Realm fixture — a JSON-RPC peer over this Realm's own port.
 *
 * Serves `add`, whose result is doubled by calling the parent's `double`, so a
 * single parent call proves both directions of the transport, and `hang`, which
 * never answers.
 */
import { JsonRpcPeer, JsonRpcService } from 'fino:jsonrpc';
import { messageTransport } from 'fino:jsonrpc/transport';
import { port } from 'fino:realm/self';

if (port === undefined) throw new Error('jsonrpc-realm-peer: expected a port');
const service = new JsonRpcService();
// The port belongs to the Realm, not this peer, so closing the peer keeps it.
const peer = new JsonRpcPeer(messageTransport(port, { closeEndpoint: false }), service, {
  context: 'child',
});
service.method('add').handle(async (params, ctx) => {
  const { a, b } = params as { a: number; b: number };
  const doubled = (await peer.call('double', { value: a + b })) as number;
  return { doubled, context: ctx.context };
});
// Never answers, so the parent can observe what happens when the Realm dies.
service.method('hang').handle(() => new Promise<never>(() => {}));
await peer.notify('ready');
await new Promise<void>(() => {});
