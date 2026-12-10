/**
 * internal:gpu/driver — the contract every GPU driver keeps, and the one
 * implementation of the bookkeeping that keeps it.
 *
 * A driver runs programs it is handed in its own dialect (`msl` source,
 * `spirv` words, or `kir`, the serialized kernel IR the fake driver
 * interprets). It never sees the IR's builders or templates: lowering is the
 * kernel cache's job, so a driver is only memory, compilation, and ordered
 * submission.
 *
 * A platform supplies a {@link GpuNative}: raw handles and the few calls that
 * need the device. {@link createDriver} wraps it in the {@link GpuDriver} the
 * rest of the engine uses, so every driver validates, orders, and releases
 * the same way:
 *
 * - **Programmer errors throw synchronously** at the call that made them: a
 *   range outside its buffer, a closed or foreign buffer or pipeline, a
 *   binding count or parameter block that does not match the pipeline's
 *   layout, a misaligned binding, or a grid beyond the device's limits. A
 *   submission that throws runs nothing.
 * - **Ordering.** Commands of one submission run in order, each seeing the
 *   effects of those before it. Submissions to one queue run in the order
 *   they were made, and one resolves only after every earlier submission to
 *   its queue has settled, so awaiting a submission is a fence for its queue.
 *   Queues are not ordered with each other.
 * - **Faults.** A device-detected failure rejects its submission and skips
 *   that submission's remaining commands. Later submissions still run.
 * - **Snapshots.** Bytes a `write` or a dispatch's parameters carry are
 *   copied at submission, so the caller may reuse its memory at once. A
 *   `read` resolves with a fresh copy, in command order.
 * - **Capture and replay.** `capture` checks a submission once and prepares
 *   it to run again; `replay` runs it, ordered, faulted, and resolved exactly
 *   as submitting the same commands would be, without checking or encoding
 *   them again. That is how a step repeated every iteration reaches the
 *   device as one prepared submission. What a recording holds is buffers,
 *   not their contents: each replay computes over whatever they hold then.
 *   Bytes a `write` or a dispatch's parameters carry are snapshotted at
 *   capture and written again on each replay.
 * - **Lifetimes.** Closing a buffer, pipeline, queue, or recording stops new
 *   work using it; work already submitted keeps it alive until that work
 *   settles. A recording also keeps its queue and every buffer and pipeline
 *   it names alive until it is closed, but replaying one that names a closed
 *   buffer or pipeline throws, since closing them refused new work.
 *   `dispose()` refuses new work, waits for every submission and compilation
 *   in flight, then releases everything the driver still holds, recordings
 *   first, so nothing is freed under the device.
 *
 * Buffer contents are unspecified until written. A dispatch with no groups
 * along some axis does nothing.
 *
 * @internal
 */
import { Held, type Use } from 'internal:concurrency/held';

/** How a driver takes its programs. */
export type GpuDialect = 'msl' | 'spirv' | 'kir';

/** A program in a driver's dialect, with the entry point to compile. */
export type GpuProgram =
  | { readonly dialect: 'msl'; readonly source: string; readonly entry: string }
  | { readonly dialect: 'spirv'; readonly words: Uint32Array; readonly entry: string }
  | { readonly dialect: 'kir'; readonly source: string; readonly entry: string };

/** What a compiled pipeline is dispatched with. */
export interface GpuPipelineLayout {
  /** Threads per workgroup along each axis, baked into the pipeline. */
  readonly workgroup: readonly [number, number, number];
  /** Buffers a dispatch binds, at indices `0..bindings-1`. */
  readonly bindings: number;
  /** Bytes of the scalar parameter block, a multiple of 4. */
  readonly paramBytes: number;
}

/** Optional device capabilities a kernel may require. */
export interface GpuFeatures {
  readonly f16: boolean;
  readonly subgroups: boolean;
  readonly atomicFloat: boolean;
}

