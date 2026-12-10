/**
 * internal:realm/facade — parent-backed synthetic module `Facade` builder.
 *
 * Exposes `Facade` and re-exports `FacadeHandle`. Parent-side RPC dispatch is
 * delegated to `FacadeRpcServer.forPort(port)` from `internal:realm/rpc`.
 *
 * @internal
 */
import { ReflectApply } from 'internal:primordials';
import { registerFacadeDirective } from 'internal:realm/entry-authority';
import type { ImportDirectiveSer } from './import-map.ts';
import { FacadeRpcServer } from './rpc.ts';

export { FacadeHandle } from './rpc.ts';

/**
 * Public facade exposed to a child realm as a synthetic module.
 *
 * A facade declares the names available to child imports and binds parent-side
 * handlers for those names. Calls cross the realm boundary through RPC, so
 * arguments and results must be serializable by the active realm transport
 * unless they are represented as streams or `FacadeHandle` proxies.
 *
 * ```ts no_run
 * import { Facade, ImportMap, Realm } from 'fino:realm';
 *
 * const api = new Facade('app:api', ['version'])
 *   .handle('version', async () => '1.0.0');
 *
 * new Realm({
 *   entry: './worker.ts',
 *   overrides: ImportMap.inherit([{ pattern: 'app:api', directive: api }]),
 * });
 * ```
 */
export class Facade {
  readonly #specifier: string;
  readonly #exports: string[];
  readonly #streams: string[];
  readonly #sinks: string[];
  #source: string | undefined;
  #module: string | undefined;
  readonly #handlers = new Map<string, (...args: unknown[]) => Promise<unknown>>();
  readonly #streamHandlers = new Map<string, (...args: unknown[]) => AsyncIterable<unknown>>();
  readonly #sinkHandlers = new Map<
    string,
    (args: unknown[], source: AsyncIterable<unknown>) => Promise<unknown>
  >();

  /**
   * Create a facade for a synthetic module `specifier` with predeclared scalar
   * `exports`. `handle()` also declares its method automatically.
   */
  constructor(specifier: string, exports: string[]) {
    this.#specifier = specifier;
    this.#exports = exports;
    this.#streams = [];
    this.#sinks = [];
    registerFacadeDirective(
      this,
      () =>
        ReflectApply(_facadeToDirective, this, []) as {
          type: string;
          [k: string]: unknown;
        },
    );
  }

  /**
   * Define custom child-side module source for this facade.
   *
   * The source runs with the child Realm's import authority plus
   * `internal:parent-rpc`; every other import obeys the child's rules.
   */
  module(source: string): this {
    this.#source = source;
    this.#module = undefined;
    return this;
  }

  /**
   * Use a registered `internal:guest/*` builtin module as this facade's
   * child-side implementation.
   */
  moduleFrom(specifier: string): this {
    this.#module = specifier;
    this.#source = undefined;
    return this;
  }

  /**
   * Create a facade from callable own properties and prototype methods on `obj`.
   */
  static from(obj: object, opts: { specifier: string }): Facade {
    const proto = Object.getPrototypeOf(obj);
    const protoNames =
      proto && proto !== Object.prototype
        ? Object.getOwnPropertyNames(proto).filter((k) => k !== 'constructor')
        : [];
    const ownNames = Object.getOwnPropertyNames(obj);
    const allNames = [...new Set([...protoNames, ...ownNames])];
    const exports = allNames.filter(
      (k) => typeof (obj as Record<string, unknown>)[k] === 'function',
    );
    const f = new Facade(opts.specifier, exports);
    for (const name of exports) {
      f.handle(name, (...args) =>
        (obj as Record<string, (...a: unknown[]) => Promise<unknown>>)[name]!(...args),
      );
    }
    return f;
  }

  /**
   * Create a capability-scoped proxy for a service resolved at call time,
   * exposing only the allowlisted `opts.methods`.
   */
  static proxy(
    resolve: () => object,
    opts: {
      /** Synthetic module specifier imported by the child Realm. */
      specifier: string;
      /** Explicit allowlist of service methods exposed to the child. */
      methods: string[];
    },
  ): Facade {
    const facade = new Facade(opts.specifier, []);
    for (const name of opts.methods) {
      facade.handle(name, (...args) => {
        const target = resolve() as Record<string, unknown>;
        const method = target[name];
        if (typeof method !== 'function') {
          throw new TypeError(`Facade target has no callable method '${name}'`);
        }
        return Reflect.apply(method, target, args) as Promise<unknown>;
      });
    }
    return facade;
  }

  /** Register a scalar handler for `method`. */
  handle(method: string, fn: (...args: unknown[]) => Promise<unknown>): this {
    if (!this.#exports.includes(method)) this.#exports.push(method);
    this.#handlers.set(method, fn);
    return this;
  }

  /** Register a read-stream (parent-to-child) handler for `method`. */
  stream(method: string, fn: (...args: unknown[]) => AsyncIterable<unknown>): this {
    if (!this.#streams.includes(method)) this.#streams.push(method);
    this.#streamHandlers.set(method, fn);
    return this;
  }

  /** Register a write-stream (child-to-parent sink) handler for `method`. */
  sendStream(
    method: string,
    fn: (args: unknown[], source: AsyncIterable<unknown>) => Promise<unknown>,
  ): this {
    if (!this.#sinks.includes(method)) this.#sinks.push(method);
    this.#sinkHandlers.set(method, fn);
    return this;
  }

  /**
   * Convert this facade to the import-rule directive sent to the native loader.
   *
   * @internal
   */
  toDirective(): ImportDirectiveSer {
    return {
      type: 'facade',
      specifier: this.#specifier,
      exports: this.#exports,
      streams: this.#streams,
      sinks: this.#sinks,
      ...(this.#source === undefined ? {} : { source: this.#source }),
      ...(this.#module === undefined ? {} : { module: this.#module }),
    };
  }

  /**
   * Wire up the parent-side RPC dispatcher on `port` and start delivery.
   *
   * @internal
   */
  _bind(port: object): void {
    FacadeRpcServer.forPort(port).bindFacade(this.#specifier, {
      scalar: this.#handlers,
      streams: this.#streamHandlers,
      sinks: this.#sinkHandlers,
    });
  }
}

const _facadeToDirective = Facade.prototype.toDirective;
