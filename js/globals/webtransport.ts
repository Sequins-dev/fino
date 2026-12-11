/**
 * WebTransport global constructors.
 *
 * The WebTransport slice of the globals barrel. It re-exports the public
 * WebTransport surface from `fino:net/http/webtransport` so that runtime
 * bootstrap can install `WebTransport`, `WebTransportError`,
 * `WebTransportDatagramDuplexStream`, `WebTransportSendStream`,
 * `WebTransportReceiveStream`, and `WebTransportBidirectionalStream` as
 * constructors on `globalThis`. That installation lets browser-style code
 * reference these constructors and prototypes without an explicit import,
 * matching the W3C object model.
 *
 * This module contains no logic of its own — every behavior (session setup over
 * HTTP/3, datagrams, streams, error types, certificate pinning, statistics)
 * lives in `fino:net/http/webtransport`. The runtime classes are re-exported
 * as values for global registration, while the dictionary and statistics shapes
 * (`WebTransportOptions`, `WebTransportCloseInfo`, `WebTransportHash`,
 * `WebTransportErrorOptions`, `WebTransportErrorSource`, and stats types) are
 * re-exported as types for TypeScript consumers.
 *
 * Application code should not import this module by name. Use the installed
 * globals directly, or import from `fino:net/http/webtransport` when you want an
 * explicit dependency and access to the full type surface. The HTTP/3 driver
 * wiring helpers in that module are `@internal` and are deliberately not
 * re-exported here.
 *
 * WebTransport API: https://w3c.github.io/webtransport/
 *
 * ```ts no_run
 * // Bootstrap installs these as globals; no import is needed at the call site.
 * const transport = new WebTransport('https://example.test/session');
 * await transport.ready;
 *
 * const writer = transport.datagrams.createWritable().getWriter();
 * await writer.write(new Uint8Array([1, 2, 3]));
 * writer.releaseLock();
 *
 * transport.close({ closeCode: 0, reason: 'done' });
 * ```
 */
export {
  WebTransport,
  WebTransportBidirectionalStream,
  WebTransportDatagramDuplexStream,
  WebTransportError,
  WebTransportReceiveStream,
  WebTransportSendStream,
  type WebTransportCloseInfo,
  type WebTransportErrorOptions,
  type WebTransportErrorSource,
  type WebTransportHash,
  type WebTransportOptions,
  type WebTransportReceiveStreamStats,
  type WebTransportSendStreamStats,
  type WebTransportStats,
} from '../net/http/webtransport.ts';
