/**
 * fino:email - transactional email messages, SMTP delivery, and DKIM signing.
 *
 * The surface is deliberately small and composable: `renderMessage()` turns an
 * `EmailMessage` into RFC 5322/MIME text, `SmtpClient.connect()` opens an
 * SMTP submission session (implicit TLS or STARTTLS, `AUTH PLAIN`) through
 * the runtime's shared dialer, `dkimSign()`
 * produces a `DKIM-Signature` header, and `send()` dispatches a message to any
 * `EmailTransport`. Application code should depend on the `EmailTransport`
 * interface so the delivery mechanism — direct SMTP, a hosted provider's HTTP
 * API, or an in-memory capture in tests — stays swappable. Hosted provider
 * adapters are expected to live in external packages that implement
 * `EmailTransport`; this module provides the message model and wire formats
 * they share.
 *
 * Rendering guards against header injection: any CR or LF in the sender,
 * recipients, subject, or attachment filenames throws, and the Message-ID,
 * boundary, and attachment content type are validated, so those fields can be
 * populated from untrusted input without smuggling extra headers. Output is
 * always 7-bit clean apart from non-ASCII addresses (which need SMTPUTF8):
 * non-ASCII or over-long bodies are quoted-printable, non-ASCII subjects and
 * display names are RFC 2047 encoded words, filenames use RFC 2231, and no
 * line exceeds 998 octets.
 *
 * ```ts no_run
 * import { send, type EmailTransport } from 'fino:email';
 *
 * const transport: EmailTransport = {
 *   async send(message) {
 *     // deliver via a provider API, an SmtpClient, etc.
 *     return { id: 'provider-1' };
 *   }
 * };
 *
 * const result = await send({
 *   from: 'Ada <ada@example.test>',
 *   to: 'ops@example.test',
 *   subject: 'Deploy finished',
 *   text: 'Deploy finished without errors.',
 *   html: '<p>Deploy finished <strong>without errors</strong>.</p>'
 * }, { transport });
 * ```
 *
 * Useful references:
 * - SMTP: https://www.rfc-editor.org/rfc/rfc5321
 * - Internet message format: https://www.rfc-editor.org/rfc/rfc5322
 * - STARTTLS for SMTP: https://www.rfc-editor.org/rfc/rfc3207
 * - SMTP AUTH: https://www.rfc-editor.org/rfc/rfc4954
 * - DKIM: https://www.rfc-editor.org/rfc/rfc6376
 */
import { encodeBase64 } from 'fino:bytes';
import { hmac, digest } from './internal/openssl/crypto.ts';
import { topic } from 'fino:context/topic';
import type { Socket } from 'fino:net/socket';
import type { TlsSocket } from 'fino:net/tls';
import { abortScope, timeoutError, withAbort } from 'internal:abort';
import { runtimeEvent, runtimeTopicName } from 'internal:diagnostics';
import { encodeUtf8 } from 'internal:encoding';
import { dial, upgradeTls, type DialTlsOptions } from 'internal:net/connect';
import {
  assertLineLengths,
  encodeHeaderText,
  encodeParameter,
  encodeQuotedPrintable,
  foldHeaderLine,
  formatMailbox,
  is7bitSafe,
  isAscii,
  normalizeLineBreaks,
  parseMailbox,
} from 'internal:mime/encoding';
import {
  createMultipartBoundary,
  isValidMultipartBoundary,
  serializeMultipartText,
} from 'internal:mime/multipart';
import { base64urlEncode, toBytes } from './internal/security/encoding.ts';

/**
 * Mailbox address used in sender and recipient fields.
 *
 * Accepts either a bare address (`ada@example.test`) or the display-name form
 * (`Ada Lovelace <ada@example.test>`). `renderMessage()` emits the value
 * verbatim in headers, while `SmtpClient` extracts the angle-bracket address
 * for the SMTP envelope.
 */
export type EmailAddress = string;

/**
 * Message to render or deliver.
 *
 * Provide at least one of `text` or `html`; when both are present the message
 * renders as `multipart/alternative` so receiving clients pick their preferred
 * body. The optional `date`, `messageId`, and `boundary` fields exist mainly
 * to make rendered output deterministic in tests — production callers can
 * leave them unset and let `renderMessage()` fill in defaults.
 *
 * ```ts no_run
 * import type { EmailMessage } from 'fino:email';
 *
 * const message: EmailMessage = {
 *   from: 'Ada <ada@example.test>',
 *   to: ['ops@example.test', 'dev@example.test'],
 *   subject: 'Nightly report',
 *   text: 'All 412 checks passed.',
 *   html: '<p>All <strong>412</strong> checks passed.</p>'
 * };
 * ```
 */
export interface EmailMessage {
  /** Sender mailbox, rendered as the `From` header and used for the SMTP envelope sender. */
  from: EmailAddress;
  /** One or more recipient mailboxes, rendered comma-separated in the `To` header. */
  to: EmailAddress | EmailAddress[];
  /**
   * Subject line. Throws at render time if it contains CR or LF; non-ASCII
   * text is sent as RFC 2047 encoded words.
   */
  subject: string;
  /** Plain-text body, used alone or as the fallback part of a `multipart/alternative` message. */
  text?: string;
  /** HTML body. When `text` is also set, both render as `multipart/alternative`. */
  html?: string;
  /** Override for the `Date` header; defaults to the time of rendering. */
  date?: Date;
  /**
   * Override for the `Message-ID` header, as `<left@right>` with no
   * whitespace or angle brackets inside; a generated `@fino.local` id is used
   * when unset. Anything else throws at render time.
   */
  messageId?: string;
  /**
   * Explicit MIME boundary base for deterministic output in tests; random when
   * unset. At most 66 characters from the RFC 2046 boundary alphabet (letters,
   * digits, and `'()+_,-./:=?`), or rendering throws.
   */
  boundary?: string;
  /** Files to attach. Any attachment switches the top-level structure to `multipart/mixed`. */
  attachments?: EmailAttachment[];
}

