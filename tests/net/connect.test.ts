/**
 * internal:net/connect: RFC 8305 Happy Eyeballs address selection and racing,
 * deadline and abort handling, late-socket cleanup, connect-phase topics, and
 * real loopback dials. Resolution, connection, and timers are injected so the
 * racing order is deterministic.
 */
import { describe, it } from 'fino:test/test';
import { topic } from 'fino:context/topic';
import { Socket, type Address } from 'fino:net/socket';
import { TlsSocket, createTlsServerContext } from 'fino:net/tls';
import * as loop from 'internal:runtime/loop';
import { lookupAll } from 'fino:net/dns';
import { runtimeTopicName } from 'internal:diagnostics';
import { dial, type DialOptions } from 'internal:net/connect';
import { serveHttp } from 'fino:net/http/server';
import { EventSource } from 'fino:net/http/eventsource';

interface FakeSocket {
  ip: string;
  closed: boolean;
  close(): void;
}

interface Deferred<T> {
  promise: Promise<T>;
  resolve(value: T): void;
  reject(error: unknown): void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

/** A controllable world: DNS answers, connect outcomes, and timers. */
function harness() {
  const dns = { 4: deferred<string[]>(), 6: deferred<string[]>() };
  const dnsSignals: AbortSignal[] = [];
  const attempts: string[] = [];
  const attemptSignals = new Map<string, AbortSignal>();
  const pending = new Map<string, Deferred<FakeSocket>>();
  const timers: { delayMs: number; fire(): void; cancelled: boolean }[] = [];
  const options: Partial<DialOptions> = {
    resolve: (_host, family, signal) => {
      dnsSignals.push(signal);
      return dns[family].promise;
    },
    connect: (address: Address, signal: AbortSignal) => {
      const ip = (address as { ip: string }).ip;
      attempts.push(ip);
      attemptSignals.set(ip, signal);
      const d = deferred<FakeSocket>();
      pending.set(ip, d);
      return d.promise as unknown as Promise<Socket>;
    },
    schedule: (callback, delayMs) => {
      const timer = {
        delayMs,
        cancelled: false,
        fire() {
          if (!timer.cancelled) callback();
        },
      };
      timers.push(timer);
      return () => {
        timer.cancelled = true;
      };
    },
  };
  const socket = (ip: string): FakeSocket => ({
    ip,
    closed: false,
    close() {
      this.closed = true;
    },
  });
  const succeed = (ip: string) => {
    const s = socket(ip);
    pending.get(ip)!.resolve(s);
    return s;
  };
  const fail = (ip: string, message = `refused ${ip}`) =>
    pending.get(ip)!.reject(Object.assign(new Error(message), { code: 'ECONNREFUSED' }));
  const liveTimers = () => timers.filter((t) => !t.cancelled);
  return {
    dns,
    dnsSignals,
    attempts,
    attemptSignals,
    options,
    timers,
    liveTimers,
    succeed,
    fail,
  };
}

describe('dial Happy Eyeballs (RFC 8305)', () => {
  it('interleaves families starting with IPv6 and moves on immediately after a failure', async (t) => {
    const h = harness();
    const dialing = dial({ hostname: 'example.test', port: 443, ...h.options });
    h.dns[6].resolve(['2001:db8::1', '2001:db8::2']);
    h.dns[4].resolve(['192.0.2.1', '192.0.2.2']);
    await tick();
    t.deepEqual(h.attempts, ['2001:db8::1'], 'one attempt at a time, IPv6 first');
    h.fail('2001:db8::1');
    await tick();
    t.deepEqual(h.attempts, ['2001:db8::1', '192.0.2.1'], 'the failure starts the next attempt');
    h.fail('192.0.2.1');
    await tick();
    t.deepEqual(h.attempts, ['2001:db8::1', '192.0.2.1', '2001:db8::2']);
    const winner = h.succeed('2001:db8::2');
    t.equal((await dialing) as unknown, winner);
    t.ok(
      h.dnsSignals.every((signal) => signal.aborted),
      'outstanding DNS is cancelled once settled',
    );
  });

  it('starts the next attempt after the Connection Attempt Delay and closes the loser', async (t) => {
    const h = harness();
    const dialing = dial({ hostname: 'example.test', port: 80, attemptDelayMs: 300, ...h.options });
    h.dns[6].resolve(['2001:db8::1']);
    h.dns[4].resolve(['192.0.2.1']);
    await tick();
    t.deepEqual(h.attempts, ['2001:db8::1']);
    const delay = h.liveTimers().at(-1)!;
    t.equal(delay.delayMs, 300, 'the configured attempt delay is used');
    delay.fire();
    t.deepEqual(h.attempts, ['2001:db8::1', '192.0.2.1'], 'a stalled attempt does not block');
    const winner = h.succeed('192.0.2.1');
    t.equal((await dialing) as unknown, winner, 'the first connected socket wins');
    const loser = h.succeed('2001:db8::1');
    await tick();
    t.ok(loser.closed, 'an attempt that connects after the winner is closed');
    t.notOk(winner.closed);
  });

  it('waits the Resolution Delay for AAAA when A answers first', async (t) => {
    const h = harness();
    const dialing = dial({ hostname: 'example.test', port: 80, ...h.options });
    h.dns[4].resolve(['192.0.2.1']);
    await tick();
    t.deepEqual(h.attempts, [], 'no attempt before the resolution delay');
    t.equal(h.liveTimers()[0]?.delayMs, 50, 'RFC 8305 recommends 50 ms');
    h.dns[6].resolve(['2001:db8::1']);
    await tick();
    t.deepEqual(h.attempts, ['2001:db8::1'], 'AAAA arriving in time is preferred');
    t.equal(h.timers[0]!.cancelled, true, 'the resolution timer is cancelled');
    h.succeed('2001:db8::1');
    await dialing;
  });

  it('starts with IPv4 when AAAA is late and appends AAAA answers that arrive later', async (t) => {
    const h = harness();
    const dialing = dial({ hostname: 'example.test', port: 80, ...h.options });
    h.dns[4].resolve(['192.0.2.1']);
    await tick();
    h.liveTimers()[0]!.fire();
    t.deepEqual(h.attempts, ['192.0.2.1'], 'IPv4 starts once the resolution delay expires');
    h.dns[6].resolve(['2001:db8::1']);
    await tick();
    h.fail('192.0.2.1');
    await tick();
    t.deepEqual(h.attempts, ['192.0.2.1', '2001:db8::1'], 'the late AAAA answer is still tried');
    h.succeed('2001:db8::1');
    await dialing;
  });

  it('uses the other family when one lookup fails', async (t) => {
    const h = harness();
    const dialing = dial({ hostname: 'example.test', port: 80, ...h.options });
    h.dns[6].reject(Object.assign(new Error('no AAAA'), { code: 'ENOTFOUND' }));
    h.dns[4].resolve(['192.0.2.1']);
    await tick();
    t.deepEqual(h.attempts, ['192.0.2.1']);
    h.succeed('192.0.2.1');
    await dialing;
  });

  it('rejects with an AggregateError of every attempt error when all addresses fail', async (t) => {
    const h = harness();
    const dialing = dial({ hostname: 'example.test', port: 80, ...h.options });
    h.dns[6].resolve(['2001:db8::1']);
    h.dns[4].resolve(['192.0.2.1']);
    await tick();
    h.fail('2001:db8::1', 'first');
    await tick();
    h.fail('192.0.2.1', 'last');
    const error = (await dialing.then(
      () => null,
      (e: unknown) => e,
    )) as AggregateError & { code?: string; cause?: Error };
    t.ok(error instanceof AggregateError, 'aggregate error');
    t.deepEqual(
      error.errors.map((e: Error) => e.message),
      ['first', 'last'],
      'every attempt error, in attempt order',
    );
    t.ok(error.message.includes('example.test:80') && error.message.includes('first; last'));
    t.equal(error.code, 'ECONNREFUSED', "the last attempt's code");
    t.equal(error.cause?.message, 'last');
    t.equal(h.liveTimers().length, 0, 'no timer outlives the dial');

    const single = harness();
    const one = dial({ hostname: '192.0.2.5', port: 80, ...single.options });
    await tick();
    single.fail('192.0.2.5', 'only');
    await t.rejects(
      () => one,
      (e: unknown) => !(e instanceof AggregateError) && (e as Error).message === 'only',
    );
  });

  it('aborts losing attempts once one connects', async (t) => {
    const h = harness();
    const dialing = dial({ hostname: 'example.test', port: 80, ...h.options });
    h.dns[6].resolve(['2001:db8::1']);
    h.dns[4].resolve(['192.0.2.1']);
    await tick();
    h.liveTimers().at(-1)!.fire();
    t.deepEqual(h.attempts, ['2001:db8::1', '192.0.2.1']);
    h.succeed('192.0.2.1');
    await dialing;
    t.ok(h.attemptSignals.get('2001:db8::1')!.aborted, 'the slow attempt is abandoned');
    t.notOk(h.attemptSignals.get('192.0.2.1')!.aborted, 'the winner is left alone');
  });

  it('waits for A instead of failing when AAAA answers empty first', async (t) => {
    const errors: unknown[] = [];
    const ends: unknown[] = [];
    const handles = [
      topic(runtimeTopicName('dns', 'lookup', 'error')).subscribe((e) => errors.push(e)),
      topic(runtimeTopicName('dns', 'lookup', 'end')).subscribe((e) => ends.push(e)),
    ];
    try {
      const h = harness();
      const dialing = dial({ hostname: 'v4only.test', port: 80, ...h.options });
      h.dns[6].resolve([]);
      await tick();
      t.equal(errors.length, 0, 'no lookup error while A is pending');
      t.deepEqual(h.attempts, []);
      h.dns[4].resolve(['192.0.2.1']);
      await tick();
      t.deepEqual(h.attempts, ['192.0.2.1']);
      t.equal(ends.length, 1);
      h.succeed('192.0.2.1');
      await dialing;
      t.equal(errors.length, 0);

      const none = harness();
      const failing = dial({ hostname: 'none.test', port: 80, ...none.options });
      none.dns[6].resolve([]);
      none.dns[4].resolve([]);
      await t.rejects(() => failing);
      t.equal(errors.length, 1, 'one lookup error once both answered empty');
    } finally {
      for (const handle of handles) handle.dispose();
    }
  });

  it('treats dotted quads with out-of-range octets as host names', async (t) => {
    const h = harness();
    const dialing = dial({ hostname: '256.1.1.1', port: 80, ...h.options });
    await tick();
    t.equal(h.dnsSignals.length, 2, 'resolved like any host name');
    t.deepEqual(h.attempts, []);
    h.dns[6].resolve([]);
    h.dns[4].resolve(['192.0.2.1']);
    await tick();
    h.succeed('192.0.2.1');
    await dialing;
  });

  it('rejects with the lookup error when no address resolves', async (t) => {
    const h = harness();
    const dialing = dial({ hostname: 'missing.test', port: 80, ...h.options });
    h.dns[6].reject(Object.assign(new Error('no AAAA'), { code: 'ENOTFOUND' }));
    h.dns[4].reject(Object.assign(new Error('no A'), { code: 'ENOTFOUND' }));
    await t.rejects(
      () => dialing,
      (error: unknown) => (error as Error).message === 'no A',
    );
    t.deepEqual(h.attempts, []);

    const empty = harness();
    const none = dial({ hostname: 'empty.test', port: 80, ...empty.options });
    empty.dns[6].resolve([]);
    empty.dns[4].resolve([]);
    await t.rejects(
      () => none,
      (error: unknown) => (error as { code?: string }).code === 'ENOTFOUND',
    );
  });

  it('dials IP literals (bracketed IPv6 included) without DNS', async (t) => {
    const h = harness();
    const v6 = dial({ hostname: '[2001:db8::7]', port: 80, ...h.options });
    await tick();
    h.succeed('2001:db8::7');
    await v6;
    const v4 = dial({ hostname: '192.0.2.9', port: 80, ...h.options });
    await tick();
    h.succeed('192.0.2.9');
    await v4;
    t.equal(h.dnsSignals.length, 0, 'no lookup was issued');
  });
});

describe('dial cancellation and deadlines', () => {
  it('aborts with the signal reason, cancels DNS, and closes a socket that connects later', async (t) => {
    const h = harness();
    const controller = new AbortController();
    const dialing = dial({
      hostname: 'example.test',
      port: 80,
      signal: controller.signal,
      ...h.options,
    });
    h.dns[6].resolve(['2001:db8::1']);
    await tick();
    const reason = new Error('stop');
    controller.abort(reason);
    await t.rejects(
      () => dialing,
      (error: unknown) => error === reason,
    );
    t.ok(
      h.dnsSignals.every((signal) => signal.aborted),
      'pending A lookup was cancelled',
    );
    t.equal(h.attemptSignals.get('2001:db8::1')!.reason, reason, 'the attempt was aborted');
    const late = h.succeed('2001:db8::1');
    await tick();
    t.ok(late.closed, 'the late socket is closed, not leaked');
    t.equal(h.liveTimers().length, 0, 'the attempt timer was cancelled');
  });

  it('rejects an already-aborted signal before resolving', async (t) => {
    const h = harness();
    const reason = new Error('already');
    await t.rejects(
      () =>
        dial({
          hostname: 'example.test',
          port: 80,
          signal: AbortSignal.abort(reason),
          ...h.options,
        }),
      (error: unknown) => error === reason,
    );
    t.equal(h.dnsSignals.length, 0);
  });

  it('timeoutMs rejects with a TimeoutError carrying timeoutMessage', async (t) => {
    const h = harness();
    const dialing = dial({
      hostname: 'example.test',
      port: 80,
      timeoutMs: 20,
      timeoutMessage: 'HTTP connection timeout',
      ...h.options,
    });
    h.dns[6].resolve(['2001:db8::1']);
    await t.rejects(
      () => dialing,
      (error: unknown) =>
        (error as Error).name === 'TimeoutError' &&
        (error as Error).message === 'HTTP connection timeout',
    );
    const late = h.succeed('2001:db8::1');
    await tick();
    t.ok(late.closed, 'a socket connecting after the deadline is closed');
  });

  it('timeoutMs: 0 fails before any effect, even for an IP literal', async (t) => {
    const h = harness();
    await t.rejects(
      () => dial({ hostname: '127.0.0.1', port: 80, timeoutMs: 0, ...h.options }),
      (error: unknown) => (error as Error).name === 'TimeoutError',
    );
    t.deepEqual(h.attempts, [], 'no connection was attempted');
  });
});

describe('dial telemetry', () => {
  it('publishes dns, one socket:connect per attempt, with trace correlation', async (t) => {
    const events: { topic: string; id: unknown; requestId: unknown; host?: unknown }[] = [];
    const names = [
      ['dns', 'lookup', 'start'],
      ['dns', 'lookup', 'end'],
      ['socket', 'connect', 'start'],
      ['socket', 'connect', 'end'],
      ['socket', 'connect', 'error'],
    ] as const;
    const handles = names.map(([domain, operation, phase]) =>
      topic(runtimeTopicName(domain, operation, phase)).subscribe((event) => {
        const e = event as Record<string, unknown>;
        events.push({
          topic: `${domain}:${operation}:${phase}`,
          id: e.lookupId ?? e.connectId,
          requestId: e.requestId,
          ...(e.host !== undefined ? { host: e.host } : {}),
        });
      }),
    );
    try {
      const h = harness();
      const dialing = dial({
        hostname: 'example.test',
        port: 80,
        trace: { id: 'r1-0', requestId: 'r1', hop: 0 },
        ...h.options,
      });
      h.dns[6].resolve(['2001:db8::1']);
      h.dns[4].resolve(['192.0.2.1']);
      await tick();
      h.fail('2001:db8::1');
      await tick();
      h.succeed('192.0.2.1');
      await dialing;
      t.deepEqual(events, [
        { topic: 'dns:lookup:start', id: 'dns-r1-0', requestId: 'r1' },
        { topic: 'dns:lookup:end', id: 'dns-r1-0', requestId: 'r1' },
        { topic: 'socket:connect:start', id: 'socket-r1-0', requestId: 'r1', host: '2001:db8::1' },
        { topic: 'socket:connect:error', id: 'socket-r1-0', requestId: 'r1', host: '2001:db8::1' },
        { topic: 'socket:connect:start', id: 'socket-r1-0-2', requestId: 'r1', host: '192.0.2.1' },
        { topic: 'socket:connect:end', id: 'socket-r1-0-2', requestId: 'r1', host: '192.0.2.1' },
      ]);
    } finally {
      for (const handle of handles) handle.dispose();
    }
  });

  it('closes the lookup span with an error when the dial is aborted mid-resolution', async (t) => {
    const events: string[] = [];
    const handles = (['start', 'end', 'error'] as const).map((phase) =>
      topic(runtimeTopicName('dns', 'lookup', phase)).subscribe((raw) => {
        const event = raw as { lookupId?: string; error?: unknown };
        if (event.lookupId !== 'dns-mid') return;
        events.push(phase === 'error' ? `error:${(event.error as Error).message}` : phase);
      }),
    );
    try {
      const h = harness();
      const controller = new AbortController();
      const dialing = dial({
        hostname: 'example.test',
        port: 80,
        trace: { id: 'mid' },
        signal: controller.signal,
        ...h.options,
      });
      await tick();
      controller.abort(new Error('caller gave up'));
      await t.rejects(() => dialing, /caller gave up/);
      t.deepEqual(events, ['start', 'error:caller gave up'], 'the span ends exactly once');
    } finally {
      for (const handle of handles) handle.dispose();
    }
  });

  it('publishes a lookup pair for IP literals without resolver I/O', async (t) => {
    const events: { topic: string; hostname?: string | undefined; address?: string }[] = [];
    const handles = (['start', 'end', 'error'] as const).map((phase) =>
      topic(runtimeTopicName('dns', 'lookup', phase)).subscribe((raw) => {
        const event = raw as { hostname?: string; address?: string; lookupId?: string };
        if (event.lookupId !== 'dns-lit') return;
        events.push({
          topic: `dns:lookup:${phase}`,
          hostname: event.hostname,
          ...(event.address !== undefined ? { address: event.address } : {}),
        });
      }),
    );
    try {
      const h = harness();
      const dialing = dial({ hostname: '192.0.2.9', port: 80, trace: { id: 'lit' }, ...h.options });
      await tick();
      h.succeed('192.0.2.9');
      await dialing;
      t.equal(h.dnsSignals.length, 0, 'no lookup was issued');
      t.deepEqual(events, [
        { topic: 'dns:lookup:start', hostname: '192.0.2.9' },
        { topic: 'dns:lookup:end', hostname: '192.0.2.9', address: '192.0.2.9' },
      ]);
    } finally {
      for (const handle of handles) handle.dispose();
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

describe('dial over loopback', () => {
  it('Socket.connect honours an abort signal', async (t) => {
    const listener = Socket.listen({ family: 'ipv4', ip: '127.0.0.1', port: 0 });
    try {
      const port = (listener.address as { port: number }).port;
      const reason = new Error('never mind');
      await t.rejects(
        () =>
          Socket.connect(
            { family: 'ipv4', ip: '127.0.0.1', port },
            { signal: AbortSignal.abort(reason) },
          ),
        (error: unknown) => error === reason,
      );
      const socket = await Socket.connect(
        { family: 'ipv4', ip: '127.0.0.1', port },
        { signal: new AbortController().signal },
      );
      socket.close();
      (await listener.accept())?.close();
    } finally {
      listener.close();
    }
  });

  it('Socket.connect aborted while its SYN is unanswered withdraws the watch', async (t) => {
    // A listener that never accepts, with a full backlog, drops further SYNs,
    // so the next connect stays pending in writableOrAbort() until the abort.
    const listener = Socket.listen({ family: 'ipv4', ip: '127.0.0.1', port: 0 }, { backlog: 1 });
    const fillers: Socket[] = [];
    const writesBefore = loop._activeHandleCounts().writes;
    try {
      let stalled: { connecting: Promise<Socket>; controller: AbortController } | null = null;
      for (let i = 0; i < 64 && stalled === null; i++) {
        const controller = new AbortController();
        const connecting = Socket.connect(listener.address, { signal: controller.signal });
        const timer = loop.timeout(200);
        const outcome = await Promise.race([
          connecting.then(
            (socket) => socket,
            (error: unknown) => error,
          ),
          timer.then(() => 'pending' as const),
        ]);
        timer.cancel();
        if (outcome === 'pending') stalled = { connecting, controller };
        else if (outcome instanceof Socket) fillers.push(outcome);
        else throw outcome;
      }
      if (stalled === null) throw new Error('the full backlog never left a connect pending');
      t.equal(
        loop._activeHandleCounts().writes,
        writesBefore + 1,
        'the stalled connect waits on a write watch',
      );
      const reason = new Error('stop connecting');
      stalled.controller.abort(reason);
      await t.rejects(
        () => within(stalled.connecting, 3_000, 'connect after abort'),
        (error: unknown) => error === reason,
      );
      t.equal(loop._activeHandleCounts().writes, writesBefore, 'the write watch was withdrawn');
    } finally {
      for (const filler of fillers) filler.close();
      listener.close();
    }
  });

  it('a cancelled readiness wait detaches from its long-lived signal', async (t) => {
    // The TLS handshake races writableOrAbort() against a timer. When the
    // timer wins, the losing wait must stop listening to the caller's signal:
    // aborting it later must not withdraw a watch the live socket registered.
    const listener = Socket.listen({ family: 'ipv4', ip: '127.0.0.1', port: 0 });
    const client = await Socket.connect(listener.address);
    const peer = await listener.accept();
    if (peer === null) throw new Error('expected a connection');
    const controller = new AbortController();
    try {
      const lost = loop.readableOrAbort(client.fd, controller.signal);
      lost.cancel();
      const live = loop.readableOrAbort(client.fd);
      controller.abort(new Error('the long-lived signal ends later'));
      const [, writer] = peer.split();
      await writer.write(new TextEncoder().encode('x'));
      await writer.flush();
      await within(live, 3_000, 'the live readiness wait');
      t.ok(true, 'the later abort left the live watch in place');
      let lostSettled = false;
      lost.then(
        () => (lostSettled = true),
        () => (lostSettled = true),
      );
      await loop.timeout(10);
      t.equal(lostSettled, false, 'the cancelled wait stays unsettled');
    } finally {
      client.close();
      peer.close();
      listener.close();
    }
  });

  it('TlsSocket.accept() abandons a stalled handshake when its signal aborts', async (t) => {
    const context = createTlsServerContext({
      cert: new URL('./fixtures/test.crt', import.meta.url).pathname,
      key: new URL('./fixtures/test.key', import.meta.url).pathname,
    });
    const listener = Socket.listen({ family: 'ipv4', ip: '127.0.0.1', port: 0 });
    // Connected but silent: no ClientHello ever arrives.
    const client = await Socket.connect(listener.address);
    const tcp = (await listener.accept())!;
    try {
      const baseline = loop._activeHandleCounts().reads;
      const controller = new AbortController();
      const accepting = TlsSocket.accept(tcp.fd, context.ctx, controller.signal);
      await loop.timeout(20);
      t.equal(loop._activeHandleCounts().reads, baseline + 1, 'the handshake waits for the client');
      controller.abort(new Error('server closing'));
      await t.rejects(() => within(accepting, 1_000, 'aborted accept'), /server closing/);
      t.equal(loop._activeHandleCounts().reads, baseline, 'the readiness watch is withdrawn');
    } finally {
      tcp.close();
      client.close();
      listener.close();
      for (const callback of context.callbacks) (callback as { close?: () => void }).close?.();
    }
  });

  it('a TlsWriter blocked on a stalled peer never touches SSL after a forced socket close', async (t) => {
    const context = createTlsServerContext({
      cert: new URL('./fixtures/test.crt', import.meta.url).pathname,
      key: new URL('./fixtures/test.key', import.meta.url).pathname,
    });
    const listener = Socket.listen({ family: 'ipv4', ip: '127.0.0.1', port: 0 });
    const cleanup: Array<{ close(): void }> = [listener];
    try {
      const accepted = (async () => {
        const tcp = await listener.accept();
        return TlsSocket.accept(tcp!.fd, context.ctx);
      })();
      // The client completes the handshake and then never reads.
      const client = await TlsSocket.connect(listener.address, { rejectUnauthorized: false });
      cleanup.push(client);
      const server = await accepted;
      const [, writer] = server.split();
      // Far beyond the socket buffers, so SSL_write parks on WANT_WRITE.
      const writing = (async () => {
        await writer.write(new Uint8Array(32 * 1024 * 1024));
        await writer.flush();
      })();
      void writing.catch(() => {});
      await loop.timeout(50);
      // Forced close (as server.close() does after closeTimeoutMs): the SSL*
      // is freed while the write is parked. The writer's readiness wait times
      // out after 100 ms and must notice the socket is gone before SSL_write.
      server.close();
      await t.rejects(
        () => within(writing, 2_000, 'the parked write'),
        /TLS socket closed during write/,
      );
    } finally {
      for (const c of cleanup) c.close();
      for (const callback of context.callbacks) (callback as { close?: () => void }).close?.();
    }
  });

  it('a TlsWriter woken after a forced close leaves the reused descriptor alone', async (t) => {
    const context = createTlsServerContext({
      cert: new URL('./fixtures/test.crt', import.meta.url).pathname,
      key: new URL('./fixtures/test.key', import.meta.url).pathname,
    });
    const listener = Socket.listen({ family: 'ipv4', ip: '127.0.0.1', port: 0 });
    const plainListener = Socket.listen({ family: 'ipv4', ip: '127.0.0.1', port: 0 });
    const cleanup: Array<{ close(): void }> = [listener, plainListener];
    try {
      const accepted = (async () => {
        const tcp = await listener.accept();
        return TlsSocket.accept(tcp!.fd, context.ctx);
      })();
      const client = await TlsSocket.connect(listener.address, { rejectUnauthorized: false });
      cleanup.push(client);
      const server = await accepted;
      const fd = server.fd;
      const [, tlsWriter] = server.split();
      // The client never reads, so SSL_write parks on WANT_WRITE; its wait
      // wakes on a 100 ms timer even after the socket is gone.
      const stale = (async () => {
        await tlsWriter.write(new Uint8Array(32 * 1024 * 1024));
        await tlsWriter.flush();
      })();
      void stale.catch(() => {});
      await loop.timeout(30);
      server.close();
      // Reuse the descriptor number for a plain socket whose own write parks
      // on writability before the stale TLS writer wakes.
      const dialed = await Socket.connect(plainListener.address);
      cleanup.push(dialed);
      const peer = (await plainListener.accept())!;
      cleanup.push(peer);
      const reused = dialed.fd === fd ? dialed : peer.fd === fd ? peer : null;
      if (reused === null) {
        t.ok(true, 'the descriptor number was not reused; nothing to observe');
        return;
      }
      const other = reused === dialed ? peer : dialed;
      const [, writer] = reused.split();
      const payload = 16 * 1024 * 1024;
      const writing = (async () => {
        await writer.write(new Uint8Array(payload));
        await writer.flush();
      })();
      await t.rejects(
        () => within(stale, 2_000, 'the stale write'),
        /TLS socket closed during write/,
      );
      // Only now start draining: the parked write needs its writability watch.
      const [reader] = other.split();
      let received = 0;
      const draining = (async () => {
        for await (const chunk of reader as AsyncIterable<Uint8Array>) {
          received += chunk.byteLength;
          if (received >= payload) return;
        }
      })();
      await within(writing, 5_000, "the reused descriptor's parked write");
      await within(draining, 5_000, 'draining the reused socket');
      t.equal(received, payload, "the stale writer kept the new socket's write watch");
    } finally {
      for (const c of cleanup.reverse()) c.close();
      for (const callback of context.callbacks) (callback as { close?: () => void }).close?.();
    }
  });

  it('a TlsReader closed after its socket leaves the reused descriptor alone', async (t) => {
    const context = createTlsServerContext({
      cert: new URL('./fixtures/test.crt', import.meta.url).pathname,
      key: new URL('./fixtures/test.key', import.meta.url).pathname,
    });
    const tlsListener = Socket.listen({ family: 'ipv4', ip: '127.0.0.1', port: 0 });
    const plainListener = Socket.listen({ family: 'ipv4', ip: '127.0.0.1', port: 0 });
    const cleanup: Array<{ close(): void }> = [tlsListener, plainListener];
    try {
      const served = (async () => {
        const tcp = await tlsListener.accept();
        const server = await TlsSocket.accept(tcp!.fd, context.ctx);
        cleanup.push(server);
      })();
      const client = await TlsSocket.connect(tlsListener.address, { rejectUnauthorized: false });
      await served;
      const [reader] = client.split();
      const fd = client.fd;
      client.close();
      // The lowest free descriptor number is reused by the next socket.
      const reused = await Socket.connect(plainListener.address);
      cleanup.push(reused);
      const peer = await plainListener.accept();
      cleanup.push(peer!);
      if (reused.fd !== fd) {
        t.ok(true, 'the descriptor number was not reused; nothing to observe');
        await reader.close();
        return;
      }
      const live = loop.readable(reused.fd);
      await reader.close();
      const [, writer] = peer!.split();
      await writer.write(new TextEncoder().encode('x'));
      await writer.flush();
      await within(live, 3_000, 'the reused descriptor readiness wait');
      t.ok(true, "closing the stale reader kept the new socket's watch");
    } finally {
      for (const resource of cleanup.reverse()) resource.close();
    }
  });

  it('a split Socket reader closed after its socket leaves the reused descriptor alone', async (t) => {
    const listener = Socket.listen({ family: 'ipv4', ip: '127.0.0.1', port: 0 });
    const cleanup: Array<{ close(): void }> = [listener];
    try {
      const socket = await Socket.connect(listener.address);
      cleanup.push((await listener.accept())!);
      const [reader] = socket.split();
      const fd = socket.fd;
      // Forced close of the owning socket while its reader half is still open.
      socket.close();
      const reused = await Socket.connect(listener.address);
      cleanup.push(reused);
      const peer = await listener.accept();
      cleanup.push(peer!);
      if (reused.fd !== fd) {
        t.ok(true, 'the descriptor number was not reused; nothing to observe');
        await reader.close();
        return;
      }
      const live = loop.readable(reused.fd);
      await reader.close();
      const [, writer] = peer!.split();
      await writer.write(new TextEncoder().encode('x'));
      await writer.flush();
      await within(live, 3_000, 'the reused descriptor readiness wait');
      t.ok(true, "closing the stale reader kept the new socket's watch");
    } finally {
      for (const resource of cleanup.reverse()) resource.close();
    }
  });

  it('TlsSocket.upgrade settles on abort during a stalled handshake', async (t) => {
    const readsBefore = loop._activeHandleCounts().reads;
    const listener = Socket.listen({ family: 'ipv4', ip: '127.0.0.1', port: 0 });
    try {
      const peerClosed = (async () => {
        const peer = await listener.accept();
        if (peer === null) throw new Error('expected a connection');
        const [reader] = peer.split();
        for await (const _chunk of reader as AsyncIterable<unknown>) {
          // Swallow the ClientHello and never answer.
        }
        peer.close();
      })();
      const socket = await Socket.connect(listener.address);
      const controller = new AbortController();
      const reason = new Error('handshake abandoned');
      const upgrading = TlsSocket.upgrade(socket, {
        rejectUnauthorized: false,
        signal: controller.signal,
      });
      setTimeout(() => controller.abort(reason), 100);
      const error = await within(
        upgrading.then(
          () => null,
          (e: unknown) => e,
        ),
        3_000,
        'TLS upgrade after abort',
      );
      t.equal(error, reason, 'the handshake rejects with the abort reason');
      socket.close();
      await within(peerClosed, 3_000, 'peer EOF after closing the abandoned socket');
      t.equal(
        loop._activeHandleCounts().reads,
        readsBefore,
        'no readiness watch outlives the dial',
      );
    } finally {
      listener.close();
    }
  });

  it('closes the socket when the deadline expires during a stalled TLS handshake', async (t) => {
    const listener = Socket.listen({ family: 'ipv4', ip: '127.0.0.1', port: 0 });
    try {
      const port = (listener.address as { port: number }).port;
      const peerClosed = (async () => {
        const peer = await listener.accept();
        if (peer === null) throw new Error('expected a connection');
        const [reader] = peer.split();
        // Swallow the ClientHello and never answer; EOF means the dialer closed.
        for await (const _chunk of reader as AsyncIterable<unknown>) {
          // discard
        }
        peer.close();
      })();
      await t.rejects(
        () =>
          dial({
            hostname: '127.0.0.1',
            port,
            tls: { rejectUnauthorized: false },
            timeoutMs: 150,
          }),
        (error: unknown) => (error as Error).name === 'TimeoutError',
      );
      await within(peerClosed, 3_000, 'peer EOF after the abandoned handshake');
    } finally {
      listener.close();
    }
  });

  it('falls back from ::1 to 127.0.0.1 for localhost with the real resolver', async (t) => {
    const listener = Socket.listen({ family: 'ipv4', ip: '127.0.0.1', port: 0 });
    try {
      const port = (listener.address as { port: number }).port;
      const accepted = listener.accept();
      const socket = await dial({ hostname: 'localhost', port, timeoutMs: 5_000 });
      const peer = await accepted;
      t.equal((socket.remoteAddress as { ip?: string } | null)?.ip, '127.0.0.1');
      socket.close();
      peer?.close();
    } finally {
      listener.close();
    }
  });

  it('falls back immediately to IPv4 when the IPv6 candidate fails synchronously in connect()', async (t) => {
    const listener = Socket.listen({ family: 'ipv4', ip: '127.0.0.1', port: 0 });
    const handlesBefore = loop._activeHandleCounts();
    let socket: Socket | null = null;
    let peer: Socket | null = null;
    try {
      const port = (listener.address as { port: number }).port;
      const accepted = listener.accept();
      // attemptDelayMs exceeds timeoutMs, so dial() only succeeds if the
      // synchronous IPv6 connect() error rejects immediately and triggers
      // immediate fallback to 127.0.0.1.
      const dialed = await dial({
        hostname: 'sync-v6-fail.test',
        port,
        resolve: async (_host, family) => (family === 6 ? ['fe80::1'] : ['127.0.0.1']),
        attemptDelayMs: 5_000,
        timeoutMs: 2_000,
      });
      socket = dialed as Socket;
      t.equal(
        (socket.remoteAddress as { ip?: string } | null)?.ip,
        '127.0.0.1',
        'Happy Eyeballs fell back to IPv4 after synchronous IPv6 connect() failure',
      );
      peer = await within(accepted, 2_000, 'IPv4 listener accept');
      t.ok(peer !== null, 'IPv4 listener accepted the fallback connection');
      const [clientReader, clientWriter] = socket.split();
      const [serverReader, serverWriter] = peer!.split();
      await clientWriter.write(new TextEncoder().encode('ping'));
      await clientWriter.flush();
      const got = await serverReader.readAtMost(16);
      t.equal(new TextDecoder().decode(got.value!), 'ping', 'fallback socket transmits data');
      await serverWriter.write(new TextEncoder().encode('pong'));
      await serverWriter.flush();
      const reply = await clientReader.readAtMost(16);
      t.equal(new TextDecoder().decode(reply.value!), 'pong', 'fallback socket receives data');
      clientReader.close();
      clientWriter.close();
      serverReader.close();
      serverWriter.close();
      socket = null;
      peer = null;
    } finally {
      socket?.close();
      peer?.close();
      listener.close();
    }
    const handlesAfter = loop._activeHandleCounts();
    t.equal(handlesAfter.writes, handlesBefore.writes, 'no write watch leaked');
    t.equal(handlesAfter.reads, handlesBefore.reads, 'no read watch leaked');
  });

  it('lookupAll answers localhost for both families without DNS I/O', async (t) => {
    t.deepEqual(await lookupAll('localhost', { family: 6 }), [{ address: '::1', family: 6 }]);
    t.deepEqual(await lookupAll('localhost', { family: 4 }), [{ address: '127.0.0.1', family: 4 }]);
    t.deepEqual(await lookupAll('192.0.2.1', { family: 6 }), [], 'a v4 literal has no AAAA');
  });
});

describe('clients dial through Happy Eyeballs', () => {
  it('fetch and EventSource reach a localhost server that listens only on ::1', async (t) => {
    const server = serveHttp({ port: 0, hostname: '::1' }, ((request: Request) =>
      new URL(request.url).pathname === '/events'
        ? new Response('data: hello\n\n', { headers: { 'content-type': 'text/event-stream' } })
        : new Response('v6 only')) as never);
    try {
      const response = await fetch(`http://localhost:${server.port}/`);
      t.equal(await response.text(), 'v6 only', 'fetch connects over IPv6');
      const data = await new Promise<string>((resolve, reject) => {
        const source = new EventSource(`http://localhost:${server.port}/events`);
        source.onmessage = (event) => {
          source.close();
          resolve(event.data);
        };
        source.onerror = () => {
          source.close();
          reject(new Error('EventSource could not connect'));
        };
      });
      t.equal(data, 'hello', 'EventSource connects over IPv6');
    } finally {
      await server.close();
    }
  });
});
