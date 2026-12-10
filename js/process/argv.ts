/**
 * fino:process/argv - config-based argv parser with nested command execution.
 *
 * This module builds small command-line interfaces from plain configuration
 * objects. A `Command` describes its options, positional arguments, subcommands,
 * and handler. Calling `parse(argv)` walks the command tree, coerces values,
 * applies defaults, validates required inputs, and then runs the handler for
 * the final command in the chain.
 *
 * The parser is intentionally focused on process argument arrays, not shell
 * strings. Pass an already-tokenized `argv` array such as `process.argv.slice(2)`;
 * shell quoting and environment expansion are expected to have happened before
 * the parser receives the values.
 *
 * Supported option forms are `--long`, `--long=value`, `--no-long` for boolean
 * long options, `-s`, grouped boolean short flags such as `-abc`, and short
 * options with inline or following values such as `-p8080` or `-p 8080`.
 * Multiple long or short aliases may be declared in `flags`; the first long
 * name becomes the option key. Boolean options default to `false`, non-boolean
 * options default to `undefined`, and `multiple` options collect values in
 * arrays. A literal `--` stops option parsing. `--help` returns the generated
 * help text for the command being parsed instead of running its handler.
 *
 * Subcommands can have their own options and positionals. The command handler
 * receives a `CommandContext` containing the selected command, root and parent
 * invocations, parsed named arguments, option values, positional values, the
 * full invocation chain, and a `PromptSession`. Defaults may be functions, so a
 * command can compute context-sensitive defaults or prompt for missing values
 * before required-option validation runs.
 *
 * ## Examples
 *
 * ```ts no_run
 * import { Command } from 'fino:process/argv';
 *
 * const cli = new Command({
 *   name: 'deploy',
 *   description: 'Deploy an application release.',
 *   options: [
 *     { flags: '--env, -e', type: 'string', required: true },
 *     { flags: '--dry-run, -n', type: 'boolean' },
 *     { flags: '--tag, -t', type: 'string', multiple: true },
 *   ],
 *   positionals: [
 *     { name: 'service', required: true },
 *   ],
 *   run(ctx) {
 *     return {
 *       service: ctx.args.service,
 *       environment: ctx.options.env,
 *       dryRun: ctx.options['dry-run'],
 *       tags: ctx.options.tag,
 *     };
 *   },
 * });
 *
 * const result = cli.parse(['--env=prod', '-nt', 'blue', 'api']);
 * ```
 *
 * ```ts no_run
 * import { Command } from 'fino:process/argv';
 *
 * const cli = new Command({
 *   name: 'tool',
 *   commands: [
 *     {
 *       name: 'user',
 *       commands: [
 *         {
 *           name: 'create',
 *           positionals: [{ name: 'email', required: true }],
 *           options: [{ flags: '--admin, -a', type: 'boolean' }],
 *           run(ctx) {
 *             return `creating ${ctx.args.email}`;
 *           },
 *         },
 *       ],
 *     },
 *   ],
 * });
 *
 * cli.parse(['user', 'create', '--admin', 'me@example.com']);
 * ```
 *
 * This parser follows common POSIX/GNU command-line conventions, but it is not
 * a complete clone of any specific CLI framework.
 *
 * Useful references:
 *   - POSIX Utility Syntax Guidelines:
 *     https://pubs.opengroup.org/onlinepubs/9699919799/basedefs/V1_chap12.html
 *   - GNU option conventions:
 *     https://www.gnu.org/prep/standards/html_node/Command_002dLine-Interfaces.html
 */
import { createDefaultPrompt, PromptSession } from '../tty/prompt.ts';
import {
  formatCommandHelp,
  formatCommandUsage,
  formatOption,
  formatPath,
} from '../internal/process/argv-format.ts';

type OptionDefault =
  | boolean
  | string
  | number
  | Array<string | number>
  | ((
      ctx: CommandContext,
    ) =>
      | boolean
      | string
      | number
      | Array<string | number>
      | Promise<boolean | string | number | Array<string | number>>);

function isPromiseLike(value: unknown): value is Promise<unknown> {
  return (
    value !== null &&
    typeof value === 'object' &&
    typeof (value as Promise<unknown>).then === 'function'
  );
}

function cloneDefault(value: boolean | string | number | Array<string | number>) {
  return Array.isArray(value) ? [...value] : value;
}

function coerceScalarValue(
  type: 'boolean' | 'string' | 'number',
  raw: string,
  path: string,
  label: string,
): boolean | string | number {
  if (type === 'boolean') {
    if (raw === 'true') return true;
    if (raw === 'false') return false;
    throw new Error(`Invalid value "${raw}" for ${label} on ${path}`);
  }
  if (type === 'number') {
    const value = Number(raw);
    if (!Number.isFinite(value)) throw new Error(`Invalid value "${raw}" for ${label} on ${path}`);
    return value;
  }
  return raw;
}

function validateChoice(
  value: string | number | boolean,
  raw: string,
  choices: Array<string | number> | undefined,
  path: string,
  label: string,
): void {
  if (choices === undefined) return;
  for (const choice of choices) {
    if (Object.is(choice, value)) return;
  }
  throw new Error(`Invalid choice "${raw}" for ${label} on ${path}`);
}

function parseFlags(flags: string): {
  longNames: string[];
  shortNames: string[];
} {
  const longNames: string[] = [];
  const shortNames: string[] = [];
  for (const part of flags.split(',')) {
    const flag = part.trim();
    if (flag.startsWith('--')) {
      const name = flag.slice(2).trim();
      if (name.length === 0) throw new Error(`Invalid long option "${flags}"`);
      longNames.push(name);
    } else if (flag.startsWith('-')) {
      const name = flag.slice(1).trim();
      if (name.length !== 1) throw new Error(`Invalid short option "${flags}"`);
      shortNames.push(name);
    } else {
      throw new Error(`Invalid option flags "${flags}"`);
    }
  }
  if (longNames.length === 0 && shortNames.length === 0) {
    throw new Error(`Invalid option flags "${flags}"`);
  }
  return { longNames, shortNames };
}