/** Device limits the driver enforces before anything reaches the device. */
export interface GpuLimits {
  /** The largest buffer, in bytes. */
  readonly maxBufferBytes: number;
  /** The most threads one workgroup may have. */
  readonly maxWorkgroupThreads: number;
  /** The largest scalar parameter block, in bytes. */
  readonly maxParamBytes: number;
  /** The most workgroups along any one axis of a dispatch. */
  readonly maxGroups: number;
  /** Binding offsets must be a multiple of this many bytes. */
  readonly bindingAlignment: number;
}

/** What a driver is and what it can run. */
export interface GpuDriverInfo {
  readonly name: string;
  readonly dialect: GpuDialect;
  /** Whether host and device share memory, so readback costs no transfer. */
  readonly unifiedMemory: boolean;
  readonly features: GpuFeatures;
  readonly limits: GpuLimits;
}

/** Device memory. Obtain through {@link GpuDriver.createBuffer}. */
export interface GpuBuffer {
  readonly byteLength: number;
  readonly closed: boolean;
  /** Stop new work using it; release it once submitted work settles. Idempotent. */
  close(): void;
  [Symbol.dispose](): void;
}

/** A compiled program. Obtain through {@link GpuDriver.compile}. */
export interface GpuPipeline {
  readonly entry: string;
  readonly layout: GpuPipelineLayout;
  readonly closed: boolean;
  /** Stop new dispatches using it; release it once submitted work settles. Idempotent. */
  close(): void;
  [Symbol.dispose](): void;
}

/** A buffer bound to a dispatch, from `offset` to its end. */
export interface GpuBinding {
  readonly buffer: GpuBuffer;
  readonly offset?: number;
}

/** One step of a submission. */
export type GpuCommand =
  | {
      readonly kind: 'dispatch';
      readonly pipeline: GpuPipeline;
      readonly buffers: readonly (GpuBuffer | GpuBinding)[];
      /** The scalar parameter block, exactly `layout.paramBytes` long. */
      readonly params?: ArrayBuffer | ArrayBufferView | null;
      /** Workgroups along each axis. */
      readonly groups: readonly [number, number, number];
    }
  | {
      readonly kind: 'write';
      readonly buffer: GpuBuffer;
      readonly offset?: number;
      readonly data: ArrayBuffer | ArrayBufferView;
    }
  | {
      readonly kind: 'copy';
      readonly from: GpuBuffer;
      readonly fromOffset?: number;
      readonly to: GpuBuffer;
      readonly toOffset?: number;
      readonly byteLength: number;
    }
  | {
      readonly kind: 'read';
      readonly buffer: GpuBuffer;
      readonly offset?: number;
      readonly byteLength: number;
    };

/**
 * A submission prepared once to run again. Obtain through
 * {@link GpuQueue.capture}; run through that queue's {@link GpuQueue.replay}.
 */
export interface GpuRecording {
  readonly closed: boolean;
  /** Stop new replays; release it once replays in flight settle. Idempotent. */
  close(): void;
  [Symbol.dispose](): void;
}

/** An ordered stream of submissions. Obtain through {@link GpuDriver.createQueue}. */
export interface GpuQueue {
  readonly closed: boolean;
  /**
   * Validate `commands`, throwing before anything runs if any is invalid,
   * then run them in order. Resolves once they and every earlier submission
   * to this queue have settled, with each `read` command's bytes in order.
   */
  submit(commands: readonly GpuCommand[]): Promise<Uint8Array[]>;
  /**
   * Validate `commands` as `submit` does, throwing if any is invalid, and
   * prepare them to run through {@link replay} without running them now.
   */
  capture(commands: readonly GpuCommand[]): GpuRecording;
  /**
   * Run `recording`, captured on this queue, as submitting its commands
   * would. Throws, running nothing, if the recording is closed or from
   * another queue, or names a buffer or pipeline that has been closed.
   */
  replay(recording: GpuRecording): Promise<Uint8Array[]>;
  /** Refuse new submissions; pending ones still run. Idempotent. */
  close(): void;
  [Symbol.dispose](): void;
}