/**
 * Attachment rendered into a MIME message.
 *
 * Every attachment part is emitted with `Content-Transfer-Encoding: base64`
 * in lines of at most 76 characters (RFC 2045 §6.8). `Uint8Array` content is
 * base64-encoded during rendering; string content must already be base64
 * text, and its whitespace is normalized to the same line length.
 */
export interface EmailAttachment {
  /**
   * Name presented in the part's `Content-Disposition`. Throws at render time
   * if it contains CR or LF; names that are not short printable ASCII without
   * quotes use the RFC 2231 `filename*` form.
   */
  filename: string;
  /**
   * MIME type of the part, `type/subtype` with optional `; name=value`
   * parameters; defaults to `application/octet-stream`. Anything else throws.
   */
  contentType?: string;
  /** Part payload: raw bytes to be base64-encoded, or a string that is already base64 text. */
  content: string | Uint8Array;
}

/**
 * Outcome reported by a transport after a send attempt.
 *
 * Which fields are populated depends on the transport: `SmtpClient` fills
 * `accepted` and `rejected` from the SMTP envelope, while hosted providers
 * typically return a provider-side message `id`.
 */
export interface EmailSendResult {
  /** Provider-assigned message identifier, when the transport supplies one. */
  id?: string;
  /** Envelope recipient addresses the transport accepted. */
  accepted?: string[];
  /** Envelope recipient addresses the transport refused. */
  rejected?: string[];
}

/**
 * Delivery backend accepted by `send()`.
 *
 * Implement this single-method interface to plug in any delivery mechanism:
 * an `SmtpClient`, a hosted provider's HTTP API, or an in-memory capture for
 * tests. Implementations may be synchronous or asynchronous and should throw
 * (or reject) when delivery fails outright.
 *
 * ```ts no_run
 * import { send, type EmailTransport } from 'fino:email';
 *
 * const providerTransport: EmailTransport = {
 *   async send(message) {
 *     const response = await fetch('https://api.mailer.test/v1/send', {
 *       method: 'POST',
 *       headers: { 'content-type': 'application/json' },
 *       body: JSON.stringify(message)
 *     });
 *     const { id } = await response.json();
 *     return { id };
 *   }
 * };
 *
 * await send({
 *   from: 'a@example.test',
 *   to: 'b@example.test',
 *   subject: 'Hello',
 *   text: 'Hi there'
 * }, { transport: providerTransport });
 * ```
 */
export interface EmailTransport {
  /** Deliver one message, resolving with whatever delivery metadata the backend reports. */
  send(message: EmailMessage): Promise<EmailSendResult> | EmailSendResult;
}

function assertHeader(value: string): void {
  if (/[\r\n]/.test(value)) throw new Error('Invalid email header value');
}

function list(value: EmailAddress | EmailAddress[]): string[] {
  return Array.isArray(value) ? value : [value];
}

/**
 * Reply bounds. RFC 5321 §4.5.3.1.5 limits a reply line to 512 octets; the
 * slack covers lenient servers while keeping a hostile one from growing the
 * buffer or the continuation list without end.
 */
const MAX_REPLY_LINE = 4096;
const MAX_REPLY_LINES = 256;
/** RFC 5322 msg-id: `<left@right>`, printable ASCII without whitespace or angle brackets. */
const MESSAGE_ID = /^<[\x21-\x3b\x3d\x3f-\x7e]+@[\x21-\x3b\x3d\x3f-\x7e]+>$/;
const TOKEN = '[A-Za-z0-9!#$&^_.+\\-]+';
/** `type/subtype` with optional token or quoted-string parameters (no CR, LF, or embedded quotes). */
const CONTENT_TYPE = new RegExp(
  `^${TOKEN}/${TOKEN}(?:[ \\t]*;[ \\t]*${TOKEN}=(?:${TOKEN}|"[^"\\\\\\r\\n]*"))*$`,
);

function createMimeBoundary(): string {
  return createMultipartBoundary({ prefix: 'fino-', byteLength: 16, encoding: 'hex' });
}

/** A text body part: as-is when 7-bit safe, otherwise quoted-printable. */
function textPart(subtype: 'plain' | 'html', content: string): string {
  const [encoding, body] = is7bitSafe(content)
    ? ['7bit', normalizeLineBreaks(content)]
    : ['quoted-printable', encodeQuotedPrintable(content)];
  return `Content-Type: text/${subtype}; charset=utf-8\r\nContent-Transfer-Encoding: ${encoding}\r\n\r\n${body}\r\n`;
}

