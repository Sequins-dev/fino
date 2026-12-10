/**
 * internal:parent-rpc — child-Realm singleton RPC channel to parent Facades.
 *
 * Thin wrapper over the default `RpcClient` from `internal:realm/rpc`,
 * preserving the module-level function surface imported by generated and custom
 * Facade modules (`call`, `callStream`, `callSink`, `WriteSink`) and
 * deterministic-effects hooks (`_installResponseDelay`, `outstandingCalls`).
 *
 * Responses arrive through `_addControlHandler()` attached to the child's
 * `realmPort` — `internal:realm/transport-port` has no dependency on this
 * module.
 *
 * @internal
 */
import { RpcClient, WriteSink, type ControllablePort } from 'internal:realm/rpc';

export { WriteSink };

const defaultClient = new RpcClient();

/**
 * Bind the default child RPC client to `port` so incoming RPC response and
 * stream control frames settle pending calls.
 *
 * @internal
 */
export function attachParentRpcPort(port: ControllablePort): () => void {
  return defaultClient.attach(port);
}

/** Install child-side scheduling for settled Facade responses. @internal */
export function _installResponseDelay(delay: (() => Promise<void>) | null): void {
  defaultClient.installResponseDelay(delay);
}

/** Return scalar and sink calls still awaiting a parent response. @internal */
export function outstandingCalls(): number {
  return defaultClient.outstandingCalls();
}

/** Make a scalar RPC call to the parent's registered Facade handler. */
export function call(specifier: string, method: string, args: unknown[]): Promise<unknown> {
  return defaultClient.call(specifier, method, args);
}

/** Settle a pending scalar call (or fall through to a pending sink). @internal */
export function resolveRpc(reqId: number, result: unknown): boolean {
  return defaultClient.resolveRpc(reqId, result);
}

/** Reject a pending scalar call (or fall through to a pending sink). @internal */
export function rejectRpc(reqId: number, error: string): boolean {
  return defaultClient.rejectRpc(reqId, error);
}

/** Make a streaming (parent-to-child) RPC call. */
export function callStream(
  specifier: string,
  method: string,
  args: unknown[],
): AsyncIterable<unknown> {
  return defaultClient.callStream(specifier, method, args);
}

/** Deliver a chunk to a pending streaming call. @internal */
export function pushChunk(reqId: number, chunk: unknown): void {
  defaultClient.pushChunk(reqId, chunk);
}

/** Signal end-of-stream for a pending streaming call. @internal */
export function endStream(reqId: number): void {
  defaultClient.endStream(reqId);
}

/** Signal an error on a pending streaming call. @internal */
export function errStream(reqId: number, error: string): void {
  defaultClient.errStream(reqId, error);
}

/** Open a write-stream (child-to-parent) RPC call. */
export function callSink(specifier: string, method: string, args: unknown[]): WriteSink {
  return defaultClient.callSink(specifier, method, args);
}

/** Settle a pending write sink with a value. @internal */
export function resolveSink(reqId: number, result: unknown): boolean {
  return defaultClient.resolveSink(reqId, result);
}

/** Reject a pending write sink with an error string. @internal */
export function rejectSink(reqId: number, error: string): boolean {
  return defaultClient.rejectSink(reqId, error);
}
