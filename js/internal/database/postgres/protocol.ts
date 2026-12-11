/**
 * internal:database/postgres/protocol — PostgreSQL protocol v3 codecs.
 *
 * Pure, stateless codecs for the PostgreSQL frontend/backend wire protocol
 * (version 3.0). Each `encode*` function returns one complete, ready-to-write
 * frame as a `Uint8Array` — a tag byte (for messages that have one) followed
 * by a big-endian length and the body — and `decodeBackendMessage` turns one
 * complete backend frame into a `BackendMessage` discriminated union.
 *
 * The module does no I/O and holds no connection state. Framing the inbound
 * byte stream — reading the tag and four-byte length, then waiting for the
 * full body — is the caller's job. `fino:database/postgres` layers connection
 * management, authentication, and query execution on top of these codecs;
 * use this module directly only when building protocol-level tooling such as
 * proxies or test harnesses.
 *
 * Result columns travel in text format and `DataRow` values come back as raw
 * bytes for the caller to decode (`decodeByteaText` handles `bytea`).
 * Parameters default to text; `encodeBind` accepts per-parameter format
 * codes so binary values such as `bytea` can be sent verbatim.
 *
 * ```ts no_run
 * import {
 *   encodeStartupMessage,
 *   encodeQuery,
 *   decodeBackendMessage,
 * } from 'internal:database/postgres/protocol';
 *
 * socket.write(encodeStartupMessage({ user: 'ada', database: 'app' }));
 * socket.write(encodeQuery('SELECT now()'));
 *
 * // The caller splits the inbound stream into complete frames.
 * const message = decodeBackendMessage(frame);
 * if (message.type === 'DataRow') {
 *   console.log(message.values);
 * }
 * ```
 *
 * PostgreSQL Frontend/Backend Protocol:
 * https://www.postgresql.org/docs/current/protocol.html
 *
 * @internal
 */
import { ByteReader, ByteWriter } from 'fino:bytes/cursor';
const EMPTY_BYTES = new Uint8Array(0);
const SYNC_FRAME = new Uint8Array([0x53, 0, 0, 0, 4]);
const FLUSH_FRAME = new Uint8Array([0x48, 0, 0, 0, 4]);
const TERMINATE_FRAME = new Uint8Array([0x58, 0, 0, 0, 4]);
const COPY_DONE_FRAME = new Uint8Array([0x63, 0, 0, 0, 4]);
const SSL_REQUEST_FRAME = new Uint8Array([0, 0, 0, 8, 0x04, 0xd2, 0x16, 0x2f]);

function writeCString(writer: ByteWriter, value: string): void {
  if (value.length > 0) writer.writeUtf8(value);
  writer.writeUint8(0);
}

function beginFrame(writer: ByteWriter, tagByte: number): number {
  writer.writeUint8(tagByte);
  const lengthAt = writer.length;
  writer.writeUint32(0);
  return lengthAt;
}

function endFrame(writer: ByteWriter, lengthAt: number): void {
  writer.setUint32(lengthAt, writer.length - lengthAt);
}

/** Append a Parse frame directly into a reusable `ByteWriter`. */
export function writeParse(
  writer: ByteWriter,
  statement: string,
  query: string,
  typeOids: readonly number[] = [],
): void {
  const at = beginFrame(writer, 0x50); // 'P'
  writeCString(writer, statement);
  writeCString(writer, query);
  writer.writeInt16(typeOids.length);
  for (let i = 0; i < typeOids.length; i++) writer.writeInt32(typeOids[i]!);
  endFrame(writer, at);
}

/** Append a Describe frame directly into a reusable `ByteWriter`. */
export function writeDescribe(writer: ByteWriter, kind: 'statement' | 'portal', name = ''): void {
  const at = beginFrame(writer, 0x44); // 'D'
  writer.writeUint8(kind === 'statement' ? 0x53 : 0x50);
  writeCString(writer, name);
  endFrame(writer, at);
}

/** Append a Bind frame directly into a reusable `ByteWriter`. */
export function writeBind(
  writer: ByteWriter,
  portal: string,
  statement: string,
  values: ReadonlyArray<string | Uint8Array | null>,
  paramFormats: readonly number[] = [],
): void {
  const at = beginFrame(writer, 0x42); // 'B'
  writeCString(writer, portal);
  writeCString(writer, statement);
  writer.writeInt16(paramFormats.length);
  for (let i = 0; i < paramFormats.length; i++) writer.writeInt16(paramFormats[i]!);
  writer.writeInt16(values.length);
  for (let i = 0; i < values.length; i++) {
    const value = values[i]!;
    if (value === null) {
      writer.writeInt32(-1);
    } else if (typeof value === 'string') {
      const lenAt = writer.length;
      writer.writeInt32(0);
      const written = value.length > 0 ? writer.writeUtf8(value) : 0;
      writer.setUint32(lenAt, written);
    } else {
      writer.writeInt32(value.byteLength);
      if (value.byteLength > 0) writer.writeBytes(value);
    }
  }
  writer.writeInt16(0);
  endFrame(writer, at);
}

