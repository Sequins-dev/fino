/**
 * fino:email SMTP sessions over real loopback sockets: the dialer-backed
 * SmtpClient.connect(), STARTTLS, AUTH policy, multi-line replies, RSET
 * recovery, deadlines, telemetry topics, asyncDispose, and RFC 2045 base64
 * line wrapping.
 */
import { describe, it } from 'fino:test/test';
import { decodeBase64 } from 'fino:bytes';
import { topic } from 'fino:context/topic';
import { SmtpClient, SmtpError, renderMessage } from 'fino:email';
import { Socket } from 'fino:net/socket';
import { TlsSocket, createTlsServerContext } from 'fino:net/tls';
import { tlsAvailable } from 'internal:openssl';
import { runtimeTopicName } from 'internal:diagnostics';
import * as loop from 'internal:runtime/loop';

const skipTls = !tlsAvailable && 'OpenSSL (libssl) not available';
const CERT_PATH = new URL('./net/fixtures/test.crt', import.meta.url).pathname;
const KEY_PATH = new URL('./net/fixtures/test.key', import.meta.url).pathname;

interface Conn {
  line(): Promise<string | null>;
  send(text: string): Promise<void>;
  startTls(): Promise<void>;
  close(): void;
}

type Halves = [
  { read(): Promise<{ done: boolean; value?: Uint8Array }> },
  { write(chunk: Uint8Array): unknown; flush(): Promise<void> },
];

function lineConn(socket: Socket): Conn {
  let current: Socket | TlsSocket = socket;
  let [reader, writer] = current.split() as unknown as Halves;
  const decoder = new TextDecoder();
  let buffer = '';
  return {
    async line() {
      for (;;) {
        const i = buffer.indexOf('\r\n');
        if (i >= 0) {
          const line = buffer.slice(0, i);
          buffer = buffer.slice(i + 2);
          return line;
        }
        const result = await reader.read().catch(() => ({ done: true }) as const);
        if (result.done || result.value === undefined) return null;
        buffer += decoder.decode(result.value, { stream: true });
      }
    },
    async send(text) {
      await writer.write(new TextEncoder().encode(text));
      await writer.flush();
    },
    async startTls() {
      const { ctx } = createTlsServerContext({ cert: CERT_PATH, key: KEY_PATH });
      current = await TlsSocket.accept(socket.fd, ctx);
      [reader, writer] = current.split() as unknown as Halves;
    },
    close() {
      current.close();
    },
  };
}

interface ServerOptions {
  extensions?: string[];
  greet?: boolean;
  rejectRecipient?: string;
  /** Never answer this verb (the connection stays open). */
  stallOn?: string;
  /** Answer STARTTLS with 220, then never run the TLS handshake. */
  stallTls?: boolean;
  /** Raw greeting to send instead of the default 220 line. */
  greeting?: string;
}

/** Minimal scripted SMTP server; records every command line it receives. */
function smtpServer(options: ServerOptions = {}) {
  const listener = Socket.listen({ family: 'ipv4', ip: '127.0.0.1', port: 0 });
  const port = (listener.address as { port: number }).port;
  const commands: string[] = [];
  const messages: string[] = [];
  let conn: Conn | null = null;
  const done = (async () => {
    const socket = await listener.accept();
    if (socket === null) return;
    conn = lineConn(socket);
    if (options.greet === false) return;
    await conn.send(options.greeting ?? '220 mx.example.test ESMTP\r\n');
    for (;;) {
      const line = await conn.line();
      if (line === null) return;
      commands.push(line);
      const verb = line.split(' ')[0]!.toUpperCase();
      if (verb === options.stallOn) continue;
      if (verb === 'EHLO') {
        const ext = options.extensions ?? ['AUTH PLAIN LOGIN', '8BITMIME'];
        const lines = ['mx.example.test', ...ext];
        const text = lines
          .map((l, i) => `250${i === lines.length - 1 ? ' ' : '-'}${l}\r\n`)
          .join('');
        // Split the multi-line reply across writes to exercise reassembly.
        await conn.send(text.slice(0, 7));
        await conn.send(text.slice(7));
      } else if (verb === 'STARTTLS') {
        await conn.send('220 ready\r\n');
        if (options.stallTls) return;
        await conn.startTls();
      } else if (verb === 'AUTH') await conn.send('235 ok\r\n');
      else if (verb === 'MAIL' || verb === 'RSET') await conn.send('250 ok\r\n');
      else if (verb === 'RCPT') {
        await conn.send(
          options.rejectRecipient !== undefined && line.includes(options.rejectRecipient)
            ? '550 5.1.1 no such user\r\n'
            : '250 ok\r\n',
        );
      } else if (verb === 'DATA') {
        await conn.send('354 go\r\n');
        const body: string[] = [];
        for (;;) {
          const data = await conn.line();
          if (data === null || data === '.') break;
          body.push(data);
        }
        messages.push(body.join('\r\n'));
        await conn.send('250 queued\r\n');
      } else if (verb === 'QUIT') {
        await conn.send('221 bye\r\n');
        conn.close();
        return;
      } else await conn.send('502 unknown\r\n');
    }
  })();
  return {
    port,
    commands,
    messages,
    done,
    close() {
      (conn as Conn | null)?.close();
      listener.close();
    },
  };
}

