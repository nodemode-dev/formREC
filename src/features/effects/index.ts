/**
 * The effects feature: the camera bubble's layout per recording (shape, size, position, frame, hidden and fill spans,
 * an avatar in place of the camera) and what the capture pipeline applied. Routes (behind the run's token):
 *   GET    /api/effects/:id          { recordingId, stored, effects } (the defaults when nothing is stored)
 *   PUT    /api/effects/:id          EffectsPatch JSON -> the stored effects (merged over what is there)
 *   DELETE /api/effects/:id          forget the layout (the player falls back to the default bubble)
 *   PUT    /api/effects/:id/avatar   body = PNG, at most 512 KB -> saved as effects-avatar.png beside the recording
 *   GET    /api/effects/:id/noise-filter   { recordingId, enabled, setting, default }: the player's Noise filter (noise.ts)
 *   PUT    /api/effects/:id/noise-filter   { enabled: boolean | null } (null sets the workspace default now); the
 *                                    value is the recording's per-video setting, owned by the workspace feature
 *   GET    /api/effects/-/noise      { stored, settings: { playerNoiseFilterDefault } } the workspace policy's default (noise.ts)
 *   PUT    /api/effects/-/noise      { playerNoiseFilterDefault: boolean }
 *   GET    /api/effects/-/prefs      { stored, prefs: { bubble, mirror } } the viewer's current bubble choices
 *   PUT    /api/effects/-/prefs      { bubble?, mirror? } -> saved by the studio's effects panel; read by the desktop
 *                                    app's bubble window and the browser extension's gate
 * MCP: formrec_bubble_layout (read), formrec_set_bubble_layout (change).
 * The camera and microphone processing itself runs in the browser (web/src/effects-pipeline.ts, effects-audio.ts).
 */
import { stat } from 'node:fs/promises'
import path from 'node:path'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { z } from 'zod'
import type { Feature, FeatureContext } from '../types.js'
import type { Library } from '../../store/library.js'
import { BadId, atomicWrite } from '../../store/library.js'
import { readFeatureJson, readSidecar, writeFeatureJson, writeSidecar, removeSidecar } from '../store.js'
import { readJsonBody } from '../../server/files.js'
import { sendJson } from '../../server/http.js'
import { changeNoiseSettings, migrateNoise, NoiseFilterBodySchema, noiseFilterFor, NoiseSettingsPatchSchema, readNoiseSettings, setNoiseFilter } from './noise.js'
import { applyPatch, BubbleSchema, DEFAULT_BUBBLE, defaultEffects, EffectsPatchSchema, EffectsSchema, type Bubble, type Effects, type EffectsPatch } from './schema.js'

export const FEATURE_ID = 'effects'
export const AVATAR_FILE = 'effects-avatar.png'
export const AVATAR_LIMIT = 512 * 1024
const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
const ID = /^[a-z0-9][a-z0-9-]{0,80}$/

export class EffectsError extends Error {
  constructor(message: string, readonly status: number) { super(message) }
}

async function mustExist(library: Library, id: string): Promise<void> {
  if (!ID.test(id)) throw new EffectsError('not a recording id', 400)
  if (!(await library.exists(id))) throw new EffectsError(`no recording ${id}`, 404)
}

export async function readEffects(library: Library, id: string): Promise<{ recordingId: string; stored: boolean; effects: Effects }> {
  await mustExist(library, id)
  const stored = await readSidecar(library, id, FEATURE_ID, EffectsSchema)
  return { recordingId: id, stored: Boolean(stored), effects: stored ?? defaultEffects(new Date(0)) }
}

/**
 * The viewer's current bubble choices (the studio's effects panel saves them as it changes them), for the camera
 * bubbles outside the studio: the desktop app's floating bubble and the browser extension's. <data>/effects/prefs.json.
 * Per-recording layouts stay in effects.json; this is only what the next take starts with.
 */
export const PrefsSchema = z.object({
  effects: z.literal(1),
  bubble: BubbleSchema,
  mirror: z.boolean(),
  updatedAt: z.string(),
}).strict()
export type Prefs = z.infer<typeof PrefsSchema>
export const PrefsPatchSchema = z.object({ bubble: EffectsPatchSchema.shape.bubble, mirror: z.boolean().optional() }).strict()
export const PREFS_ID = '-'

export async function readPrefs(dataDir: string): Promise<{ stored: boolean; prefs: Prefs }> {
  const stored = await readFeatureJson(dataDir, FEATURE_ID, 'prefs', PrefsSchema).catch(() => undefined)
  return { stored: Boolean(stored), prefs: stored ?? { effects: 1, bubble: DEFAULT_BUBBLE, mirror: true, updatedAt: new Date(0).toISOString() } }
}

export async function changePrefs(dataDir: string, patch: z.infer<typeof PrefsPatchSchema>, now: Date): Promise<Prefs> {
  const { prefs } = await readPrefs(dataDir)
  const next: Prefs = { effects: 1, bubble: { ...prefs.bubble, ...(patch.bubble ?? {}) } as Bubble, mirror: patch.mirror ?? prefs.mirror, updatedAt: now.toISOString() }
  return writeFeatureJson(dataDir, FEATURE_ID, 'prefs', PrefsSchema, next)
}

