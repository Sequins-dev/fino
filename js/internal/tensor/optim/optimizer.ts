/**
 * internal:tensor/optim/optimizer — the step, groups, and checkpointable state every optimizer shares.
 *
 * An {@link Optimizer} owns the generic half of every update rule: parameter
 * groups and their hyperparameters, per-parameter state, the step that turns
 * each parameter's gradient into its next value, and the state dictionary
 * that checkpoints all of it. A subclass supplies only the arithmetic, as
 * {@link Optimizer.update}: given a parameter's value, its gradient, its
 * state, and its group's hyperparameters, compose the next value and state.
 *
 * A step composes every update synchronously inside `noGrad`, then realizes
 * the new values and state as one graph, and only once that has succeeded
 * assigns them: each parameter is given a realized value, so
 * `parameter.value` is realized as part of every step and no value chains
 * off the one before it. A step that fails, or that overlaps a step or load
 * that finished first, changes nothing.
 *
 * @internal
 */
import { formatDevice } from 'internal:tensor/backend';
import { noGrad } from 'internal:tensor/autograd';
import { formatShape } from 'internal:tensor/shape';
import { Tensor, keep, realize, tidy } from 'internal:tensor/tensor';
import { Parameter } from 'internal:tensor/nn/parameter';
import { StateDictError, mismatch, type StateDictProblem } from 'internal:tensor/nn/module';

/** A hyperparameter value: a number, a flag, or a pair such as Adam's betas. */
export type Hyperparameter = number | boolean | readonly [number, number];

/** An optimizer's hyperparameters by name, as each group holds them. */
export type Hyperparameters = { [name: string]: Hyperparameter };

/** The constraint on an optimizer's hyperparameter type: every member is a {@link Hyperparameter}. */
export type HyperparameterSet<H> = { [K in keyof H]: Hyperparameter };

/**
 * One parameter group: the parameters it updates, fixed when the optimizer
 * is made, and its hyperparameters, which may be changed between steps (a
 * learning-rate schedule assigns `group.lr`). Each step checks them again.
 */
export type ParamGroup<H extends HyperparameterSet<H>> = H & {
  /** The parameters this group updates, in order. */
  readonly params: readonly Parameter[];
};

/**
 * A parameter group as an optimizer is given it: its parameters, and any
 * hyperparameters that differ from the optimizer's options.
 */
export type ParamGroupInit<H extends HyperparameterSet<H>> = HyperparameterOptions<H> & {
  /** The parameters this group updates. */
  readonly params: Iterable<Parameter>;
};

/** Hyperparameters to override, any of which may be left out or `undefined` for the default. */
export type HyperparameterOptions<H> = { [K in keyof H]?: H[K] | undefined };

/** What an optimizer updates: parameters forming one group, or several groups. */
export type OptimizerParams<H extends HyperparameterSet<H>> =
  | Iterable<Parameter>
  | Iterable<ParamGroupInit<H>>;

/** Options for {@link Optimizer.step}. */
export interface StepOptions {
  /**
   * Further tensors to realize in the same graph as the step, such as the
   * loss: work they share with the gradients then runs once.
   */
  with?: readonly Tensor[] | undefined;
}

/**
 * One parameter's saved state: how many steps have updated it, and the
 * tensors its update rule keeps, by name. Buffers have the parameter's shape,
 * dtype, and device.
 */
export interface ParameterStateDict {
  /** Steps that have updated this parameter, at least 1. */
  readonly step: number;
  /** The update rule's tensors by name, such as Adam's `expAvg` and `expAvgSq`. */
  readonly buffers: Readonly<Record<string, Tensor>>;
}

/** One group in an {@link OptimizerStateDict}: its hyperparameters and its parameters' indices. */
export type GroupStateDict<H extends HyperparameterSet<H>> = H & {
  /** The group's parameters as indices into every group's parameters, in order. */
  readonly params: readonly number[];
};

