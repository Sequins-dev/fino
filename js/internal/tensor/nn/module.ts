/**
 * internal:tensor/nn/module — trees of parameters, their modes, and their state.
 *
 * A {@link Module} owns {@link Parameter}s and child modules, each registered
 * under a name, so every parameter has a dot-separated path such as
 * `blocks.0.attention.query.weight`. Registration is explicit rather than
 * discovered by scanning properties: a scan cannot see `#private` fields and
 * would pick up any tensor that happened to be assigned.
 *
 * Every parameter in one module tree is on one device, checked as each is
 * registered, so a layer can check its input against a single device.
 *
 * `stateDict()` names every parameter's current value by path.
 * `loadStateDict()` is atomic: it checks every entry first, then realizes the
 * new values as one graph, and only once all of that has succeeded replaces
 * any parameter. Any mismatch, failure, or concurrent change leaves the
 * module exactly as it was.
 *
 * @internal
 */
import { formatDevice, sameDevice, type Device } from 'internal:tensor/backend';
import { formatShape } from 'internal:tensor/shape';
import { Tensor, keep, realize } from 'internal:tensor/tensor';
import { Parameter } from 'internal:tensor/nn/parameter';

/** A state dictionary: tensors by parameter path, as a `Map` or a plain object. */
export type StateDict = ReadonlyMap<string, Tensor> | Readonly<Record<string, Tensor>>;

/** Options for {@link Module.loadStateDict}. */
export interface LoadStateDictOptions {
  /**
   * Whether the keys must match the module's parameter paths exactly. On by
   * default. With `strict: false`, a missing key leaves that parameter as it
   * is and an unexpected key is ignored; every entry that does name a
   * parameter must still match it.
   */
  strict?: boolean | undefined;
}

/** Why a {@link StateDictError} refused one entry. */
export type StateDictProblemKind =
  | 'missing'
  | 'unexpected'
  | 'invalid'
  | 'disposed'
  | 'shape'
  | 'dtype'
  | 'device'
  | 'tied'
  | 'value';

/** One entry a state-dictionary load refused. */
export interface StateDictProblem {
  /** The parameter path. */
  readonly key: string;
  /** What is wrong with it. */
  readonly kind: StateDictProblemKind;
  /** The receiving side (the module, or the optimizer), where the kind compares two things. */
  readonly expected?: string;
  /** The state dictionary's side, where the kind compares two things. */
  readonly actual?: string;
}

/**
 * Thrown by {@link Module.loadStateDict}, and by an optimizer's
 * `loadStateDict` in `fino:tensor/optim`, when any entry does not fit what
 * loads it. It lists every problem, not just the first, and nothing is
 * changed.
 *
 * Most kinds name a tensor entry. `value` names a plain entry, such as an
 * optimizer's learning rate or step count, whose value is not allowed:
 * `actual` is the value and `expected` describes what is.
 */
export class StateDictError extends Error {
  /** Every entry that was refused, in the order they were checked. */
  readonly problems: readonly StateDictProblem[];

  /**
   * An error listing `problems`. `target` names what refused them, such as
   * `module` (the default) or `optimizer`, in the message.
   */
  constructor(problems: readonly StateDictProblem[], target = 'module') {
    super(
      `the state dictionary does not fit the ${target}; nothing was loaded:\n${problems
        .map((problem) => `  ${formatProblem(problem, target)}`)
        .join('\n')}`,
    );
    this.name = 'StateDictError';
    this.problems = Object.freeze(problems.map((problem) => Object.freeze({ ...problem })));
  }
}

/**
 * A node in a tree of layers: it owns {@link Parameter}s and child modules,
 * registered by name, and switches between training and evaluation mode.
 *
 * Subclass it, register parameters and children in the constructor, and give
 * the subclass a `forward` method:
 *
 * ```ts no_run
 * import { Generator, type Tensor } from 'fino:tensor';
 * import { Linear, Module } from 'fino:tensor/nn';
 *
 * class Mlp extends Module {
 *   #hidden: Linear;
 *   #out: Linear;
 *   constructor(generator: Generator) {
 *     super();
 *     this.#hidden = this.registerModule('hidden', new Linear(4, 16, { generator }));
 *     this.#out = this.registerModule('out', new Linear(16, 1, { generator }));
 *   }
 *   forward(x: Tensor): Tensor {
 *     return this.#out.forward(this.#hidden.forward(x).relu());
 *   }
 * }
 * ```
 *
 * A module owns what is registered with it: disposing it disposes every
 * parameter in its tree. A module registered under two parents (to share
 * weights) is disposed by whichever parent is disposed first.
 */
