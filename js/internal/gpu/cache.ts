/**
 * internal:gpu/cache — compiled pipelines for keyed kernels, one per driver.
 *
 * A template's key is equal exactly when its IR is, so the key stands in for
 * the program: each kernel is lowered to the driver's dialect and compiled
 * once, however many callers ask for it, including while its compilation is
 * still in flight. A failed compilation is not cached, so it is retried the
 * next time it is asked for. Lowering options are fixed per cache, and fast
 * math is off unless a cache asks for it: its NaN and infinity relaxations,
 * and contracting `a * b + c` into one rounding, would make results differ
 * from the other dialects, from the interpreter, and between a fused kernel
 * and the unfused kernels it replaces. MSL gets `fp contract(off)`; SPIR-V
 * gets `NoContraction` on every float operation.
 *
 * A kernel the device cannot run (one needing a feature it lacks, or more
 * threads or parameter bytes than it allows) is refused synchronously, and
 * {@link KernelCache.unsupported} says why without compiling, so a backend
 * can decline an operation when it is composed rather than when it runs.
 *
 * @internal
 */
import { packParams, paramBytes, type KernelIR } from 'internal:kernel/ir';
import { lowerToMSL, type MslOptions } from 'internal:kernel/msl';
import { lowerToSPIRV } from 'internal:kernel/spirv';
import type { Kernel } from 'internal:kernel/templates';
import type {
  GpuBinding,
  GpuBuffer,
  GpuCommand,
  GpuDriver,
  GpuDriverInfo,
  GpuPipeline,
  GpuPipelineLayout,
  GpuProgram,
} from './driver.ts';

/** How a cache lowers its kernels. */
export interface KernelCacheOptions {
  /** The Metal Shading Language version to target. Defaults to `'3.0'`. */
  mslVersion?: MslOptions['version'];
  /**
   * Let the device's compiler relax float semantics: contraction, and on
   * Metal NaN and infinity assumptions. Defaults to false, which keeps each
   * operation's rounding and every NaN and infinity.
   */
  fastMath?: boolean;
}

/** What a cache has done, for tests and diagnostics. */
export interface KernelCacheStats {
  /** Requests answered by a pipeline compiled, or compiling, already. */
  readonly hits: number;
  /** Compilations started. */
  readonly compiles: number;
  /** Compilations that failed. */
  readonly failures: number;
  /** Pipelines held or in flight. */
  readonly size: number;
}

/** The pipeline layout a kernel is dispatched with. */
export function layoutOf(ir: KernelIR): GpuPipelineLayout {
  return { workgroup: ir.wg, bindings: ir.buffers.length, paramBytes: paramBytes(ir.params) };
}

/** Why `info`'s device cannot run `ir`, or `null` if it can. */
export function unsupportedReason(ir: KernelIR, info: GpuDriverInfo): string | null {
  const { features, limits } = info;
  if (ir.caps.f16 && !features.f16) return `${info.name} has no 16-bit float storage`;
  if (ir.caps.subgroups && !features.subgroups) return `${info.name} has no subgroup operations`;
  const threads = ir.wg[0] * ir.wg[1] * ir.wg[2];
  if (threads > limits.maxWorkgroupThreads) {
    return `${ir.name} needs ${threads} threads per workgroup; ${info.name} allows ${limits.maxWorkgroupThreads}`;
  }
  const bytes = paramBytes(ir.params);
  if (bytes > limits.maxParamBytes) {
    return `${ir.name} needs ${bytes} parameter bytes; ${info.name} allows ${limits.maxParamBytes}`;
  }
  return null;
}

/** `ir` lowered to the program `info`'s driver takes. */
export function programFor(
  ir: KernelIR,
  info: GpuDriverInfo,
  options: KernelCacheOptions = {},
): GpuProgram {
  switch (info.dialect) {
    case 'msl':
      return {
        dialect: 'msl',
        source: lowerToMSL(ir, {
          version: options.mslVersion ?? '3.0',
          fastMath: options.fastMath ?? false,
        }),
        entry: ir.name,
      };
    case 'spirv':
      return {
        dialect: 'spirv',
        words: lowerToSPIRV(ir, {
          limits: {
            maxWorkgroupThreads: info.limits.maxWorkgroupThreads,
            maxParamBytes: info.limits.maxParamBytes,
          },
          caps: { ...info.features },
          fastMath: options.fastMath ?? false,
        }),
        entry: ir.name,
      };
    case 'kir':
      return { dialect: 'kir', source: encodeKir(ir), entry: ir.name };
  }
}

/**
 * `ir` as `kir` source: JSON, except that a number JSON cannot hold (NaN,
 * an infinity, or minus zero, all of which kernels use as constants) is
 * written as `{ "$number": "<its String()>" }`.
 */
