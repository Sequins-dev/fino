/**
 * internal:gpu/unified — running a submission on memory the host shares
 * with the device.
 *
 * Where host and device share memory, a driver needs the device only for
 * dispatches: writes, copies, and reads are plain byte operations on memory
 * the host can see. {@link executeUnified} runs a submission that way,
 * handing each run of consecutive dispatches to the device as one batch and
 * doing the host operations between batches only after the batch before
 * them has completed, so every command sees the effects of those before it.
 * {@link serial} keeps one queue's submissions in order around those waits.
 *
 * Both the fake driver and the Metal driver run their submissions through
 * here, so the ordering is the same code wherever it is tested.
 *
 * @internal
 */
import type { NativeCommand } from './driver.ts';

/** A dispatch, as {@link UnifiedMemory.dispatch} receives it. */
export type UnifiedDispatch<B, P> = Extract<NativeCommand<B, P>, { kind: 'dispatch' }>;

/** What a unified-memory driver provides. */
export interface UnifiedMemory<B, P> {
  /** The whole of `buffer`, aliasing the memory the device uses. */
  bytes(buffer: B): Uint8Array;
  /** Run `batch` in order on the device; resolve once all of it has completed. */
  dispatch(batch: readonly UnifiedDispatch<B, P>[]): Promise<void>;
  /** Observe each command just before it runs; a dispatch, as its batch is handed over. */
  trace?(command: NativeCommand<B, P>): void;
}

/**
 * Run `commands` in order over `memory`, resolving with each read's bytes.
 * A failed batch rejects, and nothing after it runs.
 */
export async function executeUnified<B, P>(
  commands: readonly NativeCommand<B, P>[],
  memory: UnifiedMemory<B, P>,
): Promise<Uint8Array[]> {
  const reads: Uint8Array[] = [];
  let batch: UnifiedDispatch<B, P>[] = [];
  const flush = async () => {
    if (batch.length === 0) return;
    const pending = batch;
    batch = [];
    for (const command of pending) memory.trace?.(command);
    await memory.dispatch(pending);
  };
  for (const command of commands) {
    if (command.kind === 'dispatch') {
      batch.push(command);
      continue;
    }
    await flush();
    memory.trace?.(command);
    switch (command.kind) {
      case 'write':
        memory.bytes(command.buffer).set(command.data, command.offset);
        break;
      case 'copy': {
        const from = memory.bytes(command.from);
        memory
          .bytes(command.to)
          .set(
            from.subarray(command.fromOffset, command.fromOffset + command.byteLength),
            command.toOffset,
          );
        break;
      }
      case 'read':
        reads.push(
          memory.bytes(command.buffer).slice(command.offset, command.offset + command.byteLength),
        );
        break;
    }
  }
  await flush();
  return reads;
}

/**
 * A function that runs its tasks one at a time, each after the previous one
 * has settled, whether it fulfilled or rejected.
 */
export function serial(): <T>(task: () => Promise<T>) => Promise<T> {
  let tail: Promise<unknown> = Promise.resolve();
  return (task) => {
    const run = tail.then(task);
    tail = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  };
}