/**
 * An optimizer's checkpointable state. Everything but the buffers is plain
 * data that survives `structuredClone` or JSON; the buffers are borrowed
 * tensors, saved with `bytes()` like a module's state dictionary.
 *
 * A parameter is named by its index across every group in order, so the
 * state applies to an optimizer made over the same parameters in the same
 * order, as PyTorch's does.
 */
export interface OptimizerStateDict<H extends HyperparameterSet<H> = Hyperparameters> {
  /** Steps the optimizer has taken. */
  readonly steps: number;
  /** Every group's hyperparameters and parameter indices, in order. */
  readonly groups: readonly GroupStateDict<H>[];
  /** Per-parameter state by index, for each parameter that has been updated. */
  readonly state: Readonly<Record<string, ParameterStateDict>>;
}

/** What {@link Optimizer.update} returns: the next value and the state to keep. */
export interface Update {
  /** The parameter's next value, with its shape, dtype, and device. */
  readonly value: Tensor;
  /** The tensors to keep for the next update, by name; `{}` for none. */
  readonly buffers: Readonly<Record<string, Tensor>>;
}

/** A rule a hyperparameter's value must satisfy. */
export interface HyperparameterRule {
  /** Whether `value` is allowed. */
  readonly test: (value: unknown) => boolean;
  /** What is allowed, completing "must be …". */
  readonly describe: string;
}

const isNumber = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value);

/** Rules shared by the built-in optimizers. */
export const rules = Object.freeze({
  /** A finite number of at least 0. */
  nonNegative: {
    test: (value: unknown) => isNumber(value) && value >= 0,
    describe: 'a finite number of at least 0',
  },
  /** A number in `[0, 1]`. */
  unit: {
    test: (value: unknown) => isNumber(value) && value >= 0 && value <= 1,
    describe: 'a number from 0 to 1',
  },
  /** A flag. */
  boolean: {
    test: (value: unknown) => typeof value === 'boolean',
    describe: 'true or false',
  },
  /** Two numbers, each in `[0, 1)`. */
  betas: {
    test: (value: unknown) =>
      Array.isArray(value) &&
      value.length === 2 &&
      value.every((beta) => isNumber(beta) && beta >= 0 && beta < 1),
    describe: 'two numbers, each at least 0 and less than 1',
  },
} satisfies Record<string, HyperparameterRule>);

interface State {
  step: number;
  buffers: Record<string, Tensor>;
}

interface Pending {
  parameter: Parameter;
  before: Tensor;
  value: Tensor;
  state: State;
}

/**
 * The base of every optimizer: parameter groups with their own
 * hyperparameters, a {@link step} that applies {@link update} to every
 * parameter with a gradient as one realized graph, {@link zeroGrad}, and
 * checkpointable state through {@link stateDict} and {@link loadStateDict}.
 *
 * Subclass it to write an update rule: pass the hyperparameters' defaults
 * and rules to the constructor, and implement {@link update} and
 * {@link stateNames}. The base handles everything else.
 *
 * An optimizer owns the state it keeps, not the parameters: `dispose()`
 * frees the state, and the parameters stay the module's.
 */
export abstract class Optimizer<H extends HyperparameterSet<H> = Hyperparameters> {
  readonly #groups: readonly ParamGroup<H>[];
  readonly #parameters: readonly Parameter[];
  readonly #rules: Readonly<Record<keyof H, HyperparameterRule>>;
  #state = new Map<Parameter, State>();
  #steps = 0;
  // Bumped by every step and load that commits, so one composed before it
  // can tell that what it was composed from has changed.
  #generation = 0;
  #disposed = false;

