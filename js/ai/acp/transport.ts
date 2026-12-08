/**
 * internal:ai/acp/transport — ACP newline-delimited JSON over process stdio.
 *
 * ACP's stdio framing is the generic newline-delimited JSON-RPC carrier from
 * `fino:jsonrpc/transport`, so this module only binds `streamTransport()` to
 * this process's stdin and stdout. JSON-RPC and ACP lifecycle policy remain in
 * their respective layers.
 */
import { stdin, stdout } from 'fino:process';
import { streamTransport } from 'fino:jsonrpc/transport';
import type { DisposableTransport } from 'fino:jsonrpc/transport';

/**
 * Create ACP newline-delimited JSON over process stdio.
 *
 * Writes are serialized and flushed; `close()` stops reading stdin and leaves
 * stdout open. Reserve stdout for ACP traffic — diagnostics go to stderr.
 */
export function acpStdioTransport(): DisposableTransport {
  return streamTransport({ input: stdin(), output: stdout(), close: 'input' });
}
