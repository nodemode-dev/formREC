/**
 * The keycast feature: keys and shortcuts shown over the picture. A walkthrough's presses and its counts of typed
 * characters come from the runner (recording.json `keys`); a tab recording made with the browser extension, with
 * keystrokes turned on, brings modifier combinations and named keys (never plain characters, never in password fields).
 * Typed text is never stored: a label is a shortcut, a named key or `typed N characters`, and a secret fill leaves nothing.
 *
 * Routes, behind the run's token:
 *   GET /api/keycast/:id   { id, keys: [{ atMs, label }], source: runner | extension | none, prefs, share }: the keys and the
 *                          person's choices; `share` is whether share pages draw the layer (the workspace's per-video setting)
 *   PUT /api/keycast/:id   { on?, position?, size?, showMs?, share? }: change the choices (and the share switch); answers as GET
 * The extension saves its keys through its scoped route POST /api/extension/x/recordings/:id/keys (extension/gate.ts),
 * which calls writeExtensionKeys here. Share pages get them at /s-api/:shareId/media/keys.json, only when `share` is on.
 * MCP tool: formrec_keycast (counts and choices, never the labels).
 * Exports: edit draws the keycaps through its one exporter (export.ts supplies the filter steps).
 */
import type { IncomingMessage, ServerResponse } from 'node:http'
import { z } from 'zod'
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { reply, UPDATES } from '../../mcp/reply.js'
import { readJsonBody } from '../../server/files.js'
import { BadId, type Library } from '../../store/library.js'
import type { Feature, FeatureContext, FeatureMcpDeps } from '../types.js'
import { setVideoSettings, videoSettings } from '../workspace/video-settings.js'
import { PrefsPatchSchema, readKeys, readPrefs, writePrefs } from './store.js'

const REC = /^[a-z0-9][a-z0-9-]{0,80}$/
const ChangeSchema = PrefsPatchSchema.extend({ share: z.boolean().optional() })
type Change = z.infer<typeof ChangeSchema>

function send(res: ServerResponse, status: number, body: unknown): true {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }).end(JSON.stringify(body))
  return true
}

/** The state of one recording's keycast: everything the player and Settings draw from. */
export async function stateOf(library: Library, id: string) {
  const rec = await library.get(id)
  if (!rec) throw new BadId(`no recording ${id}`)
  const { keys, source } = await readKeys(library, rec)
  return { id, keys, source, prefs: await readPrefs(library, id), share: (await videoSettings(library, id)).keycast }
}

/** Apply a change and answer the new state. */
export async function change(library: Library, id: string, input: Change) {
  const { share, ...prefs } = ChangeSchema.parse(input)
  if (!(await library.exists(id))) throw new BadId(`no recording ${id}`)
  if (Object.keys(prefs).length > 0) await writePrefs(library, id, prefs)
  if (share !== undefined) await setVideoSettings(library, id, { keycast: share })
  return stateOf(library, id)
}

function routes(ctx: FeatureContext) {
  return async (req: IncomingMessage, res: ServerResponse, parts: string[]): Promise<boolean> => {
    if (parts[1] !== 'keycast') return false
    const id = parts[2]
    if (!id || parts.length !== 3) return false
    const method = req.method ?? 'GET'
    if (method !== 'GET' && method !== 'PUT') return false
    try {
      if (!REC.test(id)) throw new BadId(`not a recording id: ${id}`)
      if (!(await ctx.library.exists(id))) return send(res, 404, { error: 'no such recording' })
      if (method === 'GET') return send(res, 200, await stateOf(ctx.library, id))
      const body = ChangeSchema.parse(await readJsonBody(req, 16 * 1024).catch(() => ({})))
      return send(res, 200, await change(ctx.library, id, body))
    } catch (error) {
      if (error instanceof z.ZodError) return send(res, 400, { error: error.issues.map((i) => `${i.path.join('.') || 'value'}: ${i.message}`) })
      if (error instanceof BadId) return send(res, 400, { error: error.message })
      throw error
    }
  }
}

/** Counts of what a recording has, by kind: the MCP reply never carries the labels. */
export function summaryOf(keys: readonly { label: string }[]): { total: number; shortcuts: number; namedKeys: number; typedCounts: number } {
  const typedCounts = keys.filter((k) => k.label.startsWith('typed ')).length
  const shortcuts = keys.filter((k) => k.label.includes('+')).length
  return { total: keys.length, shortcuts, namedKeys: keys.length - typedCounts - shortcuts, typedCounts }
}

function keycastTools(server: McpServer, deps: FeatureMcpDeps): void {
  server.registerTool('formrec_keycast', {
    title: 'Keystrokes on screen',
    description: 'Show or change the keys drawn over a recording: whether they are on, where (bottom-left, bottom-center, bottom-right, top-left, top-center, top-right), the size (1 to 5), how long each shows (400 to 6000 ms), and whether share pages show them (share). A walkthrough records its presses (Ctrl+K, Enter, Tab x3) and counts of typed characters (never the characters, nothing for a secret); a tab recorded with the browser extension with keystrokes on brings shortcuts and named keys. The reply has counts and the choices, not the keys themselves. Give only the recording to read.',
    inputSchema: {
      recording: z.string().regex(REC).describe('the recording (from formrec_list)'),
      on: z.boolean().optional(),
      position: PrefsPatchSchema.shape.position,
      size: z.number().int().min(1).max(5).optional(),
      showMs: z.number().int().min(400).max(6000).optional(),
      share: z.boolean().optional().describe('whether share pages draw the keys'),
    },
    annotations: UPDATES,
  }, (input) => reply(async () => {
    const { recording, ...rest } = input
    const wants = Object.values(rest).some((v) => v !== undefined)
    const state = wants ? await change(deps.library, recording, rest) : await stateOf(deps.library, recording)
    const { keys, ...shown } = state
    return { ...shown, counts: summaryOf(keys), firstMs: keys[0]?.atMs ?? null, lastMs: keys[keys.length - 1]?.atMs ?? null }
  }))
}

export const feature: Feature = {
  id: 'keycast',
  routes,
  mcp: keycastTools,
}
