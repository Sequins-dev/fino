/**
 * internal:tensor/registry — which devices exist and which one `'auto'` means.
 *
 * Providers register by device type with a priority. A provider is probed at
 * most once per registry, and its devices are cached; concurrent resolutions
 * share one probe. A provider whose probe throws counts as having no devices,
 * and the failure is kept for {@link DeviceRegistry.failures} rather than
 * swallowed.
 *
 * The asynchronous and synchronous resolutions of `'auto'` must name the same
 * device, or a model's weights (built synchronously) and its inputs (built
 * asynchronously) would land on different devices. Both therefore walk the
 * same providers in the same order and use a provider's synchronous probe
 * whenever it has one. A synchronous resolution that reaches a provider
 * offering only an asynchronous probe, not yet run, throws instead of
 * skipping it and guessing differently.
 *
 * Each Realm has its own module graph and so its own {@link defaultRegistry}.
 *
 * @internal
 */
import { env } from 'internal:process';
import type { DType } from 'internal:tensor/dtype';
import {
  formatDevice,
  makeDevice,
  parseDevice,
  requireDType,
  type BackendProvider,
  type Device,
  type DeviceBackend,
} from 'internal:tensor/backend';

/** How a device is named: `'auto'`, `'type'`, `'type:index'`, or a {@link Device}. */
export type DeviceSpec = 'auto' | string | Device;

/** A provider whose probe threw. */
export interface ProbeFailure {
  readonly type: string;
  readonly error: unknown;
}

/** Options for a {@link DeviceRegistry}. */
export interface DeviceRegistryOptions {
  /**
   * Reads the device `'auto'` is pinned to, if any. Defaults to the
   * `FINO_TENSOR_DEVICE` environment variable, read at each resolution.
   */
  override?: () => string | undefined;
}

interface Entry {
  provider: BackendProvider;
  /** Registration order, which breaks priority ties. */
  order: number;
  devices: DeviceBackend[] | null;
  pending: Promise<DeviceBackend[]> | null;
}

/** The providers and discovered devices of one Realm, or of one test. */
export class DeviceRegistry {
  #entries: Entry[] = [];
  #registered = 0;
  #failures: ProbeFailure[] = [];
  #override: () => string | undefined;

  constructor(options: DeviceRegistryOptions = {}) {
    this.#override = options.override ?? (() => env.FINO_TENSOR_DEVICE);
  }

  /**
   * Add a provider, or replace the one serving the same type. A replaced
   * provider's devices are forgotten but not disposed, since tensors may
   * still live on them.
   */
  register(provider: BackendProvider): void {
    makeDevice(provider.type);
    if (!Number.isFinite(provider.priority)) {
      throw new RangeError(`provider '${provider.type}' has invalid priority ${provider.priority}`);
    }
    this.#entries = this.#entries.filter((entry) => entry.provider.type !== provider.type);
    this.#entries.push({ provider, order: this.#registered++, devices: null, pending: null });
    this.#entries.sort((a, b) => b.provider.priority - a.provider.priority || a.order - b.order);
  }

  /** Whether `type`'s provider has been probed, or is being probed. */
  probed(type: string): boolean {
    const entry = this.#entries.find((candidate) => candidate.provider.type === type);
    return entry !== undefined && (entry.devices !== null || entry.pending !== null);
  }

  /** Registered device types, in the order `'auto'` tries them. */
  types(): string[] {
    return this.#entries.map((entry) => entry.provider.type);
  }

