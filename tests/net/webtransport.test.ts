import { describe, it } from 'fino:test/test';
import {
  WebTransport,
  WebTransportBidirectionalStream,
  WebTransportDatagramDuplexStream,
  WebTransportError,
  WebTransportReceiveStream,
  WebTransportSendStream,
  _fromHttp3WebTransport,
} from 'fino:net/http/webtransport';
import { encodeHttpDatagram } from 'internal:net/http/h3/webtransport';
class FakeH3Connection extends EventTarget {
  sent: Uint8Array[] = [];
  bidi: FakeQuicStream[] = [];
  uni: FakeQuicStream[] = [];
  peerCertificate: Uint8Array | null = null;
  exporterCalls: Array<{
    label: string;
    context: Uint8Array;
    length: number;
  }> = [];
  stats = {
    datagramsSent: 0,
    datagramsReceived: 0,
    bytesSent: 0,
    bytesReceived: 0,
  };
  async sendDatagram(data: Uint8Array): Promise<number> {
    this.sent.push(data);
    this.stats.datagramsSent++;
    this.stats.bytesSent += data.byteLength;
    return this.sent.length;
  }
  exportKeyingMaterial(label: string, context: Uint8Array, length: number): ArrayBuffer {
    this.exporterCalls.push({
      label,
      context,
      length,
    });
    const out = new Uint8Array(length);
    for (let i = 0; i < out.byteLength; i++) out[i] = i + 1;
    return out.buffer;
  }
  async getStats() {
    return this.stats;
  }
  emitDatagram(data: Uint8Array): void {
    const event = new Event('datagram') as Event & {
      data: Uint8Array;
    };
    event.data = data;
    this.dispatchEvent(event);
  }
  async openBidirectionalStream(): Promise<FakeQuicStream> {
    const stream = new FakeQuicStream('bidirectional');
    this.bidi.push(stream);
    return stream;
  }
  async openUnidirectionalStream(): Promise<FakeQuicStream> {
    const stream = new FakeQuicStream('unidirectional');
    this.uni.push(stream);
    return stream;
  }
  emitStream(stream: FakeQuicStream): void {
    const event = new Event('stream') as Event & {
      stream: FakeQuicStream;
    };
    event.stream = stream;
    this.dispatchEvent(event);
  }
  emitClose(
    closeInfo = {
      errorCode: 42,
      reason: 'transport closed',
      type: 'application',
      remote: true,
    },
  ): void {
    (
      this as unknown as {
        closeInfo: unknown;
      }
    ).closeInfo = closeInfo;
    this.dispatchEvent(new Event('close'));
  }
  emitError(error: Error): void {
    const event = new Event('error') as Event & {
      error: Error;
    };
    event.error = error;
    this.dispatchEvent(event);
  }
}
class FakeQuicStream {
  readonly written: Uint8Array[] = [];
  readonly reader = {
    read: async () =>
      ({ done: true, value: undefined }) as
        | { done: false; value: Uint8Array }
        | { done: true; value: undefined },
  };
  readonly writer = {
    write: async (chunk: Uint8Array) => {
      this.written.push(chunk);
    },
    close: async () => {},
  };
  constructor(readonly direction: 'bidirectional' | 'unidirectional') {}
}
async function readOne<T>(stream: ReadableStream<T>): Promise<ReadableStreamReadResult<T>> {
  const reader = stream.getReader();
  try {
    return await reader.read();
  } finally {
    reader.releaseLock();
  }
}
describe('WebTransport over HTTP/3 public API', () => {
  it('exports the standard constructor and omits the legacy session export', async (t) => {
    const mod = await import('fino:net/http/webtransport');
    t.equal(typeof WebTransport, 'function');
    t.equal((globalThis as any).WebTransport, WebTransport);
    t.equal('WebTransportSession' in mod, false);
    t.equal(
      '_fromHttp3' in WebTransport,
      false,
      'internal HTTP/3 factory is not a public constructor member',
    );
    t.equal(
      '_acceptIncomingQuicStream' in WebTransport.prototype,
      false,
      'internal stream router is not a public prototype member',
    );
    const wt = WebTransport.unavailable('https://example.test/wt', 'test unavailable');
    t.equal(wt.url, 'https://example.test/wt');
    t.equal('readyState' in wt, false);
    t.equal('sendDatagram' in wt, false);
    t.equal(wt.responseHeaders, null);
    t.equal(wt.protocol, '');
    t.equal(wt.reliability, 'supports-unreliable');
    t.equal(wt.congestionControl, 'default');
    t.equal(wt.supportsReliableOnly, false);
    await t.rejects(() => wt.ready, /test unavailable/);
    await t.rejects(() => wt.closed, /test unavailable/);
    await t.rejects(() => wt.createBidirectionalStream(), /closed|unavailable|failed/i);
  });
  it('exposes standards-shaped datagram streams for connected H3 sessions', async (t) => {
    const connection = new FakeH3Connection();
    const wt = _fromHttp3WebTransport('https://example.test/wt', {
      connection,
      sessionStreamId: 8n,
      responseHeaders: new Headers({ 'sec-webtransport-http3-draft': 'draft-15' }),
      protocol: 'chat',
    });
    t.ok(wt instanceof WebTransport);
    t.equal(await wt.ready, undefined);
    t.equal(wt.responseHeaders?.get('sec-webtransport-http3-draft'), 'draft-15');
    t.equal(wt.protocol, 'chat');
    t.equal(wt.datagrams.maxDatagramSize > 0, true);
    t.ok(wt.datagrams.readable instanceof ReadableStream);
    const writer = wt.datagrams.createWritable().getWriter();
    await writer.write(new Uint8Array([170, 187]));
    writer.releaseLock();
    t.deepEqual([...connection.sent[0]!], [...encodeHttpDatagram(8n, new Uint8Array([170, 187]))]);
    const received = readOne(wt.datagrams.readable);
    connection.emitDatagram(encodeHttpDatagram(12n, new Uint8Array([0])));
    connection.emitDatagram(encodeHttpDatagram(8n, new Uint8Array([204])));
    const next = await received;
    t.equal(next.done, false);
    t.deepEqual(
      [...(next.value ?? new Uint8Array())],
      [204],
      'receives only datagrams for this session',
    );
  });
  it('uses ReadableStream incoming stream queues and standard stream wrappers', async (t) => {
    const connection = new FakeH3Connection();
    const wt = _fromHttp3WebTransport('https://example.test/wt', {
      connection,
      sessionStreamId: 8n,
    });
    await wt.ready;
    const bidi = await wt.createBidirectionalStream();
    t.ok(bidi.readable instanceof ReadableStream);
    t.ok(bidi.writable instanceof WritableStream);
    t.deepEqual(
      [...connection.bidi[0]!.written[0]!],
      [64, 65, 2],
      'outgoing bidi stream starts with WT prefix',
    );
    const uni = await wt.createUnidirectionalStream();
    t.ok(uni instanceof WritableStream);
    t.deepEqual(
      [...connection.uni[0]!.written[0]!],
      [64, 84, 2],
      'outgoing uni stream starts with WT prefix',
    );
    const incoming = readOne(wt.incomingBidirectionalStreams);
    const wrong = new FakeQuicStream('bidirectional');
    wrong.reader.read = async () => ({ done: false, value: new Uint8Array([64, 65, 3]) });
    connection.emitStream(wrong);
    const right = new FakeQuicStream('bidirectional');
    right.reader.read = async () => ({ done: false, value: new Uint8Array([64, 65, 2]) });
    connection.emitStream(right);
    const next = await incoming;
    t.equal(next.done, false);
    t.ok(next.value?.readable instanceof ReadableStream);
    t.ok(next.value?.writable instanceof WritableStream);
  });
  it('resolves closed on clean close and rejects it on transport error', async (t) => {
    const connection = new FakeH3Connection();
    const wt = _fromHttp3WebTransport('https://example.test/wt', {
      connection,
      sessionStreamId: 8n,
    });
    const datagramNext = readOne(wt.datagrams.readable);
    const bidiNext = readOne(wt.incomingBidirectionalStreams);
    connection.emitClose({
      errorCode: 99,
      reason: 'peer went away',
      type: 'application',
      remote: true,
    });
    const closed = await wt.closed;
    t.deepEqual(closed, {
      closeCode: 99,
      reason: 'peer went away',
    });
    t.deepEqual(
      await datagramNext,
      {
        value: undefined,
        done: true,
      },
      'datagram readable closes',
    );
    t.deepEqual(
      await bidiNext,
      {
        value: undefined,
        done: true,
      },
      'incoming stream readable closes',
    );
    const erroredConnection = new FakeH3Connection();
    const errored = _fromHttp3WebTransport('https://example.test/wt2', {
      connection: erroredConnection,
      sessionStreamId: 12n,
    });
    const error = new Error('transport failure');
    erroredConnection.emitError(error);
    await t.rejects(() => errored.closed, /transport failure/);
  });
  it('validates server certificate hashes and exports keying material through QUIC TLS', async (t) => {
    const matchingConnection = new FakeH3Connection();
    matchingConnection.peerCertificate = new Uint8Array([1, 2, 3]);
    const hash = await crypto.subtle.digest('SHA-256', matchingConnection.peerCertificate);
    const wt = _fromHttp3WebTransport('https://example.test/wt', {
      connection: matchingConnection,
      sessionStreamId: 8n,
      options: {
        serverCertificateHashes: [
          {
            algorithm: 'sha-256',
            value: hash,
          },
        ],
      },
    });
    await wt.ready;
    const exported = new Uint8Array(
      await wt.exportKeyingMaterial('fino-test', new Uint8Array([9]), 4),
    );
    t.deepEqual([...exported], [1, 2, 3, 4]);
    t.deepEqual(
      matchingConnection.exporterCalls.map((call) => ({
        label: call.label,
        context: [...call.context],
        length: call.length,
      })),
      [
        {
          label: 'fino-test',
          context: [9],
          length: 4,
        },
      ],
    );
    t.deepEqual(await wt.getStats(), {
      datagramsSent: 0,
      datagramsReceived: 0,
      bytesSent: 0,
      bytesReceived: 0,
    });
    const mismatchedConnection = new FakeH3Connection();
    mismatchedConnection.peerCertificate = new Uint8Array([4, 5, 6]);
    const failed = _fromHttp3WebTransport('https://example.test/wt', {
      connection: mismatchedConnection,
      sessionStreamId: 12n,
      options: {
        serverCertificateHashes: [
          {
            algorithm: 'sha-256',
            value: hash,
          },
        ],
      },
    });
    await t.rejects(() => failed.ready, /serverCertificateHashes/i);
    await t.rejects(() => failed.closed, /serverCertificateHashes/i);
  });
  it('installs WebTransport runtime classes on globalThis with WebIDL descriptors', (t) => {
    const g = globalThis as Record<string, unknown>;
    t.equal(g.WebTransport, WebTransport, 'WebTransport is global');
    t.equal(g.WebTransportError, WebTransportError, 'WebTransportError is global');
    t.equal(
      g.WebTransportDatagramDuplexStream,
      WebTransportDatagramDuplexStream,
      'WebTransportDatagramDuplexStream is global',
    );
    t.equal(g.WebTransportSendStream, WebTransportSendStream, 'WebTransportSendStream is global');
    t.equal(
      g.WebTransportReceiveStream,
      WebTransportReceiveStream,
      'WebTransportReceiveStream is global',
    );
    t.equal(
      g.WebTransportBidirectionalStream,
      WebTransportBidirectionalStream,
      'WebTransportBidirectionalStream is global',
    );

    // WebIDL inheritance chains
    t.equal(Object.getPrototypeOf(WebTransportError.prototype), DOMException.prototype);
    t.equal(Object.getPrototypeOf(WebTransportSendStream.prototype), WritableStream.prototype);
    t.equal(Object.getPrototypeOf(WebTransportReceiveStream.prototype), ReadableStream.prototype);

    // Constructor lengths & Symbol.toStringTag data descriptors
    const checks: Array<[Function, string, number, string[]]> = [
      [
        WebTransport,
        'WebTransport',
        1,
        [
          'ready',
          'closed',
          'draining',
          'datagrams',
          'incomingBidirectionalStreams',
          'incomingUnidirectionalStreams',
          'createBidirectionalStream',
          'createUnidirectionalStream',
          'close',
          'getStats',
          'exportKeyingMaterial',
          'reliability',
          'congestionControl',
          'protocol',
          'responseHeaders',
        ],
      ],
      [WebTransportError, 'WebTransportError', 0, ['source', 'streamErrorCode']],
      [
        WebTransportDatagramDuplexStream,
        'WebTransportDatagramDuplexStream',
        0,
        [
          'readable',
          'maxDatagramSize',
          'incomingMaxAge',
          'outgoingMaxAge',
          'incomingMaxBufferedDatagrams',
          'outgoingMaxBufferedDatagrams',
          'createWritable',
        ],
      ],
      [
        WebTransportSendStream,
        'WebTransportSendStream',
        0,
        ['sendGroup', 'sendOrder', 'getStats', 'getWriter'],
      ],
      [WebTransportReceiveStream, 'WebTransportReceiveStream', 0, ['getStats']],
      [
        WebTransportBidirectionalStream,
        'WebTransportBidirectionalStream',
        0,
        ['readable', 'writable'],
      ],
    ];
    for (const [ctor, tag, length, members] of checks) {
      t.equal(ctor.length, length, `${tag}.length === ${length}`);
      const tagDesc = Object.getOwnPropertyDescriptor(ctor.prototype, Symbol.toStringTag);
      t.deepEqual(
        tagDesc,
        { value: tag, writable: false, enumerable: false, configurable: true },
        `${tag}.prototype[Symbol.toStringTag] is a WebIDL data property`,
      );
      for (const member of members) {
        const desc = Object.getOwnPropertyDescriptor(ctor.prototype, member);
        t.ok(desc !== undefined, `${tag}.prototype.${member} exists`);
        t.equal(desc?.enumerable, true, `${tag}.prototype.${member} is enumerable`);
      }
    }
    t.equal(WebTransport.supportsReliableOnly, false);
    t.equal(WebTransport.prototype.exportKeyingMaterial.length, 3);
    t.equal(WebTransport.prototype.close.length, 0);

    // Interfaces without WebIDL constructors throw Illegal constructor
    for (const ctor of [
      WebTransportDatagramDuplexStream,
      WebTransportSendStream,
      WebTransportReceiveStream,
      WebTransportBidirectionalStream,
    ] as Array<new () => unknown>) {
      t.throws(() => new ctor(), TypeError, `${ctor.name} throws Illegal constructor`);
    }
  });
  it('constructs WebTransportError with WebIDL clamping, enum validation, and brand checks', (t) => {
    const def = new WebTransportError();
    t.ok(def instanceof WebTransportError);
    t.ok(def instanceof DOMException);
    t.ok(def instanceof Error);
    t.equal(def.name, 'WebTransportError');
    t.equal(def.message, '');
    t.equal(def.code, 0);
    t.equal(def.source, 'stream');
    t.equal(def.streamErrorCode, null);
    t.equal(Object.prototype.toString.call(def), '[object WebTransportError]');

    const sessionErr = new WebTransportError('reset', {
      source: 'session',
      streamErrorCode: 42,
    });
    t.equal(sessionErr.message, 'reset');
    t.equal(sessionErr.source, 'session');
    t.equal(sessionErr.streamErrorCode, 42);

    // WebIDL [Clamp] unsigned long semantics
    t.equal(new WebTransportError('', { streamErrorCode: -5 }).streamErrorCode, 0);
    t.equal(
      new WebTransportError('', { streamErrorCode: 0x1_0000_0000 }).streamErrorCode,
      0xffffffff,
    );
    t.equal(new WebTransportError('', { streamErrorCode: Number.NaN }).streamErrorCode, 0);
    t.equal(new WebTransportError('', { streamErrorCode: 2.5 }).streamErrorCode, 2);
    t.equal(new WebTransportError('', { streamErrorCode: 3.5 }).streamErrorCode, 4);
    t.equal(new WebTransportError('', { streamErrorCode: null }).streamErrorCode, null);

    // Invalid options / enum value throw TypeError
    t.throws(
      () => new WebTransportError('bad', { source: 'invalid' as any }),
      TypeError,
      'invalid source enum throws TypeError',
    );
    t.throws(
      () => new WebTransportError('bad', 'not-an-object' as any),
      TypeError,
      'primitive options throws TypeError',
    );

    // Brand checks on prototype getters
    const sourceGetter = Object.getOwnPropertyDescriptor(
      WebTransportError.prototype,
      'source',
    )?.get;
    const codeGetter = Object.getOwnPropertyDescriptor(
      WebTransportError.prototype,
      'streamErrorCode',
    )?.get;
    t.throws(() => sourceGetter?.call({}), TypeError, 'source getter brand-checks receiver');
    t.throws(() => codeGetter?.call({}), TypeError, 'streamErrorCode getter brand-checks receiver');
  });
  it('returns real WebTransport stream class instances with stats and brand checks', async (t) => {
    const connection = new FakeH3Connection();
    const wt = _fromHttp3WebTransport('https://example.test/wt', {
      connection,
      sessionStreamId: 8n,
    });
    await wt.ready;

    t.ok(wt.datagrams instanceof WebTransportDatagramDuplexStream);
    t.equal(wt.datagrams.incomingMaxAge, null);
    wt.datagrams.incomingMaxAge = 500;
    t.equal(wt.datagrams.incomingMaxAge, 500);
    t.equal(Object.prototype.hasOwnProperty.call(wt.datagrams, 'incomingMaxAge'), false);

    const bidi = await wt.createBidirectionalStream();
    t.ok(
      bidi instanceof WebTransportBidirectionalStream,
      'bidi is WebTransportBidirectionalStream',
    );
    t.ok(
      bidi.readable instanceof WebTransportReceiveStream,
      'bidi.readable is WebTransportReceiveStream',
    );
    t.ok(bidi.readable instanceof ReadableStream, 'bidi.readable extends ReadableStream');
    t.ok(
      bidi.writable instanceof WebTransportSendStream,
      'bidi.writable is WebTransportSendStream',
    );
    t.ok(bidi.writable instanceof WritableStream, 'bidi.writable extends WritableStream');
    t.equal(bidi.writable.sendGroup, null);
    t.equal(bidi.writable.sendOrder, 0);
    bidi.writable.sendOrder = 5.9;
    t.equal(bidi.writable.sendOrder, 5);
    const writer = bidi.writable.getWriter();
    await writer.write(new Uint8Array([1, 2, 3, 4]));
    writer.releaseLock();
    t.deepEqual(await bidi.writable.getStats(), { bytesWritten: 4 });
    t.deepEqual(await bidi.readable.getStats(), { bytesRead: 0 });

    const uni = await wt.createUnidirectionalStream();
    t.ok(uni instanceof WebTransportSendStream, 'uni is WebTransportSendStream');
    t.ok(uni instanceof WritableStream, 'uni extends WritableStream');
    await uni[Symbol.asyncDispose]();
    await bidi.readable[Symbol.asyncDispose]();

    // Brand checks on stream prototype accessors/methods
    const bidiReadableGet = Object.getOwnPropertyDescriptor(
      WebTransportBidirectionalStream.prototype,
      'readable',
    )?.get;
    t.throws(() => bidiReadableGet?.call({}), TypeError);
    t.throws(() => WebTransportDatagramDuplexStream.prototype.createWritable.call({}), TypeError);
    await t.rejects(() => WebTransportSendStream.prototype.getStats.call({}), TypeError);
    await t.rejects(() => WebTransportReceiveStream.prototype.getStats.call({}), TypeError);
    const readyGet = Object.getOwnPropertyDescriptor(WebTransport.prototype, 'ready')?.get;
    const closedGet = Object.getOwnPropertyDescriptor(WebTransport.prototype, 'closed')?.get;
    const drainingGet = Object.getOwnPropertyDescriptor(WebTransport.prototype, 'draining')?.get;
    await t.rejects(() => readyGet?.call({}), TypeError);
    await t.rejects(() => closedGet?.call({}), TypeError);
    await t.rejects(() => drainingGet?.call({}), TypeError);
  });
});
