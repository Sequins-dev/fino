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
    await conn.send('220 mx.example.test ESMTP\r\n');
    for (;;) {
      const line = await conn.line();
      if (line === null) return;
      commands.push(line);
      const verb = line.split(' ')[0]!.toUpperCase();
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

describe('SMTP message and envelope encoding', () => {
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
