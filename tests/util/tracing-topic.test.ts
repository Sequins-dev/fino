/**
 * Tests for TracingTopic in fino:context/topic — start/error/end phases around
 * one operation, context binding, and the zero-cost unobserved path.
 */
import { describe, it } from 'fino:test/test';
import { topic, tracingTopic } from 'fino:context/topic';
import { Context } from 'fino:context';
describe('TracingTopic', () => {
  const unique = (label: string) => `test:tracing:${label}:${Math.random()}`;
  function record(name: string) {
    const events: string[] = [];
    const ops = tracingTopic<{ id: string; error?: unknown }>(name);
    const handles = (['start', 'end', 'error'] as const).map((phase) =>
      ops[phase].subscribe((msg) => events.push(`${phase}:${msg.id}`)),
    );
    return { ops, events, dispose: () => handles.forEach((h) => h.dispose()) };
  }
  it('is exactly fn() without subscribers', (t) => {
    const ops = tracingTopic<{ id: string }>(unique('quiet'));
    const value = {};
    t.equal(ops.hasSubscribers, false);
    t.equal(
      ops.trace({ id: 'q' }, () => value),
      value,
      'returns the same value',
    );
    const name = unique('cached');
    t.equal(tracingTopic(name), tracingTopic(name), 'one instance per name');
  });
  it('publishes start then end around a synchronous call with one shared message', (t) => {
    const { ops, events, dispose } = record(unique('sync'));
    const seen: object[] = [];
    const h = ops.end.subscribe((msg) => seen.push(msg));
    const message = { id: 'a' };
    t.equal(
      ops.trace(message, () => 5),
      5,
    );
    t.deepEqual(events, ['start:a', 'end:a']);
    t.equal(seen[0], message, 'end receives the start message object');
    h.dispose();
    dispose();
  });
  it('publishes error then end, rethrowing the original error', async (t) => {
    const { ops, events, dispose } = record(unique('fail'));
    const boom = new Error('boom');
    const sync = { id: 's' } as { id: string; error?: unknown };
    t.throws(() =>
      ops.trace(sync, () => {
        throw boom;
      }),
    );
    t.equal(sync.error, boom, 'synchronous error recorded on the message');
    const async = { id: 'p' } as { id: string; error?: unknown };
    await t.rejects(() => ops.trace(async, () => Promise.reject(boom)));
    t.equal(async.error, boom, 'rejection recorded on the message');
    t.deepEqual(events, ['start:s', 'error:s', 'end:s', 'start:p', 'error:p', 'end:p']);
    dispose();
  });
  it('publishes end only once a returned promise resolves', async (t) => {
    const { ops, events, dispose } = record(unique('async'));
    let release!: () => void;
    const pending = ops.trace({ id: 'w' }, () => new Promise<void>((r) => (release = r)));
    t.deepEqual(events, ['start:w'], 'end waits for settlement');
    release();
    await pending;
    t.deepEqual(events, ['start:w', 'end:w']);
    dispose();
  });
  it('runs the operation inside contexts bound to start', async (t) => {
    const ops = tracingTopic<{ id: string }>(unique('bound'));
    const context = new Context<string>('tracing-test');
    const binding = ops.start.bindContext(context, (msg) => `ctx:${msg.id}`);
    const sub = ops.end.subscribe(() => {});
    const inside = await ops.trace({ id: 'b' }, async () => {
      await Promise.resolve();
      return context.get();
    });
    t.equal(inside, 'ctx:b', 'bound value visible across awaits');
    sub.dispose();
    binding.dispose();
  });
  it('a throwing context transform never fails the operation', async (t) => {
    const ops = tracingTopic<{ id: string }>(unique('bad-transform'));
    const context = new Context<string>('tracing-bad-transform');
    const binding = ops.start.bindContext(context, () => {
      throw new Error('transform exploded');
    });
    const failures: unknown[] = [];
    const sub = ops.end.subscribe(() => {});
    const flow = topic('execution-flow:error').subscribe((event) => failures.push(event));
    try {
      const result = await ops.trace({ id: 't' }, async () => context.get() ?? 'unbound');
      t.equal(result, 'unbound', 'operation ran without the failed binding');
    } finally {
      flow.dispose();
      sub.dispose();
      binding.dispose();
    }
    t.equal(failures.length, 1, 'transform failure reported on execution-flow:error');
  });
  it('open() scopes end once and record failures', (t) => {
    const ops = tracingTopic<{ id: string; error?: unknown }>(unique('scope'));
    const events: string[] = [];
    const handles = (['start', 'end', 'error'] as const).map((phase) =>
      ops[phase].subscribe((msg) => events.push(`${phase}:${msg.id}`)),
    );
    const ok = ops.open({ id: 'ok' });
    ok.end();
    ok.end();
    const bad = ops.open({ id: 'bad' });
    bad.fail(new Error('nope'));
    bad.end();
    handles.forEach((h) => h.dispose());
    t.deepEqual(events, ['start:ok', 'end:ok', 'start:bad', 'error:bad', 'end:bad']);
  });
});