/**
 * Configuration object used to construct a command tree.
 *
 * ```ts no_run
 * import { Command, type CommandConfig } from 'fino:process/argv';
 *
 * const config: CommandConfig = { name: 'tool', run: () => 'ok' };
 * const command = new Command(config);
 * ```
 */
export interface CommandConfig {
  /**
   * Command name used in help text and subcommand matching.
   *
   * Root commands may omit a name. Subcommands must provide one or construction
   * throws when they are registered.
   *
   * ```ts no_run
   * import type { CommandConfig } from 'fino:process/argv';
   *
   * const config: CommandConfig = { name: 'deploy' };
   * ```
   */
  name?: string;
  /**
   * Human-readable command description shown by `help()`.
   *
   * When omitted, help output contains only usage, options, arguments, and
   * subcommands.
   *
   * ```ts no_run
   * import type { CommandConfig } from 'fino:process/argv';
   *
   * const config: CommandConfig = { description: 'Deploy a service.' };
   * ```
   */
  description?: string;
  /**
   * Whether unknown options should be treated as positionals.
   *
   * Defaults to `false`. When `false`, parsing an unknown `--long` or `-s`
   * option throws for the current command.
   *
   * ```ts no_run
   * import type { CommandConfig } from 'fino:process/argv';
   *
   * const config: CommandConfig = { allowUnknown: true };
   * ```
   */
  allowUnknown?: boolean;
  /**
   * Whether option parsing should stop after the first positional token.
   *
   * Defaults to `false`. Set this for commands like script runners where every
   * token after the script path belongs to the script, even if it looks like an
   * option recognized by the runner itself.
   */
  stopOptionsAfterPositionals?: boolean;
  /**
   * Whether `--help` should be consumed by this command.
   *
   * Defaults to `true`. Set this to `false` for dispatcher commands that need
   * to forward `--help` to another parser through a positional passthrough.
   *
   * ```ts no_run
   * import type { CommandConfig } from 'fino:process/argv';
   *
   * const config: CommandConfig = { allowHelp: false, allowUnknown: true };
   * ```
   */
  allowHelp?: boolean;
  /**
   * Handler invoked after parsing and validation.
   *
   * If omitted, the command returns its help text. The handler may return any
   * value or a promise.
   *
   * ```ts no_run
   * import type { CommandConfig } from 'fino:process/argv';
   *
   * const config: CommandConfig = { run: (ctx) => ctx.options };
   * ```
   */
  run?: (ctx: CommandContext) => unknown;
  /**
   * Handler invoked when argv parsing fails while this command is the deepest
   * one reached, for example on an unknown option or a missing positional.
   *
   * Its return value becomes `parse()`'s result, so it usually reports the
   * error in the command's own output format and then rethrows it. Without a
   * handler the error propagates unchanged.
   *
   * ```ts no_run
   * import type { CommandConfig } from 'fino:process/argv';
   *
   * const config: CommandConfig = {
   *   onParseError(error) {
   *     console.log(JSON.stringify({ ok: false, error: String(error) }));
   *     throw error;
   *   },
   * };
   * ```
   */
  onParseError?: (error: unknown) => unknown;
  /**
   * Option definitions for this command.
   *
   * Options are scoped to the command where they are declared. Parent and child
   * command options are stored on their respective invocation nodes.
   *
   * ```ts no_run
   * import type { CommandConfig } from 'fino:process/argv';
   *
   * const config: CommandConfig = {
   *   options: [{ flags: '--verbose, -v', type: 'boolean' }],
   * };
   * ```
   */
  options?: OptionConfig[];
  /**
   * Positional argument definitions for this command.
   *
   * Values are coerced in declaration order. At most one `multiple` positional
   * is allowed, and it must be declared last.
   *
   * ```ts no_run
   * import type { CommandConfig } from 'fino:process/argv';
   *
   * const config: CommandConfig = {
   *   positionals: [{ name: 'service', required: true }],
   * };
   * ```
   */
  positionals?: PositionalConfig[];
  /**
   * Nested subcommands.
   *
   * Each subcommand may be a `Command` instance or a config object. Duplicate
   * child names throw during construction.
   *
   * ```ts no_run
   * import type { CommandConfig } from 'fino:process/argv';
   *
   * const config: CommandConfig = {
   *   commands: [{ name: 'init', run: () => 'created' }],
   * };
   * ```
   */
  commands?: Array<Command | CommandConfig>;
}

/**
 * Command-line option definition, including flags, type, multiplicity, and defaults.
 *
 * ```ts no_run
 * import type { OptionConfig } from 'fino:process/argv';
 *
 * const option: OptionConfig = { flags: '--port, -p', type: 'number' };
 * ```
 */