/** Append an Execute frame directly into a reusable `ByteWriter`. */
export function writeExecute(writer: ByteWriter, portal = '', maxRows = 0): void {
  const at = beginFrame(writer, 0x45); // 'E'
  writeCString(writer, portal);
  writer.writeInt32(maxRows);
  endFrame(writer, at);
}

/** Append a Sync frame directly into a reusable `ByteWriter`. */
export function writeSync(writer: ByteWriter): void {
  writer.writeBytes(SYNC_FRAME);
}

/** Append a Close frame directly into a reusable `ByteWriter`. */
export function writeClose(writer: ByteWriter, kind: 'statement' | 'portal', name = ''): void {
  const at = beginFrame(writer, 0x43); // 'C'
  writer.writeUint8(kind === 'statement' ? 0x53 : 0x50);
  writeCString(writer, name);
  endFrame(writer, at);
}

/** Append a simple Query frame directly into a reusable `ByteWriter`. */
export function writeQuery(writer: ByteWriter, query: string): void {
  const at = beginFrame(writer, 0x51); // 'Q'
  writeCString(writer, query);
  endFrame(writer, at);
}
/**
 * Encodes the StartupMessage that opens every connection.
 *
 * The frame carries protocol version 3.0 followed by NUL-terminated
 * name/value pairs and a final terminator byte. The server requires `user`;
 * `database`, `application_name`, and other run-time settings are optional.
 * As a startup-phase message it has no tag byte — just the length and body —
 * so it may only be sent as the first message on a connection (or right
 * after a TLS handshake negotiated via `encodeSSLRequest`).
 *
 * ```ts no_run
 * import { encodeStartupMessage } from 'internal:database/postgres/protocol';
 *
 * socket.write(encodeStartupMessage({
 *   user: 'ada',
 *   database: 'app',
 *   application_name: 'fino',
 * }));
 * // Server replies with Authentication, ParameterStatus, BackendKeyData,
 * // and finally ReadyForQuery frames.
 * ```
 */
export function encodeStartupMessage(params: Record<string, string>): Uint8Array {
  const writer = new ByteWriter(128);
  writer.writeUint32(0);
  writer.writeInt32(196608);
  for (const [name, value] of Object.entries(params)) {
    writeCString(writer, name);
    writeCString(writer, value);
  }
  writer.writeUint8(0);
  writer.setUint32(0, writer.length);
  return writer.bytes().slice();
}
/**
 * Encodes the SSLRequest probe that asks the server to upgrade to TLS.
 *
 * Send this before the startup message on a fresh connection. The server
 * answers with a single raw byte — `S` to proceed with a TLS handshake or
 * `N` to refuse — not a regular protocol frame, so read exactly one byte
 * before deciding how to continue. Like StartupMessage, the frame has no tag
 * byte; it is the length followed by the magic code `80877103`.
 *
 * ```ts no_run
 * import { encodeSSLRequest, encodeStartupMessage } from 'internal:database/postgres/protocol';
 *
 * socket.write(encodeSSLRequest());
 * const answer = await readByte(socket);
 * if (answer === 0x53) await upgradeToTls(socket); // 'S'
 * socket.write(encodeStartupMessage({ user: 'ada' }));
 * ```
 */
export function encodeSSLRequest(): Uint8Array {
  return SSL_REQUEST_FRAME.slice();
}
/**
 * Encodes a CancelRequest that aborts a query running on another connection.
 *
 * Cancellation is out of band: open a brand-new connection, write this frame
 * as its first and only message, then close. `processId` and `secretKey` are
 * the values captured from the `BackendKeyData` message received during the
 * target connection's startup. The server sends no reply; success shows up
 * as an `ErrorResponse` (query canceled) on the original connection.
 *
 * ```ts no_run
 * import { encodeCancelRequest } from 'internal:database/postgres/protocol';
 *
 * // key came from the BackendKeyData message on the busy connection.
 * cancelSocket.write(encodeCancelRequest(key.processId, key.secretKey));
 * cancelSocket.close();
 * ```
 */