export class Module {
  #parameters = new Map<string, Parameter>();
  #modules = new Map<string, Module>();
  #training = true;
  #disposed = false;

  /**
   * Register `value` as the parameter `name` and return its
   * {@link Parameter}. A tensor is wrapped in a new parameter holding a
   * private view of it, so the tensor stays the caller's; a parameter is
   * registered as it is, so two modules can share one. `name` must be non-empty, contain no `.`, and not already name
   * a parameter or child here, and the parameter must be on the same device
   * as everything else in this module's tree.
   */
  protected registerParameter(name: string, value: Tensor | Parameter): Parameter {
    this.#check();
    this.#checkName(name);
    if (value instanceof Parameter && value.disposed) {
      throw new Error(`parameter '${name}' was disposed`);
    }
    // Checked before wrapping, so a refused tensor leaves no parameter behind.
    if (value instanceof Tensor && !value.disposed) this.#checkDevice(name, value.device);
    const parameter = value instanceof Parameter ? value : new Parameter(value);
    this.#checkDevice(name, parameter.device);
    this.#parameters.set(name, parameter);
    return parameter;
  }

  /**
   * Register `module` as the child `name` and return it. Its parameters'
   * paths take `name.` as a prefix, and it follows this module's
   * {@link train} and {@link eval}. The naming and device rules are those of
   * {@link registerParameter}, and a module cannot be registered inside its
   * own tree.
   */
  protected registerModule<M extends Module>(name: string, module: M): M {
    this.#check();
    this.#checkName(name);
    if (!(module instanceof Module)) {
      throw new TypeError(`child '${name}' must be a Module`);
    }
    module.#check();
    if ((module as Module) === this || module.#contains(this)) {
      throw new Error(`registering '${name}' would make the module tree a cycle`);
    }
    const device = module.device;
    if (device !== null) this.#checkDevice(name, device);
    this.#modules.set(name, module);
    return module;
  }

  /** Whether the module is in training mode, as {@link train} and {@link eval} set it. On by default. */
  get training(): boolean {
    return this.#training;
  }

