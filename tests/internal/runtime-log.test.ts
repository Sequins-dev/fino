/**
 * Tests for internal:runtime-log — builtin diagnostics routed through fino:log
 * with an unchanged console.error fallback when no sink is installed.
 */
import { describe, it } from 'fino:test/test';
import { runtimeLogger } from 'internal:runtime-log';
import { subscribeLogs, type LogRecord } from 'fino:log';

function captureConsoleError(): { lines: unknown[][]; restore(): void } {
  const original = console.error;
  const lines: unknown[][] = [];
  console.error = (...args: unknown[]) => {
    lines.push(args);
  };
  return { lines, restore: () => void (console.error = original) };
}

describe('runtimeLogger', () => {
  it('falls back to console.error for warn/error and drops debug/info', (t) => {
    const log = runtimeLogger('fino:test-runtime-log');
    const capture = captureConsoleError();
    const error = new Error('boom');
    try {
      log.debug('debug detail');
      log.info('info detail');
      log.warn('warned');
      log.error('failed:', { error }, true);
      log.error('failed quietly', { error });
    } finally {
      capture.restore();
    }
    t.deepEqual(
      capture.lines,
      [['warned'], ['failed:', error], ['failed quietly']],
      'only warn/error print, with the error appended only when asked',
    );
  });

  it('publishes structured records to fino:log sinks instead of the console', async (t) => {
    const records: LogRecord[] = [];
    const subscription = subscribeLogs((record) => records.push(record), { level: 'debug' });
    const capture = captureConsoleError();
    const error = new Error('relay drain');
    try {
      const log = runtimeLogger('fino:test-runtime-log');
      log.info('relay opened', { peer: 'node-1' });
      log.error('relay failed', { error }, true);
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
    } finally {
      capture.restore();
      subscription.dispose();
    }
    t.deepEqual(capture.lines, [], 'nothing reaches the console once a sink is installed');
    const mine = records.filter((r) => r.logger === 'fino:test-runtime-log');
    t.deepEqual(
      mine.map((r) => [r.level, r.message]),
      [
        ['info', 'relay opened'],
        ['error', 'relay failed'],
      ],
      'records arrive in order with their levels',
    );
    t.equal(mine[0]?.fields.peer, 'node-1', 'fields preserved');
    t.ok(mine[1]?.error, 'error attached to the record');
  });
  it('falls back to console.error when fino:log cannot be loaded', async (t) => {
    const log = runtimeLogger('fino:test-runtime-log-denied', () =>
      Promise.reject(new Error('denied')),
    );
    const records: LogRecord[] = [];
    const subscription = subscribeLogs((record) => records.push(record), { level: 'debug' });
    const capture = captureConsoleError();
    try {
      log.warn('still visible');
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
    } finally {
      capture.restore();
      subscription.dispose();
    }
    t.equal(capture.lines.length, 1, 'message reached stderr');
    t.ok(String(capture.lines[0]?.join(' ')).includes('still visible'));
  });
});