/** What a driver currently holds, for leak checks. */
export interface GpuUsage {
  readonly buffers: number;
  readonly bufferBytes: number;
  readonly pipelines: number;
  readonly queues: number;
  /** Recordings not yet released. */
  readonly recordings: number;
  /** Submissions and compilations not yet settled. */
  readonly pending: number;
}

/** A GPU, as the engine uses one. Build with {@link createDriver}. */
export interface GpuDriver {
  readonly info: GpuDriverInfo;
  readonly disposed: boolean;
  /** Allocate `byteLength` bytes, from 1 to `limits.maxBufferBytes`. */
  createBuffer(byteLength: number): GpuBuffer;
  /** Compile `program` in the driver's dialect. Rejects if the device refuses it. */
  compile(program: GpuProgram, layout: GpuPipelineLayout): Promise<GpuPipeline>;
  createQueue(): GpuQueue;
  usage(): GpuUsage;
  /** Refuse new work, drain what is in flight, and release everything. Idempotent. */
  dispose(): Promise<void>;
  [Symbol.asyncDispose](): Promise<void>;
}

/** A validated command over native handles. Ranges are within their buffers. */
export type NativeCommand<B, P> =
  | {
      readonly kind: 'dispatch';
      readonly pipeline: P;
      readonly layout: GpuPipelineLayout;
      /** Each binding with the bytes from its offset to its buffer's end. */
      readonly buffers: readonly { buffer: B; offset: number; byteLength: number }[];
      readonly params: Uint8Array | null;
      /** Every axis at least 1: empty dispatches never reach the device. */
      readonly groups: readonly [number, number, number];
    }
  | {
      readonly kind: 'write';
      readonly buffer: B;
      readonly offset: number;
      readonly data: Uint8Array;
    }
  | {
      readonly kind: 'copy';
      readonly from: B;
      readonly fromOffset: number;
      readonly to: B;
      readonly toOffset: number;
      readonly byteLength: number;
    }
  | {
      readonly kind: 'read';
      readonly buffer: B;
      readonly offset: number;
      readonly byteLength: number;
    };

/**
 * The platform half of a driver: raw handles, with nothing validated or
 * reference-counted. {@link createDriver} calls each `release` exactly once,
 * only after every submission using the handle has settled, and `close`
 * last of all.
 *
 * `capture`, `replay`, and `releaseRecording` are optional, as a set. A
 * platform without them gets capture and replay that run the checked
 * commands through `execute` again; one with them can prepare the work
 * once, as Vulkan records a command buffer. A recording is captured and
 * replayed on one queue, and released before that queue and before any
 * buffer or pipeline it names.
 */
export interface GpuNative<B, P, Q, R = unknown> {
  readonly info: GpuDriverInfo;
  createBuffer(byteLength: number): B;
  releaseBuffer(buffer: B): void;
  compile(program: GpuProgram, layout: GpuPipelineLayout): Promise<P>;
  releasePipeline(pipeline: P): void;
  createQueue(): Q;
  releaseQueue(queue: Q): void;
  /**
   * Run `commands` in order, after the effects of every earlier `execute` on
   * `queue`, and resolve with the bytes each `read` returned. Reject on a
   * device fault, skipping the remaining commands.
   */
  execute(queue: Q, commands: readonly NativeCommand<B, P>[]): Promise<Uint8Array[]>;
  /** Prepare checked `commands` to run on `queue` again, without running them. */
  capture?(queue: Q, commands: readonly NativeCommand<B, P>[]): R;
  /** Run `recording` as `execute` would run the commands it was captured from. */
  replay?(queue: Q, recording: R): Promise<Uint8Array[]>;
  releaseRecording?(recording: R): void;
  /**
   * Release the device. Called once, after everything else is released;
   * `dispose()` settles as the returned promise does.
   */
  close(): void | Promise<void>;
}