export function encodeCancelRequest(processId: number, secretKey: Uint8Array): Uint8Array {
  const writer = new ByteWriter(16 + secretKey.byteLength);
  writer.writeInt32(12 + secretKey.byteLength);
  writer.writeInt32(80877102);
  writer.writeInt32(processId);
  writer.writeBytes(secretKey);
  return writer.bytes().slice();
}
/**
 * Encodes the Terminate message for a graceful disconnect.
 *
 * Write it as the last message on a connection, then close the socket. The
 * server responds by closing its end; no reply frame is sent.
 *
 * ```ts no_run
 * import { encodeTerminate } from 'internal:database/postgres/protocol';
 *
 * socket.write(encodeTerminate());
 * socket.close();
 * ```
 */
export function encodeTerminate(): Uint8Array {
  return TERMINATE_FRAME.slice();
}
/**
 * Encodes the Sync message that closes an extended-query pipeline.
 *
 * Sync marks the end of a Parse/Bind/Execute batch: the server closes the
 * implicit transaction and answers with `ReadyForQuery`. It is also the error
 * recovery point — after an `ErrorResponse` mid-pipeline the server discards
 * messages until it sees a Sync, so always finish extended-query traffic with
 * one even when an earlier step may have failed.
 *
 * ```ts no_run
 * import { encodeParse, encodeBind, encodeExecute, encodeSync } from 'internal:database/postgres/protocol';
 *
 * socket.write(encodeParse('', 'SELECT $1::int', []));
 * socket.write(encodeBind('', '', ['42']));
 * socket.write(encodeExecute());
 * socket.write(encodeSync());
 * // ...read frames until ReadyForQuery.
 * ```
 */
export function encodeSync(): Uint8Array {
  return SYNC_FRAME.slice();
}
/**
 * Encodes the Flush message, which forces the server to deliver pending output.
 *
 * Unlike Sync it does not end the pipeline or produce `ReadyForQuery`; it
 * only asks the server to flush whatever responses it has buffered. Useful
 * between extended-query steps when the client needs an intermediate result
 * (for example a `ParameterDescription` after Describe) before sending more
 * messages.
 *
 * ```ts no_run
 * import { encodeDescribe, encodeFlush } from 'internal:database/postgres/protocol';
 *
 * socket.write(encodeDescribe('statement', 'get_user'));
 * socket.write(encodeFlush());
 * // ParameterDescription and RowDescription frames arrive without ending the batch.
 * ```
 */
export function encodeFlush(): Uint8Array {
  return FLUSH_FRAME.slice();
}
/**
 * Encodes a simple-protocol Query message.
 *
 * `query` may contain one or more SQL statements separated by semicolons.
 * For each statement the server replies with `RowDescription` and `DataRow`
 * frames (for row-returning statements) followed by `CommandComplete`, and
 * ends the whole exchange with `ReadyForQuery`. The simple protocol has no
 * parameter binding — use the Parse/Bind/Execute family for parameterized
 * queries instead of interpolating values into the SQL text.
 *
 * ```ts no_run
 * import { encodeQuery } from 'internal:database/postgres/protocol';
 *
 * socket.write(encodeQuery('SELECT id, name FROM users; SELECT count(*) FROM users'));
 * ```
 */
export function encodeQuery(query: string): Uint8Array {
  const writer = new ByteWriter(query.length + 16);
  writeQuery(writer, query);
  return writer.bytes().slice();
}
/**
 * Encodes a PasswordMessage answering a cleartext or MD5 authentication request.
 *
 * Send in response to an `Authentication` message with code 3 (cleartext) or
 * code 5 (MD5, where the response is the precomputed `md5...` digest string
 * built with the salt from the request — see
 * `internal:database/postgres/scram` for the digest helper). A string is
 * NUL-terminated on the wire; a `Uint8Array` is sent verbatim, so include
 * any required terminator yourself.
 *
 * ```ts no_run
 * import { encodePasswordMessage } from 'internal:database/postgres/protocol';
 *
 * // After Authentication code 3:
 * socket.write(encodePasswordMessage('hunter2'));
 * ```
 */
export function encodePasswordMessage(password: string | Uint8Array): Uint8Array {
  const writer = new ByteWriter(
    typeof password === 'string' ? password.length + 16 : password.byteLength + 8,
  );
  const at = beginFrame(writer, 0x70); // 'p'
  if (typeof password === 'string') writeCString(writer, password);
  else writer.writeBytes(password);
  endFrame(writer, at);
  return writer.bytes().slice();
}
/**
 * Encodes the SASLInitialResponse that starts a SASL authentication exchange.
 *
 * Send in response to an `Authentication` message with code 10 (SASL), which
 * lists the mechanisms the server supports. `mechanism` names the one chosen
 * (typically `SCRAM-SHA-256`) and `response` is the mechanism's client-first
 * message; string responses are encoded as UTF-8 and byte responses are sent
 * verbatim, in both cases length-prefixed rather than NUL-terminated. The
 * server continues the exchange with an `Authentication` code 11 frame.
 *
 * ```ts no_run
 * import { encodeSaslInitialResponse } from 'internal:database/postgres/protocol';
 *
 * socket.write(encodeSaslInitialResponse('SCRAM-SHA-256', clientFirstMessage));
 * ```
 */