/**
 * Render an email message as RFC 5322/MIME text.
 *
 * Lines use CRLF endings and the structure follows the message content: a
 * text-only or HTML-only message renders as a single part, text plus HTML
 * renders `multipart/alternative`, and any attachments promote the top level
 * to `multipart/mixed` (nesting the alternative part when both bodies are
 * present). Missing optional fields are filled with defaults — `Date` becomes
 * the current time, `Message-ID` a generated `@fino.local` id, and the MIME
 * boundary a random `fino-` token.
 *
 * Throws if `from`, `subject`, any recipient, or any attachment filename
 * contains CR or LF, if `messageId`, `boundary`, or an attachment
 * `contentType` is malformed, or if any rendered line would exceed 998
 * octets. This is the header-injection guard: it means those fields can carry
 * untrusted input without allowing extra headers to be smuggled into the
 * output. Display names are quoted (or RFC 2047 encoded) as needed, text
 * bodies are sent as `7bit` when they can be and `quoted-printable`
 * otherwise, and filenames fall back to RFC 2231 encoding.
 *
 * ```ts no_run
 * import { renderMessage } from 'fino:email';
 *
 * const raw = renderMessage({
 *   from: 'Ada <ada@example.test>',
 *   to: 'ops@example.test',
 *   subject: 'Nightly report',
 *   text: 'All 412 checks passed.',
 *   attachments: [{
 *     filename: 'report.csv',
 *     contentType: 'text/csv',
 *     content: new TextEncoder().encode('check,status\nlint,pass\n')
 *   }]
 * });
 * ```
 */
export function renderMessage(message: EmailMessage): string {
  assertHeader(message.from);
  assertHeader(message.subject);
  for (const to of list(message.to)) assertHeader(to);
  if (message.messageId !== undefined && !MESSAGE_ID.test(message.messageId)) {
    throw new Error('Invalid email Message-ID');
  }
  if (message.boundary !== undefined && !isValidMultipartBoundary(message.boundary, 66)) {
    throw new Error('Invalid MIME boundary');
  }
  const boundary = message.boundary ?? createMimeBoundary();
  const headers = [
    `From: ${formatMailbox(message.from)}`,
    `To: ${list(message.to).map(formatMailbox).join(',\r\n ')}`,
    foldHeaderLine(`Subject: ${encodeHeaderText(message.subject)}`),
    `Date: ${(message.date ?? new Date()).toUTCString()}`,
    `Message-ID: ${message.messageId ?? `<${Date.now().toString(36)}@fino.local>`}`,
    'MIME-Version: 1.0',
  ];
  const attachments = message.attachments ?? [];
  let body: string;
  if (message.html !== undefined && message.text !== undefined) {
    body = serializeMultipartText(
      [textPart('plain', message.text), textPart('html', message.html)],
      `${boundary}-alt`,
    );
    if (attachments.length === 0) {
      headers.push(`Content-Type: multipart/alternative; boundary="${boundary}-alt"`);
      return finish(headers.join('\r\n') + `\r\n\r\n${body}`);
    }
  } else if (message.html !== undefined) {
    body = textPart('html', message.html);
  } else {
    body = textPart('plain', message.text ?? '');
  }
  if (attachments.length > 0) {
    headers.push(`Content-Type: multipart/mixed; boundary="${boundary}"`);
    const parts = [
      message.html !== undefined && message.text !== undefined
        ? `Content-Type: multipart/alternative; boundary="${boundary}-alt"\r\n\r\n${body}`
        : body,
    ];
    for (const attachment of attachments) {
      assertHeader(attachment.filename);
      const contentType = attachment.contentType ?? 'application/octet-stream';
      // Only horizontal whitespace may separate parameters: CR or LF would end the header.
      if (/[\r\n]/.test(contentType) || !CONTENT_TYPE.test(contentType)) {
        throw new Error('Invalid attachment content type');
      }
      const content = wrapBase64(
        typeof attachment.content === 'string'
          ? attachment.content
          : encodeBase64(attachment.content),
      );
      parts.push(
        `Content-Type: ${contentType}\r\nContent-Disposition: attachment;${dispositionFilename(attachment.filename)}\r\nContent-Transfer-Encoding: base64\r\n\r\n${content}\r\n`,
      );
    }
    return finish(headers.join('\r\n') + '\r\n\r\n' + serializeMultipartText(parts, boundary));
  }
  return finish(headers.join('\r\n') + '\r\n' + body);
}

/** The filename parameter, folded onto its own line in the RFC 2231 form. */
function dispositionFilename(filename: string): string {
  const parameter = encodeParameter('filename', filename);
  return parameter.startsWith('filename*') ? `\r\n ${parameter}` : ` ${parameter}`;
}

function finish(raw: string): string {
  assertLineLengths(raw);
  return raw;
}

/**
 * Send a message through an injected SMTP or provider transport.
 *
 * A thin dispatch helper: it awaits `options.transport.send(message)` and
 * returns the result, so application code depends on the `EmailTransport`
 * interface rather than on a concrete client. Errors thrown or rejected by the
 * transport propagate unchanged.
 *
 * ```ts no_run
 * import { send } from 'fino:email';
 *
 * const result = await send({
 *   from: 'a@example.test',
 *   to: 'b@example.test',
 *   subject: 'Welcome',
 *   text: 'Thanks for signing up.'
 * }, { transport: myTransport });
 *
 * console.log(result.id ?? result.accepted);
 * ```
 */
export async function send(
  message: EmailMessage,
  options: { transport: EmailTransport },
): Promise<EmailSendResult> {
  return await options.transport.send(message);
}

function b64(value: string): string {
  return encodeBase64(value);
}

/** RFC 2045 §6.8: base64 output lines are at most 76 characters. */
function wrapBase64(encoded: string): string {
  const compact = encoded.replace(/\s+/g, '');
  const lines: string[] = [];
  for (let i = 0; i < compact.length; i += 76) lines.push(compact.slice(i, i + 76));
  return lines.join('\r\n');
}

/**
 * Prepare a rendered message for `DATA`: every line break, including a lone
 * CR or LF, becomes CRLF (so no `<LF>.<CR>` style terminator can be smuggled
 * past a lenient server), and lines starting with `.` are doubled
 * (RFC 5321 §4.5.2).
 */
