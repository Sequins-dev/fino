/**
 * internal:ai/define-tool — tool construction for builtin tool sets.
 *
 * `fino:validate` object builders do not carry their inferred argument type
 * yet, so `tool({ parameters: v.object(...) })` cannot type-check its
 * executor against the schema. Builtin tool sets (`fino:ai/tools`,
 * `fino:ai/subagents`) declare the argument type on the executor instead, and
 * this helper erases the schema and tool types in one place rather than at
 * every definition. Remove it once object builders are generic.
 *
 * @internal
 */
import { tool, type Tool, type ToolOptions, type ToolResult } from 'fino:ai/tool';
import type { SchemaLike } from 'internal:ai/shared';

/** Build a tool whose executor declares its argument type explicitly. */
export function defineTool<Args>(
  options: Omit<ToolOptions<Args, ToolResult>, 'parameters'> & { parameters: object },
): Tool {
  return tool({
    ...options,
    parameters: options.parameters as SchemaLike<Args>,
  }) as unknown as Tool;
}