  /**
   * An optimizer over `params`: parameters forming one group, or groups,
   * each with its own `params` and any hyperparameters that differ from
   * `options`. `defaults` and `rules` are the subclass's: every
   * hyperparameter it reads, its default, and what values it allows.
   *
   * Throws when there are no parameters, a parameter is disposed or appears
   * twice, a group names a hyperparameter the optimizer does not have, or a
   * value breaks its rule.
   */
  protected constructor(
    params: OptimizerParams<H>,
    options: HyperparameterOptions<H>,
    defaults: H,
    rules: Readonly<Record<keyof H, HyperparameterRule>>,
  ) {
    this.#rules = rules;
    const base = { ...defaults };
    for (const [name, value] of Object.entries(options ?? {})) {
      if (value === undefined) continue;
      this.#checkName('options', name);
      (base as Hyperparameters)[name] = value as Hyperparameter;
    }
    const groups: ParamGroup<H>[] = [];
    const seen = new Set<Parameter>();
    for (const init of normalize(params)) {
      const group = {} as Hyperparameters;
      for (const [name, value] of Object.entries(base)) group[name] = copy(value as Hyperparameter);
      for (const [name, value] of Object.entries(init)) {
        if (name === 'params' || value === undefined) continue;
        this.#checkName(`groups[${groups.length}]`, name);
        group[name] = copy(value as Hyperparameter);
      }
      const members: Parameter[] = [];
      for (const parameter of init.params) {
        if (!(parameter instanceof Parameter)) {
          throw new TypeError(
            `an optimizer updates Parameters (from fino:tensor/nn), not ${describeValue(parameter)}`,
          );
        }
        if (parameter.disposed) throw new Error(`${parameter} was disposed`);
        if (seen.has(parameter)) {
          throw new Error(`${parameter} appears more than once; give each parameter one group`);
        }
        seen.add(parameter);
        members.push(parameter);
      }
      Object.defineProperty(group, 'params', {
        value: Object.freeze(members),
        enumerable: true,
      });
      groups.push(group as ParamGroup<H>);
    }
    if (seen.size === 0) throw new Error('an optimizer needs at least one parameter');
    this.#groups = Object.freeze(groups);
    this.#parameters = Object.freeze([...seen]);
    this.#checkGroups();
  }

  /**
   * The parameter groups, in order. Assign a group's hyperparameters, such as
   * `group.lr`, between steps; its parameters are fixed.
   */
  get groups(): readonly ParamGroup<H>[] {
    return this.#groups;
  }

