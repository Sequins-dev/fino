/**
 * internal:process/argv-format — usage and help text formatting for
 * `fino:process/argv`.
 *
 * Pure string formatters separated from parsing state so command usage,
 * options, positional arguments, and subcommand listings can be formatted
 * consistently without coupling to parser execution.
 *
 * @internal
 */

/** Minimal option metadata needed to render labels and help rows. @internal */
export interface FormattableOption {
  readonly longName: string | null;
  readonly shortName: string | null;
  readonly longNames: readonly string[];
  readonly shortNames: readonly string[];
  readonly choices: ReadonlyArray<string | number> | undefined;
  readonly description: string | undefined;
}

/** Minimal positional metadata needed to render usage tokens and help rows. @internal */
export interface FormattablePositional {
  readonly name: string;
  readonly type: 'string' | 'number';
  readonly choices: ReadonlyArray<string | number> | undefined;
  readonly required: boolean;
  readonly multiple: boolean;
  readonly description: string | undefined;
}

/** Minimal subcommand metadata needed to render the Commands section. @internal */
export interface FormattableSubcommand {
  readonly name: string | null;
  readonly description: string | undefined;
}

/** Command metadata needed to render full help text. @internal */
export interface FormattableCommand {
  readonly path: readonly string[];
  readonly description: string | undefined;
  readonly options: readonly FormattableOption[];
  readonly positionals: readonly FormattablePositional[];
  readonly children: readonly FormattableSubcommand[];
}

/** Format the canonical flag label for an option (first long flag, else first short flag). @internal */
export function formatOption(def: Pick<FormattableOption, 'longName' | 'shortName'>): string {
  if (def.longName !== null) return `--${def.longName}`;
  if (def.shortName === null) throw new Error('Option definition is missing a flag name');
  return `-${def.shortName}`;
}

/** Format all long and short flag aliases for an option row. @internal */
export function formatFlags(def: Pick<FormattableOption, 'longNames' | 'shortNames'>): string {
  const parts: string[] = [];
  for (const longName of def.longNames) parts.push(`--${longName}`);
  for (const shortName of def.shortNames) parts.push(`-${shortName}`);
  return parts.join(', ');
}

/** Format an optional trailing description column for a help row. @internal */
export function formatDescription(description?: string): string {
  return description === undefined || description.length === 0 ? '' : `  ${description}`;
}

/** Format allowed choices for an option or positional help row. @internal */
export function formatChoices(choices: ReadonlyArray<string | number> | undefined): string {
  return choices === undefined || choices.length === 0 ? '' : ` {${choices.join('|')}}`;
}

/** Format one positional token for a usage line (`<arg>`, `[arg]`, `<args...>`, `[args...]`). @internal */
export function formatPositionalUsage(
  def: Pick<FormattablePositional, 'name' | 'required' | 'multiple'>,
): string {
  const label = def.multiple ? `${def.name}...` : def.name;
  return def.required ? `<${label}>` : `[${label}]`;
}

/** Format a command path array for parse error messages. @internal */
export function formatPath(path: readonly string[]): string {
  return path.length === 0 ? 'root command' : `command "${path.join(' ')}"`;
}

/** Render the one-line usage summary for a command. @internal */
export function formatCommandUsage(command: FormattableCommand, programName?: string): string {
  const segments = command.path;
  const parts: string[] = ['Usage:'];
  if (programName !== undefined && programName.length > 0) parts.push(programName);
  if (segments.length > 0) {
    const visibleSegments =
      programName !== undefined && segments[0] === programName ? segments.slice(1) : segments;
    parts.push(...visibleSegments);
  }
  if (command.options.length > 0 || command.children.length > 0) parts.push('[options]');
  parts.push(...command.positionals.map(formatPositionalUsage));
  if (command.children.length > 0) parts.push('[command]');
  return parts.join(' ').replace(/\s+/g, ' ').trim();
}

/** Render the full multi-line help text for a command. @internal */
export function formatCommandHelp(command: FormattableCommand, programName?: string): string {
  const lines = [formatCommandUsage(command, programName)];
  if (command.description !== undefined && command.description.length > 0) {
    lines.push('');
    lines.push(command.description);
  }
  if (command.options.length > 0) {
    lines.push('');
    lines.push('Options:');
    for (const def of command.options) {
      lines.push(
        `  ${formatFlags(def)}${formatChoices(def.choices)}${formatDescription(def.description)}`,
      );
    }
  }
  if (command.positionals.length > 0) {
    lines.push('');
    lines.push('Arguments:');
    for (const def of command.positionals) {
      lines.push(
        `  ${def.name} (${def.type}${def.multiple ? '[]' : ''})${formatChoices(def.choices)}${formatDescription(def.description)}`,
      );
    }
  }
  if (command.children.length > 0) {
    lines.push('');
    lines.push('Commands:');
    for (const child of command.children) {
      lines.push(`  ${child.name}${formatDescription(child.description)}`);
    }
  }
  return lines.join('\n');
}