export function encodeSaslInitialResponse(
  mechanism: string,
  response: string | Uint8Array,
): Uint8Array {
  const writer = new ByteWriter(
    mechanism.length + (typeof response === 'string' ? response.length : response.byteLength) + 16,
  );
  const at = beginFrame(writer, 0x70); // 'p'
  writeCString(writer, mechanism);
  if (typeof response === 'string') {
    const lenAt = writer.length;
    writer.writeInt32(0);
    const written = response.length > 0 ? writer.writeUtf8(response) : 0;
    writer.setUint32(lenAt, written);
  } else {
    writer.writeInt32(response.byteLength);
    writer.writeBytes(response);
  }
  endFrame(writer, at);
  return writer.bytes().slice();
}
/**
 * Encodes a SASLResponse continuing an in-progress SASL exchange.
 *
 * Send in response to an `Authentication` code 11 (SASL continue) frame; for
 * SCRAM-SHA-256 the payload is the client-final message carrying the proof.
 * The body is exactly the mechanism data — no mechanism name, length prefix,
 * or NUL terminator. A successful exchange ends with `Authentication` code 12
 * (SASL final) followed by code 0 (OK).
 *
 * ```ts no_run
 * import { encodeSaslResponse } from 'internal:database/postgres/protocol';
 *
 * socket.write(encodeSaslResponse(clientFinalMessage));
 * ```
 */
export function encodeSaslResponse(response: string | Uint8Array): Uint8Array {
  const writer = new ByteWriter(
    typeof response === 'string' ? response.length + 16 : response.byteLength + 8,
  );
  const at = beginFrame(writer, 0x70); // 'p'
  if (typeof response === 'string') {
    if (response.length > 0) writer.writeUtf8(response);
  } else {
    writer.writeBytes(response);
  }
  endFrame(writer, at);
  return writer.bytes().slice();
}
/**
 * Encodes a Parse message that prepares a statement on the server.
 *
 * `statement` names the prepared statement — pass `''` for the unnamed
 * statement, which is replaced by the next unnamed Parse. Placeholders in
 * `query` are `$1`, `$2`, and so on. `typeOids` optionally pins parameter
 * types by `pg_type` OID; omit it (or use OID `0` for individual slots) to
 * let the server infer types from context. The server replies with
 * `ParseComplete`, or `ErrorResponse` if the SQL fails to parse.
 *
 * ```ts no_run
 * import { encodeParse } from 'internal:database/postgres/protocol';
 *
 * socket.write(encodeParse('get_user', 'SELECT * FROM users WHERE id = $1', [23]));
 * ```
 */
export function encodeParse(statement: string, query: string, typeOids: number[] = []): Uint8Array {
  const writer = new ByteWriter(statement.length + query.length + typeOids.length * 4 + 16);
  writeParse(writer, statement, query, typeOids);
  return writer.bytes().slice();
}
/**
 * Encodes a Describe message requesting metadata for a statement or portal.
 *
 * Describing a `'statement'` yields a `ParameterDescription` followed by a
 * `RowDescription` (or `NoData` for statements that return no rows);
 * describing a `'portal'` yields just the `RowDescription` or `NoData`. An
 * empty `name` targets the unnamed statement or portal. Pair with
 * `encodeFlush` to receive the metadata before continuing the pipeline.
 *
 * ```ts no_run
 * import { encodeDescribe, encodeFlush } from 'internal:database/postgres/protocol';
 *
 * socket.write(encodeDescribe('statement', 'get_user'));
 * socket.write(encodeFlush());
 * ```
 */
export function encodeDescribe(kind: 'statement' | 'portal', name = ''): Uint8Array {
  const writer = new ByteWriter(name.length + 16);
  writeDescribe(writer, kind, name);
  return writer.bytes().slice();
}
/**
 * Encodes a Bind message that binds parameter values to a prepared statement.
 *
 * Creates the portal named `portal` (usually `''` for the unnamed portal)
 * from the prepared statement named `statement`. Each entry in `values`
 * becomes one `$n` parameter: `null` is sent as SQL NULL, strings are UTF-8
 * encoded, and `Uint8Array` values are sent verbatim. `paramFormats` holds
 * the parameter format codes exactly as the protocol defines them: empty
 * (every parameter is text), one code applied to all parameters, or one code
 * per parameter, where `0` is text and `1` is binary. A `Uint8Array` sent
 * with format `0` must contain the type's text representation; with format
 * `1` it is the type's binary representation (for `bytea`, the raw bytes).
 * Result columns are always requested in text format. The server replies
 * with `BindComplete`.
 *
 * ```ts no_run
 * import { encodeBind } from 'internal:database/postgres/protocol';
 *
 * socket.write(encodeBind('', 'get_user', ['42']));
 * socket.write(encodeBind('', 'set_bio', [null]));
 * ```
 */