  /** Every parameter, once each, in group order: the order state dictionaries index. */
  parameters(): Parameter[] {
    return [...this.#parameters];
  }

  /**
   * Steps this optimizer has taken, counting those a loaded state dictionary
   * records. Every `step()` that commits counts, including one in which no
   * parameter had a gradient, so a schedule indexed by it follows the
   * training loop rather than which parameters happened to be updated.
   * Per-parameter update counts are in {@link stateDict}.
   */
  get steps(): number {
    return this.#steps;
  }

  /** Whether {@link dispose} has run. */
  get disposed(): boolean {
    return this.#disposed;
  }

  /**
   * Update every parameter that has a gradient, and return a promise that
   * resolves once they hold their new values.
   *
   * The update is composed now, synchronously: a disposed optimizer or
   * parameter, or a hyperparameter that breaks its rule, throws from this
   * call. The new values and state are then realized as one graph, with any
   * tensors in `options.with`, and only if that succeeds are they assigned.
   * Each new value is realized when it is assigned, so the parameter's
   * previous value and its gradient are disposed then: a step consumes the
   * gradients, and parameters start the next step without one.
   *
   * A parameter without a gradient is left alone and its state does not
   * advance. The promise rejects, changing nothing, if realizing fails, or if
   * a parameter or this optimizer's state was changed or disposed while the
   * step ran, as when two steps overlap and the first one finishes first.
   */
  step(options: StepOptions = {}): Promise<void> {
    this.#check();
    if (options === null || typeof options !== 'object') {
      throw new TypeError(`step takes an options object, not ${describeValue(options)}`);
    }
    const given: unknown = options.with ?? [];
    if (
      given === null ||
      typeof given !== 'object' ||
      typeof (given as Partial<Iterable<unknown>>)[Symbol.iterator] !== 'function'
    ) {
      throw new TypeError(
        `step({ with }) takes an iterable of tensors, not ${describeValue(given)}`,
      );
    }
    const also = [...(given as Iterable<Tensor>)];
    for (const tensor of also) {
      if (!(tensor instanceof Tensor)) {
        throw new TypeError(`step({ with }) takes tensors, not ${describeValue(tensor)}`);
      }
      Tensor.check(tensor);
    }
    this.#checkGroups();
    for (const parameter of this.#parameters) {
      if (parameter.disposed) throw new Error(`${parameter} was disposed`);
    }

    const pending: Pending[] = [];
    try {
      noGrad(() =>
        tidy(() => {
          for (const group of this.#groups) {
            for (const parameter of group.params) {
              const grad = parameter.grad;
              if (grad === null) continue;
              pending.push(this.#compose(parameter, grad, group));
            }
          }
        }),
      );
    } catch (error) {
      for (const entry of pending) release(entry.value, entry.state.buffers);
      throw error;
    }
    return this.#commit(this.#generation, pending, also);
  }

  /** Clear every parameter's gradient, disposing it, without taking a step. */
  zeroGrad(): void {
    this.#check();
    for (const parameter of this.#parameters) {
      if (!parameter.disposed) parameter.grad = null;
    }
  }

  /**
   * The optimizer's state: its step count, every group's hyperparameters and
   * parameter indices, and each updated parameter's step count and buffers.
   *
   * The buffers are borrowed, not copies: disposing one frees nothing, and
   * each stays valid until the next step or load replaces it. Save them, or
   * load them into another optimizer, before then.
   */
  stateDict(): OptimizerStateDict<H> {
    this.#check();
    const index = new Map(this.#parameters.map((parameter, i) => [parameter, i]));
    const groups = this.#groups.map((group) => {
      const saved = structuredClone(this.#hyperparameters(group)) as Hyperparameters;
      return { ...saved, params: group.params.map((parameter) => index.get(parameter)!) };
    }) as unknown as GroupStateDict<H>[];
    const state: Record<string, ParameterStateDict> = {};
    for (const [parameter, entry] of this.#state) {
      const buffers: Record<string, Tensor> = {};
      for (const [name, tensor] of Object.entries(entry.buffers)) {
        buffers[name] = Tensor.borrow(tensor);
      }
      state[index.get(parameter)!] = { step: entry.step, buffers };
    }
    return { steps: this.#steps, groups, state };
  }

  /**
   * Replace this optimizer's state with `state`, and return a promise that
   * resolves once it holds it.
   *
   * The load is atomic. Everything is checked first, synchronously, and any
   * problem throws a `StateDictError` from this call listing all of them:
   *
   * - the step count, and each per-parameter step count, must be whole
   *   numbers (at least 1 for a parameter);
   * - there must be as many groups, each with the same parameter indices,
   *   and exactly this optimizer's hyperparameters, each allowed by its rule;
   * - state may only name parameters by index, and its buffers must be all
   *   or none of those the group's update rule keeps, each a live tensor with
   *   its parameter's shape, dtype, and device.
   *
   * The buffers are then realized together, and the promise rejects if that
   * fails or this optimizer steps, loads, or is disposed while it runs.
   * Whether it throws or rejects, nothing has changed. Once it resolves, the
   * groups hold the loaded hyperparameters, and a parameter missing from
   * `state`, or whose entry has none of the buffers its rule keeps, starts
   * afresh: its next update is its first, with no buffers and a step count of
   * 1. Each loaded buffer shares its source's storage, so the caller may
   * dispose what it passed. Nothing is cast or moved.
   */
  loadStateDict(state: OptimizerStateDict<H>): Promise<void> {
    this.#check();
    if (state === null || typeof state !== 'object') {
      throw new TypeError(
        `an optimizer state dictionary is an object, not ${describeValue(state)}`,
      );
    }
    const problems: StateDictProblem[] = [];
    const value = (key: string, actual: unknown, expected: string) =>
      problems.push({ key, kind: 'value', actual: describeValue(actual), expected });

    if (!isCount(state.steps, 0)) value('steps', state.steps, 'a whole number of at least 0');

    const loaded: (Hyperparameters | undefined)[] = [];
    const groups: unknown = state.groups;
    if (!Array.isArray(groups)) {
      value('groups', groups, 'an array of parameter groups');
    } else {
      const index = new Map(this.#parameters.map((parameter, i) => [parameter, i]));
      this.#groups.forEach((group, g) => {
        if (g >= groups.length) {
          problems.push({ key: `groups.${g}`, kind: 'missing' });
          return;
        }
        loaded[g] = this.#checkGroup(`groups.${g}`, groups[g], group, index, problems);
      });
      for (let g = this.#groups.length; g < groups.length; g++) {
        problems.push({ key: `groups.${g}`, kind: 'unexpected' });
      }
    }

    const entries = new Map<Parameter, { step: number; sources: Record<string, Tensor> }>();
    const saved: unknown = state.state;
    if (saved === null || typeof saved !== 'object') {
      value('state', saved, 'an object of per-parameter state');
    } else {
      for (const [key, entry] of Object.entries(saved)) {
        const i = Number(key);
        const parameter = String(i) === key ? this.#parameters[i] : undefined;
        if (parameter === undefined) {
          problems.push({ key: `state.${key}`, kind: 'unexpected' });
          continue;
        }
        const g = this.#groups.findIndex((group) => group.params.includes(parameter));
        const hyper = loaded[g] ?? this.#hyperparameters(this.#groups[g]!);
        const checked = this.#checkEntry(`state.${key}`, entry, parameter, hyper, problems);
        if (checked) entries.set(parameter, checked);
      }
    }
    if (problems.length > 0) throw new StateDictError(problems, 'optimizer');
    return this.#load(state.steps, loaded, entries);
  }

  /**
   * Dispose every tensor of state this optimizer keeps. The parameters are
   * not the optimizer's and are left as they are. Further use throws, and a
   * step or load still running rejects; disposing again does nothing.
   */
  dispose(): void {
    if (this.#disposed) return;
    this.#disposed = true;
    for (const entry of this.#state.values()) release(null, entry.buffers);
    this.#state.clear();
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
   * Compose `parameter`'s next value and state from its current `value`, its
   * gradient `grad`, the buffers the previous update kept, the 1-based
   * number of this update `step`, and its group's hyperparameters `group`.
   *
   * `state` holds exactly {@link stateNames} of `group`, or is `null`: before
   * the parameter's first update, and whenever the kept state lacks any of
   * those buffers (a load that left them out, or a hyperparameter change that
   * needs one not kept yet). A `null` state also restarts `step` at 1, so a
   * rule never sees a partial set of buffers or a step count they do not
   * match.
   *
   * It runs inside `noGrad` and a `tidy`, so it composes freely: the base
   * keeps what it returns and disposes the rest. It must not dispose `value`,
   * `grad`, or `state`, and may return any of them (or views of them) as
   * buffers. The value it returns must match `value`'s shape, dtype, and
   * device; the buffers must be exactly {@link stateNames} of `group`, each
   * matching too.
   */
  protected abstract update(
    value: Tensor,
    grad: Tensor,
    state: Readonly<Record<string, Tensor>> | null,
    step: number,
    group: Readonly<H>,
  ): Update;

  /** The names of the buffers {@link update} keeps under `group`'s hyperparameters. */
  protected abstract stateNames(group: Readonly<H>): readonly string[];

  /**
   * Why `group`'s hyperparameters cannot be used together, or `null` when
   * they can. Each one has already passed its own rule; override this for
   * rules that span several, such as SGD's Nesterov momentum needing
   * momentum. It is checked when the optimizer is made, on every step, and
   * on every load.
   */
  protected validate(_group: Readonly<H>): string | null {
    return null;
  }

  #compose(parameter: Parameter, grad: Tensor, group: ParamGroup<H>): Pending {
    const before = parameter.value;
    const hyper = this.#hyperparameters(group);
    const names = this.stateNames(hyper);
    // A rule sees all of the buffers it keeps or none: state that lacks any
    // (none kept yet, or a load that left them out) starts the rule afresh,
    // step count included, so a bias correction never pairs a late step with
    // fresh moments.
    const stored = this.#state.get(parameter);
    const covered = stored !== undefined && names.every((name) => name in stored.buffers);
    const previous: Record<string, Tensor> | null = covered ? {} : null;
    if (previous) for (const name of names) previous[name] = stored!.buffers[name]!;
    const step = (covered ? stored!.step : 0) + 1;
    const { value, buffers } = this.update(before, grad, previous, step, hyper);
    // Own everything before checking, so a refused update releases what it
    // made and never what it returned (which may be the value or gradient).
    const kept: Record<string, Tensor> = {};
    let owned: Tensor | null = null;
    try {
      for (const [name, tensor] of Object.entries(buffers ?? {})) kept[name] = own(tensor);
      owned = own(value);
    } catch (error) {
      release(null, kept);
      throw error;
    }
    const entry: Pending = { parameter, before, value: owned, state: { step, buffers: kept } };
    const problems = [mismatch('value', parameter, value)];
    for (const name of names) {
      problems.push(
        name in kept ? mismatch(name, parameter, kept[name]) : { key: name, kind: 'missing' },
      );
    }
    for (const name of Object.keys(kept)) {
      if (!names.includes(name)) problems.push({ key: name, kind: 'unexpected' });
    }
    const problem = problems.find((found) => found !== null);
    if (problem) {
      release(entry.value, kept);
      throw new TypeError(
        `${this.constructor.name}.update returned a ${problem.key} that does not fit ` +
          `${parameter}: ${problem.kind}${problem.actual ? ` ${problem.actual}` : ''}`,
      );
    }
    return entry;
  }

  async #commit(generation: number, pending: Pending[], also: Tensor[]): Promise<void> {
    const targets = pending.flatMap((entry) => [
      entry.value,
      ...Object.values(entry.state.buffers),
    ]);
    try {
      await realize(...targets, ...also);
      if (
        this.#disposed ||
        this.#generation !== generation ||
        pending.some((entry) => entry.parameter.disposed || entry.parameter.value !== entry.before)
      ) {
        throw new Error(
          'a parameter or the optimizer changed or was disposed while the step ran; nothing was updated',
        );
      }
    } catch (error) {
      for (const entry of pending) release(entry.value, entry.state.buffers);
      throw error;
    }
    this.#generation++;
    this.#steps++;
    for (const { parameter, value, state } of pending) {
      // The parameter takes its own view of the realized value, which is
      // realized at once, so the value it replaced and its gradient go now.
      parameter.value = value;
      value.dispose();
      this.#replace(parameter, state);
    }
  }

  async #load(
    steps: number,
    groups: readonly (Hyperparameters | undefined)[],
    entries: ReadonlyMap<Parameter, { step: number; sources: Record<string, Tensor> }>,
  ): Promise<void> {
    const generation = this.#generation;
    const views = new Map<Parameter, State>();
    for (const [parameter, { step, sources }] of entries) {
      const buffers: Record<string, Tensor> = {};
      for (const [name, source] of Object.entries(sources)) buffers[name] = keep(source.detach());
      views.set(parameter, { step, buffers });
    }
    try {
      await realize(...[...views.values()].flatMap((entry) => Object.values(entry.buffers)));
      if (this.#disposed || this.#generation !== generation) {
        throw new Error(
          'the optimizer stepped, loaded, or was disposed while the state dictionary loaded; nothing was loaded',
        );
      }
    } catch (error) {
      for (const entry of views.values()) release(null, entry.buffers);
      throw error;
    }
    this.#generation++;
    this.#steps = steps;
    this.#groups.forEach((group, g) => {
      for (const [name, value] of Object.entries(groups[g]!)) {
        (group as unknown as Hyperparameters)[name] = copy(value);
      }
    });
    for (const parameter of this.#parameters) {
      const entry = views.get(parameter);
      if (entry) this.#replace(parameter, entry);
      else this.#replace(parameter, null);
    }
  }