function dotStuff(data: string): string {
  return normalizeLineBreaks(data)
    .split('\r\n')
    .map((line) => (line.startsWith('.') ? `.${line}` : line))
    .join('\r\n');
}

/**
 * Envelope address from a mailbox (the same address the header renders),
 * rejecting anything that could alter the command.
 */
function envelopeAddress(mailbox: string): string {
  const { address } = parseMailbox(mailbox);
  if (address === '' || /[\x00-\x20\x7f<>]/.test(address)) {
    throw new Error('Invalid SMTP envelope address');
  }
  return address;
}

let _smtpSeq = 0;

function publishSmtp(phase: string, payload: Record<string, unknown>): void {
  const t = topic(runtimeTopicName('smtp', 'send', phase));
  if (t.hasSubscribers) {
    t.publish(runtimeEvent('smtp', 'send', phase, { ...payload, timeUnixNano: Date.now() * 1e6 }));
  }
}

/**
 * Parsed SMTP reply (RFC 5321 §4.2): the three-digit code and the text of
 * each reply line, without the code and separator.
 */
export interface SmtpReply {
  /** Three-digit reply code. */
  code: number;
  /** Text of each line of a (possibly multi-line) reply. */
  lines: string[];
}

/**
 * Error raised when an SMTP server answers with an unexpected reply code.
 *
 * ```ts no_run
 * import { SmtpError } from 'fino:email';
 *
 * try {
 *   await client.send(message);
 * } catch (error) {
 *   if (error instanceof SmtpError && error.code === 550) console.log('mailbox rejected');
 * }
 * ```
 */
export class SmtpError extends Error {
  /** Reply code the server sent. */
  readonly code: number;
  /** Reply code the client expected. */
  readonly expected: number;
  /** Full reply from the server. */
  readonly reply: SmtpReply;
  /** Build an error for `reply` arriving where `expected` was required. */
  constructor(expected: number, reply: SmtpReply) {
    super(`SMTP expected ${expected}, got ${reply.code} ${reply.lines.join(' ')}`.trimEnd());
    this.name = 'SmtpError';
    this.code = reply.code;
    this.expected = expected;
    this.reply = reply;
  }
}

/**
 * Options for `SmtpClient.connect()`.
 *
 * ```ts no_run
 * const options: SmtpConnectOptions = {
 *   hostname: 'smtp.example.test',
 *   security: 'starttls',
 *   auth: { username: 'user', password: 'pass' },
 *   timeoutMs: 10_000,
 * };
 * ```
 */
export interface SmtpConnectOptions {
  /** Server host name; certificates are verified against it. */
  hostname: string;
  /** Server port; defaults to 465 for `'tls'` and 587 otherwise. */
  port?: number;
  /**
   * Transport security: `'tls'` (implicit TLS, RFC 8314), `'starttls'`
   * (upgrade after `EHLO`, RFC 3207; the default, and required to succeed), or
   * `'none'` (cleartext, for local relays and tests).
   */
  security?: 'tls' | 'starttls' | 'none';
  /** TLS options such as `ca` and `rejectUnauthorized`. */
  tls?: DialTlsOptions;
  /** Credentials for `AUTH PLAIN` (RFC 4954), sent once after the session is secured. */
  auth?: { username: string; password: string };
  /** Permit `AUTH` over a cleartext connection. Off by default. */
  allowInsecureAuth?: boolean;
  /** Name announced in `EHLO`; defaults to `localhost`. */
  localName?: string;
  /**
   * Deadline in milliseconds for connecting, TLS, greeting, and authentication.
   * Without it, the connect (including an implicit-TLS handshake) and the
   * STARTTLS handshake are each bounded by `commandTimeoutMs`, so a server
   * that stalls mid-handshake cannot hang `connect()`.
   */
  timeoutMs?: number;
  /**
   * Deadline in milliseconds for each command write and each reply on the
   * session (default 300 000, the RFC 5321 §4.5.3.2 minimum for most
   * replies). When it expires the socket is closed, the client is closed, and
   * the pending operation rejects with a `TimeoutError`. RFC 5321 suggests
   * allowing 10 minutes for the reply to the end of `DATA`; raise this for
   * large messages to slow servers.
   */
  commandTimeoutMs?: number;
  /**
   * Upper bound in milliseconds for `close()` (default 5 000): waiting for
   * in-flight sends, `QUIT`, and its reply. The socket is closed when it
   * expires.
   */
  closeTimeoutMs?: number;
  /** Cancels connection setup. */
  signal?: AbortSignal;
}

/** Socket-shaped value the client can split, secure, and close. */
type SmtpSocket = Socket | TlsSocket;