export function encodeBind(
  portal: string,
  statement: string,
  values: Array<string | Uint8Array | null>,
  paramFormats: number[] = [],
): Uint8Array {
  const writer = new ByteWriter(
    portal.length + statement.length + paramFormats.length * 2 + values.length * 16 + 32,
  );
  writeBind(writer, portal, statement, values, paramFormats);
  return writer.bytes().slice();
}
function hexNibble(code: number): number {
  if (code >= 48 && code <= 57) return code - 48;
  if (code >= 97 && code <= 102) return code - 87;
  if (code >= 65 && code <= 70) return code - 55;
  return -1;
}

/**
 * Decodes a `bytea` column value received in text format into raw bytes.
 *
 * Accepts both server output formats: `hex` (`\x` followed by two hex digits
 * per byte, the default since PostgreSQL 9.0) and the legacy `escape` format
 * (printable bytes as-is, `\\` for a backslash, and `\ooo` octal escapes).
 * Throws on malformed input rather than returning corrupted bytes.
 *
 * https://www.postgresql.org/docs/current/datatype-binary.html
 *
 * ```ts no_run
 * import { decodeByteaText } from 'internal:database/postgres/protocol';
 *
 * decodeByteaText(new TextEncoder().encode('\\x00ff')); // Uint8Array [0, 255]
 * ```
 */
export function decodeByteaText(text: Uint8Array): Uint8Array {
  const len = text.length;
  if (len >= 2 && text[0] === 0x5c && text[1] === 0x78) {
    const hexLen = len - 2;
    if ((hexLen & 1) !== 0) throw new Error('postgres: malformed bytea hex value');
    const out = new Uint8Array(hexLen >>> 1);
    for (let i = 2, j = 0; i < len; i += 2, j++) {
      const hi = hexNibble(text[i]!);
      const lo = hexNibble(text[i + 1]!);
      if (hi < 0 || lo < 0) throw new Error('postgres: malformed bytea hex value');
      out[j] = (hi << 4) | lo;
    }
    return out;
  }
  const out = new Uint8Array(len);
  let length = 0;
  for (let index = 0; index < len; index++) {
    const byte = text[index]!;
    if (byte !== 0x5c) {
      out[length++] = byte;
      continue;
    }
    if (index + 1 < len && text[index + 1] === 0x5c) {
      out[length++] = 0x5c;
      index++;
      continue;
    }
    if (index + 3 >= len) throw new Error('postgres: malformed bytea escape value');
    const o0 = text[index + 1]! - 48;
    const o1 = text[index + 2]! - 48;
    const o2 = text[index + 3]! - 48;
    if (o0 < 0 || o0 > 3 || o1 < 0 || o1 > 7 || o2 < 0 || o2 > 7) {
      throw new Error('postgres: malformed bytea escape value');
    }
    out[length++] = (o0 << 6) | (o1 << 3) | o2;
    index += 3;
  }
  return length === len ? out : out.subarray(0, length).slice();
}
/**
 * Encodes an Execute message that runs a bound portal.
 *
 * With `maxRows` of `0` the portal runs to completion and the server ends
 * the result stream with `CommandComplete`. A positive `maxRows` caps the
 * number of `DataRow` frames returned; if rows remain the server sends
 * `PortalSuspended` instead, and another Execute for the same portal resumes
 * where it left off. Execute produces no `RowDescription` — issue a
 * Describe first if column metadata is needed.
 *
 * ```ts no_run
 * import { encodeExecute, encodeSync } from 'internal:database/postgres/protocol';
 *
 * socket.write(encodeExecute('', 100)); // fetch at most 100 rows
 * socket.write(encodeSync());
 * ```
 */
export function encodeExecute(portal = '', maxRows = 0): Uint8Array {
  const writer = new ByteWriter(portal.length + 16);
  writeExecute(writer, portal, maxRows);
  return writer.bytes().slice();
}
/**
 * Encodes a Close message that releases a prepared statement or portal.
 *
 * Closing a statement also closes any portals built from it. Closing
 * something that does not exist is not an error. An empty `name` targets the
 * unnamed statement or portal. The server replies with `CloseComplete`.
 *
 * ```ts no_run
 * import { encodeClose } from 'internal:database/postgres/protocol';
 *
 * socket.write(encodeClose('statement', 'get_user'));
 * ```
 */