  #replace(parameter: Parameter, state: State | null): void {
    const previous = this.#state.get(parameter);
    if (previous) release(null, previous.buffers);
    if (state === null) this.#state.delete(parameter);
    else this.#state.set(parameter, state);
  }

  /** Check a saved group against `group`, returning its hyperparameters when they are all valid. */
  #checkGroup(
    key: string,
    saved: unknown,
    group: ParamGroup<H>,
    index: ReadonlyMap<Parameter, number>,
    problems: StateDictProblem[],
  ): Hyperparameters | undefined {
    if (saved === null || typeof saved !== 'object') {
      problems.push({
        key,
        kind: 'value',
        actual: describeValue(saved),
        expected: 'a parameter group',
      });
      return undefined;
    }
    const record = saved as Record<string, unknown>;
    const want = group.params.map((parameter) => index.get(parameter)!);
    const got = record.params;
    if (
      !Array.isArray(got) ||
      got.length !== want.length ||
      got.some((value, i) => value !== want[i])
    ) {
      problems.push({
        key: `${key}.params`,
        kind: 'value',
        actual: describeValue(got),
        expected: `[${want.join(', ')}], this group's parameter indices`,
      });
    }
    const out: Hyperparameters = {};
    let valid = true;
    for (const [name, rule] of Object.entries(this.#rules) as [string, HyperparameterRule][]) {
      if (!(name in record)) {
        problems.push({ key: `${key}.${name}`, kind: 'missing' });
        valid = false;
      } else if (!rule.test(record[name])) {
        problems.push({
          key: `${key}.${name}`,
          kind: 'value',
          actual: describeValue(record[name]),
          expected: rule.describe,
        });
        valid = false;
      } else {
        out[name] = record[name] as Hyperparameter;
      }
    }
    for (const name of Object.keys(record)) {
      if (name !== 'params' && !(name in this.#rules)) {
        problems.push({ key: `${key}.${name}`, kind: 'unexpected' });
      }
    }
    if (!valid) return undefined;
    const reason = this.validate(out as H);
    if (reason !== null) {
      problems.push({ key, kind: 'value', actual: 'its hyperparameters', expected: reason });
      return undefined;
    }
    return out;
  }

  /** Check one parameter's saved state, returning it when it fits. */
  #checkEntry(
    key: string,
    entry: unknown,
    parameter: Parameter,
    hyper: Readonly<Hyperparameters>,
    problems: StateDictProblem[],
  ): { step: number; sources: Record<string, Tensor> } | undefined {
    const before = problems.length;
    if (entry === null || typeof entry !== 'object') {
      problems.push({
        key,
        kind: 'value',
        actual: describeValue(entry),
        expected: "a parameter's state",
      });
      return undefined;
    }
    const { step, buffers } = entry as { step?: unknown; buffers?: unknown };
    if (!isCount(step, 1)) {
      problems.push({
        key: `${key}.step`,
        kind: 'value',
        actual: describeValue(step),
        expected: 'a whole number of at least 1',
      });
    }
    if (buffers === null || typeof buffers !== 'object') {
      problems.push({
        key: `${key}.buffers`,
        kind: 'value',
        actual: describeValue(buffers),
        expected: 'an object of tensors',
      });
      return undefined;
    }
    const names = this.stateNames(hyper as H);
    const sources = buffers as Record<string, unknown>;
    const present = Object.keys(sources);
    for (const name of present) {
      if (!names.includes(name)) {
        problems.push({ key: `${key}.buffers.${name}`, kind: 'unexpected' });
        continue;
      }
      const problem = mismatch(`${key}.buffers.${name}`, parameter, sources[name]);
      if (problem) problems.push(problem);
    }
    // All or none: a parameter without buffers starts its update rule afresh.
    if (present.some((name) => names.includes(name))) {
      for (const name of names) {
        if (!(name in sources)) problems.push({ key: `${key}.buffers.${name}`, kind: 'missing' });
      }
    }
    if (problems.length > before) return undefined;
    return { step: step as number, sources: sources as Record<string, Tensor> };
  }

  #hyperparameters(group: ParamGroup<H>): H {
    const out = {} as Hyperparameters;
    const values = group as unknown as Hyperparameters;
    for (const name of Object.keys(this.#rules)) out[name] = values[name]!;
    return out as H;
  }

  #checkGroups(): void {
    this.#groups.forEach((group, g) => {
      const values = group as unknown as Hyperparameters;
      for (const [name, rule] of Object.entries(this.#rules) as [string, HyperparameterRule][]) {
        if (!rule.test(values[name])) {
          throw new RangeError(
            `groups[${g}].${name} must be ${rule.describe}, not ${describeValue(values[name])}`,
          );
        }
      }
      const reason = this.validate(this.#hyperparameters(group));
      if (reason !== null) throw new RangeError(`groups[${g}]: ${reason}`);
    });
  }

  #checkName(where: string, name: string): void {
    if (!(name in this.#rules)) {
      throw new TypeError(
        `${where} names '${name}', which ${this.constructor.name} does not have; ` +
          `its hyperparameters are ${Object.keys(this.#rules).join(', ')}`,
      );
    }
  }

  #check(): void {
    if (this.#disposed) throw new Error(`${this.constructor.name} was disposed and cannot be used`);
  }
}