/**
 * SMTP submission client.
 *
 * `SmtpClient.connect()` opens a session over the shared runtime dialer
 * (Happy Eyeballs, deadlines, and `dns`/`socket`/`tls` telemetry topics),
 * secures it with implicit TLS or STARTTLS, authenticates once, and then runs
 * one mail transaction per `send()` until `close()` (or `await using`) sends
 * `QUIT`. Sends on one session are serialized, and a transaction the server
 * refuses is reset with `RSET` so the session stays usable. Every command and
 * reply is bounded by `commandTimeoutMs` (closing the session on expiry), and
 * `close()` by `closeTimeoutMs`. Each send publishes `smtp:send`
 * start/end/error runtime topics.
 *
 * The constructor instead wraps a caller-supplied connection: server replies
 * come from `reader` (an array of reply chunks consumed in order, or any
 * reader whose `read()` yields bytes or strings) and commands go out through
 * `writer.write()`. Such a client is one-shot per `send()`: each call performs
 * the greeting, `EHLO`, optional `AUTH PLAIN`, the transaction, and `QUIT`,
 * which suits scripted sessions and tests.
 *
 * Replies may span several lines (`250-...` continuations). An unexpected
 * reply code rejects with `SmtpError`. Envelope addresses are taken from the
 * angle-bracket part of display-name forms and may not contain whitespace,
 * CR, LF, or angle brackets, so untrusted input cannot inject commands.
 *
 * ```ts no_run
 * import { SmtpClient } from 'fino:email';
 *
 * await using client = await SmtpClient.connect({
 *   hostname: 'smtp.example.test',
 *   auth: { username: 'user', password: 'pass' },
 * });
 * const result = await client.send({
 *   from: 'a@example.test',
 *   to: 'b@example.test',
 *   subject: 'Hello',
 *   text: 'Hi there'
 * });
 * ```
 */