export interface OptionConfig {
  /**
   * Comma-separated long and/or short flags.
   *
   * Long flags start with `--`; short flags start with `-` and must be one
   * character. Multiple aliases are accepted. At least one valid flag is
   * required, and the first long flag becomes the option key when present.
   *
   * ```ts no_run
   * import type { OptionConfig } from 'fino:process/argv';
   *
   * const option: OptionConfig = { flags: '--env, -e', type: 'string' };
   * ```
   */
  flags: string;
  /**
   * Scalar type used for value coercion.
   *
   * Defaults to `boolean`. Number coercion rejects non-finite values.
   *
   * ```ts no_run
   * import type { OptionConfig } from 'fino:process/argv';
   *
   * const option: OptionConfig = { flags: '--retries', type: 'number' };
   * ```
   */
  type?: 'boolean' | 'string' | 'number';
  /**
   * Value used when a non-boolean long option is present without `=<value>`.
   *
   * This creates an optional inline value. The implicit form never consumes
   * the following argument, so positional input remains unambiguous. For
   * example, `--coverage` can select a default path while
   * `--coverage=reports/unit.json` selects a custom path. This is not supported
   * for boolean or short options.
   *
   * ```ts no_run
   * import type { OptionConfig } from 'fino:process/argv';
   *
   * const option: OptionConfig = {
   *   flags: '--coverage',
   *   type: 'string',
   *   implicitValue: 'coverage/coverage.json',
   * };
   * ```
   */
  implicitValue?: string | number;
  /**
   * Allowed values after scalar type coercion.
   *
   * String choices compare with string values and number choices compare with
   * numeric values. Invalid values throw during parsing.
   *
   * ```ts no_run
   * import type { OptionConfig } from 'fino:process/argv';
   *
   * const option: OptionConfig = { flags: '--env', type: 'string', choices: ['dev', 'prod'] };
   * ```
   */
  choices?: Array<string | number>;
  /**
   * Whether the option may be provided multiple times.
   *
   * Defaults to `false`. Multiple options collect values into an array, with an
   * empty array as the default when no explicit default is supplied.
   *
   * ```ts no_run
   * import type { OptionConfig } from 'fino:process/argv';
   *
   * const option: OptionConfig = { flags: '--tag, -t', type: 'string', multiple: true };
   * ```
   */
  multiple?: boolean;
  /**
   * Whether the option must be provided or resolved by a default.
   *
   * Defaults to `false`. Required validation runs after default functions have
   * resolved.
   *
   * ```ts no_run
   * import type { OptionConfig } from 'fino:process/argv';
   *
   * const option: OptionConfig = { flags: '--env', type: 'string', required: true };
   * ```
   */
  required?: boolean;
  /**
   * Description shown in generated help output.
   *
   * Omitted descriptions leave the help row without trailing explanatory text.
   *
   * ```ts no_run
   * import type { OptionConfig } from 'fino:process/argv';
   *
   * const option: OptionConfig = { flags: '--env', description: 'Deployment environment.' };
   * ```
   */
  description?: string;
  /**
   * Default value or function used when the option is not provided.
   *
   * Function defaults receive the current command context and may return a
   * promise. Array defaults are cloned before use.
   *
   * ```ts no_run
   * import type { OptionConfig } from 'fino:process/argv';
   *
   * const option: OptionConfig = { flags: '--env', type: 'string', default: 'dev' };
   * ```
   */
  default?: OptionDefault;
}

/**
 * Positional argument definition for a command.
 *
 * ```ts no_run
 * import type { PositionalConfig } from 'fino:process/argv';
 *
 * const positional: PositionalConfig = { name: 'file', required: true };
 * ```
 */
export interface PositionalConfig {
  /**
   * Positional argument name.
   *
   * Names must be non-empty. Parsed values are exposed as `ctx.args[name]`.
   *
   * ```ts no_run
   * import type { PositionalConfig } from 'fino:process/argv';
   *
   * const positional: PositionalConfig = { name: 'service' };
   * ```
   */
  name: string;
  /**
   * Scalar type used for value coercion.
   *
   * Defaults to `string`. Number coercion rejects non-finite values.
   *
   * ```ts no_run
   * import type { PositionalConfig } from 'fino:process/argv';
   *
   * const positional: PositionalConfig = { name: 'count', type: 'number' };
   * ```
   */
  type?: 'string' | 'number';
  /**
   * Allowed values after positional type coercion.
   *
   * ```ts no_run
   * import type { PositionalConfig } from 'fino:process/argv';
   *
   * const positional: PositionalConfig = { name: 'target', choices: ['api', 'worker'] };
   * ```
   */
  choices?: Array<string | number>;
  /**
   * Whether a value is required.
   *
   * Defaults to `false`. Missing required positionals throw unless parsing is
   * still descending into a subcommand.
   *
   * ```ts no_run
   * import type { PositionalConfig } from 'fino:process/argv';
   *
   * const positional: PositionalConfig = { name: 'file', required: true };
   * ```
   */
  required?: boolean;
  /**
   * Whether this positional consumes all remaining positional values.
   *
   * Defaults to `false`. Only one multiple positional is allowed and it must be
   * the final positional definition.
   *
   * ```ts no_run
   * import type { PositionalConfig } from 'fino:process/argv';
   *
   * const positional: PositionalConfig = { name: 'files', multiple: true };
   * ```
   */
  multiple?: boolean;
  /**
   * Description shown in generated help output.
   *
   * ```ts no_run
   * import type { PositionalConfig } from 'fino:process/argv';
   *
   * const positional: PositionalConfig = { name: 'file', description: 'File to read.' };
   * ```
   */
  description?: string;
}

/**
 * Runtime context passed to a command handler.
 *
 * ```ts no_run
 * import { Command, type CommandContext } from 'fino:process/argv';
 *
 * const cli = new Command({
 *   run(ctx: CommandContext) {
 *     return ctx.path.join(' ');
 *   },
 * });
 * ```
 */
