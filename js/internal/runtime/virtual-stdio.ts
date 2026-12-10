/**
 * internal:runtime/virtual-stdio — virtual standard output for one Realm.
 *
 * A coordinator gives a Realm virtual stdout and stderr by creating it with
 * {@link virtualStdioRules} (a runtime-only rule; see there). Those rules replace the `internal:io/stdio` family
 * with this module's {@link lib}, so the console global, `fino:log` sinks, and
 * the `fino:process` `stdout()`/`stderr()` writers all write here. While the
 * Realm has installed a sink with {@link setStdioSink}, every write to
 * descriptor 1 or 2 is copied to that sink synchronously, in program order,
 * with its descriptor; nothing reaches the host descriptors.
 *
 * A Realm created by the virtualized Realm inherits the rules but not the sink.
 * Its writes are forwarded to the Realm that owns it as `Stdio` control
 * envelopes, and the owner writes them through its own `internal:io/stdio`
 * family -- into its sink, or onward to its own owner -- so output from any
 * depth of scheduled, process, or sandbox Realms reaches the virtualized Realm
 * that created them, in order, before the child's completion settles. A Realm
 * with neither a sink nor an owner (or whose link to its owner is gone) writes
 * to the host descriptors.
 *
 * {@link StdioLineSplitter} turns those byte chunks into complete lines per
 * descriptor, charged against an {@link OutputBudget}, which is what a
 * coordinator that buffers output for later display needs.
 *
 * @internal
 */
// Pass-through uses the stream family, not `internal:io/stdio`: in a Realm with
// these rules that specifier names this module.
import { lib as host } from 'internal:io/stream';
import { EnvelopeKind } from 'internal:realm/envelope';
import type { ImportRule } from 'fino:realm';

/** The control surface of this Realm's link to its owner, when it has one. */
interface OwnerLink {
  _postControlEvenIfClosed(kind: number, correlation: number, message: unknown): void;
}

/** This Realm's link to the Realm that created it, or `undefined` at the root. */
function ownerLink(): OwnerLink | undefined {
  return (globalThis as { realmPort?: OwnerLink }).realmPort;
}

/** Forward one write to the owning Realm; `false` when there is no usable link. */
function forward(fd: 1 | 2, bytes: Uint8Array): boolean {
  const link = ownerLink();
  if (link === undefined) return false;
  try {
    link._postControlEvenIfClosed(EnvelopeKind.Stdio, fd, bytes);
    return true;
  } catch {
    return false;
  }
}

/** Receives one write to standard output (`1`) or standard error (`2`). @internal */
export type StdioSink = (fd: 1 | 2, bytes: Uint8Array) => void;

let sink: StdioSink | null = null;

/**
 * Route this Realm's descriptor 1 and 2 writes to `next`, or back to the host
 * family with `null`. Returns the sink it replaced.
 *
 * @internal
 */
export function setStdioSink(next: StdioSink | null): StdioSink | null {
  const previous = sink;
  sink = next;
  return previous;
}

function copyBytes(buffer: Uint8Array | ArrayBuffer, length: number): Uint8Array {
  const view =
    buffer instanceof ArrayBuffer
      ? new Uint8Array(buffer, 0, length)
      : new Uint8Array(buffer.buffer, buffer.byteOffset, Math.min(length, buffer.byteLength));
  return view.slice();
}

/**
 * Replacement `internal:io/stdio` library. `write` reports every byte written;
 * `fcntl` keeps descriptor flags out of the host while a sink is installed.
 *
 * @internal
 */
export const lib = Object.freeze({
  symbols: Object.freeze({
    write(fd: number, buffer: Uint8Array | ArrayBuffer, length: number | bigint): number {
      const count = Number(length);
      if (fd !== 1 && fd !== 2) return Number(host.symbols.write(fd, buffer as Uint8Array, count));
      if (count <= 0) return count;
      const target = sink;
      if (target !== null) {
        target(fd, copyBytes(buffer, count));
        return count;
      }
      if (forward(fd, copyBytes(buffer, count))) return count;
      return Number(host.symbols.write(fd, buffer as Uint8Array, count));
    },
    fcntl(fd: number, command: number, value: number): number {
      if ((sink === null && ownerLink() === undefined) || (fd !== 1 && fd !== 2)) {
        return Number(host.symbols.fcntl(fd, command, value));
      }
      // A virtual descriptor has no flags and accepts any it is given.
      return 0;
    },
  }),
});