export async function changeEffects(library: Library, id: string, patch: EffectsPatch, now: Date): Promise<Effects> {
  await mustExist(library, id)
  const current = (await readSidecar(library, id, FEATURE_ID, EffectsSchema)) ?? defaultEffects(now)
  if (patch.avatar?.kind === 'image' && !(await stat(path.join(library.folder(id), AVATAR_FILE)).catch(() => undefined))) {
    throw new EffectsError('upload the avatar picture first (PUT /api/effects/:id/avatar)', 409)
  }
  return writeSidecar(library, id, FEATURE_ID, EffectsSchema, applyPatch(current, patch, now))
}

/** Read a PNG body of at most AVATAR_LIMIT bytes. */
async function readPng(req: IncomingMessage): Promise<Buffer> {
  const body = await new Promise<Buffer>((resolve, reject) => {
    const parts: Buffer[] = []
    let size = 0
    let over = false
    req.on('data', (chunk: Buffer) => {
      size += chunk.length
      if (over) return
      if (size > AVATAR_LIMIT) {
        // Answer at once; the rest is read and dropped, and the connection closes after the answer (see routes).
        over = true
        reject(new EffectsError(`the avatar picture is larger than ${AVATAR_LIMIT / 1024} KB`, 413))
        return
      }
      parts.push(chunk)
    })
    req.on('end', () => { if (!over) resolve(Buffer.concat(parts)) })
    req.on('error', reject)
  })
  if (body.length < PNG_MAGIC.length || !body.subarray(0, PNG_MAGIC.length).equals(PNG_MAGIC)) throw new EffectsError('the avatar picture must be a PNG', 415)
  return body
}

function routes(ctx: FeatureContext) {
  return async (req: IncomingMessage, res: ServerResponse, parts: string[]): Promise<boolean> => {
    if (parts[1] !== FEATURE_ID) return false
    const method = req.method ?? 'GET'
    const id = parts[2] ?? ''
    try {
      // '-' is never a recording id (ID starts with a letter or digit), so it cannot shadow one.
      if (id === PREFS_ID && parts[3] === 'prefs' && parts.length === 4) {
        if (method === 'GET') { sendJson(res, 200, await readPrefs(ctx.dataDir)); return true }
        if (method === 'PUT') {
          const patch = PrefsPatchSchema.safeParse(await readJsonBody(req, 64 * 1024))
          if (!patch.success) throw new EffectsError(z.prettifyError(patch.error), 400)
          sendJson(res, 200, { stored: true, prefs: await changePrefs(ctx.dataDir, patch.data, ctx.now()) })
          return true
        }
      }
      if (id === PREFS_ID && parts[3] === 'noise' && parts.length === 4) {
        if (method === 'GET') { sendJson(res, 200, await readNoiseSettings(ctx.dataDir)); return true }
        if (method === 'PUT') {
          const patch = NoiseSettingsPatchSchema.safeParse(await readJsonBody(req, 4 * 1024))
          if (!patch.success) throw new EffectsError(z.prettifyError(patch.error), 400)
          sendJson(res, 200, { stored: true, settings: await changeNoiseSettings(ctx.dataDir, patch.data) })
          return true
        }
      }
      if (parts.length === 4 && parts[3] === 'noise-filter') {
        await mustExist(ctx.library, id)
        if (method === 'PUT') {
          const body = NoiseFilterBodySchema.safeParse(await readJsonBody(req, 4 * 1024))
          if (!body.success) throw new EffectsError(z.prettifyError(body.error), 400)
          sendJson(res, 200, await setNoiseFilter(ctx.library, ctx.dataDir, id, body.data.enabled))
          return true
        }
        if (method === 'GET') { sendJson(res, 200, await noiseFilterFor(ctx.library, ctx.dataDir, id)); return true }
      }
      if (parts.length === 3 && method === 'GET') { sendJson(res, 200, await readEffects(ctx.library, id)); return true }
      if (parts.length === 3 && method === 'PUT') {
        const patch = EffectsPatchSchema.safeParse(await readJsonBody(req, 256 * 1024))
        if (!patch.success) throw new EffectsError(z.prettifyError(patch.error), 400)
        // The Noise filter is the workspace's (noise.ts): a patch that carries it sets the recording's value there.
        const { noiseFilter, ...layout } = patch.data
        await mustExist(ctx.library, id)
        if (noiseFilter !== undefined) await setNoiseFilter(ctx.library, ctx.dataDir, id, noiseFilter)
        sendJson(res, 200, { recordingId: id, stored: true, effects: await changeEffects(ctx.library, id, layout, ctx.now()) })
        return true
      }
      if (parts.length === 3 && method === 'DELETE') {
        await mustExist(ctx.library, id)
        await removeSidecar(ctx.library, id, FEATURE_ID)
        sendJson(res, 200, { recordingId: id, stored: false })
        return true
      }
      if (parts.length === 4 && parts[3] === 'avatar' && method === 'PUT') {
        await mustExist(ctx.library, id)
        const png = await readPng(req)
        await atomicWrite(path.join(ctx.library.folder(id), AVATAR_FILE), png)
        sendJson(res, 200, { recordingId: id, file: AVATAR_FILE, bytes: png.length })
        return true
      }
      sendJson(res, 404, { error: 'not found' })
      return true
    } catch (error) {
      const status = error instanceof EffectsError ? error.status : error instanceof BadId ? 400 : 500
      if (status === 413) res.setHeader('Connection', 'close')
      sendJson(res, status, { error: (error as Error).message })
      return true
    }
  }
}