export interface CommandContext {
  /**
   * Final command whose handler is running.
   *
   * ```ts no_run
   * import type { CommandContext } from 'fino:process/argv';
   *
   * function run(ctx: CommandContext) {
   *   return ctx.command.name;
   * }
   * ```
   */
  command: Command;
  /**
   * Invocation node for the final command.
   *
   * This contains parsed values scoped to the selected command only.
   *
   * ```ts no_run
   * import type { CommandContext } from 'fino:process/argv';
   *
   * function run(ctx: CommandContext) {
   *   return ctx.invocation.options;
   * }
   * ```
   */
  invocation: CommandInvocation;
  /**
   * Parent invocation, or `null` for the root command.
   *
   * ```ts no_run
   * import type { CommandContext } from 'fino:process/argv';
   *
   * function run(ctx: CommandContext) {
   *   return ctx.parent?.name ?? 'root';
   * }
   * ```
   */
  parent: CommandInvocation | null;
  /**
   * Root invocation for the parsed command chain.
   *
   * ```ts no_run
   * import type { CommandContext } from 'fino:process/argv';
   *
   * function run(ctx: CommandContext) {
   *   return ctx.root.args;
   * }
   * ```
   */
  root: CommandInvocation;
  /**
   * Selected command path as an array of command names.
   *
   * Unnamed root commands do not contribute a path segment.
   *
   * ```ts no_run
   * import type { CommandContext } from 'fino:process/argv';
   *
   * function run(ctx: CommandContext) {
   *   return ctx.path.join(':');
   * }
   * ```
   */
  path: string[];
  /**
   * Parsed named positional values for the final command.
   *
   * Missing optional positionals are present with `undefined` values. Variadic
   * positionals are arrays.
   *
   * ```ts no_run
   * import type { CommandContext } from 'fino:process/argv';
   *
   * function run(ctx: CommandContext) {
   *   return ctx.args.service;
   * }
   * ```
   */
  args: Record<string, unknown>;
  /**
   * Parsed option values for the final command.
   *
   * Boolean options default to `false`, non-boolean options default to
   * `undefined`, and multiple options default to arrays.
   *
   * ```ts no_run
   * import type { CommandContext } from 'fino:process/argv';
   *
   * function run(ctx: CommandContext) {
   *   return ctx.options.verbose;
   * }
   * ```
   */
  options: Record<string, unknown>;
  /**
   * Positional values for the final command in declaration/order form.
   *
   * Extra positionals accepted through `allowUnknown` are appended after named
   * positional values.
   *
   * ```ts no_run
   * import type { CommandContext } from 'fino:process/argv';
   *
   * function run(ctx: CommandContext) {
   *   return ctx.positionals.length;
   * }
   * ```
   */
  positionals: unknown[];
  /**
   * Invocation chain from root to final command.
   *
   * Use this to inspect parent command options in nested CLIs.
   *
   * ```ts no_run
   * import type { CommandContext } from 'fino:process/argv';
   *
   * function run(ctx: CommandContext) {
   *   return ctx.chain.map((item) => item.name);
   * }
   * ```
   */
  chain: CommandInvocation[];
  /**
   * Prompt session available to handlers and default functions.
   *
   * Defaults to `createDefaultPrompt()` unless a prompt is supplied to
   * `Command.parse()`.
   *
   * ```ts no_run
   * import type { CommandContext } from 'fino:process/argv';
   *
   * async function run(ctx: CommandContext) {
   *   return ctx.prompt;
   * }
   * ```
   */
  prompt: PromptSession;
  /**
   * Set of option keys explicitly provided for the final command.
   *
   * Defaults do not add keys to this set.
   *
   * ```ts no_run
   * import type { CommandContext } from 'fino:process/argv';
   *
   * function run(ctx: CommandContext) {
   *   return ctx.providedOptions.has('env');
   * }
   * ```
   */
  providedOptions: Set<string>;
  /**
   * Check whether an option key was explicitly provided.
   *
   * This is equivalent to `providedOptions.has(key)` for the final invocation.
   * It returns `false` for values supplied by defaults.
   *
   * ```ts no_run
   * import type { CommandContext } from 'fino:process/argv';
   *
   * function run(ctx: CommandContext) {
   *   return ctx.optionProvided('dry-run');
   * }
   * ```
   */
  optionProvided(key: string): boolean;
}

class OptionSpec {
  readonly key: string;
  readonly longName: string | null;
  readonly shortName: string | null;
  readonly longNames: string[];
  readonly shortNames: string[];
  readonly type: 'boolean' | 'string' | 'number';
  readonly multiple: boolean;
  readonly required: boolean;
  readonly description: string | undefined;
  readonly default: OptionDefault | undefined;
  readonly choices: Array<string | number> | undefined;
  readonly implicitValue: string | number | undefined;

  constructor(config: OptionConfig, ownerPath: string) {
    const parsed = parseFlags(config.flags);
    this.key = parsed.longNames[0] ?? parsed.shortNames[0]!;
    this.longName = parsed.longNames[0] ?? null;
    this.shortName = parsed.shortNames[0] ?? null;
    this.longNames = parsed.longNames;
    this.shortNames = parsed.shortNames;
    this.type = config.type ?? 'boolean';
    this.multiple = config.multiple ?? false;
    this.required = config.required ?? false;
    this.description = config.description;
    this.default = config.default;
    this.choices = config.choices;
    this.implicitValue = config.implicitValue;
    if (this.implicitValue !== undefined) {
      if (this.type === 'boolean') {
        throw new Error('Boolean options cannot define an implicit value');
      }
      if (this.shortNames.length > 0) {
        throw new Error('Options with an implicit value cannot define a short flag');
      }
      this.coerce(String(this.implicitValue), ownerPath);
    }
  }

  get label(): string {
    return formatOption(this);
  }

  initialValue(): unknown {
    if (this.multiple) {
      return Array.isArray(this.default) ? [...this.default] : [];
    }
    if (this.default !== undefined && typeof this.default !== 'function') {
      return cloneDefault(this.default);
    }
    return this.type === 'boolean' ? false : undefined;
  }

  coerce(raw: string, path: string): boolean | string | number {
    const label = this.label;
    const value = coerceScalarValue(this.type, raw, path, label);
    validateChoice(value, raw, this.choices, path, label);
    return value;
  }

  assign(options: Record<string, unknown>, providedOptions: Set<string>, value: unknown): void {
    providedOptions.add(this.key);
    if (this.multiple) {
      const current = options[this.key];
      const items = Array.isArray(current) ? current : [];
      items.push(value as string | number);
      options[this.key] = items;
      return;
    }
    options[this.key] = value;
  }

  assertRequired(options: Record<string, unknown>, formattedPath: string): void {
    const value = options[this.key];
    const missing = this.multiple
      ? Array.isArray(value) && value.length === 0
      : value === undefined;
    if (this.required && missing) {
      throw new Error(`Missing required option "${this.label}" on ${formattedPath}`);
    }
  }
}

class PositionalSpec {
  readonly name: string;
  readonly type: 'string' | 'number';
  readonly choices: Array<string | number> | undefined;
  readonly required: boolean;
  readonly multiple: boolean;
  readonly description: string | undefined;