export function encodeClose(kind: 'statement' | 'portal', name = ''): Uint8Array {
  const writer = new ByteWriter(name.length + 16);
  writeClose(writer, kind, name);
  return writer.bytes().slice();
}
/**
 * Encodes a CopyData message carrying one chunk of COPY payload.
 *
 * Used after the server answers a `COPY ... FROM STDIN` query with
 * `CopyInResponse`. Chunk boundaries are arbitrary — the server reassembles
 * the stream, so rows may span chunks. Finish the transfer with
 * `encodeCopyDone` or abort it with `encodeCopyFail`.
 *
 * ```ts no_run
 * import { encodeCopyData, encodeCopyDone } from 'internal:database/postgres/protocol';
 *
 * const enc = new TextEncoder();
 * socket.write(encodeCopyData(enc.encode('1\tada\n')));
 * socket.write(encodeCopyData(enc.encode('2\tgrace\n')));
 * socket.write(encodeCopyDone());
 * ```
 */
export function encodeCopyData(data: Uint8Array): Uint8Array {
  const out = new Uint8Array(5 + data.byteLength);
  out[0] = 0x64; // 'd'
  const len = data.byteLength + 4;
  out[1] = (len >>> 24) & 0xff;
  out[2] = (len >>> 16) & 0xff;
  out[3] = (len >>> 8) & 0xff;
  out[4] = len & 0xff;
  out.set(data, 5);
  return out;
}
/**
 * Encodes the CopyDone message that completes a COPY-in transfer.
 *
 * Send after the last `CopyData` chunk. The server then commits the copy and
 * replies with `CommandComplete` followed by `ReadyForQuery`.
 *
 * ```ts no_run
 * import { encodeCopyDone } from 'internal:database/postgres/protocol';
 *
 * socket.write(encodeCopyDone());
 * ```
 */
export function encodeCopyDone(): Uint8Array {
  return COPY_DONE_FRAME.slice();
}
/**
 * Encodes the CopyFail message that aborts a COPY-in transfer.
 *
 * `message` is a human-readable reason the server includes in the resulting
 * `ErrorResponse`. The COPY statement fails and no rows are kept.
 *
 * ```ts no_run
 * import { encodeCopyFail } from 'internal:database/postgres/protocol';
 *
 * socket.write(encodeCopyFail('source file unreadable'));
 * ```
 */
export function encodeCopyFail(message: string): Uint8Array {
  const writer = new ByteWriter(message.length + 16);
  const at = beginFrame(writer, 0x66); // 'f'
  writeCString(writer, message);
  endFrame(writer, at);
  return writer.bytes().slice();
}
class Reader extends ByteReader {
  protected override error(message: string): Error {
    return new Error(`postgres protocol: ${message}`);
  }
}
/**
 * Discriminated union of decoded backend messages, keyed by `type`.
 *
 * Every message `decodeBackendMessage` understands maps to one variant;
 * frames with an unrecognized tag decode to `Unknown` with the raw body
 * preserved so callers can skip or log them. Payloads worth noting:
 *
 * - `Authentication` — `code` selects the mechanism (0 = OK, 3 = cleartext
 *   password, 5 = MD5, 10 = SASL start, 11 = SASL continue, 12 = SASL final)
 *   and `data` holds the mechanism-specific remainder such as the MD5 salt
 *   or the SCRAM server message.
 * - `DataRow` — one entry per column; `null` marks SQL NULL, otherwise the
 *   raw column bytes in the format declared by the preceding `RowDescription`.
 * - `ErrorResponse` / `NoticeResponse` — `fields` keyed by the single-letter
 *   protocol codes (`S` severity, `C` SQLSTATE, `M` message, `D` detail, ...).
 * - `ReadyForQuery` — `status` is `I` (idle), `T` (in a transaction), or `E`
 *   (in a failed transaction).
 * - `NotificationResponse` — a `LISTEN`/`NOTIFY` event with the notifying
 *   backend's `processId`, the `channel`, and the `payload` string.
 *
 * ```ts no_run
 * import { decodeBackendMessage, type BackendMessage } from 'internal:database/postgres/protocol';
 *
 * const message: BackendMessage = decodeBackendMessage(frame);
 * switch (message.type) {
 *   case 'DataRow': rows.push(message.values); break;
 *   case 'CommandComplete': console.log(message.tag); break;
 *   case 'ErrorResponse': throw new Error(message.fields.M);
 * }
 * ```
 */
