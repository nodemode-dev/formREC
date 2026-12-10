/**
 * The tool definition contract every FormREC MCP tool meets, checked when the server is built (buildServer), so a tool
 * that breaks it never loads:
 *
 * - a real title (the one people read), given at the top level and copied into annotations.title;
 * - all four hints declared as booleans: readOnlyHint, destructiveHint, idempotentHint, openWorldHint (no defaults: a
 *   hint left out is a load error, not a quiet false), and never read only and destructive at once;
 * - a strict input schema: `additionalProperties: false`, and an unknown argument is a tool error that names the
 *   arguments the tool takes.
 *
 * What the hints mean here: read only changes nothing; destructive is a change undo cannot take back (deleting,
 * overwriting, purging, publishing outside this computer, running arbitrary commands); idempotent is "twice is the same
 * as once"; open world reaches something outside this computer (a website, another program, a remote service).
 */
import type { ToolAnnotations } from '@modelcontextprotocol/sdk/types.js'
import { z } from 'zod'

export const HINTS = ['readOnlyHint', 'destructiveHint', 'idempotentHint', 'openWorldHint'] as const

export class ToolContractError extends Error {}

interface Config {
  title?: unknown
  inputSchema?: Record<string, z.ZodType> | z.ZodType
  annotations?: ToolAnnotations
  [key: string]: unknown
}

/** Throws when a tool's definition breaks the contract; names the tool and what is wrong. */
export function checkTool(name: string, config: Config | undefined): void {
  const title = config?.title
  if (typeof title !== 'string' || title.trim() === '') throw new ToolContractError(`${name}: a tool needs a real title`)
  const ann = (config?.annotations ?? {}) as Record<string, unknown>
  const missing = HINTS.filter((h) => typeof ann[h] !== 'boolean')
  if (missing.length) throw new ToolContractError(`${name}: declare ${missing.join(', ')} as true or false`)
  if (ann['readOnlyHint'] === true && ann['destructiveHint'] === true) throw new ToolContractError(`${name}: a read only tool cannot be destructive`)
}

const keysOf = (schema: z.ZodType): string[] => {
  const shape = (schema as unknown as { shape?: Record<string, unknown> }).shape
  return shape && typeof shape === 'object' ? Object.keys(shape) : []
}

/**
 * The input schema made strict: a raw shape, or a plain object schema, becomes a strict object whose unknown-key error
 * names what the tool takes; a refined object keeps its checks and is made strict with zod's own message. Any other
 * schema (a union) is returned as it is.
 */
export function strictInput(name: string, input: Config['inputSchema']): z.ZodType | undefined {
  if (input === undefined) return undefined
  const base = input instanceof z.ZodType ? input : z.object(input)
  if (!(base instanceof z.ZodObject)) return base
  // An object with its own checks (a refine) keeps them: strict() only adds the refusal of unknown keys.
  if ((base as unknown as { _zod?: { def?: { checks?: unknown[] } } })._zod?.def?.checks?.length) return base.strict()
  const takes = keysOf(base)
  const says = takes.length ? `${name} takes ${takes.join(', ')}` : `${name} takes no arguments`
  return z.strictObject(base.shape, {
    error: (issue) => (issue.code === 'unrecognized_keys' ? `unknown argument ${(issue.keys ?? []).join(', ')}; ${says}` : undefined),
  })
}

/** The definition as registered: checked, the title copied into annotations, the input schema strict. */
export function contractConfig<T extends Config>(name: string, config: T | undefined): T | undefined {
  checkTool(name, config)
  if (!config) return config
  const strict = strictInput(name, config.inputSchema)
  return {
    ...config,
    ...(strict ? { inputSchema: strict } : {}),
    annotations: { ...config.annotations, title: config.title as string },
  }
}
