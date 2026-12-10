/**
 * Closing a socket whose read watch was re-armed after its readiness fired.
 *
 * Kept apart from loop.test.ts: the pooled case runs a child Realm, whose
 * teardown can deliver a late routed wake to this Realm, and the loop tests
 * count dispatched events.
 */
import { describe, it } from 'fino:test/test';
import { Realm } from 'fino:realm';
import rearmThenClose from './fixtures/rearm-close.ts';
describe('Re-armed readiness and close', () => {
  // A re-add that lands after the first registration fired leaves a second
  // registration behind once the one completion resolves every waiter.
  // Closing the socket has to release it, or the peer never sees EOF.
  it('closing a re-armed socket releases it in this Realm', async (t) => {
    const result = await rearmThenClose();
    t.equal(result.settled, 'both', 'the one completion resolved both waiters');
    t.equal(result.peer, 'EOF', 'the peer saw the close');
  });
  it('closing a re-armed socket releases its borrowed descriptor in a pooled Realm', async (t) => {
    using realm = new Realm<() => ReturnType<typeof rearmThenClose>>({
      entry: new URL('./fixtures/rearm-close.ts', import.meta.url).pathname,
    });
    const result = await realm.call();
    t.equal(result.processReadiness, true, 'the child Realm uses the process controller');
    t.equal(result.settled, 'both', 'the one completion resolved both waiters');
    t.equal(result.peer, 'EOF', 'the borrowed dup was released, so the peer saw the close');
  });
});