  constructor(config: PositionalConfig) {
    if (config.name.length === 0) throw new Error('Positional name must not be empty');
    this.name = config.name;
    this.type = config.type ?? 'string';
    this.choices = config.choices;
    this.required = config.required ?? false;
    this.multiple = config.multiple ?? false;
    this.description = config.description;
  }

  coerce(raw: string, path: string): string | number {
    const label = `positional "${this.name}"`;
    const value = coerceScalarValue(this.type, raw, path, label) as string | number;
    validateChoice(value, raw, this.choices, path, label);
    return value;
  }
}

class ParseCursor {
  readonly argv: string[];
  index = 0;
  /** The deepest command parsing has entered, whose handler reports a failure. */
  command: Command | undefined = undefined;

  constructor(argv: string[]) {
    this.argv = argv;
  }

  peek(): string | undefined {
    return this.argv[this.index];
  }

  takeValue(def: OptionSpec, formattedPath: string): string {
    if (this.index >= this.argv.length) {
      throw new Error(`Missing value for option "${def.label}" on ${formattedPath}`);
    }
    const value = this.argv[this.index++];
    if (value === undefined) {
      throw new Error(`Missing value for option "${def.label}" on ${formattedPath}`);
    }
    return value;
  }
}

interface ParsedNode {
  command: Command;
  args: Record<string, unknown>;
  options: Record<string, unknown>;
  positionals: unknown[];
  rawPositionals: string[];
  helpRequested: boolean;
  providedOptions: Set<string>;
}

interface FinalizeConfig {
  allowMissingPositionals: boolean;
}

/**
 * Parse-time dependencies for `Command.parse()`.
 */
export interface ParseOptions {
  prompt?: PromptSession;
}

/**
 * Parsed invocation node for one command in a nested command chain.
 *
 * Each node stores parsed values scoped to one command and points at its parent
 * invocation. Handlers usually receive these through `CommandContext`.
 *
 * ```ts no_run
 * import { CommandInvocation, Command } from 'fino:process/argv';
 *
 * const command = new Command({ name: 'root' });
 * const invocation = new CommandInvocation(command, null, {}, {}, [], new Set());
 * ```
 */
export class CommandInvocation {
  /**
   * Command represented by this invocation.
   *
   * ```ts no_run
   * import { Command, CommandInvocation } from 'fino:process/argv';
   *
   * const command = new Command({ name: 'tool' });
   * const invocation = new CommandInvocation(command, null, {}, {}, [], new Set());
   * console.log(invocation.command.name);
   * ```
   */
  command: Command;
  /**
   * Parent invocation, or `null` for the root.
   *
   * ```ts no_run
   * import { Command, CommandInvocation } from 'fino:process/argv';
   *
   * const root = new CommandInvocation(new Command({ name: 'tool' }), null, {}, {}, [], new Set());
   * const child = new CommandInvocation(new Command({ name: 'run' }), root, {}, {}, [], new Set());
   * console.log(child.parent?.name);
   * ```
   */
  parent: CommandInvocation | null;
  /**
   * Parsed named positionals for this command.
   *
   * ```ts no_run
   * import { Command, CommandInvocation } from 'fino:process/argv';
   *
   * const invocation = new CommandInvocation(new Command(), null, { file: 'a.txt' }, {}, ['a.txt'], new Set());
   * console.log(invocation.args.file);
   * ```
   */
  args: Record<string, unknown>;
  /**
   * Parsed options for this command.
   *
   * ```ts no_run
   * import { Command, CommandInvocation } from 'fino:process/argv';
   *
   * const invocation = new CommandInvocation(new Command(), null, {}, { verbose: true }, [], new Set(['verbose']));
   * console.log(invocation.options.verbose);
   * ```
   */
  options: Record<string, unknown>;
  /**
   * Parsed positional values for this command in order.
   *
   * ```ts no_run
   * import { Command, CommandInvocation } from 'fino:process/argv';
   *
   * const invocation = new CommandInvocation(new Command(), null, {}, {}, ['a.txt'], new Set());
   * console.log(invocation.positionals[0]);
   * ```
   */
  positionals: unknown[];
  /**
   * Option keys explicitly provided for this command.
   *
   * Defaults are not included in this set.
   *
   * ```ts no_run
   * import { Command, CommandInvocation } from 'fino:process/argv';
   *
   * const invocation = new CommandInvocation(new Command(), null, {}, {}, [], new Set(['env']));
   * console.log(invocation.providedOptions.has('env'));
   * ```
   */
  providedOptions: Set<string>;

  /**
   * Create a parsed invocation node storing `command`, `parent`, `args`,
   * `options`, `positionals`, and `providedOptions`.
   *
   * The constructor stores its arguments directly. It does not validate that
   * the values match the command's definitions.
   *
   * ```ts no_run
   * import { Command, CommandInvocation } from 'fino:process/argv';
   *
   * const invocation = new CommandInvocation(new Command({ name: 'tool' }), null, {}, {}, [], new Set());
   * ```
   */
  constructor(
    command: Command,
    parent: CommandInvocation | null,
    args: Record<string, unknown>,
    options: Record<string, unknown>,
    positionals: unknown[],
    providedOptions: Set<string>,
  ) {
    this.command = command;
    this.parent = parent;
    this.args = args;
    this.options = options;
    this.positionals = positionals;
    this.providedOptions = providedOptions;
  }

  /**
   * Command name for this invocation, or `null` for unnamed commands.
   *
   * ```ts no_run
   * import { Command, CommandInvocation } from 'fino:process/argv';
   *
   * const invocation = new CommandInvocation(new Command({ name: 'deploy' }), null, {}, {}, [], new Set());
   * console.log(invocation.name);
   * ```
   */
  get name(): string | null {
    return this.command.name;
  }

  /**
   * Command path from root to this invocation.
   *
   * Unnamed commands are skipped. The returned array is newly built for each
   * access.
   *
   * ```ts no_run
   * import { Command, CommandInvocation } from 'fino:process/argv';
   *
   * const root = new CommandInvocation(new Command({ name: 'tool' }), null, {}, {}, [], new Set());
   * const child = new CommandInvocation(new Command({ name: 'deploy' }), root, {}, {}, [], new Set());
   * console.log(child.path.join(' '));
   * ```
   */
  get path(): string[] {
    const names: string[] = [];
    let current: CommandInvocation | null = this;
    while (current !== null) {
      if (current.name !== null) names.push(current.name);
      current = current.parent;
    }
    names.reverse();
    return names;
  }
}

