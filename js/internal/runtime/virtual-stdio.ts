/**
 * internal:runtime/virtual-stdio — virtual standard output for one Realm.
 *
 * A coordinator gives a Realm virtual stdout and stderr by creating it with
 * {@link virtualStdioRules}. Those rules replace the `internal:io/stdio` family
 * with this module's {@link lib}, so the console global, `fino:log` sinks, and
 * the `fino:process` `stdout()`/`stderr()` writers all write here. While the
 * Realm has installed a sink with {@link setStdioSink}, every write to
 * descriptor 1 or 2 is copied to that sink synchronously, in program order,
 * with its descriptor; nothing reaches the host descriptors. Without a sink,
 * writes pass through to the host descriptors unchanged. A Realm created by the
 * virtualized Realm inherits the rules but not the sink, so its output goes to
 * the host descriptors.
 *
 * {@link StdioLineSplitter} turns those byte chunks into complete lines per
 * descriptor under a byte budget, which is what a coordinator that buffers
 * output for later display needs.
 *
 * @internal
 */
// Pass-through uses the stream family, not `internal:io/stdio`: in a Realm with
// these rules that specifier names this module.
import { lib as host } from 'internal:io/stream';
import type { ImportRule } from 'fino:realm';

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
      const target = sink;
      if (target === null || (fd !== 1 && fd !== 2)) {
        return Number(host.symbols.write(fd, buffer as Uint8Array, count));
      }
      if (count > 0) target(fd, copyBytes(buffer, count));
      return count;
    },
    fcntl(fd: number, command: number, value: number): number {
      if (sink === null || (fd !== 1 && fd !== 2)) {
        return Number(host.symbols.fcntl(fd, command, value));
      }
      // A virtual descriptor has no flags and accepts any it is given.
      return 0;
    },
  }),
});

/**
 * Import rules that give a Realm, and the Realms it creates, this module's
 * virtual `internal:io/stdio` family.
 *
 * @internal
 */
export function virtualStdioRules(): ImportRule[] {
  return [
    {
      pattern: 'internal:io/stdio',
      directive: {
        type: 'source',
        code: "export { lib } from 'internal:runtime/virtual-stdio';",
        source_map: '',
      },
    },
  ];
}

/** One complete line of standard output or error. @internal */
export interface StdioLine {
  fd: 1 | 2;
  text: string;
}

/**
 * Split stdout and stderr byte chunks into complete UTF-8 lines.
 *
 * Each descriptor keeps its own partial line, so interleaved writes to the two
 * never splice into one line; {@link flush} emits whatever partial lines
 * remain. Retained bytes are bounded by `limitBytes`: the first write past the
 * budget emits one stderr marker line and every later byte is counted in
 * {@link dropped} instead of kept.
 *
 * @internal
 */
export class StdioLineSplitter {
  readonly #emit: (line: StdioLine) => void;
  readonly #limit: number;
  readonly #label: string;
  readonly #decoders = { 1: new TextDecoder(), 2: new TextDecoder() };
  readonly #partial = { 1: '', 2: '' };
  #retained = 0;
  #dropped = 0;

  /**
   * `label` names the output in the truncation marker, for example the file
   * whose Realm produced it.
   */
  constructor(emit: (line: StdioLine) => void, limitBytes: number, label: string) {
    if (!Number.isSafeInteger(limitBytes) || limitBytes < 0) {
      throw new RangeError('stdio line limit must be a non-negative integer');
    }
    this.#emit = emit;
    this.#limit = limitBytes;
    this.#label = label;
  }

  /** Bytes discarded after the budget was reached. */
  get dropped(): number {
    return this.#dropped;
  }

  /** Accept one chunk written to `fd`. */
  write(fd: 1 | 2, bytes: Uint8Array): void {
    if (this.#dropped > 0) {
      this.#dropped += bytes.byteLength;
      return;
    }
    let keep = bytes;
    if (this.#retained + bytes.byteLength > this.#limit) {
      keep = bytes.subarray(0, this.#limit - this.#retained);
      this.#dropped = bytes.byteLength - keep.byteLength;
    }
    this.#retained += keep.byteLength;
    this.#take(fd, this.#decoders[fd].decode(keep, { stream: true }));
    if (this.#dropped > 0) {
      this.flush();
      this.#emit({
        fd: 2,
        text: `# ${this.#label} wrote more than ${this.#limit} bytes of output; the rest is discarded`,
      });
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