  /** Probes that threw, in the order they ran. */
  failures(): readonly ProbeFailure[] {
    return [...this.#failures];
  }

  /** Every device of every provider, probing each as needed. */
  async list(): Promise<Device[]> {
    const devices: Device[] = [];
    for (const entry of this.#entries) {
      for (const backend of await this.#probe(entry)) devices.push(backend.device);
    }
    return devices;
  }

  /**
   * Resolve `spec` to an available device.
   *
   * `'auto'` takes the first device of the highest-priority provider that has
   * one, unless an override pins it. A type alone means its device 0.
   */
  async resolve(spec: DeviceSpec = 'auto'): Promise<Device> {
    const wanted = this.#wanted(spec);
    if (wanted === null) {
      for (const entry of this.#entries) {
        const devices = await this.#probe(entry);
        if (devices.length > 0) return devices[0]!.device;
      }
      throw this.#noDevice();
    }
    return this.#pick(wanted, await this.#probe(this.#entry(wanted.type)));
  }

  /**
   * Resolve `spec` without waiting, to the same device {@link resolve} gives.
   *
   * Throws when that would mean probing a provider that can only be probed
   * asynchronously; awaiting {@link resolve} once first makes it answerable.
   */
  resolveSync(spec: DeviceSpec = 'auto'): Device {
    const wanted = this.#wanted(spec);
    if (wanted === null) {
      for (const entry of this.#entries) {
        const devices = this.#probeSync(entry);
        if (devices.length > 0) return devices[0]!.device;
      }
      throw this.#noDevice();
    }
    return this.#pick(wanted, this.#probeSync(this.#entry(wanted.type)));
  }

  /**
   * The backend of a resolved device.
   *
   * Never probes, because dispatch must not wait: a device reaches dispatch
   * only after it was resolved.
   */
  backend(device: Device): DeviceBackend {
    for (const entry of this.#entries) {
      if (entry.provider.type !== device.type || entry.devices === null) continue;
      const backend = entry.devices.find((candidate) => candidate.device.index === device.index);
      if (backend) return backend;
    }
    throw new Error(`device ${formatDevice(device)} has not been resolved`);
  }

  /** Throw unless `device` can hold `dtype`, naming the dtypes it can. */
  requireDType(device: Device, dtype: DType): void {
    requireDType(this.backend(device), dtype);
  }

  /** `null` for automatic selection, otherwise the device asked for. */
  #wanted(spec: DeviceSpec): Device | null {
    if (typeof spec !== 'string') return makeDevice(spec.type, spec.index);
    if (spec !== 'auto') return parseDevice(spec);
    const pinned = this.#override();
    if (pinned === undefined || pinned === '' || pinned === 'auto') return null;
    try {
      return parseDevice(pinned);
    } catch (cause) {
      throw new TypeError(`FINO_TENSOR_DEVICE '${pinned}' does not name a device`, { cause });
    }
  }

  #entry(type: string): Entry {
    const entry = this.#entries.find((candidate) => candidate.provider.type === type);
    if (entry) return entry;
    const known = this.types();
    const listed = known.length > 0 ? known.join(', ') : 'none';
    throw new Error(`no tensor backend serves device type '${type}'; registered: ${listed}`);
  }