/** Wrap a platform's native half in the shared driver contract. */
export function createDriver<B, P, Q, R>(native: GpuNative<B, P, Q, R>): GpuDriver {
  return new Driver(native as GpuNative<B, P, Q, unknown>);
}

/** What a recording holds: its native form, and what it names. */
interface RecordingState<Q> {
  readonly queue: Q;
  /** The native recording, or the checked commands where the platform has none. */
  readonly native: unknown;
  /** Every buffer and pipeline the recording names. */
  readonly uses: readonly Held<unknown>[];
}

type Bytes = ArrayBuffer | ArrayBufferView;

function snapshot(data: Bytes, what: string): Uint8Array {
  if (data instanceof ArrayBuffer) return new Uint8Array(data.slice(0));
  if (ArrayBuffer.isView(data)) {
    return new Uint8Array(data.buffer, data.byteOffset, data.byteLength).slice();
  }
  throw new TypeError(`GPU ${what} must be an ArrayBuffer or a view of one`);
}

function count(value: unknown, what: string, min = 0): number {
  if (!Number.isSafeInteger(value) || (value as number) < min) {
    throw new RangeError(`GPU ${what} must be an integer of at least ${min}, got ${String(value)}`);
  }
  return value as number;
}

function frozenInfo(info: GpuDriverInfo): GpuDriverInfo {
  return Object.freeze({
    ...info,
    features: Object.freeze({ ...info.features }),
    limits: Object.freeze({ ...info.limits }),
  });
}

class Driver<B, P, Q> implements GpuDriver {
  readonly info: GpuDriverInfo;
  #native: GpuNative<B, P, Q, unknown>;
  #buffers = new Map<DriverBuffer<B>, Held<B>>();
  #pipelines = new Map<DriverPipeline<P>, Held<P>>();
  #queues = new Set<DriverQueue<B, P, Q>>();
  #recordings = new Map<DriverRecording, Held<RecordingState<Q>>>();
  #pending = new Set<Promise<unknown>>();
  /** Everything this driver made, so a released handle reads as closed, not foreign. */
  #made = new WeakSet<object>();
  #disposing: Promise<void> | null = null;

  constructor(native: GpuNative<B, P, Q, unknown>) {
    this.#native = native;
    this.info = frozenInfo(native.info);
  }

  get disposed(): boolean {
    return this.#disposing !== null;
  }