export class SmtpClient implements EmailTransport {
  #pull: () => Promise<string | null>;
  #writer: { write(chunk: string): void | Promise<void> };
  #buffer = '';
  #socket: SmtpSocket | null = null;
  #hostname: string | null = null;
  #secure = false;
  #extensions = new Map<string, string>();
  #queue: Promise<unknown> = Promise.resolve();
  #closed = false;
  // Aborted when the socket is torn down. Closing a socket does not settle a
  // read already waiting on it, so every wire operation also races this.
  #teardown = new AbortController();
  #tornDown: Promise<never> = new Promise<never>((_resolve, reject) => {
    this.#teardown.signal.addEventListener('abort', () => reject(this.#teardown.signal.reason), {
      once: true,
    });
  });
  // Set by close(): new sends are refused while queued ones still run.
  #closing: Promise<void> | null = null;
  #commandTimeoutMs: number | undefined = undefined;
  #closeTimeoutMs = 5_000;
  #lastCommand = 'greeting';

  /** Mark the session unusable, close the socket, and fail pending wire operations. */
  #shutdown(): void {
    this.#closed = true;
    this.#socket?.close();
    if (!this.#teardown.signal.aborted) {
      this.#tornDown.catch(() => {});
      this.#teardown.abort(new Error('SMTP connection closed'));
    }
  }
  /**
   * Wrap a caller-supplied connection for one-shot transactions. `reader` is
   * an array of reply chunks (copied at construction) or a reader whose
   * `read()` yields bytes or strings.
   */
  constructor(connection: {
    reader:
      | string[]
      | { read(): Promise<{ done: boolean; value?: Uint8Array | string | undefined }> };
    writer: { write(chunk: string): void | Promise<void> };
  }) {
    const reader = connection.reader;
    if (Array.isArray(reader)) {
      const replies = [...reader];
      this.#pull = async () => replies.shift() ?? null;
    } else {
      const decoder = new TextDecoder();
      this.#pull = async () => {
        const result = await reader.read();
        if (result.done || result.value === undefined) return null;
        return typeof result.value === 'string'
          ? result.value
          : decoder.decode(result.value, { stream: true });
      };
    }
    this.#writer = connection.writer;
  }

  /**
   * Open, secure, and authenticate an SMTP session.
   *
   * Rejects with `SmtpError` for an unexpected reply, when STARTTLS is
   * required but not offered, when `auth` is given over cleartext without
   * `allowInsecureAuth`, or with a `TimeoutError` when `timeoutMs` expires.
   * The socket is closed on any failure.
   */
  static async connect(options: SmtpConnectOptions): Promise<SmtpClient> {
    const security = options.security ?? 'starttls';
    const port = options.port ?? (security === 'tls' ? 465 : 587);
    const localName = options.localName ?? 'localhost';
    if (/[\s<>]/.test(localName) || localName === '') throw new TypeError('Invalid EHLO name');
    const scope = abortScope({
      signal: options.signal ?? null,
      ...(options.timeoutMs !== undefined
        ? { timeoutMs: options.timeoutMs, timeoutReason: timeoutError('SMTP connection timeout') }
        : {}),
    });
    const client = new SmtpClient({ reader: [], writer: { write() {} } });
    client.#commandTimeoutMs = options.commandTimeoutMs ?? 300_000;
    client.#closeTimeoutMs = options.closeTimeoutMs ?? 5_000;
    try {
      const socket = await dial({
        hostname: options.hostname,
        port,
        tls: security === 'tls' ? (options.tls ?? {}) : null,
        signal: scope.signal,
        // Without timeoutMs the per-command deadline bounds the connect and
        // any implicit-TLS handshake, so a stalled peer cannot hang it.
        timeoutMs: options.timeoutMs ?? client.#commandTimeoutMs,
        timeoutMessage: 'SMTP connection timeout',
      });
      client.#hostname = options.hostname;
      client.#attach(socket, security === 'tls');
      await withAbort(
        () => client.#open(options, security, port, localName, scope.signal),
        scope.signal,
      );
      return client;
    } catch (error) {
      client.#shutdown();
      throw error;
    } finally {
      scope.dispose();
    }
  }

  /** Extensions from the most recent `EHLO` reply, keyed by upper-case keyword. */
  get extensions(): ReadonlyMap<string, string> {
    return this.#extensions;
  }

  /** Whether the session runs over TLS (implicit or STARTTLS). */
  get secure(): boolean {
    return this.#secure;
  }

  #attach(socket: SmtpSocket, secure: boolean): void {
    const [reader, writer] = socket.split();
    const decoder = new TextDecoder();
    this.#socket = socket;
    this.#secure = secure;
    this.#pull = async () => {
      const result = await reader.read();
      return result.done ? null : decoder.decode(result.value, { stream: true });
    };
    this.#writer = {
      write: async (chunk) => {
        await writer.write(encodeUtf8(chunk));
        await writer.flush();
      },
    };
  }

  async #open(
    options: SmtpConnectOptions,
    security: 'tls' | 'starttls' | 'none',
    port: number,
    localName: string,
    signal: AbortSignal,
  ): Promise<void> {
    await this.#expect(220);
    await this.#ehlo(localName);
    if (security === 'starttls') {
      if (!this.#extensions.has('STARTTLS')) {
        throw new Error(
          'SMTP server does not offer STARTTLS; use security: "none" to allow cleartext',
        );
      }
      await this.#write('STARTTLS\r\n');
      await this.#expect(220);
      // RFC 3207 §4.2: anything already buffered was sent before TLS and must
      // not be trusted as part of the secured session.
      if (this.#buffer !== '') throw new Error('SMTP server sent data before the TLS handshake');
      // The handshake is one more exchange: bounded by the per-command
      // deadline and cancelled with connection setup.
      const secured = await upgradeTls(this.#socket as Socket, {
        hostname: options.hostname,
        port,
        tls: options.tls ?? null,
        signal,
        timeoutMs: this.#commandTimeoutMs,
        timeoutMessage: 'SMTP STARTTLS handshake timed out',
      });
      this.#attach(secured, true);
      await this.#ehlo(localName);
    }
    if (options.auth !== undefined) {
      if (!this.#secure && options.allowInsecureAuth !== true) {
        throw new Error('SMTP AUTH over cleartext requires allowInsecureAuth: true');
      }
      const mechanisms = this.#extensions.get('AUTH');
      if (mechanisms !== undefined && !/(^|\s)PLAIN(\s|$)/i.test(mechanisms)) {
        throw new Error(`SMTP server does not offer AUTH PLAIN (offers: ${mechanisms})`);
      }
      await this.#auth(options.auth.username, options.auth.password);
    }
  }

  async #readLine(): Promise<string> {
    for (;;) {
      const newline = this.#buffer.indexOf('\n');
      // The cap is on the line's text: its CRLF terminator does not count.
      const length =
        newline >= 0
          ? newline - (this.#buffer[newline - 1] === '\r' ? 1 : 0)
          : this.#buffer.length - (this.#buffer.endsWith('\r') ? 1 : 0);
      if (length > MAX_REPLY_LINE) {
        throw new Error(`SMTP reply line exceeds ${MAX_REPLY_LINE} characters`);
      }
      if (newline >= 0) {
        const line = this.#buffer.slice(0, newline).replace(/\r$/, '');
        this.#buffer = this.#buffer.slice(newline + 1);
        return line;
      }
      const chunk = await this.#pull();
      if (chunk === null) {
        if (this.#buffer === '') throw new Error('SMTP connection closed');
        const line = this.#buffer;
        this.#buffer = '';
        return line;
      }
      this.#buffer += chunk;
    }
  }

  async #reply(): Promise<SmtpReply> {
    const lines: string[] = [];
    for (;;) {
      const line = await this.#readLine();
      const code = Number(line.slice(0, 3));
      if (!/^\d{3}([ -]|$)/.test(line)) throw new Error(`SMTP malformed reply: ${line}`);
      lines.push(line.slice(4));
      if (line[3] !== '-') return { code, lines };
      if (lines.length >= MAX_REPLY_LINES) {
        throw new Error(`SMTP reply exceeds ${MAX_REPLY_LINES} lines`);
      }
    }
  }

  async #expect(expected: number): Promise<SmtpReply> {
    const reply = await this.#bounded(() => this.#reply(), `reply to ${this.#lastCommand}`);
    if (reply.code !== expected) throw new SmtpError(expected, reply);
    return reply;
  }

  async #write(line: string, command = /^[A-Za-z]+/.exec(line)?.[0] ?? 'DATA'): Promise<void> {
    // Only the verb is recorded: an AUTH line carries credentials.
    this.#lastCommand = command;
    await this.#bounded(() => this.#writer.write(line), command);
  }

  /**
   * Run one wire operation under the session's per-command deadline. On
   * expiry the socket is closed (which also fails the stranded operation) and
   * the client can no longer be used.
   */
  async #bounded<T>(operation: () => Promise<T> | T, what: string): Promise<T> {
    const limit = this.#commandTimeoutMs;
    if (limit === undefined || this.#socket === null) return await operation();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const expired = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        reject(timeoutError(`SMTP ${what} timed out after ${limit} ms`));
        this.#shutdown();
      }, limit);
    });
    try {
      return await Promise.race([operation(), expired, this.#tornDown]);
    } finally {
      clearTimeout(timer);
    }
  }

  async #ehlo(localName: string): Promise<void> {
    await this.#write(`EHLO ${localName}\r\n`);
    const reply = await this.#expect(250);
    this.#extensions = new Map();
    for (const line of reply.lines.slice(1)) {
      const [keyword = '', ...params] = line.trim().split(/\s+/);
      if (keyword !== '') this.#extensions.set(keyword.toUpperCase(), params.join(' '));
    }
  }

  async #auth(username: string, password: string): Promise<void> {
    await this.#write(`AUTH PLAIN ${b64(`\0${username}\0${password}`)}\r\n`);
    await this.#expect(235);
  }

  async #transaction(message: EmailMessage): Promise<EmailSendResult> {
    // Render first: it validates every header before anything is sent.
    const data = dotStuff(renderMessage(message));
    const from = envelopeAddress(message.from);
    const recipients = list(message.to).map(envelopeAddress);
    // The body is always 7-bit; only non-ASCII addresses need SMTPUTF8
    // (RFC 6531), which also makes the headers 8-bit.
    const utf8 = !isAscii(from) || recipients.some((address) => !isAscii(address));
    let parameters = '';
    if (utf8) {
      if (!this.#extensions.has('SMTPUTF8')) {
        throw new Error('SMTP server does not offer SMTPUTF8, required for non-ASCII addresses');
      }
      parameters = this.#extensions.has('8BITMIME') ? ' BODY=8BITMIME SMTPUTF8' : ' SMTPUTF8';
    }
    await this.#write(`MAIL FROM:<${from}>${parameters}\r\n`);
    await this.#expect(250);
    const accepted: string[] = [];
    const rejected: string[] = [];
    let refusal: SmtpError | null = null;
    for (const address of recipients) {
      await this.#write(`RCPT TO:<${address}>\r\n`);
      const reply = await this.#bounded(() => this.#reply(), 'reply to RCPT');
      if (reply.code === 250 || reply.code === 251) {
        accepted.push(address);
      } else {
        rejected.push(address);
        refusal = new SmtpError(250, reply);
      }
    }
    // Nobody to deliver to: fail the send (and reset the transaction).
    if (accepted.length === 0 && refusal !== null) throw refusal;
    await this.#write('DATA\r\n');
    await this.#expect(354);
    await this.#write(data + '\r\n.\r\n', 'DATA');
    await this.#expect(250);
    return { accepted, rejected };
  }

  /**
   * Send one message.
   *
   * On a connected session this runs `MAIL FROM`, one `RCPT TO` per
   * recipient, and `DATA`; credentials belong to `connect()`. On a client
   * built from a caller-supplied connection it runs the whole conversation,
   * issuing `AUTH PLAIN` when `username` or `password` is given, and ends
   * with `QUIT`.
   *
   * Resolves with the accepted envelope recipients and, in `rejected`, those
   * the server refused at `RCPT TO`; the message is still delivered to the
   * accepted ones. When every recipient is refused the send rejects with the
   * last refusal's `SmtpError`. A non-ASCII envelope address requires the
   * server's SMTPUTF8 extension (then `MAIL FROM` carries `SMTPUTF8`, and
   * `BODY=8BITMIME` when offered) and otherwise rejects before `MAIL FROM`.
   */
  send(
    message: EmailMessage,
    options: { username?: string; password?: string } = {},
  ): Promise<EmailSendResult> {
    // Checked now, not when the queued send starts: a send made before
    // close() still runs, and one made after it is refused.
    if (this.#closed || this.#closing !== null) {
      return Promise.reject(new Error('SMTP client is closed'));
    }
    const run = this.#queue.then(() => this.#send(message, options));
    this.#queue = run.catch(() => {});
    return run;
  }

  async #send(
    message: EmailMessage,
    options: { username?: string; password?: string },
  ): Promise<EmailSendResult> {
    if (this.#closed) throw new Error('SMTP client is closed');
    const session = this.#socket !== null;
    if (session && (options.username !== undefined || options.password !== undefined)) {
      throw new TypeError('Pass credentials to SmtpClient.connect() for a connected session');
    }
    const sendId = `smtp-${++_smtpSeq}`;
    const detail = { sendId, hostname: this.#hostname, recipients: list(message.to).length };
    publishSmtp('start', detail);
    try {
      let result: EmailSendResult;
      if (session) {
        result = await this.#transaction(message);
      } else {
        await this.#expect(220);
        await this.#ehlo('localhost');
        if (options.username !== undefined || options.password !== undefined) {
          await this.#auth(options.username ?? '', options.password ?? '');
        }
        result = await this.#transaction(message);
        await this.#write('QUIT\r\n');
        await this.#expect(221);
      }
      publishSmtp('end', { ...detail, accepted: result.accepted?.length ?? 0 });
      return result;
    } catch (error) {
      publishSmtp('error', { ...detail, error });
      if (session) await this.#recover(error);
      throw error;
    }
  }

  /** Reset a refused transaction; any other failure ends the session. */
  async #recover(error: unknown): Promise<void> {
    if (error instanceof SmtpError) {
      try {
        await this.#write('RSET\r\n');
        await this.#expect(250);
        return;
      } catch {}
    }
    this.#shutdown();
  }

  /**
   * End the session: wait for in-flight sends, send `QUIT`, wait for the
   * reply, and close the socket, all within `closeTimeoutMs` (the socket is
   * closed when it expires, failing anything still pending). Idempotent; a
   * client built from a caller-supplied connection is only marked closed.
   */
  close(): Promise<void> {
    if (this.#closing !== null) return this.#closing;
    if (this.#closed) return Promise.resolve();
    this.#closing = this.#close().finally(() => {
      this.#closed = true;
    });
    return this.#closing;
  }

  async #close(): Promise<void> {
    const socket = this.#socket;
    if (socket === null) {
      await this.#queue;
      return;
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    const expired = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, this.#closeTimeoutMs);
    });
    const quit = (async () => {
      await this.#queue;
      await this.#writer.write('QUIT\r\n');
      await this.#reply();
    })().catch(() => {});
    try {
      await Promise.race([quit, expired]);
    } finally {
      clearTimeout(timer);
      this.#shutdown();
    }
  }

  /** Close the session; enables `await using`. */
  async [Symbol.asyncDispose](): Promise<void> {
    await this.close();
  }
}

