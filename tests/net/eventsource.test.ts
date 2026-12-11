/**
 * Tests for EventSourceReader/Writer (fino:net/http/eventstream) and EventSource (fino:net/http/eventsource).
 */
import { describe, it } from 'fino:test/test';
import { EventSource } from 'fino:net/http/eventsource';
import { EventSourceReader, EventSourceWriter, formatSseEvent } from 'fino:net/http/eventstream';
import { BytesWriter } from 'fino:stream';
import { serveHttp } from 'fino:net/http/server';
import * as loop from 'internal:runtime/loop';
type EventSourceMessage = {
  type: string;
  data: string;
  lastEventId: string;
};
const encodeUtf8 = (s: string) => new TextEncoder().encode(s);
const decodeUtf8 = (b: ArrayBuffer | ArrayBufferView) => new TextDecoder().decode(b);
const tlsAvailable = (
  globalThis as typeof globalThis & {
    tlsAvailable?: boolean;
  }
).tlsAvailable;
const skipTls = !tlsAvailable && 'OpenSSL (libssl) not available';
const CERT_PATH = new URL('./fixtures/test.crt', import.meta.url).pathname;
const KEY_PATH = new URL('./fixtures/test.key', import.meta.url).pathname;
async function* source(str: string): AsyncIterable<Uint8Array> {
  yield encodeUtf8(str);
}
async function* chunkedSource(str: string, size: number): AsyncIterable<Uint8Array> {
  const bytes = encodeUtf8(str);
  let pos = 0;
  while (pos < bytes.byteLength) {
    const end = Math.min(pos + size, bytes.byteLength);
    const chunk = bytes.subarray(pos, end);
    pos = end;
    yield chunk;
  }
}
async function collect<T>(reader: AsyncIterable<T>) {
  const events: T[] = [];
  for await (const event of reader) events.push(event);
  return events;
}
function mockWriter() {
  const parts: Uint8Array[] = [];
  return new (class extends BytesWriter {
    protected async doWrite(buf: Uint8Array): Promise<void> {
      parts.push(buf.slice());
    }
    output(): string {
      let total = 0;
      for (const p of parts) total += p.byteLength;
      const out = new Uint8Array(total);
      let pos = 0;
      for (const p of parts) {
        out.set(p, pos);
        pos += p.byteLength;
      }
      return decodeUtf8(out);
    }
  })();
}
function sseBody(
  ...items: Array<
    | string
    | {
        retry?: number;
        event?: string;
        id?: string;
        data: string;
      }
  >
) {
  let body = '';
  for (const item of items) {
    if (typeof item === 'string') {
      body += item;
    } else {
      if (item.retry !== undefined) body += `retry: ${item.retry}\n`;
      if (item.event !== undefined) body += `event: ${item.event}\n`;
      if (item.id !== undefined) body += `id: ${item.id}\n`;
      body += `data: ${item.data}\n`;
      body += '\n';
    }
  }
  return body;
}
function sseResponse(body: string, status = 200) {
  return new Response(body, {
    status,
    headers: {
      'content-type': 'text/event-stream',
      'cache-control': 'no-store',
    },
  });
}
describe('EventSourceReader', () => {
  it('basic single event', async (t) => {
    const events = await collect(new EventSourceReader(source('data: hello\n\n')));
    t.equal(events.length, 1);
    t.equal(events[0]!.type, 'message');
    t.equal(events[0]!.data, 'hello');
    t.equal(events[0]!.id, null);
    t.equal(events[0]!.retry, null);
  });
  it('multi-line data joined with newline', async (t) => {
    const events = await collect(
      new EventSourceReader(source('data: line1\ndata: line2\ndata: line3\n\n')),
    );
    t.equal(events.length, 1);
    t.equal(events[0]!.data, 'line1\nline2\nline3');
  });
  it('named event type', async (t) => {
    const events = await collect(new EventSourceReader(source('event: update\ndata: payload\n\n')));
    t.equal(events[0]!.type, 'update');
    t.equal(events[0]!.data, 'payload');
  });
  it('event id field', async (t) => {
    const events = await collect(new EventSourceReader(source('id: 42\ndata: hello\n\n')));
    t.equal(events[0]!.id, '42');
  });
  it('lastEventId persists across events', async (t) => {
    const str = 'id: 1\ndata: first\n\ndata: second\n\nid: 3\ndata: third\n\n';
    const reader = new EventSourceReader(source(str));
    const events = await collect(reader);
    t.equal(events[0]!.id, '1');
    t.equal(events[1]!.id, null);
    t.equal(events[2]!.id, '3');
    t.equal(reader.lastEventId, '3');
  });
  it('empty id field resets lastEventId to empty string', async (t) => {
    const str = 'id: 42\ndata: first\n\nid:\ndata: second\n\n';
    const reader = new EventSourceReader(source(str));
    const events = await collect(reader);
    t.equal(events[0]!.id, '42');
    t.equal(events[1]!.id, '');
    t.equal(reader.lastEventId, '');
  });
  it('id with null character is ignored', async (t) => {
    const str = 'id: bad\0id\ndata: hello\n\n';
    const reader = new EventSourceReader(source(str));
    const events = await collect(reader);
    t.equal(events[0]!.id, null, 'id with null char should be ignored');
    t.equal(reader.lastEventId, '', 'lastEventId unchanged');
  });
  it('retry field parsed as integer', async (t) => {
    const events = await collect(new EventSourceReader(source('retry: 5000\ndata: hello\n\n')));
    t.equal(events[0]!.retry, 5e3);
  });
  it('invalid retry (non-digits) is ignored', async (t) => {
    const events = await collect(new EventSourceReader(source('retry: 1.5\ndata: hello\n\n')));
    t.equal(events[0]!.retry, null, 'non-integer retry ignored');
  });
  it('invalid retry (with text) is ignored', async (t) => {
    const events = await collect(new EventSourceReader(source('retry: 100ms\ndata: hello\n\n')));
    t.equal(events[0]!.retry, null, 'retry with letters ignored');
  });
  it('comment lines are ignored', async (t) => {
    const str = ': this is a comment\ndata: real data\n: another comment\n\n';
    const events = await collect(new EventSourceReader(source(str)));
    t.equal(events.length, 1);
    t.equal(events[0]!.data, 'real data');
  });
  it('unknown fields are ignored', async (t) => {
    const str = 'foo: bar\ndata: hello\nbaz: qux\n\n';
    const events = await collect(new EventSourceReader(source(str)));
    t.equal(events.length, 1);
    t.equal(events[0]!.data, 'hello');
  });
  it('field name only (no colon) has empty value', async (t) => {
    const events = await collect(new EventSourceReader(source('data\n\n')));
    t.equal(events.length, 1);
    t.equal(events[0]!.data, '');
  });
  it('events without data are not dispatched', async (t) => {
    const str = 'event: update\nid: 99\n\ndata: real\n\n';
    const events = await collect(new EventSourceReader(source(str)));
    t.equal(events.length, 1, 'only one event — the one with data');
    t.equal(events[0]!.data, 'real');
  });
  it('multiple events from one stream', async (t) => {
    const str = 'data: one\n\ndata: two\n\ndata: three\n\n';
    const events = await collect(new EventSourceReader(source(str)));
    t.equal(events.length, 3);
    t.equal(events[0]!.data, 'one');
    t.equal(events[1]!.data, 'two');
    t.equal(events[2]!.data, 'three');
  });
  it('LF line terminator', async (t) => {
    const events = await collect(new EventSourceReader(source('data: lf\n\n')));
    t.equal(events[0]!.data, 'lf');
  });
  it('CRLF line terminator', async (t) => {
    const events = await collect(new EventSourceReader(source('data: crlf\r\n\r\n')));
    t.equal(events[0]!.data, 'crlf');
  });
  it('bare CR line terminator', async (t) => {
    const events = await collect(new EventSourceReader(source('data: cr\r\r')));
    t.equal(events[0]!.data, 'cr');
  });
  it('mixed line terminators', async (t) => {
    const str = 'data: line1\r\ndata: line2\ndata: line3\r\r';
    const events = await collect(new EventSourceReader(source(str)));
    t.equal(events[0]!.data, 'line1\nline2\nline3');
  });
  it('discards an incomplete event at EOF', async (t) => {
    // HTML 9.2.5: EOF does not dispatch an unfinished event.
    for (const value of ['data: unfinished', 'data: unfinished\n']) {
      t.deepEqual(await collect(new EventSourceReader(source(value))), []);
    }
  });
  it('preserves Unicode and multiline data across every byte split', async (t) => {
    const bytes = new TextEncoder().encode('data: €😀\r\ndata: second\r\n\r\n');
    for (let split = 0; split <= bytes.length; split++) {
      async function* chunks() {
        yield bytes.subarray(0, split);
        yield bytes.subarray(split);
      }
      const events = await collect(new EventSourceReader(chunks()));
      t.equal(events.length, 1);
      t.equal(events[0]!.data, '€😀\nsecond');
    }
  });
  it('leading space stripped from field value', async (t) => {
    const events = await collect(new EventSourceReader(source('data: hello\n\n')));
    t.equal(events[0]!.data, 'hello');
  });
  it('no space after colon — value starts immediately', async (t) => {
    const events = await collect(new EventSourceReader(source('data:hello\n\n')));
    t.equal(events[0]!.data, 'hello');
  });
  it('data split across many small chunks', async (t) => {
    const str = 'event: update\ndata: hello world\nid: 7\n\n';
    const events = await collect(new EventSourceReader(chunkedSource(str, 3)));
    t.equal(events.length, 1);
    t.equal(events[0]!.type, 'update');
    t.equal(events[0]!.data, 'hello world');
    t.equal(events[0]!.id, '7');
  });
  it('CRLF split across chunk boundary', async (t) => {
    const str = 'data: split-crlf\r\n\r\n';
    const events = await collect(new EventSourceReader(chunkedSource(str, 1)));
    t.equal(events.length, 1);
    t.equal(events[0]!.data, 'split-crlf');
  });
  it('empty data line preserved in multi-line', async (t) => {
    const events = await collect(new EventSourceReader(source('data: a\ndata:\ndata: b\n\n')));
    t.equal(events[0]!.data, 'a\n\nb');
  });
  it('close() terminates the underlying source stream and read() returns done afterward', async (t) => {
    let cleaned = 0;
    async function* infiniteSource(): AsyncGenerator<Uint8Array> {
      try {
        yield new TextEncoder().encode('data: first\n\n');
        yield new TextEncoder().encode('data: second\n\n');
        yield new TextEncoder().encode('data: third\n\n');
      } finally {
        cleaned++;
      }
    }
    const reader = new EventSourceReader(infiniteSource());
    const first = await reader.read();
    t.equal(first.done, false);
    t.equal(first.value?.data, 'first');
    await reader.close();
    t.equal(reader.closed, true, 'reader marked closed');
    t.equal(cleaned, 1, 'underlying async generator finalized on close()');
    const afterClose = await reader.read();
    t.equal(afterClose.done, true, 'read() after close() returns done');
    t.equal(afterClose.value, undefined);
  });
});
describe('formatSseEvent', () => {
  it('formats single-line and multi-line data with optional fields', async (t) => {
    t.equal(formatSseEvent({ data: 'hello' }), 'data: hello\n\n');
    t.equal(
      formatSseEvent({
        event: 'update',
        data: 'line1\nline2\r\nline3\rline4',
        id: '7',
        retry: 2500.9,
      }),
      'event: update\ndata: line1\ndata: line2\ndata: line3\ndata: line4\nid: 7\nretry: 2500\n\n',
    );
    const parsed = await collect(
      new EventSourceReader(
        source(formatSseEvent({ event: 'note', data: 'a\nb\nc', id: 'm1', retry: 1500 })),
      ),
    );
    t.equal(parsed.length, 1);
    t.equal(parsed[0]!.type, 'note');
    t.equal(parsed[0]!.data, 'a\nb\nc');
    t.equal(parsed[0]!.id, 'm1');
    t.equal(parsed[0]!.retry, 1500);
  });
});
describe('EventSourceWriter', () => {
  it('basic event with data only', async (t) => {
    const w = mockWriter();
    await new EventSourceWriter(w).event({ data: 'hello' });
    t.equal(w.output(), 'data: hello\n\n');
  });
  it('event with all fields', async (t) => {
    const w = mockWriter();
    await new EventSourceWriter(w).event({
      event: 'update',
      data: 'payload',
      id: '42',
      retry: 5e3,
    });
    const out = w.output();
    t.ok(out.includes('event: update\n'), 'event field present');
    t.ok(out.includes('data: payload\n'), 'data field present');
    t.ok(out.includes('id: 42\n'), 'id field present');
    t.ok(out.includes('retry: 5000\n'), 'retry field present');
    t.ok(out.endsWith('\n\n'), 'blank line terminates event');
  });
  it('multi-line data split into separate lines', async (t) => {
    const w = mockWriter();
    await new EventSourceWriter(w).event({ data: 'line1\nline2\nline3' });
    t.equal(w.output(), 'data: line1\ndata: line2\ndata: line3\n\n');
  });
  it('omits optional fields when not provided', async (t) => {
    const w = mockWriter();
    await new EventSourceWriter(w).event({ data: 'x' });
    const out = w.output();
    t.ok(!out.includes('event:'), 'no event field');
    t.ok(!out.includes('id:'), 'no id field');
    t.ok(!out.includes('retry:'), 'no retry field');
  });
  it('comment writes colon-prefixed line with blank line', async (t) => {
    const w = mockWriter();
    await new EventSourceWriter(w).comment('keep-alive');
    t.equal(w.output(), ': keep-alive\n\n');
  });
  it('empty comment', async (t) => {
    const w = mockWriter();
    await new EventSourceWriter(w).comment();
    t.equal(w.output(), ': \n\n');
  });
  it('multi-line comment', async (t) => {
    const w = mockWriter();
    await new EventSourceWriter(w).comment('line1\nline2');
    t.equal(w.output(), ': line1\n: line2\n\n');
  });
  it('retry writes standalone retry field', async (t) => {
    const w = mockWriter();
    await new EventSourceWriter(w).retry(3e3);
    t.equal(w.output(), 'retry: 3000\n\n');
  });
  it('round-trip — write then parse', async (t) => {
    const w = mockWriter();
    const esw = new EventSourceWriter(w);
    await esw.event({
      event: 'ping',
      data: 'hello\nworld',
      id: '5',
      retry: 1e3,
    });
    await esw.event({ data: 'second' });
    const events = await collect(new EventSourceReader(source(w.output())));
    t.equal(events.length, 2);
    t.equal(events[0]!.type, 'ping');
    t.equal(events[0]!.data, 'hello\nworld');
    t.equal(events[0]!.id, '5');
    t.equal(events[0]!.retry, 1e3);
    t.equal(events[1]!.type, 'message');
    t.equal(events[1]!.data, 'second');
  });
});
describe('EventSource integration', () => {
  it('readyState constants', (t) => {
    t.equal(EventSource.CONNECTING, 0);
    t.equal(EventSource.OPEN, 1);
    t.equal(EventSource.CLOSED, 2);
  });
  it('reflects withCredentials constructor option', (t) => {
    const defaultSource = new EventSource('http://127.0.0.1:1/events');
    const credentialed = new EventSource('http://127.0.0.1:1/events', { withCredentials: true });
    const explicitFalse = new EventSource('http://127.0.0.1:1/events', { withCredentials: false });
    try {
      t.equal(defaultSource.withCredentials, false, 'default is false');
      t.equal(credentialed.withCredentials, true, 'true option is reflected');
      t.equal(explicitFalse.withCredentials, false, 'false option is reflected');
    } finally {
      defaultSource.close();
      credentialed.close();
      explicitFalse.close();
    }
  });
  it('resolves an empty URL against global location', (t) => {
    const oldLocation = (globalThis as any).location;
    (globalThis as any).location = {
      href: 'https://web-platform.test/eventsource/eventsource-constructor-empty-url.any.js',
      toString() {
        return this.href;
      },
    };
    const source = new EventSource('');
    try {
      t.equal(
        source.url,
        'https://web-platform.test/eventsource/eventsource-constructor-empty-url.any.js',
      );
    } finally {
      source.close();
      if (oldLocation === undefined) delete (globalThis as any).location;
      else (globalThis as any).location = oldLocation;
    }
  });
  it('close() abandons a name resolution that is still in flight', async (t) => {
    // Constructing an EventSource starts resolving immediately. Closing it
    // before the socket exists used to leave the resolver's UDP socket and
    // retry timer running for the rest of its schedule, which kept the whole
    // Realm's event loop alive well after the test returned.
    // The observable is the resolver's referenced retry timer: that is what
    // holds the event loop open. The read count is not usable here because
    // registering the query socket replaces the loop's own wake-pipe watch.
    const before = loop._activeHandleCounts();
    const source = new EventSource('http://eventsource-close-while-resolving.invalid/stream');
    // Poll rather than sleeping a fixed interval: on a cold resolver the query
    // only starts once /etc/resolv.conf has been read.
    let during = loop._activeHandleCounts();
    for (
      let waited = 0;
      waited < 4000 && during.referencedTimers <= before.referencedTimers;
      waited += 25
    ) {
      await loop.timeout(25);
      during = loop._activeHandleCounts();
    }
    t.ok(
      during.referencedTimers > before.referencedTimers,
      'the in-flight resolution holds the loop open',
    );
    source.close();
    await loop.timeout(50);
    const after = loop._activeHandleCounts();
    t.equal(
      after.referencedTimers,
      before.referencedTimers,
      'closing releases the resolver timer instead of serving out its schedule',
    );
  });
  it('throws SyntaxError DOMException for invalid URLs', (t) => {
    t.throws(
      () => new EventSource('http://this is invalid/'),
      (err) => err instanceof DOMException && err.name === 'SyntaxError',
      'invalid URL throws SyntaxError DOMException',
    );
  });
  it('receives message events via onmessage', async (t) => {
    const received: string[] = [];
    const server = serveHttp({ port: 0 }, async (_req) =>
      sseResponse(sseBody({ data: 'hello' }, { data: 'world' })),
    );
    await new Promise<void>((resolve) => {
      const es = new EventSource(`http://127.0.0.1:${server.port}/events`);
      es.onmessage = (e) => {
        received.push(e.data);
        if (received.length >= 2) {
          es.close();
          resolve();
        }
      };
    });
    t.equal(received.length, 2);
    t.equal(received[0], 'hello');
    t.equal(received[1], 'world');
    await server.close();
  });
  it('onopen fires when connection established', async (t) => {
    let opened = false;
    const server = serveHttp({ port: 0 }, async (_req) =>
      sseResponse(sseBody({ data: 'trigger' })),
    );
    await new Promise<void>((resolve) => {
      const es = new EventSource(`http://127.0.0.1:${server.port}/events`);
      es.onopen = () => {
        opened = true;
      };
      es.onmessage = () => {
        es.close();
        resolve();
      };
    });
    t.equal(opened, true, 'onopen fired before first message');
    await server.close();
  });
  it('onopen and onmessage run as EventTarget listeners in dispatch order', async (t) => {
    const order: string[] = [];
    let openCurrentTarget: EventTarget | null = null;
    let openPhase = Event.NONE;
    let messageCurrentTarget: EventTarget | null = null;
    let messagePhase = Event.NONE;
    const server = serveHttp({ port: 0 }, async (_req) =>
      sseResponse(sseBody({ data: 'dispatch-state' })),
    );
    await new Promise<void>((resolve, reject) => {
      const tid = setTimeout(
        () => reject(new Error('timeout waiting for EventSource message')),
        2e3,
      );
      const es = new EventSource(`http://127.0.0.1:${server.port}/events`);
      es.addEventListener('open', () => {
        order.push('open-listener');
      });
      es.onopen = (event) => {
        order.push('open-handler');
        openCurrentTarget = event.currentTarget;
        openPhase = event.eventPhase;
      };
      es.addEventListener('message', () => {
        order.push('message-listener');
      });
      es.onmessage = (event) => {
        order.push('message-handler');
        messageCurrentTarget = event.currentTarget;
        messagePhase = event.eventPhase;
        es.close();
        clearTimeout(tid);
        resolve();
      };
    });
    t.deepEqual(order, ['open-listener', 'open-handler', 'message-listener', 'message-handler']);
    t.equal(
      openCurrentTarget instanceof EventSource,
      true,
      'open currentTarget is set during handler',
    );
    t.equal(openPhase, Event.AT_TARGET, 'open handler runs at AT_TARGET');
    t.equal(
      messageCurrentTarget instanceof EventSource,
      true,
      'message currentTarget is set during handler',
    );
    t.equal(messagePhase, Event.AT_TARGET, 'message handler runs at AT_TARGET');
    await server.close();
  });
  it('readyState is OPEN while receiving events', async (t) => {
    let stateWhenOpen = -1;
    const server = serveHttp({ port: 0 }, async (_req) => sseResponse(sseBody({ data: 'check' })));
    await new Promise<void>((resolve) => {
      const es = new EventSource(`http://127.0.0.1:${server.port}/events`);
      es.onmessage = () => {
        stateWhenOpen = es.readyState;
        es.close();
        resolve();
      };
    });
    t.equal(stateWhenOpen, EventSource.OPEN, 'readyState is OPEN during event dispatch');
    await server.close();
  });
  it('readyState is CLOSED after close()', async (t) => {
    const server = serveHttp({ port: 0 }, async (_req) => sseResponse(sseBody({ data: 'x' })));
    await new Promise<void>((resolve) => {
      const es = new EventSource(`http://127.0.0.1:${server.port}/events`);
      es.onmessage = () => {
        es.close();
        t.equal(
          es.readyState,
          EventSource.CLOSED,
          'readyState is CLOSED immediately after close()',
        );
        resolve();
      };
    });
    await server.close();
  });
  it('addEventListener for named event type', async (t) => {
    const updateEvents: string[] = [];
    let messageCount = 0;
    const server = serveHttp({ port: 0 }, async (_req) =>
      sseResponse(
        sseBody(
          {
            event: 'update',
            data: 'payload',
          },
          { data: 'default-message' },
        ),
      ),
    );
    await new Promise<void>((resolve) => {
      const es = new EventSource(`http://127.0.0.1:${server.port}/events`);
      es.addEventListener('update', (e) => {
        updateEvents.push((e as unknown as EventSourceMessage).data);
      });
      es.onmessage = () => {
        messageCount++;
        es.close();
        resolve();
      };
    });
    t.equal(updateEvents.length, 1, 'update listener fired once');
    t.equal(updateEvents[0], 'payload');
    t.equal(messageCount, 1, 'onmessage fired for default-type event');
    await server.close();
  });
  it('HTTP 204 fails connection (CLOSED + error, no reconnect) per HTML §9.2.2', async (t) => {
    let errorCount = 0;
    let requestCount = 0;
    let markRequestHandled!: () => void;
    const requestHandled = new Promise<void>((resolve) => {
      markRequestHandled = resolve;
    });
    const server = serveHttp({ port: 0 }, async (_req) => {
      requestCount++;
      markRequestHandled();
      return new Response(null, { status: 204 });
    });
    const es = new EventSource(`http://127.0.0.1:${server.port}/events`);
    es.onerror = () => {
      errorCount++;
    };
    try {
      await requestHandled;
      for (let attempt = 0; attempt < 500 && es.readyState !== EventSource.CLOSED; attempt++) {
        await loop.timeout(10);
      }
      t.equal(es.readyState, EventSource.CLOSED, 'CLOSED after 204');
      t.equal(errorCount, 1, 'error event fired once on 204 failure');
      t.equal(requestCount, 1, 'no reconnect after 204');
    } finally {
      es.close();
      await server.close();
    }
  });
  it('wrong content-type causes fatal error (no reconnect)', async (t) => {
    let errorCount = 0;
    const server = serveHttp(
      { port: 0 },
      async (_req) => new Response('not sse', { headers: { 'content-type': 'text/html' } }),
    );
    await new Promise<void>((resolve) => {
      const es = new EventSource(`http://127.0.0.1:${server.port}/events`);
      es.onerror = () => {
        errorCount++;
        loop.timeout(150).then(resolve);
      };
    });
    t.equal(errorCount, 1, 'exactly one error event — no reconnect loop');
    await server.close();
  });
  it('Last-Event-ID sent on reconnect', async (t) => {
    const seenIds: Array<string | null> = [];
    let connectionCount = 0;
    let resolveReconnect: (() => void) | undefined;
    const reconnected = new Promise<void>((resolve) => {
      resolveReconnect = resolve;
    });
    const server = serveHttp({ port: 0 }, async (req) => {
      connectionCount++;
      const lastId = req.headers.get('last-event-id');
      seenIds.push(lastId);
      if (connectionCount === 1) {
        return sseResponse(
          sseBody({
            retry: 50,
            id: '99',
            data: 'first',
          }),
        );
      }
      resolveReconnect?.();
      return new Response(null, { status: 204 });
    });
    new EventSource(`http://127.0.0.1:${server.port}/events`);
    await reconnected;
    await loop.timeout(50);
    t.equal(connectionCount, 2, 'exactly 2 connections (one reconnect)');
    t.equal(seenIds[0], null, 'no Last-Event-ID on first connection');
    t.equal(seenIds[1], '99', 'Last-Event-ID: 99 sent on reconnect');
    await server.close();
  });
  it('retry field from server updates reconnect interval', async (t) => {
    let received = null;
    const server = serveHttp({ port: 0 }, async (_req) =>
      sseResponse(sseBody('retry: 100\n', { data: 'after-retry' })),
    );
    await new Promise<void>((resolve) => {
      const es = new EventSource(`http://127.0.0.1:${server.port}/events`);
      es.onmessage = (e) => {
        received = e.data;
        es.close();
        resolve();
      };
    });
    t.equal(received, 'after-retry', 'message received after retry field');
    await server.close();
  });
  it('MessageEvent has correct properties', async (t) => {
    let receivedEvent: EventSourceMessage | null = null;
    const server = serveHttp({ port: 0 }, async (_req) =>
      sseResponse(
        sseBody({
          event: 'update',
          data: 'payload',
          id: '7',
        }),
      ),
    );
    await new Promise<void>((resolve) => {
      const es = new EventSource(`http://127.0.0.1:${server.port}/events`);
      es.addEventListener('update', (e) => {
        receivedEvent = e as unknown as EventSourceMessage;
        es.close();
        resolve();
      });
    });
    t.ok(receivedEvent !== null, 'event received');
    const event = receivedEvent as unknown as EventSourceMessage;
    t.equal(event.type, 'update');
    t.equal(event.data, 'payload');
    t.equal(event.lastEventId, '7', 'lastEventId on MessageEvent');
    await server.close();
  });
  it('empty id: field resets lastEventId and omits Last-Event-ID on reconnect per HTML §9.2.2', async (t) => {
    // HTML §9.2.2: Last-Event-ID is only sent when the last event ID string is non-empty.
    // An empty `id:` field resets lastEventId to '', so the subsequent reconnect must omit
    // the Last-Event-ID header.
    const seenIds: Array<string | null> = [];
    let connectionCount = 0;
    let resolveReconnect!: () => void;
    const reconnected = new Promise<void>((r) => {
      resolveReconnect = r;
    });
    const server = serveHttp({ port: 0 }, async (req) => {
      connectionCount++;
      seenIds.push(req.headers.get('last-event-id'));
      if (connectionCount === 1) {
        // Set an ID, then clear it with an empty id: field before closing.
        return sseResponse(
          sseBody({ retry: 50, id: '42', data: 'first' }, { id: '', data: 'empty-id-event' }),
        );
      }
      resolveReconnect();
      return new Response(null, { status: 204 });
    });
    const es = new EventSource(`http://127.0.0.1:${server.port}/events`);
    await reconnected;
    await loop.timeout(50);
    t.equal(seenIds[0], null, 'no Last-Event-ID on first connection');
    t.equal(seenIds[1], null, 'Last-Event-ID omitted when lastEventId was reset to empty string');
    es.close();
    await server.close();
  });
  it('follows local redirects with relative Location before opening the stream', async (t) => {
    const seenPaths: string[] = [];
    const server = serveHttp({ port: 0 }, async (req) => {
      const path = new URL(req.url).pathname;
      seenPaths.push(path);
      if (path === '/events') {
        return new Response(null, {
          status: 302,
          headers: { location: '/events-final' },
        });
      }
      return sseResponse(sseBody({ data: 'redirected' }));
    });
    let received = '';
    await new Promise<void>((resolve) => {
      const es = new EventSource(`http://127.0.0.1:${server.port}/events`);
      es.onmessage = (e) => {
        received = e.data;
        es.close();
        resolve();
      };
    });
    t.deepEqual(
      seenPaths,
      ['/events', '/events-final'],
      'redirect is followed with a relative Location',
    );
    t.equal(received, 'redirected', 'message received from redirected SSE endpoint');
    await server.close();
  });
  it('caps redirect loops and fails closed', async (t) => {
    let requests = 0;
    const server = serveHttp({ port: 0 }, async () => {
      requests++;
      return new Response(null, {
        status: 307,
        headers: { location: '/events' },
      });
    });
    await new Promise<void>((resolve) => {
      const es = new EventSource(`http://127.0.0.1:${server.port}/events`);
      es.onerror = () => {
        t.equal(es.readyState, EventSource.CLOSED, 'redirect loop closes the EventSource');
        resolve();
      };
    });
    t.equal(requests, 21, 'redirect cap stops after the original request plus 20 redirects');
    await server.close();
  });
  it('sends explicit headers on the SSE request', async (t) => {
    let auth: string | null = null;
    let marker: string | null = null;
    const server = serveHttp({ port: 0 }, async (req) => {
      auth = req.headers.get('authorization');
      marker = req.headers.get('x-fino-test');
      return sseResponse(sseBody({ data: 'headers' }));
    });
    await new Promise<void>((resolve) => {
      const es = new EventSource(`http://127.0.0.1:${server.port}/events`, {
        headers: {
          authorization: 'Bearer token',
          'x-fino-test': 'yes',
        },
      });
      es.onmessage = () => {
        es.close();
        resolve();
      };
    });
    t.equal(auth, 'Bearer token', 'authorization header is sent explicitly');
    t.equal(marker, 'yes', 'custom header is sent explicitly');
    await server.close();
  });
  it('does not retain Set-Cookie across reconnects unless Cookie is explicit', async (t) => {
    const cookies: Array<string | null> = [];
    let connectionCount = 0;
    let resolveReconnect!: () => void;
    const reconnected = new Promise<void>((resolve) => {
      resolveReconnect = resolve;
    });
    const server = serveHttp({ port: 0 }, async (req) => {
      connectionCount++;
      cookies.push(req.headers.get('cookie'));
      if (connectionCount === 1) {
        return new Response(sseBody('retry: 50\n', { data: 'first' }), {
          status: 200,
          headers: {
            'content-type': 'text/event-stream',
            'cache-control': 'no-store',
            'set-cookie': 'session=from-server',
          },
        });
      }
      resolveReconnect();
      return new Response(null, { status: 204 });
    });
    new EventSource(`http://127.0.0.1:${server.port}/events`);
    await reconnected;
    t.equal(cookies[0], null, 'initial request has no implicit Cookie header');
    t.equal(cookies[1], null, 'Set-Cookie from the first response is not retained');
    await server.close();
    const explicitCookies: Array<string | null> = [];
    const explicitServer = serveHttp({ port: 0 }, async (req) => {
      explicitCookies.push(req.headers.get('cookie'));
      return sseResponse(sseBody({ data: 'explicit-cookie' }));
    });
    await new Promise<void>((resolve) => {
      const es = new EventSource(`http://127.0.0.1:${explicitServer.port}/events`, {
        headers: { cookie: 'session=caller-provided' },
      });
      es.onmessage = () => {
        es.close();
        resolve();
      };
    });
    t.equal(explicitCookies[0], 'session=caller-provided', 'caller-provided Cookie header is sent');
    await explicitServer.close();
  });
  it('connects to HTTPS SSE with a fixture CA', { skip: skipTls }, async (t) => {
    const server = serveHttp(
      {
        port: 0,
        hostname: '127.0.0.1',
        tls: {
          cert: CERT_PATH,
          key: KEY_PATH,
        },
      },
      async () => sseResponse(sseBody({ data: 'secure' })),
    );
    let received = '';
    await new Promise<void>((resolve) => {
      const es = new EventSource(`https://localhost:${server.port}/events`, {
        tls: { ca: CERT_PATH },
      });
      es.onmessage = (e) => {
        received = e.data;
        es.close();
        resolve();
      };
    });
    t.equal(received, 'secure', 'HTTPS SSE message received with trusted fixture CA');
    await server.close();
  });

  it('parses Content-Type MIME essence case-insensitively and rejects bogus MIME types', async (t) => {
    const validServer = serveHttp({ port: 0 }, (async () => {
      return new Response(sseBody({ data: 'ok-mime' }), {
        status: 200,
        headers: { 'content-type': 'TEXT/EVENT-STREAM ; charset=utf-8' },
      });
    }) as any);
    let received = '';
    await new Promise<void>((resolve) => {
      const es = new EventSource(`http://127.0.0.1:${validServer.port}/events`);
      es.onmessage = (e) => {
        received = e.data;
        es.close();
        resolve();
      };
    });
    t.equal(received, 'ok-mime', 'uppercase MIME essence with parameters accepted');
    await validServer.close();

    const trailingSemiServer = serveHttp({ port: 0 }, (async () => {
      return new Response(sseBody({ data: 'semi-ok' }), {
        status: 200,
        headers: { 'content-type': 'text/event-stream;' },
      });
    }) as any);
    let semiReceived = '';
    await new Promise<void>((resolve) => {
      const es = new EventSource(`http://127.0.0.1:${trailingSemiServer.port}/events`);
      es.onmessage = (e) => {
        semiReceived = e.data;
        es.close();
        resolve();
      };
    });
    t.equal(semiReceived, 'semi-ok', 'trailing semicolon MIME accepted');
    await trailingSemiServer.close();

    for (const badMime of [
      'text/event-stream/bogus',
      'x-text/event-stream',
      'text/html; note=text/event-stream',
    ]) {
      const badServer = serveHttp({ port: 0 }, (async () => {
        return new Response(sseBody({ data: 'nope' }), {
          status: 200,
          headers: { 'content-type': badMime },
        });
      }) as any);
      await new Promise<void>((resolve) => {
        const es = new EventSource(`http://127.0.0.1:${badServer.port}/events`);
        es.onerror = () => {
          t.equal(es.readyState, EventSource.CLOSED, `bad MIME ${badMime} fails closed`);
          es.close();
          resolve();
        };
      });
      await badServer.close();
    }
  });

  it('fails connection permanently on 429 and 5xx statuses per HTML §9.2.2', async (t) => {
    for (const status of [429, 500, 503]) {
      let requests = 0;
      let errors = 0;
      const server = serveHttp({ port: 0 }, (async () => {
        requests++;
        return new Response('err', {
          status,
          headers: { 'content-type': 'text/event-stream' },
        });
      }) as any);
      await new Promise<void>((resolve) => {
        const es = new EventSource(`http://127.0.0.1:${server.port}/events`);
        es.onerror = () => {
          errors++;
          t.equal(es.readyState, EventSource.CLOSED, `status ${status} sets CLOSED`);
          loop.timeout(60).then(() => {
            es.close();
            resolve();
          });
        };
      });
      t.equal(errors, 1, `status ${status} fires error once`);
      t.equal(requests, 1, `status ${status} does not reconnect`);
      await server.close();
    }
  });

  it('applies retry: and id: fields from blocks without data: per HTML §9.2.6', async (t) => {
    const reader = new EventSourceReader(source('retry: 45\nid: blk-1\n\ndata: after\n\n'));
    const events = await collect(reader);
    t.equal(events.length, 1);
    t.equal(reader.lastEventId, 'blk-1', 'reader updates lastEventId on data-less block');
    t.equal(reader.retry, 45, 'reader updates retry on data-less block');

    const seenIds: Array<string | null> = [];
    let count = 0;
    let resolveDone!: () => void;
    const done = new Promise<void>((r) => {
      resolveDone = r;
    });
    const server = serveHttp({ port: 0 }, (async (req: Request) => {
      count++;
      seenIds.push(req.headers.get('last-event-id'));
      if (count === 1) {
        return sseResponse('retry: 30\nid: nodata-id\n\n');
      }
      resolveDone();
      return new Response(null, { status: 204 });
    }) as any);
    const es = new EventSource(`http://127.0.0.1:${server.port}/events`);
    await done;
    es.close();
    t.equal(seenIds[0], null);
    t.equal(
      seenIds[1],
      'nodata-id',
      'Last-Event-ID updated from data-less block and reconnected quickly',
    );
    await server.close();
  });

  it('exposes WebIDL prototype constants and descriptors on EventSource', (t) => {
    t.equal(EventSource.length, 1, 'EventSource.length === 1');
    t.equal((EventSource.prototype as any).CONNECTING, 0);
    t.equal((EventSource.prototype as any).OPEN, 1);
    t.equal((EventSource.prototype as any).CLOSED, 2);
    t.equal(Object.getOwnPropertyDescriptor(EventSource.prototype, 'CLOSED')!.configurable, false);
    const tagDesc = Object.getOwnPropertyDescriptor(EventSource.prototype, Symbol.toStringTag)!;
    t.equal(tagDesc.value, 'EventSource');
    t.equal(tagDesc.get, undefined);
    t.equal(Object.getOwnPropertyDescriptor(EventSource.prototype, 'readyState')!.enumerable, true);
  });
});