const message = (to: string, text = 'hello') => ({
  from: 'Ada <ada@example.test>',
  to,
  subject: 'Session',
  text,
});

describe('SmtpClient.connect()', () => {
  it('runs several transactions on one session, recovers with RSET, and QUITs on dispose', async (t) => {
    const server = smtpServer({ rejectRecipient: 'nobody@' });
    const events: string[] = [];
    const handles = ['start', 'end', 'error'].map((phase) =>
      topic(runtimeTopicName('smtp', 'send', phase)).subscribe(() => events.push(phase)),
    );
    try {
      {
        await using client = await SmtpClient.connect({
          hostname: '127.0.0.1',
          port: server.port,
          security: 'none',
          auth: { username: 'u', password: 'p' },
          allowInsecureAuth: true,
          timeoutMs: 5_000,
        });
        t.equal(client.extensions.get('AUTH'), 'PLAIN LOGIN', 'multi-line EHLO is parsed');
        t.equal(client.secure, false);
        t.deepEqual((await client.send(message('b@example.test'))).accepted, ['b@example.test']);
        await t.rejects(
          () => client.send(message('nobody@example.test')),
          (error: unknown) => error instanceof SmtpError && error.code === 550,
        );
        t.deepEqual((await client.send(message('c@example.test', '.dot'))).accepted, [
          'c@example.test',
        ]);
      }
      await server.done;
      t.deepEqual(
        server.commands.map((c) => c.split(/[ :]/)[0]),
        [
          'EHLO',
          'AUTH',
          'MAIL',
          'RCPT',
          'DATA',
          'MAIL',
          'RCPT',
          'RSET',
          'MAIL',
          'RCPT',
          'DATA',
          'QUIT',
        ],
        'one greeting, one AUTH, RSET after the refusal, QUIT on dispose',
      );
      t.equal(server.messages.length, 2);
      t.ok(server.messages[1]!.includes('\r\n..dot'), 'DATA is dot-stuffed');
      t.deepEqual(events, ['start', 'end', 'start', 'error', 'start', 'end']);
    } finally {
      for (const handle of handles) handle.dispose();
      server.close();
    }
  });

  it('refuses AUTH over cleartext unless allowInsecureAuth is set', async (t) => {
    const server = smtpServer();
    try {
      await t.rejects(
        () =>
          SmtpClient.connect({
            hostname: '127.0.0.1',
            port: server.port,
            security: 'none',
            auth: { username: 'u', password: 'p' },
          }),
        /allowInsecureAuth/,
      );
      await server.done;
      t.notOk(
        server.commands.some((c) => c.startsWith('AUTH')),
        'credentials were never sent',
      );
    } finally {
      server.close();
    }
  });

  it('requires STARTTLS by default and fails when the server does not offer it', async (t) => {
    const server = smtpServer({ extensions: ['AUTH PLAIN'] });
    try {
      await t.rejects(
        () => SmtpClient.connect({ hostname: '127.0.0.1', port: server.port }),
        /STARTTLS/,
      );
      await server.done;
      t.deepEqual(server.commands, ['EHLO localhost']);
    } finally {
      server.close();
    }
  });

  it(
    'upgrades with STARTTLS, verifies the certificate, and re-issues EHLO',
    { skip: skipTls },
    async (t) => {
      const server = smtpServer({ extensions: ['STARTTLS', 'AUTH PLAIN'] });
      try {
        const client = await SmtpClient.connect({
          hostname: 'localhost',
          port: server.port,
          tls: { ca: CERT_PATH },
          auth: { username: 'u', password: 'p' },
          localName: 'client.example.test',
        });
        t.equal(client.secure, true);
        await client.send(message('b@example.test'));
        await client.close();
        await client.close();
        await server.done;
        t.deepEqual(
          server.commands.map((c) => c.split(/[ :]/)[0]),
          ['EHLO', 'STARTTLS', 'EHLO', 'AUTH', 'MAIL', 'RCPT', 'DATA', 'QUIT'],
        );
        t.equal(server.commands[0], 'EHLO client.example.test');
      } finally {
        server.close();
      }
    },
  );

  it('times out a server that never greets and closes the socket', async (t) => {
    const server = smtpServer({ greet: false });
    try {
      await t.rejects(
        () =>
          SmtpClient.connect({
            hostname: '127.0.0.1',
            port: server.port,
            security: 'none',
            timeoutMs: 100,
          }),
        (error: unknown) =>
          (error as Error).name === 'TimeoutError' &&
          (error as Error).message === 'SMTP connection timeout',
      );
    } finally {
      server.close();
    }
  });
});