/**
 * Use an `SmtpClient` wherever an `EmailTransport` is accepted.
 *
 * `SmtpClient` already implements `EmailTransport`, so this identity helper
 * only narrows the type: it keeps the client's SMTP-specific AUTH options out
 * of code written against the generic transport interface.
 *
 * ```ts no_run
 * import { SmtpClient, smtpTransport, send } from 'fino:email';
 *
 * const client = new SmtpClient({ reader: replies, writer: socket });
 * await send(message, { transport: smtpTransport(client) });
 * ```
 */
export function smtpTransport(client: SmtpClient): EmailTransport {
  return client;
}

function parseMessageHeaders(headerSection: string): Array<{ name: string; value: string }> {
  const unfolded: string[] = [];
  for (const line of headerSection.split('\r\n')) {
    if (line.length === 0) continue;
    if ((line[0] === ' ' || line[0] === '\t') && unfolded.length > 0) {
      unfolded[unfolded.length - 1] += `\r\n${line}`;
    } else {
      unfolded.push(line);
    }
  }
  const parsed: Array<{ name: string; value: string }> = [];
  for (const line of unfolded) {
    const colon = line.indexOf(':');
    if (colon === -1) continue;
    parsed.push({
      name: line.slice(0, colon).trim().toLowerCase(),
      value: line.slice(colon + 1),
    });
  }
  return parsed;
}