  #pick(wanted: Device, devices: readonly DeviceBackend[]): Device {
    const backend = devices.find((candidate) => candidate.device.index === wanted.index);
    if (backend) return backend.device;
    const listed =
      devices.length > 0 ? devices.map((b) => formatDevice(b.device)).join(', ') : 'none';
    throw new Error(`device ${formatDevice(wanted)} is not available; found ${listed}`);
  }

  #noDevice(): Error {
    return new Error(
      `no tensor device is available from ${this.types().join(', ') || 'any provider'}`,
    );
  }

  /** Probe a provider once, preferring its synchronous probe so both paths agree. */
  #probe(entry: Entry): Promise<DeviceBackend[]> {
    if (entry.devices !== null) return Promise.resolve(entry.devices);
    if (entry.provider.probeSync) return Promise.resolve(this.#probeSync(entry));
    if (entry.pending !== null) return entry.pending;
    const pending = (async () => {
      let devices: unknown;
      let failure: { error: unknown } | null = null;
      try {
        devices = await entry.provider.probe();
      } catch (error) {
        failure = { error };
      }
      return this.#settle(entry, devices, failure);
    })();
    entry.pending = pending;
    return pending;
  }

  #probeSync(entry: Entry): DeviceBackend[] {
    if (entry.devices !== null) return entry.devices;
    const { provider } = entry;
    if (!provider.probeSync) {
      throw new Error(
        `device type '${provider.type}' is discovered asynchronously; await device resolution once before resolving synchronously`,
      );
    }
    let devices: unknown;
    let failure: { error: unknown } | null = null;
    try {
      devices = provider.probeSync();
    } catch (error) {
      failure = { error };
    }
    return this.#settle(entry, devices, failure);
  }

  /**
   * Record a probe's devices, sorted by index. A probe that threw, or that
   * returned devices of another type or a repeated index, counts as a failure
   * with no devices. A provider replaced while its probe ran keeps nothing.
   */
  #settle(entry: Entry, result: unknown, failure: { error: unknown } | null): DeviceBackend[] {
    const { type } = entry.provider;
    let devices: DeviceBackend[] = [];
    if (failure === null) {
      const problem = checkProbe(type, result);
      if (problem === null) {
        devices = [...(result as DeviceBackend[])].sort((a, b) => a.device.index - b.device.index);
      } else {
        failure = { error: problem };
      }
    }
    if (failure !== null) this.#failures.push({ type, error: failure.error });
    if (this.#entries.includes(entry)) {
      entry.devices = devices;
      entry.pending = null;
    }
    return devices;
  }
}

/** Why a probe's result is unusable, or `null` when it is a list of `type` devices. */
function checkProbe(type: string, result: unknown): Error | null {
  if (!Array.isArray(result)) {
    return new TypeError(
      `provider '${type}' probe returned ${typeof result}, not a list of backends`,
    );
  }
  const seen = new Set<number>();
  for (const backend of result as DeviceBackend[]) {
    const device = backend?.device;
    if (device?.type !== type) {
      return new TypeError(
        `provider '${type}' returned a device of type '${String(device?.type)}'`,
      );
    }
    if (seen.has(device.index)) {
      return new TypeError(`provider '${type}' returned device index ${device.index} twice`);
    }
    seen.add(device.index);
  }
  return null;
}

/** The registry the tensor runtime uses in this Realm. */
export const defaultRegistry = new DeviceRegistry();

/** Device types Fino registers itself, which public registration never replaces. */
const BUILTIN_TYPES: ReadonlySet<string> = new Set(['cpu', 'blas']);

/**
 * Register `provider` with this Realm's registry. Its devices become
 * resolvable by type, and by `'auto'` when its priority is the highest with
 * a device to offer.
 *
 * It may replace a provider of the same type only while that provider has
 * never been probed. A built-in type (`cpu`, the reference oracle that
 * keeps `'auto'` from failing, and `blas`) is never replaced, and neither
 * is a type whose devices were resolved, since tensors may already live on
 * them and would otherwise reach the new provider's backends.
 */
export function registerProvider(provider: BackendProvider): void {
  if (provider === null || typeof provider !== 'object' || typeof provider.probe !== 'function') {
    throw new TypeError('a provider is an object with a type, a priority, and a probe() method');
  }
  const type = String(provider.type);
  if (BUILTIN_TYPES.has(type)) {
    throw new Error(`device type '${type}' is built in and cannot be replaced`);
  }
  if (defaultRegistry.probed(type)) {
    throw new Error(
      `device type '${type}' is already registered and its devices were resolved; it cannot be replaced`,
    );
  }
  if (provider.probeSync !== undefined && typeof provider.probeSync !== 'function') {
    throw new TypeError(
      `provider '${String(provider.type)}' has a probeSync that is not a function`,
    );
  }
  defaultRegistry.register(provider);
}

/** This Realm's registered device types, in the order `'auto'` tries them. */
export function registeredTypes(): string[] {
  return defaultRegistry.types();
}

/** The probes that threw in this Realm, in the order they ran. */
export function probeFailures(): readonly ProbeFailure[] {
  return defaultRegistry.failures();
}
