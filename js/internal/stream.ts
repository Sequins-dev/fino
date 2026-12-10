/**
 * internal:stream — channel-backed readers, writers, and byte I/O endpoints.
 *
 * Pure-JS stream primitives (`Reader`, `BytesReader`, `BufferedBytesReader`,
 * `Writer`, `BytesWriter`, `BufferedBytesWriter`, `BytesChannel`,
 * `BufferedBytesChannel`, `UnboundedBytesChannel`, `Channel`,
 * `UnboundedChannel`, `ReadAhead`, and `bytesIterable`) live in
 * `internal:stream/core`. POSIX file-descriptor adapters (`FdReader`,
 * `FdWriter`) live in `internal:stream/fd`. This module re-exports both for
 * backwards compatibility with existing `internal:stream` and `fino:stream`
 * consumers.
 *
 * ```ts no_run
 * import { BufferedBytesReader } from 'fino:stream';
 * console.log(typeof BufferedBytesReader.over);
 * ```
 *
 * @internal
 */
export {
  BufferedBytesChannel,
  BufferedBytesChannelState,
  BufferedBytesReader,
  BufferedBytesWriter,
  BytesChannel,
  BytesChannelState,
  BytesReader,
  BytesWriter,
  Channel,
  ChannelCancelledError,
  ReadAhead,
  Reader,
  UnboundedBytesChannel,
  UnboundedBytesChannelState,
  UnboundedChannel,
  Writer,
  bytesIterable,
} from './stream/core.ts';
export type {
  BytesReadableState,
  BytesReadOptions,
  BytesWritableState,
  ChannelOperationOptions,
  ChannelOptions,
  ReadAheadOptions,
  ReadAheadSource,
  ReadableState,
  ReaderCloseCallback,
  ReadResult,
  WritableState,
  WriterCloseCallback,
} from './stream/core.ts';
export { FdReader, FdWriter } from './stream/fd.ts';
export type { FdWriterIo } from './stream/fd.ts';