/**
 * Config-based command with nested subcommands, options, and positionals.
 *
 * A `Command` parses tokenized argv arrays, applies defaults, validates
 * required values, and runs the selected command handler. `parse()` returns the
 * handler result or a promise if async defaults or handlers are used.
 *
 * ```ts no_run
 * import { Command } from 'fino:process/argv';
 *
 * const cli = new Command({
 *   name: 'echo',
 *   positionals: [{ name: 'message', required: true }],
 *   run: (ctx) => ctx.args.message,
 * });
 * cli.parse(['hello']);
 * ```
 */
export class Command {
  #name: string | null = null;
  #description: string | undefined = undefined;
  #allowUnknown = false;
  #stopOptionsAfterPositionals = false;
  #allowHelp = true;
  #runHandler: ((ctx: CommandContext) => unknown) | undefined = undefined;
  #parseErrorHandler: ((error: unknown) => unknown) | undefined = undefined;
  #parent: Command | null = null;
  #children: Command[] = [];
  #childMap = new Map<string, Command>();
  #options: OptionSpec[] = [];
  #positionals: PositionalSpec[] = [];
  #longOptions = new Map<string, OptionSpec>();
  #shortOptions = new Map<string, OptionSpec>();

  /**
   * Create a command from `config` (defaults to an unnamed root command).
   *
   * Options and positionals are registered immediately. Construction throws for
   * invalid flags, duplicate subcommands, unnamed subcommands, empty positional
   * names, or multiple/incorrectly placed variadic positionals.
   *
   * ```ts no_run
   * import { Command } from 'fino:process/argv';
   *
   * const command = new Command({ name: 'deploy', options: [{ flags: '--env' }] });
   * ```
   */
  constructor(config: CommandConfig = {}) {
    this.#name = config.name ?? null;
    this.#description = config.description;
    this.#allowUnknown = config.allowUnknown ?? false;
    this.#stopOptionsAfterPositionals = config.stopOptionsAfterPositionals ?? false;
    this.#allowHelp = config.allowHelp ?? true;
    this.#runHandler = config.run;
    this.#parseErrorHandler = config.onParseError;
    for (const option of config.options ?? []) this.#registerOption(option);
    for (const positional of config.positionals ?? []) this.#registerPositional(positional);
    for (const child of config.commands ?? []) {
      this.#registerChild(child instanceof Command ? child : new Command(child));
    }
  }

  /**
   * Command name, or `null` for unnamed root commands.
   *
   * The value is used in generated usage text and subcommand matching.
   *
   * ```ts no_run
   * import { Command } from 'fino:process/argv';
   *
   * console.log(new Command({ name: 'deploy' }).name);
   * ```
   */
  get name(): string | null {
    return this.#name;
  }

  /**
   * Description shown in generated help output.
   *
   * Returns `undefined` when no description was configured.
   *
   * ```ts no_run
   * import { Command } from 'fino:process/argv';
   *
   * console.log(new Command({ description: 'Deploy services.' }).description);
   * ```
   */
  get description(): string | undefined {
    return this.#description;
  }

  /**
   * Parent command, or `null` for the root.
   *
   * The parent is assigned when a command is registered as a subcommand.
   *
   * ```ts no_run
   * import { Command } from 'fino:process/argv';
   *
   * const child = new Command({ name: 'run' });
   * new Command({ name: 'tool', commands: [child] });
   * console.log(child.parent?.name);
   * ```
   */
  get parent(): Command | null {
    return this.#parent;
  }

  /**
   * Parse tokenized `argv` (typically `argv.slice(2)`) and run the selected
   * command, using optional parse-time `options` such as a prompt session.
   *
   * `--help` returns generated help text instead of running a handler. Unknown
   * options throw unless `allowUnknown` is enabled for the current command.
   * Async default values make the return value promise-like.
   *
   * ```ts no_run
   * import { Command } from 'fino:process/argv';
   *
   * const cli = new Command({
   *   options: [{ flags: '--count, -c', type: 'number', default: 1 }],
   *   run: (ctx) => ctx.options.count,
   * });
   * const count = cli.parse(['--count=3']);
   * ```
   */
  parse(argv: string[], options: ParseOptions = {}): unknown {
    const cursor = new ParseCursor(argv);
    let parsedChain: ParsedNode[];
    try {
      parsedChain = this.#parseInto(cursor, []);
    } catch (error) {
      // The deepest command reached owns the error.
      const owner = cursor.command ?? this;
      const handler = owner.#parseErrorHandler;
      if (handler === undefined) throw error;
      return handler(error);
    }
    const invocationChain = buildInvocationChain(parsedChain);
    const finalInvocation = invocationChain[invocationChain.length - 1];
    const finalParsed = parsedChain[parsedChain.length - 1];
    const prompt = options.prompt ?? createDefaultPrompt();
    if (finalInvocation === undefined || finalParsed === undefined) {
      throw new Error('Command parse failed');
    }
    if (finalParsed.helpRequested) return finalInvocation.command.help();
    const resolved = this.#resolveOptionDefaults(invocationChain, prompt);
    if (isPromiseLike(resolved)) {
      return resolved.then(() =>
        finalInvocation.command.run(createContext(finalInvocation, invocationChain, prompt)),
      );
    }
    return finalInvocation.command.run(createContext(finalInvocation, invocationChain, prompt));
  }