export function encodeKir(ir: KernelIR): string {
  return JSON.stringify(ir, (_key, value: unknown) =>
    typeof value === 'number' && (!Number.isFinite(value) || Object.is(value, -0))
      ? { $number: Object.is(value, -0) ? '-0' : String(value) }
      : value,
  );
}

/** The kernel IR `source` holds, as {@link encodeKir} wrote it. */
export function decodeKir(source: string): KernelIR {
  return JSON.parse(source, (_key, value: unknown) =>
    typeof value === 'object' &&
    value !== null &&
    Object.keys(value).length === 1 &&
    typeof (value as { $number?: unknown }).$number === 'string'
      ? Number((value as { $number: string }).$number)
      : value,
  ) as KernelIR;
}

/** A launch of a kernel, with its buffers and parameters by name. */
export interface KernelLaunch {
  readonly buffers: Readonly<Record<string, GpuBuffer | GpuBinding>>;
  readonly params?: Readonly<Record<string, number>>;
  readonly groups: readonly [number, number, number];
}

/**
 * The dispatch command for `kernel` on `pipeline`. Buffers and parameters are
 * named, so no caller depends on the order the kernel declares them in.
 */
export function kernelDispatch(
  kernel: Kernel,
  pipeline: GpuPipeline,
  launch: KernelLaunch,
): GpuCommand {
  const { ir } = kernel;
  const names = Object.keys(launch.buffers);
  const extra = names.find((name) => !ir.buffers.some((b) => b.name === name));
  if (extra !== undefined) throw new TypeError(`${ir.name} has no buffer '${extra}'`);
  const buffers = ir.buffers.map((binding) => {
    const bound = launch.buffers[binding.name];
    if (bound === undefined) throw new TypeError(`no buffer for '${binding.name}' of ${ir.name}`);
    return bound;
  });
  const params = ir.params.length > 0 ? packParams(ir.params, launch.params ?? {}) : null;
  return { kind: 'dispatch', pipeline, buffers, params, groups: launch.groups };
}

/** Each kernel compiled once for one driver. */
export class KernelCache {
  readonly driver: GpuDriver;
  #options: KernelCacheOptions;
  #entries = new Map<string, Promise<GpuPipeline>>();
  #ready = new Map<string, GpuPipeline>();
  #compiled = new Set<GpuPipeline>();
  #hits = 0;
  #compiles = 0;
  #failures = 0;
  #disposed = false;

  constructor(driver: GpuDriver, options: KernelCacheOptions = {}) {
    this.driver = driver;
    this.#options = { ...options };
  }

  get stats(): KernelCacheStats {
    return {
      hits: this.#hits,
      compiles: this.#compiles,
      failures: this.#failures,
      size: this.#entries.size,
    };
  }

  /** Why this cache's device cannot run `kernel`, or `null` if it can. */
  unsupported(kernel: Kernel): string | null {
    return unsupportedReason(kernel.ir, this.driver.info);
  }

  /**
   * Return an already-compiled pipeline for `kernel` synchronously, or
   * `undefined` if it is not yet compiled.
   */
  getCompiled(kernel: Kernel): GpuPipeline | undefined {
    if (this.#disposed) throw new Error('kernel cache is disposed');
    const ready = this.#ready.get(kernel.key);
    if (ready !== undefined) this.#hits++;
    return ready;
  }

  /**
   * The pipeline for `kernel`, compiling it unless it is compiled or compiling
   * already. Throws at once if the device cannot run it.
   */
  pipeline(kernel: Kernel): Promise<GpuPipeline> {
    if (this.#disposed) throw new Error('kernel cache is disposed');
    const cached = this.#entries.get(kernel.key);
    if (cached) {
      this.#hits++;
      return cached;
    }
    const reason = this.unsupported(kernel);
    if (reason !== null) throw new TypeError(reason);
    this.#compiles++;
    const compiling = Promise.resolve()
      .then(() =>
        this.driver.compile(
          programFor(kernel.ir, this.driver.info, this.#options),
          layoutOf(kernel.ir),
        ),
      )
      .then(
        (pipeline) => {
          // Disposed while compiling: nothing will ask for it again.
          if (this.#disposed) pipeline.close();
          else {
            this.#compiled.add(pipeline);
            this.#ready.set(kernel.key, pipeline);
          }
          return pipeline;
        },
        (error: unknown) => {
          this.#failures++;
          if (this.#entries.get(kernel.key) === compiling) this.#entries.delete(kernel.key);
          throw error;
        },
      );
    this.#entries.set(kernel.key, compiling);
    return compiling;
  }

  /** Close every pipeline, including those still compiling once they finish. Idempotent. */
  dispose(): void {
    if (this.#disposed) return;
    this.#disposed = true;
    for (const pipeline of this.#compiled) pipeline.close();
    this.#compiled.clear();
    this.#ready.clear();
    this.#entries.clear();
  }

  [Symbol.dispose](): void {
    this.dispose();
  }
}