export type BackendMessage =
  | { type: 'Authentication'; code: number; data: Uint8Array }
  | { type: 'BackendKeyData'; processId: number; secretKey: Uint8Array }
  | { type: 'ParameterStatus'; name: string; value: string }
  | { type: 'ReadyForQuery'; status: string }
  | { type: 'RowDescription'; fields: RowField[] }
  | { type: 'DataRow'; values: Array<Uint8Array | null> }
  | { type: 'CommandComplete'; tag: string }
  | { type: 'ErrorResponse' | 'NoticeResponse'; fields: Record<string, string> }
  | { type: 'NotificationResponse'; processId: number; channel: string; payload: string }
  | {
      type:
        | 'ParseComplete'
        | 'BindComplete'
        | 'CloseComplete'
        | 'NoData'
        | 'PortalSuspended'
        | 'CopyDone';
    }
  | {
      type: 'CopyInResponse' | 'CopyOutResponse' | 'CopyBothResponse';
      format: number;
      columnFormats: number[];
    }
  | { type: 'CopyData'; data: Uint8Array }
  | { type: 'ParameterDescription'; typeOids: number[] }
  | { type: 'Unknown'; tag: string; body: Uint8Array };
/**
 * Column metadata from a `RowDescription` message.
 *
 * A `RowDescription` carries one `RowField` per result column, in column
 * order, describing the `DataRow` frames that follow. Use `typeOid` together
 * with `format` to decide how to decode each column's bytes.
 *
 * ```ts no_run
 * import { decodeBackendMessage, type RowField } from 'internal:database/postgres/protocol';
 *
 * const message = decodeBackendMessage(frame);
 * if (message.type === 'RowDescription') {
 *   const names = message.fields.map((field: RowField) => field.name);
 * }
 * ```
 */
export interface RowField {
  /** Column name, or the alias assigned in the query. */
  name: string;
  /** OID of the source table, or `0` when the column is not a simple table column. */
  tableOid: number;
  /** Attribute number of the source column, or `0` when the column is not a simple table column. */
  columnAttribute: number;
  /** OID of the column's data type in the `pg_type` catalog — e.g. `23` for `int4`, `25` for `text`. */
  typeOid: number;
  /** Size of the type in bytes; negative for variable-length types. */
  typeSize: number;
  /** Type-specific modifier, such as declared `varchar` length; `-1` when the type takes none. */
  typeModifier: number;
  /** Wire format of the column's `DataRow` values: `0` for text, `1` for binary. */
  format: number;
}
function decodeFields(reader: Reader): Record<string, string> {
  const fields: Record<string, string> = {};
  while (!reader.done) {
    const code = reader.readUint8();
    if (code === 0) break;
    fields[String.fromCharCode(code)] = reader.readCString();
  }
  return fields;
}
function decodeCopy(
  type: 'CopyInResponse' | 'CopyOutResponse' | 'CopyBothResponse',
  reader: Reader,
): BackendMessage {
  const format = reader.readUint8();
  const count = reader.readInt16();
  const columnFormats: number[] = [];
  for (let index = 0; index < count; index++) columnFormats.push(reader.readInt16());
  return { type, format, columnFormats };
}
/**
 * Decodes one complete backend frame into a `BackendMessage`.
 *
 * `frame` must be exactly one message: the tag byte, the four-byte big-endian
 * length (which counts itself but not the tag), and the body. Framing the
 * stream is the caller's job — buffer until `1 + length` bytes are available,
 * slice the frame out, and pass it here. Byte payloads in the result
 * (`DataRow` values, `CopyData`, authentication `data`) are copied out of
 * `frame`, so the input buffer may be reused or mutated afterwards.
 *
 * Frames with an unrecognized tag decode to the `Unknown` variant rather than
 * throwing. Throws if a NUL-terminated string field runs past the end of the
 * frame, which indicates a truncated or corrupt frame.
 *
 * ```ts no_run
 * import { decodeBackendMessage } from 'internal:database/postgres/protocol';
 *
 * const view = new DataView(buffer.buffer, buffer.byteOffset);
 * const frameLength = 1 + view.getInt32(1, false);
 * if (buffer.byteLength >= frameLength) {
 *   const message = decodeBackendMessage(buffer.subarray(0, frameLength));
 *   if (message.type === 'ReadyForQuery') console.log(message.status);
 * }
 * ```
 */
/**
 * Decode a backend message from its tag byte and payload slice.
 *
 * When `copyData` is `false`, `DataRow` column slices alias `payload` without
 * copying; callers must decode or copy them before reusing the underlying buffer.
 */