/**
 * Import rules that give a Realm, and the Realms it creates, this module's
 * virtual `internal:io/stdio` family: a remap to this builtin, so the
 * builtins that write descriptors 1 and 2 bind it with builtin authority.
 *
 * Remapping a private builtin is a runtime-only rule. The test-worker entry
 * recipe builds the same rule in Rust, a simulation guest inherits it from a
 * simulating Realm that has it, and tests pass it with a `test-rules` token.
 *
 * @internal
 */
export function virtualStdioRules(): ImportRule[] {
  return [
    {
      pattern: 'internal:io/stdio',
      directive: { type: 'remap', target: 'internal:runtime/virtual-stdio' },
    },
  ];
}

/** One complete line of standard output or error. @internal */
export interface StdioLine {
  fd: 1 | 2;
  text: string;
}

/**
 * A byte allowance for buffered output.
 *
 * {@link take} admits bytes until `limit` is reached and counts the rest in
 * {@link dropped}. The first time anything is dropped, {@link notifyExhausted}
 * calls `onExhausted` once, so a caller can mark where output was cut.
 *
 * @internal
 */
export class OutputBudget {
  readonly limit: number;
  readonly #onExhausted: (() => void) | undefined;
  #used = 0;
  #dropped = 0;
  #announced = false;

  constructor(limit: number, onExhausted?: () => void) {
    if (!Number.isSafeInteger(limit) || limit < 0) {
      throw new RangeError('output budget must be a non-negative integer');
    }
    this.limit = limit;
    this.#onExhausted = onExhausted;
  }

  /** Bytes refused after the limit was reached. */
  get dropped(): number {
    return this.#dropped;
  }

  /** Admit up to `bytes`, returning how many fit. */
  take(bytes: number): number {
    const admitted = Math.min(bytes, Math.max(0, this.limit - this.#used));
    this.#used += admitted;
    this.#dropped += bytes - admitted;
    return admitted;
  }

  /** Call `onExhausted`, once, if anything has been dropped. */
  notifyExhausted(): void {
    if (this.#announced || this.#dropped === 0) return;
    this.#announced = true;
    this.#onExhausted?.();
  }
}

/**
 * Split stdout and stderr byte chunks into complete UTF-8 lines.
 *
 * Each descriptor keeps its own partial line, so interleaved writes to the two
 * never splice into one line; {@link flush} emits whatever partial lines
 * remain. Every chunk is charged to `budget`: bytes past it are dropped, the
 * pending partial lines are flushed, and the budget announces the cut.
 *
 * @internal
 */
export class StdioLineSplitter {
  readonly #emit: (line: StdioLine) => void;
  readonly #budget: OutputBudget;
  readonly #decoders = { 1: new TextDecoder(), 2: new TextDecoder() };
  readonly #partial = { 1: '', 2: '' };

  constructor(emit: (line: StdioLine) => void, budget: OutputBudget) {
    this.#emit = emit;
    this.#budget = budget;
  }

  /** Accept one chunk written to `fd`. */
  write(fd: 1 | 2, bytes: Uint8Array): void {
    const admitted = this.#budget.take(bytes.byteLength);
    if (admitted > 0) {
      this.#take(fd, this.#decoders[fd].decode(bytes.subarray(0, admitted), { stream: true }));
    }
    if (admitted < bytes.byteLength) {
      this.flush();
      this.#budget.notifyExhausted();
    }
  }

  /** Emit any partial lines, ending each descriptor's current line. */
  flush(): void {
    for (const fd of [1, 2] as const) {
      const rest = this.#partial[fd] + this.#decoders[fd].decode();
      this.#partial[fd] = '';
      if (rest !== '') this.#emit({ fd, text: rest });
    }
  }

  #take(fd: 1 | 2, text: string): void {
    let start = 0;
    let newline = text.indexOf('\n');
    if (newline < 0) {
      this.#partial[fd] += text;
      return;
    }
    let head = this.#partial[fd];
    this.#partial[fd] = '';
    while (newline >= 0) {
      this.#emit({ fd, text: head + text.slice(start, newline) });
      head = '';
      start = newline + 1;
      newline = text.indexOf('\n', start);
    }
    this.#partial[fd] = text.slice(start);
  }
}