/** Every group in `params`, or one group holding them all when they are parameters. */
function normalize<H extends HyperparameterSet<H>>(
  params: OptimizerParams<H>,
): ParamGroupInit<H>[] {
  if (params === null || typeof params !== 'object' || !(Symbol.iterator in params)) {
    throw new TypeError(
      `an optimizer takes parameters or parameter groups, not ${describeValue(params)}`,
    );
  }
  const items = [...(params as Iterable<unknown>)];
  if (items.every((item) => item instanceof Parameter)) {
    return [{ params: items as Parameter[] } as unknown as ParamGroupInit<H>];
  }
  return items.map((item, g) => {
    if (item instanceof Tensor) {
      throw new TypeError(
        `an optimizer updates Parameters (from fino:tensor/nn), not ${describeValue(item)}`,
      );
    }
    const group = item as { params?: unknown } | null;
    if (
      item instanceof Parameter ||
      group === null ||
      typeof group !== 'object' ||
      group.params === null ||
      typeof group.params !== 'object' ||
      !(Symbol.iterator in group.params)
    ) {
      throw new TypeError(
        `groups[${g}] must be a parameter group with iterable params; ` +
          'pass either parameters or groups, not both',
      );
    }
    return item as ParamGroupInit<H>;
  });
}

/** Keep `tensor` past every `tidy`, as a handle of its own when it is borrowed or shared. */
function own(tensor: Tensor): Tensor {
  if (!(tensor instanceof Tensor)) {
    throw new TypeError(`an update returns tensors, not ${describeValue(tensor)}`);
  }
  Tensor.check(tensor);
  // A fresh handle, so returning the gradient or a previous buffer as it is
  // never hands the optimizer a tensor something else disposes.
  return keep(tensor.detach());
}

function release(value: Tensor | null, buffers: Readonly<Record<string, Tensor>>): void {
  value?.dispose();
  for (const tensor of Object.values(buffers)) tensor.dispose();
}

function isCount(value: unknown, min: number): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= min;
}

function describeValue(value: unknown): string {
  if (value instanceof Tensor) {
    return `a tensor ${formatShape(value.shape)} ${value.dtype} on ${formatDevice(value.device)}`;
  }
  if (Array.isArray(value)) return `[${value.map(describeValue).join(', ')}]`;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (value === null) return 'null';
  return typeof value;
}

/** A group's own copy of a hyperparameter, so no array is shared or mutated in place. */
function copy(value: Hyperparameter): Hyperparameter {
  return Array.isArray(value) ? (Object.freeze([...value]) as unknown as Hyperparameter) : value;
}