function canonicalizeDkimHeaderValue(value: string): string {
  return value
    .replace(/\r\n[ \t]+/g, ' ')
    .replace(/[ \t]+/g, ' ')
    .trim();
}

/**
 * Create a `DKIM-Signature` header for a rendered message.
 *
 * Splits the message on the first `\r\n\r\n` boundary so multipart bodies are
 * hashed in full with SHA-256 to fill the `bh=` tag (base64url), extracts and
 * canonicalizes the headers named in `options.headers` (bottom-up per RFC 6376
 * §5.4.2 using relaxed header canonicalization), assembles the DKIM tag list
 * (`v=1; a=hmac-sha256; d=...; s=...; t=...; h=...; bh=...`), and signs the
 * canonicalized headers followed by `dkim-signature:<fields>` with HMAC-SHA256
 * keyed by `privateKey` to fill the `b=` tag (also base64url). `now` overrides
 * the `t=` timestamp (seconds since the epoch) for deterministic output in
 * tests.
 *
 * Note the algorithm: `a=hmac-sha256` is a symmetric-key scheme, so the
 * signature can only be checked by a party that shares the key. That suits
 * first-party verification pipelines; it is not the RSA/Ed25519 public-key
 * signing that third-party receivers expect from RFC 6376.
 *
 * ```ts no_run
 * import { renderMessage, dkimSign } from 'fino:email';
 *
 * const raw = renderMessage(message);
 * const header = await dkimSign(raw, {
 *   domain: 'example.test',
 *   selector: 's1',
 *   privateKey: sharedKey,
 *   headers: ['from', 'to', 'subject']
 * });
 * const signed = `${header}\r\n${raw}`;
 * ```
 */
export async function dkimSign(
  message: string,
  options: {
    domain: string;
    selector: string;
    privateKey: string | Uint8Array | ArrayBuffer;
    headers: string[];
    now?: number;
  },
): Promise<string> {
  const sep = message.indexOf('\r\n\r\n');
  const headerSection = sep === -1 ? message : message.slice(0, sep);
  const body = sep === -1 ? '' : message.slice(sep + 4);
  const parsedHeaders = parseMessageHeaders(headerSection);
  const used = new Uint8Array(parsedHeaders.length);
  const normalizedHeaderNames = options.headers.map((h) => h.trim().toLowerCase());
  const signedHeaders: string[] = [];
  for (const target of normalizedHeaderNames) {
    for (let i = parsedHeaders.length - 1; i >= 0; i--) {
      if (used[i] === 0 && parsedHeaders[i]!.name === target) {
        used[i] = 1;
        signedHeaders.push(`${target}:${canonicalizeDkimHeaderValue(parsedHeaders[i]!.value)}`);
        break;
      }
    }
  }
  const bh = base64urlEncode(digest('sha-256', toBytes(body)));
  const fields = `v=1; a=hmac-sha256; d=${options.domain}; s=${options.selector}; t=${options.now ?? Math.floor(Date.now() / 1000)}; h=${normalizedHeaderNames.join(':')}; bh=${bh}; b=`;
  const signingInput =
    signedHeaders.length > 0
      ? `${signedHeaders.join('\r\n')}\r\ndkim-signature:${fields}`
      : `dkim-signature:${fields}`;
  const sig = base64urlEncode(hmac('sha-256', toBytes(options.privateKey), toBytes(signingInput)));
  return `DKIM-Signature: ${fields}${sig}`;
}

/**
 * Create a reusable DKIM signer function.
 *
 * Binds the signing options once and returns a function that signs each
 * rendered message it is given — convenient when every outbound message from
 * a domain shares the same selector and key.
 *
 * ```ts no_run
 * import { renderMessage, dkimSigner } from 'fino:email';
 *
 * const sign = dkimSigner({
 *   domain: 'example.test',
 *   selector: 's1',
 *   privateKey: sharedKey,
 *   headers: ['from', 'to', 'subject']
 * });
 *
 * const raw = renderMessage(message);
 * const header = await sign(raw);
 * ```
 */
export function dkimSigner(options: Parameters<typeof dkimSign>[1]) {
  return (message: string) => dkimSign(message, options);
}
