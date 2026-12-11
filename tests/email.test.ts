import { describe, it } from 'fino:test/test';
import { decodeBase64 } from 'fino:bytes';
import { SmtpClient, dkimSign, renderMessage, send } from 'fino:email';

describe('fino:email', () => {
  it('renders MIME messages and rejects header injection', (t) => {
    const rendered = renderMessage({
      from: 'Ada <ada@example.test>',
      to: ['ops@example.test'],
      subject: 'Hello',
      text: 'line one',
      html: '<p>line one</p>',
      date: new Date('2020-01-02T03:04:05Z'),
      messageId: '<m1@example.test>',
      boundary: 'b-test',
    });
    t.ok(rendered.includes('Subject: Hello'), 'subject is rendered');
    t.ok(
      rendered.includes('multipart/alternative; boundary="b-test-alt"'),
      'alternative multipart is rendered',
    );
    t.ok(rendered.includes('<p>line one</p>'), 'html body is rendered');
    t.throws(
      () =>
        renderMessage({
          from: 'a@example.test',
          to: 'b@example.test',
          subject: 'bad\r\nBcc: x@example.test',
          text: 'x',
        }),
      /header/i,
    );
  });

  it('sends through provider transports', async (t) => {
    let sawSubject = false;
    const result = await send(
      {
        from: 'a@example.test',
        to: 'b@example.test',
        subject: 'Provider',
        text: 'hello',
      },
      {
        transport: {
          async send(message) {
            sawSubject = message.subject === 'Provider';
            return { id: 'provider-1' };
          },
        },
      },
    );
    t.equal(sawSubject, true);
    t.equal(result.id, 'provider-1');
  });

  it('runs SMTP commands with dot-stuffed DATA', async (t) => {
    const writes: string[] = [];
    const client = new SmtpClient({
      reader: [
        '220 mx.example.test ESMTP\r\n',
        '250-mx.example.test\r\n250-AUTH PLAIN LOGIN\r\n250 STARTTLS\r\n',
        '235 ok\r\n',
        '250 sender ok\r\n',
        '250 recipient ok\r\n',
        '354 go\r\n',
        '250 queued\r\n',
        '221 bye\r\n',
      ],
      writer: { write: (chunk: string) => writes.push(chunk) },
    });
    const result = await client.send(
      {
        from: 'a@example.test',
        to: 'b@example.test',
        subject: 'SMTP',
        text: '.leading dot',
      },
      { username: 'u', password: 'p' },
    );
    t.equal(result.accepted.length, 1);
    const transcript = writes.join('');
    t.ok(transcript.includes('..leading dot'), 'DATA body is dot-stuffed');
    t.ok(transcript.includes('\r\n.\r\n'), 'DATA is terminated');
  });

  it('encodes non-Latin-1 AUTH PLAIN credentials as UTF-8', async (t) => {
    const writes: string[] = [];
    const client = new SmtpClient({
      reader: [
        '220 mx.example.test ESMTP\r\n',
        '250-mx.example.test\r\n250 AUTH PLAIN\r\n',
        '235 ok\r\n',
        '250 sender ok\r\n',
        '250 recipient ok\r\n',
        '354 go\r\n',
        '250 queued\r\n',
        '221 bye\r\n',
      ],
      writer: {
        write: (chunk: string) => {
          writes.push(chunk);
        },
      },
    });
    await client.send(
      { from: 'a@example.test', to: 'b@example.test', subject: 'SMTP', text: 'hi' },
      { username: 'jörg', password: 'пароль' },
    );
    const auth = writes.find((line) => line.startsWith('AUTH PLAIN '));
    t.ok(auth !== undefined, 'AUTH PLAIN was sent');
    const decoded = new TextDecoder().decode(decodeBase64(auth!.slice(11).trim()));
    t.equal(decoded, '\0jörg\0пароль');
  });

  it('creates DKIM signatures covering listed headers and full multipart bodies', async (t) => {
    const multipart = [
      'From: Ada <ada@example.test>',
      'Subject: Original Subject',
      'X-Unsigned: one',
      'Content-Type: multipart/alternative; boundary="b1"',
      '',
      '--b1',
      'Content-Type: text/plain',
      '',
      'Part one text',
      '--b1',
      'Content-Type: text/html',
      '',
      '<p>Part two html</p>',
      '--b1--',
      '',
    ].join('\r\n');
    const opts = {
      domain: 'example.test',
      selector: 's1',
      privateKey: 'secret',
      headers: ['from', 'subject'],
      now: 123,
    };
    const extractTag = (header: string, tag: string): string => {
      const match = new RegExp(`(?:^|;\\s*)${tag}=([^;]+)`).exec(header);
      return match ? match[1]! : '';
    };

    const base = await dkimSign(multipart, opts);
    t.ok(
      base.startsWith('DKIM-Signature: v=1; a=hmac-sha256; d=example.test; s=s1;'),
      'DKIM header is rendered',
    );
    t.ok(extractTag(base, 'bh').length > 0, 'body hash is present');
    t.ok(extractTag(base, 'b').length > 0, 'signature is present');

    const mutatedFrom = await dkimSign(
      multipart.replace('ada@example.test', 'eve@example.test'),
      opts,
    );
    t.equal(
      extractTag(mutatedFrom, 'bh'),
      extractTag(base, 'bh'),
      'header edit keeps bh unchanged',
    );
    t.notEqual(extractTag(mutatedFrom, 'b'), extractTag(base, 'b'), 'mutating From changes b=');

    const mutatedSubject = await dkimSign(
      multipart.replace('Original Subject', 'Tampered Subject'),
      opts,
    );
    t.notEqual(
      extractTag(mutatedSubject, 'b'),
      extractTag(base, 'b'),
      'mutating Subject changes b=',
    );

    const mutatedUnsigned = await dkimSign(
      multipart.replace('X-Unsigned: one', 'X-Unsigned: two'),
      opts,
    );
    t.equal(
      extractTag(mutatedUnsigned, 'b'),
      extractTag(base, 'b'),
      'mutating unsigned header leaves b= unchanged',
    );

    const mutatedSecondPart = await dkimSign(
      multipart.replace('<p>Part two html</p>', '<p>Tampered second part</p>'),
      opts,
    );
    t.notEqual(
      extractTag(mutatedSecondPart, 'bh'),
      extractTag(base, 'bh'),
      'mutating second MIME part after blank line changes bh=',
    );
    t.notEqual(
      extractTag(mutatedSecondPart, 'b'),
      extractTag(base, 'b'),
      'mutating second MIME part changes b=',
    );
  });

  it('generates unique cryptographic hex MIME boundaries', (t) => {
    const boundaries = new Set<string>();
    for (let i = 0; i < 8; i++) {
      const rendered = renderMessage({
        from: 'Ada <ada@example.test>',
        to: 'ops@example.test',
        subject: 'Multipart',
        text: 'plain',
        html: '<p>html</p>',
      });
      const match = /boundary="(fino-[0-9a-f]{32})-alt"/.exec(rendered);
      t.ok(match !== null, 'generated boundary uses 32 lowercase hex chars');
      if (match) boundaries.add(match[1]!);
    }
    t.equal(boundaries.size, 8, 'generated MIME boundaries are unique');
  });
});