  /**
   * Run this command's handler with a parsed `ctx`.
   *
   * If no handler was configured, returns this command's help text. This method
   * does not parse or validate argv; `parse()` performs those steps.
   *
   * ```ts no_run
   * import { Command, CommandInvocation } from 'fino:process/argv';
   *
   * const command = new Command({ run: (ctx) => ctx.path });
   * const invocation = new CommandInvocation(command, null, {}, {}, [], new Set());
   * command.run({
   *   command,
   *   invocation,
   *   parent: null,
   *   root: invocation,
   *   path: [],
   *   args: {},
   *   options: {},
   *   positionals: [],
   *   chain: [invocation],
   *   prompt: undefined as never,
   *   providedOptions: new Set(),
   *   optionProvided: () => false,
   * });
   * ```
   */
  run(ctx: CommandContext): unknown {
    if (this.#runHandler !== undefined) return this.#runHandler(ctx);
    return this.help();
  }

  /**
   * Generate one-line usage text, optionally prefixed with `programName`.
   *
   * The output includes command path, `[options]` when relevant, positional
   * usage, and `[command]` when subcommands are available.
   *
   * ```ts no_run
   * import { Command } from 'fino:process/argv';
   *
   * const cli = new Command({ name: 'tool', positionals: [{ name: 'file' }] });
   * console.log(cli.usage());
   * ```
   */
  usage(programName?: string): string {
    return formatCommandUsage(this.#formatDescriptor(), programName);
  }

  /**
   * Generate multiline help text for this command, optionally prefixed with
   * `programName`.
   *
   * The result includes usage, description, options, positional arguments, and
   * child commands when present. It never runs the command handler.
   *
   * ```ts no_run
   * import { Command } from 'fino:process/argv';
   *
   * const cli = new Command({ name: 'tool', description: 'Example CLI.' });
   * console.log(cli.help());
   * ```
   */
  help(programName?: string): string {
    return formatCommandHelp(this.#formatDescriptor(), programName);
  }

  #formatDescriptor() {
    return {
      path: this.#commandPath(),
      description: this.#description,
      options: this.#options,
      positionals: this.#positionals,
      children: this.#children,
    };
  }

  #registerOption(config: OptionConfig): void {
    const def = new OptionSpec(config, this.#formatPath([]));
    this.#options.push(def);
    for (const longName of def.longNames) {
      if (this.#longOptions.has(longName)) throw new Error(`Duplicate option "--${longName}"`);
      this.#longOptions.set(longName, def);
    }
    for (const shortName of def.shortNames) {
      if (this.#shortOptions.has(shortName)) throw new Error(`Duplicate option "-${shortName}"`);
      this.#shortOptions.set(shortName, def);
    }
  }

  #registerPositional(config: PositionalConfig): void {
    const def = new PositionalSpec(config);
    if (def.multiple && this.#positionals.some((item) => item.multiple)) {
      throw new Error(`Command "${this.#name ?? 'root'}" already has a variadic positional`);
    }
    if (this.#positionals.some((item) => item.multiple)) {
      throw new Error('Variadic positional must be declared last');
    }
    this.#positionals.push(def);
  }

  #registerChild(command: Command): void {
    if (command.name === null) throw new Error('Subcommands must have a name');
    if (this.#childMap.has(command.name)) throw new Error(`Duplicate command "${command.name}"`);
    command.#parent = this;
    this.#children.push(command);
    this.#childMap.set(command.name, command);
  }

  #makeInitialOptions(): Record<string, unknown> {
    const out: Record<string, unknown> = {};
    for (const def of this.#options) out[def.key] = def.initialValue();
    return out;
  }

  #parseInto(cursor: ParseCursor, path: string[]): ParsedNode[] {
    cursor.command = this;
    const parsed: ParsedNode = {
      command: this,
      args: {},
      options: this.#makeInitialOptions(),
      positionals: [],
      rawPositionals: [],
      helpRequested: false,
      providedOptions: new Set(),
    };
    let stopOptions = false;
    while (cursor.index < cursor.argv.length) {
      const token = cursor.peek();
      if (token === undefined) break;
      const child = this.#childMap.get(token);
      if (!stopOptions && child !== undefined) {
        if (!parsed.helpRequested) {
          this.#finalizeParsedNode(parsed, this.#formatPath(path), {
            allowMissingPositionals: true,
          });
        }
        cursor.index++;
        return [parsed, ...child.#parseInto(cursor, [...path, child.name!])];
      }
      if (!stopOptions && token === '--') {
        stopOptions = true;
        cursor.index++;
        continue;
      }
      if (!stopOptions && this.#stopOptionsAfterPositionals && parsed.rawPositionals.length > 0) {
        stopOptions = true;
      }
      if (!stopOptions && token === '--help' && this.#allowHelp) {
        parsed.helpRequested = true;
        cursor.index++;
        continue;
      }
      if (!stopOptions && token.startsWith('--') && token.length > 2) {
        if (!this.#consumeLongOption(cursor, parsed, path)) {
          if (this.#allowUnknown) {
            stopOptions = true;
            continue;
          }
          throw new Error(`Unknown option "${token}" for ${this.#formatPath(path)}`);
        }
        continue;
      }
      if (!stopOptions && token.startsWith('-') && token.length > 1) {
        if (!this.#consumeShortOptions(cursor, parsed, path)) {
          if (this.#allowUnknown) {
            stopOptions = true;
            continue;
          }
          throw new Error(`Unknown option "${token}" for ${this.#formatPath(path)}`);
        }
        continue;
      }
      parsed.rawPositionals.push(token);
      cursor.index++;
    }
    if (!parsed.helpRequested) {
      this.#finalizeParsedNode(parsed, this.#formatPath(path), { allowMissingPositionals: false });
    }
    return [parsed];
  }

  #consumeLongOption(cursor: ParseCursor, parsed: ParsedNode, path: string[]): boolean {
    const token = cursor.peek();
    if (token === undefined) return false;
    const eq = token.indexOf('=');
    const flag = eq === -1 ? token.slice(2) : token.slice(2, eq);
    const value = eq === -1 ? null : token.slice(eq + 1);
    let def = this.#longOptions.get(flag);
    let negated = false;
    if (def === undefined && flag.startsWith('no-')) {
      def = this.#longOptions.get(flag.slice(3));
      negated = def !== undefined;
    }
    if (def === undefined) return false;
    cursor.index++;
    if (negated) {
      if (def.type !== 'boolean') {
        throw new Error(`Option "--no-${flag.slice(3)}" can only be used with boolean options`);
      }
      if (value !== null) throw new Error(`Option "--no-${flag.slice(3)}" does not take a value`);
      def.assign(parsed.options, parsed.providedOptions, false);
      return true;
    }
    if (def.type === 'boolean') {
      def.assign(
        parsed.options,
        parsed.providedOptions,
        value === null ? true : def.coerce(value, formatPath(path)),
      );
      return true;
    }
    const raw =
      value === null
        ? def.implicitValue === undefined
          ? cursor.takeValue(def, this.#formatPath(path))
          : String(def.implicitValue)
        : value;
    def.assign(parsed.options, parsed.providedOptions, def.coerce(raw, formatPath(path)));
    return true;
  }

  #consumeShortOptions(cursor: ParseCursor, parsed: ParsedNode, path: string[]): boolean {
    const token = cursor.peek();
    if (token === undefined) return false;
    const group = token.slice(1);
    let consumedAny = false;
    for (let i = 0; i < group.length; i++) {
      const name = group[i];
      if (name === undefined) continue;
      const def = this.#shortOptions.get(name);
      if (def === undefined) {
        if (!consumedAny) return false;
        throw new Error(`Unknown option "-${name}" for ${this.#formatPath(path)}`);
      }
      consumedAny = true;
      if (def.type === 'boolean') {
        def.assign(parsed.options, parsed.providedOptions, true);
        continue;
      }
      const inline = group.slice(i + 1);
      cursor.index++;
      const raw = inline.length > 0 ? inline : cursor.takeValue(def, this.#formatPath(path));
      def.assign(parsed.options, parsed.providedOptions, def.coerce(raw, formatPath(path)));
      return true;
    }
    cursor.index++;
    return true;
  }

  #commandPath(): string[] {
    const names: string[] = [];
    let current: Command | null = this;
    while (current !== null) {
      if (current.name !== null) names.push(current.name);
      current = current.parent;
    }
    names.reverse();
    return names;
  }