/** Settle within `ms` or reject, so a regression fails instead of hanging. */
function within<T>(promise: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    promise,
    new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => reject(new Error(`${what} did not settle in ${ms} ms`)), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

const plain = (port: number, extra: Record<string, unknown> = {}) =>
  SmtpClient.connect({ hostname: '127.0.0.1', port, security: 'none', timeoutMs: 5_000, ...extra });

describe('SmtpClient sessions: recipients, SMTPUTF8, and deadlines', () => {
  it('reports refused recipients in rejected and still delivers to the rest', async (t) => {
    const server = smtpServer({ rejectRecipient: 'nobody@' });
    try {
      const client = await plain(server.port);
      const result = await client.send({
        ...message('b@example.test'),
        to: ['b@example.test', 'nobody@example.test', 'c@example.test'],
      });
      t.deepEqual(result.accepted, ['b@example.test', 'c@example.test']);
      t.deepEqual(result.rejected, ['nobody@example.test']);
      t.equal(server.messages.length, 1, 'DATA was sent');
      await client.close();
    } finally {
      server.close();
    }
  });

  it('requires SMTPUTF8 for non-ASCII addresses and negotiates it when offered', async (t) => {
    const without = smtpServer({ extensions: ['8BITMIME'] });
    try {
      const client = await plain(without.port);
      await t.rejects(() => client.send(message('jörg@example.test')), /SMTPUTF8/);
      t.notOk(
        without.commands.some((c) => c.startsWith('MAIL')),
        'no MAIL FROM was sent',
      );
      await client.close();
    } finally {
      without.close();
    }
    const withUtf8 = smtpServer({ extensions: ['8BITMIME', 'SMTPUTF8'] });
    try {
      const client = await plain(withUtf8.port);
      t.deepEqual((await client.send(message('jörg@example.test'))).accepted, [
        'jörg@example.test',
      ]);
      t.equal(
        withUtf8.commands.find((c) => c.startsWith('MAIL')),
        'MAIL FROM:<ada@example.test> BODY=8BITMIME SMTPUTF8',
      );
      t.ok(withUtf8.commands.includes('RCPT TO:<jörg@example.test>'));
      await client.close();
    } finally {
      withUtf8.close();
    }
  });

  it('closes the session when a reply misses commandTimeoutMs', async (t) => {
    const server = smtpServer({ stallOn: 'MAIL' });
    try {
      const client = await plain(server.port, { commandTimeoutMs: 1_000 });
      await t.rejects(
        () => client.send(message('b@example.test')),
        (error: unknown) =>
          (error as Error).name === 'TimeoutError' &&
          (error as Error).message === 'SMTP reply to MAIL timed out after 1000 ms',
      );
      await within(server.done, 3_000, 'server seeing the socket close');
      await t.rejects(() => client.send(message('b@example.test')), /closed/);
      await client.close();
    } finally {
      server.close();
    }
  });

  it('bounds close() by closeTimeoutMs when QUIT is never answered', async (t) => {
    const server = smtpServer({ stallOn: 'QUIT' });
    try {
      const client = await plain(server.port, { closeTimeoutMs: 100 });
      await client.send(message('b@example.test'));
      await within(client.close(), 3_000, 'close()');
      await within(server.done, 3_000, 'server seeing the socket close');
      t.equal(server.commands.at(-1), 'QUIT');
    } finally {
      server.close();
    }
  });
});

describe('SmtpClient handshake deadlines, close ordering, and reply bounds', () => {
  it(
    'bounds a stalled STARTTLS handshake by commandTimeoutMs without timeoutMs',
    { skip: skipTls },
    async (t) => {
      const server = smtpServer({ extensions: ['STARTTLS'], stallTls: true });
      try {
        await t.rejects(
          () =>
            within(
              SmtpClient.connect({
                hostname: '127.0.0.1',
                port: server.port,
                commandTimeoutMs: 1_000,
              }),
              5_000,
              'connect() with a stalled STARTTLS handshake',
            ),
          (error: unknown) =>
            (error as Error).name === 'TimeoutError' &&
            (error as Error).message === 'SMTP STARTTLS handshake timed out',
        );
      } finally {
        server.close();
      }
    },
  );

  it(
    'cancels a stalled STARTTLS handshake with the connect signal',
    { skip: skipTls },
    async (t) => {
      const server = smtpServer({ extensions: ['STARTTLS'], stallTls: true });
      const controller = new AbortController();
      const reason = new Error('stop connecting');
      const events: string[] = [];
      // Abort once the handshake has started, so the signal is what ends it.
      const handles = ['start', 'end', 'error'].map((phase) =>
        topic(runtimeTopicName('tls', 'handshake', phase)).subscribe(() => {
          events.push(phase);
          if (phase === 'start') setTimeout(() => controller.abort(reason), 50);
        }),
      );
      try {
        await t.rejects(
          () =>
            within(
              SmtpClient.connect({
                hostname: '127.0.0.1',
                port: server.port,
                signal: controller.signal,
              }),
              5_000,
              'connect() after abort',
            ),
          (error: unknown) => error === reason,
        );
        t.deepEqual(events, ['start', 'error'], 'tls:handshake reports the aborted handshake');
      } finally {
        for (const handle of handles) handle.dispose();
        server.close();
      }
    },
  );

  it('bounds a stalled implicit-TLS handshake without timeoutMs', { skip: skipTls }, async (t) => {
    const listener = Socket.listen({ family: 'ipv4', ip: '127.0.0.1', port: 0 });
    const port = (listener.address as { port: number }).port;
    // Accept and never answer the ClientHello.
    const accepted = listener.accept();
    try {
      await t.rejects(
        () =>
          within(
            SmtpClient.connect({
              hostname: '127.0.0.1',
              port,
              security: 'tls',
              tls: { rejectUnauthorized: false },
              commandTimeoutMs: 200,
            }),
            5_000,
            'connect() with a stalled implicit-TLS handshake',
          ),
        (error: unknown) => (error as Error).name === 'TimeoutError',
      );
    } finally {
      (await accepted)?.close();
      listener.close();
    }
  });

  it('lets a send made before close() finish, then refuses new sends', async (t) => {
    const server = smtpServer();
    try {
      const client = await plain(server.port);
      const sending = client.send(message('b@example.test'));
      await client.close();
      t.deepEqual((await sending).accepted, ['b@example.test'], 'the in-flight send completed');
      await t.rejects(() => client.send(message('c@example.test')), /closed/);
      await within(server.done, 3_000, 'server seeing QUIT');
      t.deepEqual(
        server.commands.map((c) => c.split(/[ :]/)[0]),
        ['EHLO', 'MAIL', 'RCPT', 'DATA', 'QUIT'],
        'QUIT follows the queued transaction',
      );
      t.equal(server.messages.length, 1);
    } finally {
      server.close();
    }
  });

  it('leaves no timers behind when connect() fails mid-command', async (t) => {
    // Closing the socket does not settle a read already waiting on it, so the
    // per-command deadline must be released explicitly on failure.
    const server = smtpServer({ stallOn: 'EHLO' });
    const timersBefore = loop._activeHandleCounts().referencedTimers;
    try {
      const controller = new AbortController();
      const reason = new Error('stop connecting');
      const abort = setTimeout(() => controller.abort(reason), 100);
      await t.rejects(
        () =>
          within(
            SmtpClient.connect({
              hostname: '127.0.0.1',
              port: server.port,
              security: 'none',
              signal: controller.signal,
            }),
            5_000,
            'connect() after abort',
          ),
        (error: unknown) => error === reason,
      );
      clearTimeout(abort);
      await new Promise((resolve) => setTimeout(resolve, 10));
      t.equal(
        loop._activeHandleCounts().referencedTimers,
        timersBefore,
        'the commandTimeoutMs deadline is cleared',
      );
    } finally {
      server.close();
    }
  });

  it('accepts a reply line of exactly 4096 characters before its CRLF', async (t) => {
    const text = 'a'.repeat(4096 - 4);
    const server = smtpServer({ greeting: `220 ${text}\r\n` });
    try {
      const client = await plain(server.port);
      await client.close();
      t.ok(true, 'the CRLF is not counted against the cap');
    } finally {
      server.close();
    }
    const over = smtpServer({ greeting: `220 ${text}a\r\n` });
    try {
      await t.rejects(() => plain(over.port), /reply line exceeds 4096 characters/);
    } finally {
      over.close();
    }
  });

  it('rejects an over-long reply line', async (t) => {
    const server = smtpServer({ greeting: `220 ${'a'.repeat(5_000)}\r\n` });
    try {
      await t.rejects(() => plain(server.port), /reply line exceeds 4096 characters/);
    } finally {
      server.close();
    }
  });

  it('rejects a reply with unbounded continuation lines', async (t) => {
    const server = smtpServer({ greeting: '220-more\r\n'.repeat(300) + '220 done\r\n' });
    try {
      await t.rejects(() => plain(server.port), /reply exceeds 256 lines/);
    } finally {
      server.close();
    }
  });
});

describe('SMTP message and envelope encoding', () => {
  const base = {
    from: 'a@example.test',
    to: 'b@example.test',
    subject: 'x',
    date: new Date('2020-01-02T03:04:05Z'),
    messageId: '<m@example.test>',
    boundary: 'b',
  };
  const lines = (raw: string) => raw.split('\r\n');

  it('sends ASCII bodies as 7bit and other bodies as quoted-printable', (t) => {
    const ascii = renderMessage({ ...base, text: 'plain ascii' });
    t.ok(ascii.includes('Content-Transfer-Encoding: 7bit\r\n\r\nplain ascii\r\n'));
    const utf8 = renderMessage({ ...base, text: 'Grüße = 100%' });
    t.ok(
      utf8.includes('Content-Transfer-Encoding: quoted-printable\r\n\r\nGr=C3=BC=C3=9Fe =3D 100%'),
    );
    t.notOk(/[^\x00-\x7f]/.test(utf8), 'the rendered message is 7-bit');
    const both = renderMessage({ ...base, text: 'ü', html: '<p>ü</p>' });
    t.equal(both.match(/quoted-printable/g)?.length, 2, 'each alternative is encoded');
  });

  it('keeps every line within 998 octets', (t) => {
    const long = renderMessage({
      ...base,
      text: 'word '.repeat(400),
      subject: 'subject '.repeat(200),
    });
    t.ok(
      lines(long).every((line) => line.length <= 998),
      'no line over 998',
    );
    t.ok(long.includes('Content-Transfer-Encoding: quoted-printable'), 'long lines are encoded');
    t.ok(lines(long).filter((line) => line.startsWith(' subject')).length > 1, 'subject is folded');
    t.throws(
      () => renderMessage({ ...base, text: 'x', subject: 'y'.repeat(1200) }),
      /998/,
      'an unfoldable header line throws',
    );
  });

  it('encodes non-ASCII subjects and display names as RFC 2047 words', (t) => {
    const raw = renderMessage({
      ...base,
      from: 'Jörg Müller <jorg@example.test>',
      to: ['"Smith, Jane" <jane@example.test>', 'Evil" <x@evil.test>, "y <ok@example.test>'],
      subject: 'Grüße aus Köln',
      text: 'x',
    });
    t.ok(raw.includes('From: =?UTF-8?B?'), 'encoded display name');
    t.ok(raw.includes('<jorg@example.test>'));
    t.ok(raw.includes('Subject: =?UTF-8?B?'));
    t.ok(raw.includes('"Smith, Jane" <jane@example.test>'), 'specials are quoted');
    t.ok(
      raw.includes('"Evil\\" <x@evil.test>, \\"y" <ok@example.test>'),
      'quotes inside a display name are escaped, not left to open a new mailbox',
    );
    t.notOk(/[^\x00-\x7f]/.test(raw));
  });

  it('rejects Message-ID, boundary, and content-type injection and encodes filenames', (t) => {
    t.throws(
      () => renderMessage({ ...base, text: 'x', messageId: '<a@b>\r\nBcc: x' }),
      /Message-ID/,
    );
    t.throws(() => renderMessage({ ...base, text: 'x', messageId: 'no-brackets@x' }), /Message-ID/);
    t.throws(() => renderMessage({ ...base, text: 'x', boundary: 'b"\r\nX: y' }), /boundary/);
    const attach = (attachment: Record<string, unknown>) =>
      renderMessage({
        ...base,
        text: 'x',
        attachments: [{ filename: 'a.txt', content: 'QUJD', ...attachment }],
      });
    t.throws(() => attach({ contentType: 'text/plain\r\nBcc: x' }), /content type/);
    t.throws(() => attach({ contentType: 'text/plain; name="a\r\n"' }), /content type/);
    t.throws(() => attach({ contentType: 'text/plain\r\n;x=y' }), /content type/);
    t.throws(() => attach({ contentType: 'text/plain;\r\n x=y' }), /content type/);
    t.ok(
      attach({ contentType: 'text/csv; charset=utf-8' }).includes(
        'Content-Type: text/csv; charset=utf-8',
      ),
    );
    t.ok(attach({}).includes('filename="a.txt"'));
    const quoted = attach({ filename: 'a"b.txt' });
    t.ok(quoted.includes("filename*=UTF-8''a%22b.txt"), 'a quote forces RFC 2231');
    const longName = attach({ filename: 'отчёт-'.repeat(20) + '.pdf' });
    t.ok(longName.includes("filename*0*=UTF-8''"), 'long names continue');
    t.ok(longName.includes('filename*1*='));
    t.ok(lines(longName).every((line) => line.length <= 78));
  });

  it('normalizes lone CR and LF in DATA so no terminator can be smuggled', async (t) => {
    const writes: string[] = [];
    const client = new SmtpClient({
      reader: [
        '220 ready\r\n',
        '250 ok\r\n',
        '250 ok\r\n',
        '250 ok\r\n',
        '354 go\r\n',
        '250 ok\r\n',
        '221 bye\r\n',
      ],
      writer: { write: (chunk: string) => void writes.push(chunk) },
    });
    await client.send({ ...base, text: 'one\r.\rMAIL FROM:<x@evil.test>\n.\ntwo' });
    const data = writes.find((w) => w.endsWith('\r\n.\r\n'))!;
    t.notOk(/\r(?!\n)/.test(data), 'no lone CR');
    t.notOk(/(?<!\r)\n/.test(data), 'no lone LF');
    t.equal(data.match(/\r\n\.\r\n/g)?.length, 1, 'only the real terminator');
    t.ok(data.includes('\r\n..\r\n'), 'smuggled dots are stuffed');
  });

  it('wraps base64 attachment bodies at 76 characters (RFC 2045 §6.8)', (t) => {
    const bytes = new Uint8Array(300).map((_, i) => i % 256);
    const preEncoded = 'QUJD'.repeat(60);
    const raw = renderMessage({
      from: 'a@example.test',
      to: 'b@example.test',
      subject: 'Attachments',
      text: 'see attached',
      boundary: 'b',
      attachments: [
        { filename: 'bytes.bin', content: bytes },
        { filename: 'pre.txt', content: preEncoded },
      ],
    });
    const parts = raw.split('--b\r\n').slice(2);
    t.equal(parts.length, 2);
    for (const part of parts) {
      const body = part.split('\r\n\r\n')[1]!.split('\r\n--b')[0]!.trimEnd();
      const lines = body.split('\r\n');
      t.ok(lines.length > 1, 'long bodies span several lines');
      t.ok(
        lines.every((line) => line.length <= 76),
        `every line is at most 76 characters: ${lines.map((l) => l.length)}`,
      );
    }
    const first = parts[0]!.split('\r\n\r\n')[1]!.split('\r\n--b')[0]!;
    t.deepEqual(decodeBase64(first.replace(/\s+/g, '')), bytes, 'content round-trips');
  });

  it('rejects envelope addresses that could inject SMTP commands', async (t) => {
    const writes: string[] = [];
    const client = new SmtpClient({
      reader: ['220 ready\r\n', '250 ok\r\n'],
      writer: { write: (chunk: string) => void writes.push(chunk) },
    });
    await t.rejects(
      () =>
        client.send({
          from: 'a@example.test',
          to: 'b@example.test> NOTIFY=NEVER',
          subject: 'x',
          text: 'x',
        }),
      /envelope address/,
    );
    t.notOk(
      writes.some((w) => w.startsWith('MAIL') || w.startsWith('RCPT')),
      'no envelope command was written',
    );
  });
});