const PatchInput = {
  id: z.string().describe('recording id from formrec_list'),
  shape: z.enum(['circle', 'rounded', 'square', 'portrait', 'landscape']).optional().describe('bubble shape'),
  size: z.number().int().min(1).max(5).optional().describe('1 smallest to 5 largest'),
  corner: z.enum(['top-left', 'top-right', 'bottom-left', 'bottom-right']).optional().describe('put the bubble in a corner'),
  at: z.object({ x: z.number().min(0).max(1), y: z.number().min(0).max(1) }).optional().describe('or put its centre here, as fractions of the picture'),
  frame: z.object({ style: z.enum(['none', 'ring', 'thick', 'glow', 'double']), color: z.string().regex(/^#[0-9a-fA-F]{6}$/) }).optional(),
  spans: z.array(z.object({ startMs: z.number().min(0), endMs: z.number().min(0), mode: z.enum(['hidden', 'fill']) })).max(500).optional()
    .describe('replaces every span: hidden = no bubble, fill = the camera fills the picture; ms on the recording timeline'),
  avatar: z.union([z.object({ kind: z.literal('initials'), text: z.string().min(1).max(3), color: z.string().regex(/^#[0-9a-fA-F]{6}$/) }), z.null()]).optional()
    .describe('initials shown as the bubble when the recording has no camera; null removes it'),
}

export interface ToolChange {
  shape?: string; size?: number; corner?: string; at?: { x: number; y: number }
  frame?: { style: string; color: string }; spans?: unknown[]; avatar?: unknown
}

/** The MCP tool's flat input as an EffectsPatch (validated). */
export function toPatch(input: ToolChange): EffectsPatch {
  const bubble: Record<string, unknown> = {}
  if (input.shape) bubble['shape'] = input.shape
  if (input.size) bubble['size'] = input.size
  if (input.corner) bubble['position'] = { corner: input.corner }
  else if (input.at) bubble['position'] = { x: input.at.x, y: input.at.y }
  if (input.frame) bubble['frame'] = { style: input.frame.style, color: input.frame.color.toLowerCase() }
  const raw: Record<string, unknown> = {}
  if (Object.keys(bubble).length) raw['bubble'] = bubble
  if (input.spans) raw['spans'] = input.spans
  if (input.avatar !== undefined) raw['avatar'] = input.avatar
  return EffectsPatchSchema.parse(raw)
}

function text(value: unknown) {
  return { content: [{ type: 'text' as const, text: JSON.stringify(value, null, 2) }] }
}
function failed(error: unknown) {
  return { content: [{ type: 'text' as const, text: (error as Error).message }], isError: true }
}

export const feature: Feature = {
  id: FEATURE_ID,
  files: /^effects-avatar\.png$/,
  routes,
  async start(ctx) {
    await migrateNoise(ctx.library, ctx.dataDir, ctx.now()).catch(() => undefined)
  },
  mcp(server, deps) {
    server.registerTool('formrec_bubble_layout', {
      title: 'Read a recording\'s camera bubble layout',
      description: 'The camera bubble layout of one recording (effects.json): shape, size 1-5, position (a corner or a centre spot as fractions), frame, the spans where the bubble is hidden or fills the picture, the avatar shown when there is no camera, and what the capture pipeline applied (mirror, filter, touch-up, auto lighting, background). stored=false means the defaults.',
      inputSchema: { id: z.string().describe('recording id from formrec_list') },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    }, async ({ id }) => {
      try { return text(await readEffects(deps.library, id)) } catch (error) { return failed(error) }
    })
    server.registerTool('formrec_set_bubble_layout', {
      title: 'Change a recording\'s camera bubble layout',
      description: 'Change how the host camera bubble is laid out over the screen in the player and in exports: give only what changes (shape, size, corner or at, frame); spans, when given, replace all spans. Returns the stored layout. The camera picture itself (filters, background) is baked into the track and cannot be changed here.',
      inputSchema: PatchInput,
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    }, async (input) => {
      try {
        const { id, ...rest } = input
        return text(await changeEffects(deps.library, id, toPatch(rest), new Date()))
      } catch (error) { return failed(error) }
    })
  },
}