  #formatPath(path: string[]): string {
    const names = this.#name === null ? path : path.length === 0 ? [this.#name] : path;
    return formatPath(names);
  }

  #finalizeParsedNode(parsed: ParsedNode, formattedPath: string, config: FinalizeConfig): void {
    const args: Record<string, unknown> = {};
    const values: unknown[] = [];
    let index = 0;
    for (const def of this.#positionals) {
      if (def.multiple) {
        const rawValues = parsed.rawPositionals.slice(index);
        if (def.required && rawValues.length === 0 && !config.allowMissingPositionals) {
          throw new Error(`Missing required positional "${def.name}" on ${formattedPath}`);
        }
        const coerced = rawValues.map((raw) => def.coerce(raw, formattedPath));
        args[def.name] = coerced;
        values.push(...coerced);
        index = parsed.rawPositionals.length;
        continue;
      }
      const raw = parsed.rawPositionals[index];
      if (raw === undefined) {
        if (def.required && !config.allowMissingPositionals) {
          throw new Error(`Missing required positional "${def.name}" on ${formattedPath}`);
        }
        args[def.name] = undefined;
        continue;
      }
      const coerced = def.coerce(raw, formattedPath);
      args[def.name] = coerced;
      values.push(coerced);
      index++;
    }
    for (; index < parsed.rawPositionals.length; index++) values.push(parsed.rawPositionals[index]);
    parsed.args = args;
    parsed.positionals = values;
  }

  #resolveOptionDefaults(chain: CommandInvocation[], prompt: PromptSession): void | Promise<void> {
    let pending: Promise<void> | null = null;
    function schedule(work: () => void | Promise<void>) {
      if (pending === null) {
        const result = work();
        if (isPromiseLike(result)) pending = Promise.resolve(result).then(() => undefined);
      } else {
        pending = pending.then(async () => {
          await work();
        });
      }
    }
    for (const invocation of chain) {
      for (const def of invocation.command.#options) {
        if (invocation.providedOptions.has(def.key)) continue;
        const defaultValue = def.default;
        if (defaultValue === undefined) continue;
        if (typeof defaultValue === 'function') {
          schedule(async () => {
            invocation.options[def.key] = await defaultValue(
              createContext(invocation, chain, prompt),
            );
          });
        } else {
          const currentValue = invocation.options[def.key];
          if (
            currentValue === undefined ||
            (def.multiple && Array.isArray(currentValue) && currentValue.length === 0)
          ) {
            invocation.options[def.key] = cloneDefault(defaultValue);
          }
        }
      }
      schedule(() => {
        const formattedPath = invocation.command.#formatPath(invocation.path);
        for (const def of invocation.command.#options) {
          def.assertRequired(invocation.options, formattedPath);
        }
      });
    }
    return pending ?? undefined;
  }
}

function buildInvocationChain(parsedChain: ParsedNode[]): CommandInvocation[] {
  const chain: CommandInvocation[] = [];
  let parent: CommandInvocation | null = null;
  for (const parsed of parsedChain) {
    const invocation: CommandInvocation = new CommandInvocation(
      parsed.command,
      parent,
      parsed.args,
      parsed.options,
      parsed.positionals,
      parsed.providedOptions,
    );
    chain.push(invocation);
    parent = invocation;
  }
  return chain;
}

function createContext(
  invocation: CommandInvocation,
  chain: CommandInvocation[],
  prompt: PromptSession,
): CommandContext {
  const root = chain[0];
  if (root === undefined) throw new Error('Command invocation chain is empty');
  return {
    command: invocation.command,
    invocation,
    parent: invocation.parent,
    root,
    path: invocation.path,
    args: invocation.args,
    options: invocation.options,
    positionals: invocation.positionals,
    chain,
    prompt,
    providedOptions: invocation.providedOptions,
    optionProvided(key: string) {
      return invocation.providedOptions.has(key);
    },
  };
}
