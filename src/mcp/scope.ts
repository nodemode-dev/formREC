/**
 * What a server may offer, from each tool's annotations: the rule behind the owner's bridge choice (Settings, Agents).
 * A leaf module with no imports of FormRec code, so the settings schema and `buildServer` (src/mcp/server.ts, which
 * applies it through `ToolSet`) can both use it without a cycle.
 *
 * Reading, as the MCP specification gives the hints: a tool is read only when readOnlyHint is true; it is destructive
 * unless readOnlyHint is true or destructiveHint is false, so a tool with no annotations counts as destructive.
 */
import type { ToolAnnotations } from '@modelcontextprotocol/sdk/types.js'

/** everything; nothing destructive (no tool that may remove or overwrite); or only tools that read. */
export const TOOL_SCOPES = ['all', 'no-destructive', 'read-only'] as const
export type ToolScope = (typeof TOOL_SCOPES)[number]

/** Why a tool is not offered under a scope and a deny list, or undefined when it is. */
export function refusalFor(name: string, annotations: ToolAnnotations | undefined, scope: ToolScope = 'all', deny: readonly string[] = []): string | undefined {
  if (deny.includes(name)) return `${name} is on the owner's deny list, so it is not offered through the bridge`
  const readOnly = annotations?.readOnlyHint === true
  if (scope === 'read-only' && !readOnly) return `${name} is not offered through the bridge: the owner chose read only tools and ${name} can change things`
  if (scope === 'no-destructive' && !readOnly && annotations?.destructiveHint !== false) return `${name} is not offered through the bridge: the owner chose no destructive tools and ${name} may remove or overwrite something`
  return undefined
}