  /**
   * Set training mode on this module and every module in its tree, and
   * return this module. Layers such as `Dropout` behave differently in
   * training; `train(false)` is {@link eval}.
   */
  train(mode = true): this {
    this.#check();
    this.#training = mode;
    for (const module of this.#modules.values()) module.train(mode);
    return this;
  }

  /** Switch this module's tree to evaluation mode, and return this module. */
  eval(): this {
    return this.train(false);
  }

  /**
   * The device every parameter in this module's tree is on, or `null` when
   * the tree has no parameters.
   */
  get device(): Device | null {
    for (const parameter of this.#parameters.values()) return parameter.device;
    for (const module of this.#modules.values()) {
      const device = module.device;
      if (device !== null) return device;
    }
    return null;
  }

  /**
   * Every parameter in this module's tree by path, in registration order,
   * depth first. A shared parameter appears under each of its paths.
   */
  namedParameters(): Map<string, Parameter> {
    this.#check();
    const out = new Map<string, Parameter>();
    this.#collect('', out);
    return out;
  }

  /**
   * Every parameter in this module's tree, once each, in the order of
   * {@link namedParameters}. This is what an optimizer is given.
   */
  parameters(): Parameter[] {
    return [...new Set(this.namedParameters().values())];
  }

  /**
   * Every parameter's current value by path, in the order of
   * {@link namedParameters}.
   *
   * The tensors are borrowed, not copies: disposing one frees nothing, and
   * each stays valid until its parameter's value is replaced and the
   * replacement realized. Read them, save them, or load them into another
   * module before then.
   */
  stateDict(): Map<string, Tensor> {
    const out = new Map<string, Tensor>();
    for (const [path, parameter] of this.namedParameters()) {
      out.set(path, Tensor.borrow(parameter.value));
    }
    return out;
  }

  /**
   * Replace parameters' values with the tensors `state` names by path, and
   * return a promise that resolves once they hold them.
   *
   * The load is atomic. Every entry is checked first, synchronously: with
   * `strict` (the default) the keys must be exactly this module's parameter
   * paths, and each tensor must be live and match its parameter's shape,
   * dtype, and device. Any problem throws a {@link StateDictError} from this
   * call, listing all of them, as a disposed module throws; these are
   * programmer errors. The new values are then realized together, and the
   * promise rejects if that fails or a parameter is replaced or disposed
   * while it runs, as when two loads overlap and the first one finishes
   * first. Whether it throws or rejects, no parameter has changed.
   *
   * Nothing is cast or moved: a checkpoint made on another device or in
   * another dtype must be created on this module's device and in its dtype
   * first. Each new value shares the given tensor's storage rather than
   * copying it, so the caller may dispose the tensors it passed once the
   * load resolves. Loaded values start without gradients.
   */
  loadStateDict(state: StateDict, options: LoadStateDictOptions = {}): Promise<void> {
    const strict = options.strict ?? true;
    const own = this.namedParameters();
    const entries: [string, unknown][] =
      state instanceof Map ? [...state] : Object.entries(state as object);
    const problems: StateDictProblem[] = [];
    const assignments = new Map<Parameter, Tensor>();
    const keys = new Set<string>();
    for (const [key, source] of entries) {
      keys.add(key);
      const parameter = own.get(key);
      if (parameter === undefined) {
        if (strict) problems.push({ key, kind: 'unexpected' });
        continue;
      }
      const problem = mismatch(key, parameter, source);
      if (problem) {
        problems.push(problem);
        continue;
      }
      const tensor = source as Tensor;
      const earlier = assignments.get(parameter);
      if (earlier !== undefined && earlier.node !== tensor.node) {
        problems.push({ key, kind: 'tied' });
        continue;
      }
      assignments.set(parameter, tensor);
    }
    if (strict) {
      for (const key of own.keys()) {
        if (!keys.has(key)) problems.push({ key, kind: 'missing' });
      }
    }
    if (problems.length > 0) throw new StateDictError(problems);

    return this.#load(assignments);
  }

  /** Realize the checked `assignments` as one graph, then swap them in if nothing changed. */
  async #load(assignments: ReadonlyMap<Parameter, Tensor>): Promise<void> {
    const targets = [...assignments.keys()];
    const before = targets.map((parameter) => parameter.value);
    const values = [...assignments.values()].map((source) => keep(source.detach()));
    try {
      await realize(...values);
      if (
        this.#disposed ||
        targets.some((parameter, i) => parameter.disposed || parameter.value !== before[i])
      ) {
        throw new Error(
          'a parameter was replaced or disposed while the state dictionary loaded; nothing was loaded',
        );
      }
    } catch (error) {
      for (const value of values) value.dispose();
      throw error;
    }
    // Each parameter takes its own view of the realized value, so these go.
    targets.forEach((parameter, i) => {
      parameter.value = values[i]!;
      values[i]!.dispose();
    });
  }

  /** Clear every parameter's gradient in this module's tree, disposing it. */
  zeroGrad(): void {
    for (const parameter of this.parameters()) parameter.grad = null;
  }

  /** Whether {@link dispose} has run. */
  get disposed(): boolean {
    return this.#disposed;
  }

  /**
   * Dispose every parameter in this module's tree, with their gradients.
   * Further use of the module throws; disposing again does nothing.
   */
  dispose(): void {
    if (this.#disposed) return;
    this.#disposed = true;
    for (const parameter of this.#parameters.values()) parameter.dispose();
    for (const module of this.#modules.values()) module.dispose();
  }

  [Symbol.dispose](): void {
    this.dispose();
  }
  /**
   * Dispose asynchronously: equivalent to `dispose()`, for `await using`.
   * Repeated disposal is harmless.
   */
  async [Symbol.asyncDispose](): Promise<void> {
    this[Symbol.dispose]();
  }

  /**
   * Throw unless `input` is a live tensor on this module's device, naming
   * both devices. Layers call it at the start of `forward`, so a misplaced
   * input is reported against the layer rather than deep inside it.
   */
  protected checkInput(input: Tensor): void {
    this.#check();
    if (!(input instanceof Tensor)) {
      throw new TypeError(`${this.constructor.name} takes a tensor, not ${typeof input}`);
    }
    Tensor.check(input);
    const device = this.device;
    if (device !== null && !sameDevice(device, input.device)) {
      throw new Error(
        `${this.constructor.name} holds its parameters on ${formatDevice(device)}, ` +
          `but its input is on ${formatDevice(input.device)}; create the input on ${formatDevice(device)}`,
      );
    }
  }

  #check(): void {
    if (this.#disposed) throw new Error(`${this.constructor.name} was disposed and cannot be used`);
  }

  #checkName(name: string): void {
    if (typeof name !== 'string' || name === '' || name.includes('.')) {
      throw new TypeError(
        `a name must be a non-empty string without '.', not ${JSON.stringify(name)}`,
      );
    }
    if (this.#parameters.has(name) || this.#modules.has(name)) {
      throw new Error(`'${name}' is already registered`);
    }
  }

  #checkDevice(name: string, device: Device): void {
    const own = this.device;
    if (own !== null && !sameDevice(own, device)) {
      throw new Error(
        `'${name}' is on ${formatDevice(device)}, but ${this.constructor.name} holds its ` +
          `parameters on ${formatDevice(own)}; every parameter of a module must be on one device`,
      );
    }
  }

  #contains(module: Module): boolean {
    for (const child of this.#modules.values()) {
      if (child === module || child.#contains(module)) return true;
    }
    return false;
  }

  #collect(prefix: string, out: Map<string, Parameter>): void {
    this.#check();
    for (const [name, parameter] of this.#parameters) out.set(prefix + name, parameter);
    for (const [name, module] of this.#modules) module.#collect(`${prefix}${name}.`, out);
  }
}

/**
 * @internal Why `source` cannot stand for a tensor shaped like `parameter`
 * (the same shape, dtype, and device) under `key`, or null when it can.
 */
export function mismatch(
  key: string,
  parameter: { readonly shape: readonly number[]; readonly dtype: string; readonly device: Device },
  source: unknown,
): StateDictProblem | null {
  if (!(source instanceof Tensor)) {
    return { key, kind: 'invalid', actual: source === null ? 'null' : typeof source };
  }
  if (source.disposed || source.node.released) return { key, kind: 'disposed' };
  if (source.dtype !== parameter.dtype) {
    return { key, kind: 'dtype', expected: parameter.dtype, actual: source.dtype };
  }
  if (formatShape(source.shape) !== formatShape(parameter.shape)) {
    return {
      key,
      kind: 'shape',
      expected: formatShape(parameter.shape),
      actual: formatShape(source.shape),
    };
  }
  if (!sameDevice(source.device, parameter.device)) {
    return {
      key,
      kind: 'device',
      expected: formatDevice(parameter.device),
      actual: formatDevice(source.device),
    };
  }
  return null;
}

function formatProblem(problem: StateDictProblem, target: string): string {
  const { key, kind, expected, actual } = problem;
  switch (kind) {
    case 'missing':
      return `${key}: missing from the state dictionary`;
    case 'unexpected':
      return target === 'module'
        ? `${key}: not a parameter of the module`
        : `${key}: not expected by the ${target}`;
    case 'invalid':
      return `${key}: is ${actual}, not a tensor`;
    case 'disposed':
      return `${key}: the tensor was disposed`;
    case 'tied':
      return `${key}: names a parameter shared with an earlier key, but a different tensor`;
    case 'value':
      return `${key}: is ${actual}, but must be ${expected}`;
    default:
      return `${key}: ${kind} is ${actual}, but the ${target}'s is ${expected}`;
  }
}
