/**
 * Realm tests for OTel topic emission from fino:realm.
 *
 * The topics are gated on hasSubscribers, so they only fire when a subscriber
 * is registered before the action takes place.  These tests subscribe first,
 * perform the action, then assert the expected events arrived.
 */
import { describe, it } from 'fino:test/test';
import { topic } from 'fino:context/topic';
import { Realm } from 'fino:realm';
import type echoFn from '../realm/fixtures/echo-fn.ts';
import type errorFn from '../realm/fixtures/error-fn.ts';
// Topic name format: otel:runtime:<domain>:<operation>:<phase>
const T_REALM_SPAWN = 'otel:runtime:realm:spawn:start';
const T_REALM_CALL = 'otel:runtime:realm:call:start';
const T_REALM_END = 'otel:runtime:realm:call:end';
// ---------------------------------------------------------------------------
// Realm lifecycle topics
// ---------------------------------------------------------------------------
describe('Realm OTel topics', () => {
  it('fino.realm.spawn.start fires when a pooled realm is constructed', (t) => {
    const spawnTopic = topic(T_REALM_SPAWN);
    const iter = spawnTopic[Symbol.asyncIterator]();
    const pending = iter.next();
    const realm = new Realm({
      entry: new URL('../realm/fixtures/echo-fn.ts', import.meta.url).pathname,
    });
    return pending.then((ev) => {
      iter.return!();
      const data = ev.value as {
        kind?: string;
        entry?: string;
      };
      t.equal(data.kind, 'scheduled', 'kind is "scheduled"');
      t.ok(typeof data.entry === 'string' && data.entry.length > 0, 'entry path included');
      realm.terminate();
      realm.port.close();
    });
  });
  it('fino.realm.call.start fires when call() is invoked', async (t) => {
    const callTopic = topic(T_REALM_CALL);
    const iter = callTopic[Symbol.asyncIterator]();
    const realm = new Realm<typeof echoFn>({
      entry: new URL('../realm/fixtures/echo-fn.ts', import.meta.url).pathname,
    });
    const pendingEvent = iter.next();
    const result = await realm.call('hello');
    const ev = await pendingEvent;
    iter.return!();
    t.equal(result, 'hello', 'call returned correct result');
    const data = ev.value as {
      kind?: string;
      domain?: string;
      operation?: string;
      phase?: string;
    };
    t.equal(data.kind, 'scheduled', 'call event carries kind');
    t.equal(data.domain, 'realm', 'event.domain is "realm"');
    t.equal(data.operation, 'call', 'event.operation is "call"');
    t.equal(data.phase, undefined, 'tracing messages are shared across phases, so carry no phase');
  });
  it('fino.realm.call.end fires after call() resolves', async (t) => {
    const endTopic = topic(T_REALM_END);
    const iter = endTopic[Symbol.asyncIterator]();
    const realm = new Realm<typeof echoFn>({
      entry: new URL('../realm/fixtures/echo-fn.ts', import.meta.url).pathname,
    });
    const pendingEnd = iter.next();
    await realm.call('world');
    const ev = await pendingEnd;
    iter.return!();
    const data = ev.value as {
      kind?: string;
      durationMs?: number;
      domain?: string;
    };
    t.equal(data.kind, 'scheduled', 'end event carries kind');
    t.ok(typeof data.durationMs === 'number' && data.durationMs >= 0, 'durationMs is non-negative');
    t.equal(data.domain, 'realm', 'end event carries the operation identity');
  });
  it('fino.realm.call.end fires carrying the error when call() rejects', async (t) => {
    const endTopic = topic(T_REALM_END);
    const iter = endTopic[Symbol.asyncIterator]();
    const realm = new Realm<typeof errorFn>({
      entry: new URL('../realm/fixtures/error-fn.ts', import.meta.url).pathname,
    });
    const pendingEnd = iter.next();
    try {
      await realm.call('trigger');
    } catch {}
    const ev = await pendingEnd;
    iter.return!();
    const data = ev.value as {
      error?: unknown;
      durationMs?: number;
    };
    t.ok(data.error instanceof Error, 'end event carries the rejection error');
    t.ok(typeof data.durationMs === 'number' && data.durationMs >= 0, 'durationMs present');
  });
});