  createBuffer(byteLength: number): GpuBuffer {
    this.#live();
    count(byteLength, 'buffer length', 1);
    if (byteLength > this.info.limits.maxBufferBytes) {
      throw new RangeError(
        `GPU buffer of ${byteLength} bytes exceeds the device limit of ${this.info.limits.maxBufferBytes}`,
      );
    }
    const buffer: DriverBuffer<B> = new DriverBuffer<B>(byteLength, () =>
      this.#buffers.get(buffer),
    );
    this.#made.add(buffer);
    this.#buffers.set(
      buffer,
      new Held(this.#native.createBuffer(byteLength), (handle) => {
        this.#buffers.delete(buffer);
        this.#native.releaseBuffer(handle);
      }),
    );
    return buffer;
  }

  compile(program: GpuProgram, layout: GpuPipelineLayout): Promise<GpuPipeline> {
    this.#live();
    if (program?.dialect !== this.info.dialect) {
      throw new TypeError(
        `GPU driver ${this.info.name} takes ${this.info.dialect} programs, not ${String(program?.dialect)}`,
      );
    }
    if (typeof program.entry !== 'string' || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(program.entry)) {
      throw new TypeError(`GPU entry point must be an identifier, got ${String(program.entry)}`);
    }
    const checked = this.#layout(layout);
    const compiling = this.#native.compile(program, checked).then((handle) => {
      const pipeline: DriverPipeline<P> = new DriverPipeline<P>(program.entry, checked, () =>
        this.#pipelines.get(pipeline),
      );
      this.#made.add(pipeline);
      this.#pipelines.set(
        pipeline,
        new Held(handle, (owned) => {
          this.#pipelines.delete(pipeline);
          this.#native.releasePipeline(owned);
        }),
      );
      // A pipeline finished after dispose began is released with the rest.
      if (this.disposed) {
        pipeline.close();
        throw new Error(`GPU driver ${this.info.name} was disposed while compiling`);
      }
      return pipeline as GpuPipeline;
    });
    return this.#track(compiling);
  }

  createQueue(): GpuQueue {
    this.#live();
    const queue = new DriverQueue(this, this.#native.createQueue());
    this.#queues.add(queue);
    return queue;
  }

  usage(): GpuUsage {
    let bufferBytes = 0;
    for (const buffer of this.#buffers.keys()) bufferBytes += buffer.byteLength;
    return {
      buffers: this.#buffers.size,
      bufferBytes,
      pipelines: this.#pipelines.size,
      queues: this.#queues.size,
      recordings: this.#recordings.size,
      pending: this.#pending.size,
    };
  }

  dispose(): Promise<void> {
    this.#disposing ??= this.#drain();
    return this.#disposing;
  }

  [Symbol.asyncDispose](): Promise<void> {
    return this.dispose();
  }

  async #drain(): Promise<void> {
    while (this.#pending.size > 0) await Promise.allSettled([...this.#pending]);
    // A recording holds its queue, buffers, and pipelines, so it goes first.
    for (const recording of [...this.#recordings.keys()]) recording.close();
    for (const queue of [...this.#queues]) queue.close();
    for (const pipeline of [...this.#pipelines.keys()]) pipeline.close();
    for (const buffer of [...this.#buffers.keys()]) buffer.close();
    await this.#native.close();
  }

  #live(): void {
    if (this.disposed) throw new Error(`GPU driver ${this.info.name} is disposed`);
  }

  #track<T>(work: Promise<T>): Promise<T> {
    this.#pending.add(work);
    const forget = () => this.#pending.delete(work);
    work.then(forget, forget);
    return work;
  }

  #layout(layout: GpuPipelineLayout): GpuPipelineLayout {
    const { limits } = this.info;
    const workgroup = layout?.workgroup;
    if (!Array.isArray(workgroup) || workgroup.length !== 3) {
      throw new TypeError('GPU workgroup must be three positive integers');
    }
    const [x, y, z] = workgroup.map((n) => count(n, 'workgroup size', 1));
    if (x! * y! * z! > limits.maxWorkgroupThreads) {
      throw new RangeError(
        `GPU workgroup of ${x! * y! * z!} threads exceeds the device limit of ${limits.maxWorkgroupThreads}`,
      );
    }
    const paramBytes = count(layout.paramBytes, 'parameter block');
    if (paramBytes % 4 !== 0 || paramBytes > limits.maxParamBytes) {
      throw new RangeError(
        `GPU parameter block of ${paramBytes} bytes must be a multiple of 4 up to ${limits.maxParamBytes}`,
      );
    }
    return Object.freeze({
      workgroup: Object.freeze([x!, y!, z!] as const),
      bindings: count(layout.bindings, 'binding count'),
      paramBytes,
    });
  }

  /** Release a closed queue once its last submission settles. */
  releaseQueue(queue: DriverQueue<B, P, Q>, handle: Q): void {
    this.#queues.delete(queue);
    this.#native.releaseQueue(handle);
  }

  /** Hold dispose until `work` settles. */
  track<T>(work: Promise<T>): Promise<T> {
    return this.#track(work);
  }

  /** Validate and resolve one submission, then run it. */
  run(queue: Q, commands: readonly GpuCommand[]): Promise<Uint8Array[]> {
    const { resolved, used } = this.#resolveAll(commands, 'submit');
    for (const held of used) held.use();
    let running: Promise<Uint8Array[]>;
    try {
      running = this.#native.execute(queue, resolved);
    } catch (error) {
      running = Promise.reject(error);
    }
    // The queue tracks the submission for dispose; it settles after this does.
    return running.finally(() => {
      for (const held of used) held.done();
    });
  }

  /** Check every command, throwing at the first invalid one, and resolve them to native ones. */
  #resolveAll(commands: readonly GpuCommand[], what: string) {
    this.#live();
    if (!Array.isArray(commands)) throw new TypeError(`GPU ${what} requires an array of commands`);
    const used = new Set<Held<unknown>>();
    const resolved: NativeCommand<B, P>[] = [];
    commands.forEach((command, index) => {
      const native = this.#resolve(command, index, used);
      if (native) resolved.push(native);
    });
    return { resolved, used };
  }

  /**
   * Check and prepare one submission for replay on `queue`, holding the
   * queue (through `queueHeld`) and everything it names until it is closed.
   */
  capture(queue: Q, queueHeld: Use, commands: readonly GpuCommand[]): GpuRecording {
    const { resolved, used } = this.#resolveAll(commands, 'capture');
    const native = this.#native.capture ? this.#native.capture(queue, resolved) : resolved;
    for (const held of used) held.use();
    queueHeld.use();
    const recording: DriverRecording = new DriverRecording(
      () => this.#recordings.get(recording) as Held<unknown> | undefined,
    );
    this.#made.add(recording);
    this.#recordings.set(
      recording,
      new Held<RecordingState<Q>>({ queue, native, uses: [...used] }, (state) => {
        this.#recordings.delete(recording);
        this.#native.releaseRecording?.(state.native);
        for (const held of state.uses) held.done();
        queueHeld.done();
      }),
    );
    return recording;
  }

  /** Check that `recording` can run on `queue` now, then run it. */
  replay(queue: Q, recording: GpuRecording): Promise<Uint8Array[]> {
    this.#live();
    if (!(recording instanceof DriverRecording) || !this.#made.has(recording)) {
      throw new TypeError('GPU replay: the recording is not from this driver');
    }
    const held = this.#recordings.get(recording);
    if (!held || held.closed) throw new Error('GPU replay: the recording is closed');
    const state = held.handle;
    if (state.queue !== queue)
      throw new TypeError('GPU replay: the recording is from another queue');
    if (state.uses.some((use) => use.closed)) {
      throw new Error('GPU replay: the recording names a buffer or pipeline that has been closed');
    }
    held.use();
    let running: Promise<Uint8Array[]>;
    try {
      running = this.#native.replay
        ? this.#native.replay(queue, state.native)
        : this.#native.execute(queue, state.native as NativeCommand<B, P>[]);
    } catch (error) {
      running = Promise.reject(error);
    }
    return running.finally(() => held.done());
  }

  #buffer(value: unknown, at: string, used: Set<Held<unknown>>): Held<B> {
    if (!(value instanceof DriverBuffer) || !this.#made.has(value)) {
      throw new TypeError(`${at}: the buffer is not from this driver`);
    }
    const held = this.#buffers.get(value);
    if (!held || held.closed) throw new Error(`${at}: the buffer is closed`);
    used.add(held as Held<unknown>);
    return held;
  }

  #range(buffer: Held<B>, length: number, offset: unknown, bytes: unknown, at: string) {
    const start = count(offset ?? 0, `${at} offset`);
    const size = count(bytes, `${at} length`);
    if (start + size > length) {
      throw new RangeError(
        `${at}: bytes ${start}..${start + size} lie outside a ${length}-byte buffer`,
      );
    }
    return { buffer: buffer.handle, start, size };
  }

  #resolve(
    command: GpuCommand,
    index: number,
    used: Set<Held<unknown>>,
  ): NativeCommand<B, P> | null {
    const at = `GPU command ${index} (${String(command?.kind)})`;
    switch (command?.kind) {
      case 'write': {
        const data = snapshot(command.data, `${at} data`);
        const held = this.#buffer(command.buffer, at, used);
        const r = this.#range(held, command.buffer.byteLength, command.offset, data.byteLength, at);
        return { kind: 'write', buffer: r.buffer, offset: r.start, data };
      }
      case 'read': {
        const held = this.#buffer(command.buffer, at, used);
        const r = this.#range(
          held,
          command.buffer.byteLength,
          command.offset,
          command.byteLength,
          at,
        );
        return { kind: 'read', buffer: r.buffer, offset: r.start, byteLength: r.size };
      }
      case 'copy': {
        const from = this.#buffer(command.from, `${at} source`, used);
        const to = this.#buffer(command.to, `${at} destination`, used);
        const src = this.#range(
          from,
          command.from.byteLength,
          command.fromOffset,
          command.byteLength,
          `${at} source`,
        );
        const dst = this.#range(
          to,
          command.to.byteLength,
          command.toOffset,
          command.byteLength,
          `${at} destination`,
        );
        if (from === to && src.start < dst.start + dst.size && dst.start < src.start + src.size) {
          throw new RangeError(`${at}: the source and destination overlap`);
        }
        return {
          kind: 'copy',
          from: src.buffer,
          fromOffset: src.start,
          to: dst.buffer,
          toOffset: dst.start,
          byteLength: src.size,
        };
      }
      case 'dispatch':
        return this.#dispatch(command, at, used);
      default:
        throw new TypeError(`${at}: unknown command`);
    }
  }

  #dispatch(
    command: Extract<GpuCommand, { kind: 'dispatch' }>,
    at: string,
    used: Set<Held<unknown>>,
  ): NativeCommand<B, P> | null {
    const { limits } = this.info;
    if (!(command.pipeline instanceof DriverPipeline) || !this.#made.has(command.pipeline)) {
      throw new TypeError(`${at}: the pipeline is not from this driver`);
    }
    const pipeline = this.#pipelines.get(command.pipeline);
    if (!pipeline || pipeline.closed) throw new Error(`${at}: the pipeline is closed`);
    used.add(pipeline as Held<unknown>);
    const layout = command.pipeline.layout;
    if (!Array.isArray(command.buffers) || command.buffers.length !== layout.bindings) {
      throw new TypeError(
        `${at}: ${command.pipeline.entry} binds ${layout.bindings} buffers, got ${Array.isArray(command.buffers) ? command.buffers.length : 'none'}`,
      );
    }
    const buffers = command.buffers.map((binding, i) => {
      const [buffer, offset] =
        binding instanceof DriverBuffer ? [binding, 0] : [binding?.buffer, binding?.offset ?? 0];
      const held = this.#buffer(buffer, `${at} binding ${i}`, used);
      const start = count(offset, `${at} binding ${i} offset`);
      if (start >= buffer!.byteLength || start % limits.bindingAlignment !== 0) {
        throw new RangeError(
          `${at} binding ${i}: offset ${start} must lie within its ${buffer!.byteLength}-byte buffer, on a multiple of ${limits.bindingAlignment}`,
        );
      }
      return { buffer: held.handle, offset: start, byteLength: buffer!.byteLength - start };
    });
    const params = command.params == null ? null : snapshot(command.params, `${at} parameters`);
    if ((params?.byteLength ?? 0) !== layout.paramBytes) {
      throw new RangeError(
        `${at}: ${command.pipeline.entry} takes ${layout.paramBytes} parameter bytes, got ${params?.byteLength ?? 0}`,
      );
    }
    const groups = command.groups;
    if (!Array.isArray(groups) || groups.length !== 3) {
      throw new TypeError(`${at}: groups must be three integers`);
    }
    for (const n of groups) {
      if (count(n, `${at} group count`) > limits.maxGroups) {
        throw new RangeError(`${at}: ${n} groups exceed the device limit of ${limits.maxGroups}`);
      }
    }
    if (groups.includes(0)) return null;
    return {
      kind: 'dispatch',
      pipeline: pipeline.handle,
      layout,
      buffers,
      params: params && params.byteLength > 0 ? params : null,
      groups: [groups[0]!, groups[1]!, groups[2]!],
    };
  }
}

