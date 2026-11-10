/**
 * One reply and error shape for every FormRec MCP tool, the core ones in server.ts and each feature's
 * (src/features/<id>/index.ts `mcp`). A feature may keep calling `server.registerTool` with its own handler; this file
 * only makes the common case short and the same everywhere:
 *
 *   import { reply, READ_ONLY } from '../../mcp/reply.js'
 *   server.registerTool('formrec_thing', { title: 'Thing', description: '...', inputSchema, annotations: READ_ONLY },
 *     (input) => reply(() => work(input)))
 *
 * With an `outputSchema`, pass `{ structured: true }` so the value is also sent as `structuredContent` (it must then be
 * an object, not an array). Errors are a text block with `isError: true`, the message only, never a stack.
 */
import type { ToolAnnotations } from '@modelcontextprotocol/sdk/types.js'

export interface ToolReply {
  [key: string]: unknown
  content: { type: 'text'; text: string }[]
  structuredContent?: Record<string, unknown>
  isError?: boolean
}

export interface ReplyOptions {
  /** Send the value as structuredContent too (the tool declares an outputSchema). */
  structured?: boolean
}

/** A value as a tool result: the JSON as text (or the string itself), and as structuredContent when asked. */
export function result(value: unknown, opts: ReplyOptions = {}): ToolReply {
  const text = typeof value === 'string' ? value : JSON.stringify(value, null, 2)
  const out: ToolReply = { content: [{ type: 'text', text }] }
  if (opts.structured) {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new Error('a structured reply must be an object')
    // Through JSON, so undefined fields are gone and the structured value is exactly what the text says.
    out.structuredContent = JSON.parse(text) as Record<string, unknown>
  }
  return out
}

/** An error as a tool result: the message, readable by the agent, with isError set. */
export function failure(error: unknown): ToolReply {
  const message = error instanceof Error ? error.message : String(error)
  return { content: [{ type: 'text', text: message || 'the tool failed' }], isError: true }
}

/** Run work and turn its value or its error into a tool result. */
export async function reply(work: () => unknown, opts: ReplyOptions = {}): Promise<ToolReply> {
  try {
    return result(await work(), opts)
  } catch (error) {
    return failure(error)
  }
}

/** Reads FormRec's own data and changes nothing. */
export const READ_ONLY: ToolAnnotations = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false }
/** Adds or changes something, never removes or overwrites what was there. */
export const WRITES: ToolAnnotations = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false }
/** Writes and sets something to the value given: calling it twice is the same as once. */
export const UPDATES: ToolAnnotations = { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false }
/** Removes or overwrites something the person had. */
export const DESTRUCTIVE: ToolAnnotations = { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false }
/** Hands work to another program or opens websites (outside FormRec's own data). */
export const OPEN_WORLD: ToolAnnotations = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true }
