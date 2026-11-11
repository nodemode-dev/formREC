/**
 * The redact feature: finds what looks secret in a recording and removes it. During a walkthrough the runner covers
 * secrets on the page before any frame is captured (src/runner/redact.ts). Here, for a finished recording, in the
 * transcript and its captions and AI outputs (emails, card numbers, phone numbers, keys and tokens) and in the picture
 * (frames read with Tesseract when it is installed, giving blur suggestions). Nothing found is ever returned, logged or
 * kept: only kinds, places, times and boxes.
 *
 * Routes (behind the run's token):
 *   GET  /api/redact/:id         { transcript: [finding], frames: { tesseract, note?, scannedAt?, frames, suggestions }, scanning, applied }
 *   POST /api/redact/:id         { ids?, what?: "all" | "transcript" | "frames" } apply findings (words, captions, AI outputs) and blurs
 *   POST /api/redact/:id/scan    start the frame scan -> 202 { scanning }; the scan is in GET while it runs
 *   GET|PUT /api/redact/settings { autoRedact } whether walkthrough recordings cover secrets on the page (default true)
 * A finding is { id, kind, where, label, startMs?, endMs? } (where: transcript, captions, translation, ai, chapters,
 * comments or documents); a suggestion is { id, kind, startMs, endMs, box, applied }.
 * MCP: formrec_redact_scan, formrec_redact_apply. Per recording: redact.json (what was replaced, as positions and kinds).
 */
import type { IncomingMessage, ServerResponse } from 'node:http'
import { z } from 'zod'
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { reply, UPDATES } from '../../mcp/reply.js'
import { readJsonBody } from '../../server/files.js'
import { sendJson } from '../../server/http.js'
import { BadId } from '../../store/library.js'
import type { Feature, FeatureContext, FeatureMcpDeps } from '../types.js'
import { applyAll, overview, startScan } from './service.js'
import { readRedactSettings, RedactSettingsSchema, writeRedactSettings } from './settings.js'

const REC = /^[a-z0-9][a-z0-9-]{0,80}$/
const IDS = z.array(z.string().regex(/^[a-f0-9]{10}$/)).min(1).max(5000)
const ApplyBody = z.object({ ids: IDS.optional(), what: z.enum(['all', 'transcript', 'frames']).optional() }).strict()

const SettingsBody = RedactSettingsSchema.partial()

function routes(ctx: FeatureContext) {
  return async (req: IncomingMessage, res: ServerResponse, parts: string[]): Promise<boolean> => {
    if (parts[1] !== 'redact') return false
    const id = parts[2]
    const method = req.method ?? 'GET'
    try {
      if (!id) return void sendJson(res, 404, { error: 'which recording?' }), true
      if (id === 'settings' && parts.length === 3) {
        if (method === 'GET') return void sendJson(res, 200, await readRedactSettings(ctx.library.dataDir)), true
        if (method === 'PUT') {
          const body = SettingsBody.parse(await readJsonBody(req, 4 * 1024).catch(() => ({})))
          return void sendJson(res, 200, await writeRedactSettings(ctx.library.dataDir, body)), true
        }
        return false
      }
      if (!REC.test(id)) throw new BadId(`not a recording id: ${id}`)
      if (!(await ctx.library.get(id).catch(() => undefined))) return void sendJson(res, 404, { error: 'no such recording' }), true
      if (parts.length === 3 && method === 'GET') return void sendJson(res, 200, await overview(ctx.library, id)), true
      if (parts.length === 3 && method === 'POST') {
        const body = ApplyBody.parse(await readJsonBody(req, 256 * 1024).catch(() => ({})))
        return void sendJson(res, 200, await applyAll(ctx.library, id, body, ctx.now())), true
      }
      if (parts[3] === 'scan' && parts.length === 4 && method === 'POST') {
        void startScan(ctx.library, id).catch(() => undefined)
        return void sendJson(res, 202, { scanning: true }), true
      }
      return false
    } catch (error) {
      const status = error instanceof BadId || error instanceof z.ZodError ? 400 : 500
      const message = error instanceof z.ZodError ? error.issues.map((i) => `${i.path.join('.') || 'body'}: ${i.message}`).join('; ') : (error as Error).message
      sendJson(res, status, { error: message })
      return true
    }
  }
}

export function redactTools(server: McpServer, deps: FeatureMcpDeps): void {
  const lib = deps.library
  server.registerTool('formrec_redact_scan', {
    title: 'Find secrets in a recording',
    description: 'Find what looks secret in a recording: emails, card numbers (Luhn), phone numbers, keys and tokens in its transcript, captions and AI outputs, and (frames: true, needs Tesseract installed on this computer) in the picture, where each is a suggested blur with a time span and a box (0 to 1 on the picture). The reply holds kinds, places, times and boxes only, never the secret text. Apply what was found with formrec_redact_apply.',
    inputSchema: {
      id: z.string().regex(REC).describe('recording id from formrec_list'),
      frames: z.boolean().optional().describe('also scan the picture (slow: about a second per sampled frame; default true)'),
    },
    annotations: UPDATES,
  }, ({ id, frames }, extra) => reply(async () => {
    if (!(await lib.get(id))) throw new Error(`no recording ${id}; formrec_list has the ids`)
    if (frames !== false) await startScan(lib, id, { signal: extra.signal })
    const o = await overview(lib, id)
    return { id, ...o }
  }))
  server.registerTool('formrec_redact_apply', {
    title: 'Remove the secrets found in a recording',
    description: 'Replace what formrec_redact_scan found: in the transcript, captions and AI outputs each match becomes a fixed word such as "[redacted card]" (the transcript files are written again), and each picture suggestion becomes a blur on the annotate track (drawn by the player and by exports; the source video is never changed). Pass ids to apply some, or none for all. The reply holds counts by kind, never the secret text.',
    inputSchema: {
      id: z.string().regex(REC),
      ids: IDS.optional().describe('finding and suggestion ids from formrec_redact_scan'),
      what: z.enum(['all', 'transcript', 'frames']).optional().describe('default all'),
    },
    annotations: { ...UPDATES, destructiveHint: true },
  }, ({ id, ids, what }) => reply(async () => {
    if (!(await lib.get(id))) throw new Error(`no recording ${id}; formrec_list has the ids`)
    return { id, ...(await applyAll(lib, id, { ids, what }, new Date())) }
  }))
}

export const feature: Feature = {
  id: 'redact',
  routes,
  mcp: redactTools,
}