class DriverBuffer<B> implements GpuBuffer {
  readonly byteLength: number;
  #held: () => Held<B> | undefined;

  constructor(byteLength: number, held: () => Held<B> | undefined) {
    this.byteLength = byteLength;
    this.#held = held;
  }

  get closed(): boolean {
    return this.#held()?.closed ?? true;
  }

  close(): void {
    this.#held()?.close();
  }

  [Symbol.dispose](): void {
    this.close();
  }
}

class DriverPipeline<P> implements GpuPipeline {
  readonly entry: string;
  readonly layout: GpuPipelineLayout;
  #held: () => Held<P> | undefined;

  constructor(entry: string, layout: GpuPipelineLayout, held: () => Held<P> | undefined) {
    this.entry = entry;
    this.layout = layout;
    this.#held = held;
  }

  get closed(): boolean {
    return this.#held()?.closed ?? true;
  }

  close(): void {
    this.#held()?.close();
  }

  [Symbol.dispose](): void {
    this.close();
  }
}

class DriverRecording implements GpuRecording {
  #held: () => Held<unknown> | undefined;

  constructor(held: () => Held<unknown> | undefined) {
    this.#held = held;
  }

  get closed(): boolean {
    return this.#held()?.closed ?? true;
  }

  close(): void {
    this.#held()?.close();
  }