export function decodeBackendParts(
  tagByte: number,
  payload: Uint8Array,
  copyData = true,
): BackendMessage {
  switch (tagByte) {
    case 0x31: // '1'
      return { type: 'ParseComplete' };
    case 0x32: // '2'
      return { type: 'BindComplete' };
    case 0x33: // '3'
      return { type: 'CloseComplete' };
    case 0x6e: // 'n'
      return { type: 'NoData' };
    case 0x73: // 's'
      return { type: 'PortalSuspended' };
    case 0x63: // 'c'
      return { type: 'CopyDone' };
    case 0x5a: {
      // 'Z'
      if (payload.byteLength < 1) throw new Error('postgres protocol: truncated ReadyForQuery');
      return { type: 'ReadyForQuery', status: String.fromCharCode(payload[0]!) };
    }
    case 0x44: {
      // 'D' DataRow — tight decode loop without intermediate DataView on small cells
      const reader = new Reader(payload);
      const count = reader.readInt16();
      const values = new Array<Uint8Array | null>(count);
      for (let index = 0; index < count; index++) {
        const len = reader.readInt32();
        if (len < 0) {
          values[index] = null;
        } else {
          const slice = reader.readBytes(len);
          values[index] = copyData ? slice.slice() : slice;
        }
      }
      return { type: 'DataRow', values };
    }
    case 0x43: {
      // 'C'
      const reader = new Reader(payload);
      return { type: 'CommandComplete', tag: reader.readCString() };
    }
    case 0x54: {
      // 'T'
      const reader = new Reader(payload);
      const count = reader.readInt16();
      const fields = new Array<RowField>(count);
      for (let index = 0; index < count; index++) {
        fields[index] = {
          name: reader.readCString(),
          tableOid: reader.readInt32(),
          columnAttribute: reader.readInt16(),
          typeOid: reader.readInt32(),
          typeSize: reader.readInt16(),
          typeModifier: reader.readInt32(),
          format: reader.readInt16(),
        };
      }
      return { type: 'RowDescription', fields };
    }
    case 0x52: {
      // 'R'
      const reader = new Reader(payload);
      const code = reader.readInt32();
      const rem = reader.remaining;
      const data = rem > 0 ? reader.readBytes(rem) : EMPTY_BYTES;
      return { type: 'Authentication', code, data: copyData ? data.slice() : data };
    }
    case 0x4b: {
      // 'K'
      const reader = new Reader(payload);
      const processId = reader.readInt32();
      const rem = reader.remaining;
      const secretKey = rem > 0 ? reader.readBytes(rem) : EMPTY_BYTES;
      return {
        type: 'BackendKeyData',
        processId,
        secretKey: copyData ? secretKey.slice() : secretKey,
      };
    }
    case 0x53: {
      // 'S'
      const reader = new Reader(payload);
      return { type: 'ParameterStatus', name: reader.readCString(), value: reader.readCString() };
    }
    case 0x45: {
      // 'E'
      const reader = new Reader(payload);
      return { type: 'ErrorResponse', fields: decodeFields(reader) };
    }
    case 0x4e: {
      // 'N'
      const reader = new Reader(payload);
      return { type: 'NoticeResponse', fields: decodeFields(reader) };
    }
    case 0x41: {
      // 'A'
      const reader = new Reader(payload);
      return {
        type: 'NotificationResponse',
        processId: reader.readInt32(),
        channel: reader.readCString(),
        payload: reader.readCString(),
      };
    }
    case 0x74: {
      // 't'
      const reader = new Reader(payload);
      const count = reader.readInt16();
      const typeOids = new Array<number>(count);
      for (let index = 0; index < count; index++) typeOids[index] = reader.readInt32();
      return { type: 'ParameterDescription', typeOids };
    }
    case 0x47: // 'G'
      return decodeCopy('CopyInResponse', new Reader(payload));
    case 0x48: // 'H'
      return decodeCopy('CopyOutResponse', new Reader(payload));
    case 0x57: // 'W'
      return decodeCopy('CopyBothResponse', new Reader(payload));
    case 0x64: // 'd'
      return { type: 'CopyData', data: copyData ? payload.slice() : payload };
    default:
      return {
        type: 'Unknown',
        tag: String.fromCharCode(tagByte),
        body: copyData ? payload.slice() : payload,
      };
  }
}

export function decodeBackendMessage(frame: Uint8Array): BackendMessage {
  const length = (frame[1]! << 24) | (frame[2]! << 16) | (frame[3]! << 8) | frame[4]! | 0;
  return decodeBackendParts(frame[0]!, frame.subarray(5, 1 + length), true);
}
