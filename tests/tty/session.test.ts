import { describe, it } from 'fino:test/test';
import { createSignal, h } from 'fino:ui';
import { Box, Clickable, Text } from 'fino:ui/components';
import * as inlinePublic from 'fino:tty/inline';
import { createTerminalSession, type SessionInput, type TerminalSize } from 'internal:tty/session';
import type { TuiEvent } from 'internal:tty/input';

function mockInput(events: Array<TuiEvent | null>): SessionInput & { closed: number } {
  let idx = 0;
  let wake: (() => void) | null = null;
  let closed = 0;
  return {
    get closed() {
      return closed;
    },
    async read() {
      if (closed > 0) return null;
      if (idx < events.length) return events[idx++]!;
      await new Promise<void>((resolve) => {
        wake = resolve;
      });
      return null;
    },
    setMouse(enabled: boolean) {
      return enabled;
    },
    close() {
      closed++;
      wake?.();
      wake = null;
    },
  };
}

describe('internal:tty/session lifecycle', () => {
  it('holds and releases spinner clock, handles resize, dispatches events, and tears down cleanly', async (t) => {
    let clockHolds = 0;
    let clockReleases = 0;
    let resizeUnsubscribed = 0;
    let restores = 0;
    let emitResize: ((size: TerminalSize) => void) | null = null;
    const resizedTo: TerminalSize[] = [];
    const fallbackEvents: TuiEvent[] = [];
    const clicks: string[] = [];

    const count = createSignal(0);
    const input = mockInput([
      { type: 'key', key: 'tab' },
      { type: 'key', key: 'enter' },
      { type: 'key', key: 'q', text: 'q' },
    ]);

    const session = createTerminalSession({
      element: () =>
        h(
          Box,
          null,
          h(
            Clickable,
            { id: 'go', onClick: () => clicks.push(`hit:${count.get()}`) },
            h(Text, null, String(count.get())),
          ),
        ),
      trackResize: true,
      enableInput: true,
      mouse: false,
      querySize: () => ({ width: 40, height: 10 }),
      holdClock: () => {
        clockHolds++;
        return () => {
          clockReleases++;
        };
      },
      subscribeResize: (cb) => {
        emitResize = cb;
        return () => {
          resizeUnsubscribed++;
        };
      },
      createInput: () => input,
      onCommit(tree, ctx) {
        return ctx.retained.sink.commit(tree);
      },
      onResize(next, ctx) {
        ctx.retained.resize(next);
        resizedTo.push(next);
      },
      onEvent(event) {
        fallbackEvents.push(event);
      },
      onRestore() {
        restores++;
      },
    });

    t.equal(clockHolds, 1, 'spinner clock acquired on start');
    t.deepEqual(session.size(), { width: 40, height: 10 });

    // Wait a tick for the input loop to process the 3 queued events.
    await new Promise((resolve) => setTimeout(resolve, 10));
    t.equal(session.focus.focusedId.get(), 'go', 'tab focused the clickable node');
    t.deepEqual(clicks, ['hit:0'], 'enter activated focused clickable via dispatcher');
    t.deepEqual(
      fallbackEvents,
      [{ type: 'key', key: 'q', text: 'q' }],
      'only unconsumed events reach onEvent',
    );

    // Same-size resize is ignored; changed size notifies handler.
    emitResize!({ width: 40, height: 10 });
    emitResize!({ width: 80, height: 24 });
    t.deepEqual(resizedTo, [{ width: 80, height: 24 }]);
    t.deepEqual(session.size(), { width: 80, height: 24 });

    // update() disposes reactive root so signal writes no longer repaint.
    session.update(h(Text, null, 'static'));
    const frameAfterUpdate = session.frame();
    count.set(99);
    t.equal(session.frame(), frameAfterUpdate, 'reactive root disposed after update()');

    // Idempotent teardown releases spinner clock, resize watcher, input, and restores once.
    await session.stop();
    await session.stop();
    t.equal(session.stopped, true);
    t.equal(clockReleases, 1, 'spinner clock released once');
    t.equal(resizeUnsubscribed, 1, 'resize subscription removed once');
    t.equal(input.closed, 1, 'input closed once');
    t.equal(restores, 1, 'terminal restored once');
  });

  it('rolls back spinner clock, input, and terminal state when initial mount throws', (t) => {
    let clockReleases = 0;
    let restores = 0;
    const input = mockInput([]);

    t.throws(
      () =>
        createTerminalSession({
          element: () => {
            throw new Error('boom during mount');
          },
          trackResize: true,
          enableInput: true,
          mouse: false,
          querySize: () => ({ width: 20, height: 5 }),
          holdClock: () => () => {
            clockReleases++;
          },
          subscribeResize: () => () => {},
          createInput: () => input,
          onCommit: (tree, ctx) => ctx.retained.sink.commit(tree),
          onRestore() {
            restores++;
          },
        }),
      /boom during mount/,
    );
    t.equal(clockReleases, 1, 'spinner clock released on mount failure');
    t.equal(input.closed, 1, 'input closed on mount failure');
    t.equal(restores, 1, 'terminal restored on mount failure');
  });

  it('rolls back spinner clock, input, and terminal state when onEnter throws', (t) => {
    let clockReleases = 0;
    let restores = 0;
    const input = mockInput([]);

    t.throws(
      () =>
        createTerminalSession({
          element: h(Text, null, 'hello'),
          trackResize: false,
          enableInput: true,
          mouse: false,
          querySize: () => ({ width: 20, height: 5 }),
          holdClock: () => () => {
            clockReleases++;
          },
          createInput: () => input,
          onEnter() {
            throw new Error('onEnter failed');
          },
          onCommit: (tree, ctx) => ctx.retained.sink.commit(tree),
          onRestore() {
            restores++;
          },
        }),
      /onEnter failed/,
    );
    t.equal(clockReleases, 1, 'spinner clock released when onEnter throws');
    t.equal(input.closed, 1, 'input closed when onEnter throws');
    t.equal(restores, 1, 'terminal restored when onEnter throws');
  });

  it('tears down cleanly and routes errors when onEvent throws in the background input loop', async (t) => {
    let clockReleases = 0;
    let restores = 0;
    const observedErrors: unknown[] = [];
    const input = mockInput([{ type: 'key', key: 'x', text: 'x' }]);

    const session = createTerminalSession({
      element: h(Text, null, 'hello'),
      trackResize: false,
      enableInput: true,
      mouse: false,
      querySize: () => ({ width: 20, height: 5 }),
      holdClock: () => () => {
        clockReleases++;
      },
      createInput: () => input,
      onCommit: (tree, ctx) => ctx.retained.sink.commit(tree),
      onEvent() {
        throw new Error('onEvent boom');
      },
      onError(error) {
        observedErrors.push(error);
      },
      onRestore() {
        restores++;
      },
    });

    await new Promise((resolve) => setTimeout(resolve, 10));
    t.equal(session.stopped, true, 'session stopped after input loop error');
    t.equal(clockReleases, 1, 'spinner clock released after input loop error');
    t.equal(input.closed, 1, 'input closed after input loop error');
    t.equal(restores, 1, 'terminal restored after input loop error');
    t.equal(observedErrors.length, 1, 'onError received the uncaught input loop error');
    t.match((observedErrors[0] as Error).message, /onEvent boom/);
  });

  it('does not leak @internal inline layout helpers from fino:tty/inline', (t) => {
    t.equal('footerTop' in inlinePublic, false, 'footerTop is internal-only');
    t.equal('composeInline' in inlinePublic, false, 'composeInline is internal-only');
    t.equal(typeof inlinePublic.renderInline, 'function', 'public renderInline remains exported');
  });
});