  [Symbol.dispose](): void {
    this.close();
  }
}

class DriverQueue<B, P, Q> implements GpuQueue {
  #driver: Driver<B, P, Q>;
  #held: Held<Q>;
  /** Settles after every submission so far, and never rejects. */
  #tail: Promise<unknown> = Promise.resolve();

  constructor(driver: Driver<B, P, Q>, handle: Q) {
    this.#driver = driver;
    this.#held = new Held(handle, (owned) => driver.releaseQueue(this, owned));
  }

  get closed(): boolean {
    return this.#held.closed;
  }

  submit(commands: readonly GpuCommand[]): Promise<Uint8Array[]> {
    return this.#ordered(() => this.#driver.run(this.#held.handle, commands));
  }

  capture(commands: readonly GpuCommand[]): GpuRecording {
    if (this.#held.closed) throw new Error('GPU queue is closed');
    return this.#driver.capture(this.#held.handle, this.#held, commands);
  }

  replay(recording: GpuRecording): Promise<Uint8Array[]> {
    return this.#ordered(() => this.#driver.replay(this.#held.handle, recording));
  }

  /** Start `start`'s work, resolving after every earlier submission to this queue. */
  #ordered(start: () => Promise<Uint8Array[]>): Promise<Uint8Array[]> {
    if (this.#held.closed) throw new Error('GPU queue is closed');
    this.#held.use();
    let running: Promise<Uint8Array[]>;
    try {
      running = start();
    } catch (error) {
      this.#held.done();
      throw error;
    }
    const before = this.#tail;
    // Resolve in submission order even if the device finishes out of order.
    const ordered = Promise.allSettled([before, running]).then(([, result]) => {
      this.#held.done();
      if (result.status === 'rejected') throw result.reason;
      return result.value;
    });
    this.#tail = ordered.then(
      () => undefined,
      () => undefined,
    );
    return this.#driver.track(ordered);
  }

  close(): void {
    this.#held.close();
  }

  [Symbol.dispose](): void {
    this.close();
  }
}
