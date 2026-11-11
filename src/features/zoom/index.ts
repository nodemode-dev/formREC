/**
 * The zoom feature: import Zoom cloud recordings into the library with the person's own Zoom app (Server-to-Server
 * OAuth, or a General app with the authorization code flow and PKCE through a loopback redirect). Routes (behind the
 * run's token):
 *   GET    /api/zoom                         the connection (never a secret): method, ids, auto-import, last check, last error, count
 *   PUT    /api/zoom/settings                { method, accountId, clientId, clientSecret (write-only), userId, scope, autoImport, pollMinutes }
 *   DELETE /api/zoom                         forget the app, the secret and the tokens (imported recordings stay)
 *   POST   /api/zoom/test                    ask Zoom for a token now -> the connection
 *   POST   /api/zoom/connect                 General app: start the PKCE sign-in -> { authUrl, redirectUri }
 *   GET    /api/zoom/connect                 { state: waiting | done | failed | none, error }
 *   GET    /api/zoom/recordings?from&to&next one page (30) of cloud meetings, each marked imported or not
 *   POST   /api/zoom/import                  { uuids: [...] } import the meetings picked (one at a time)
 *   POST   /api/zoom/check                   look for new recordings now (what auto-import does on its timer)
 *   GET    /api/zoom/imported                { ids: [recording ids imported from Zoom] } for the Library's Zoom meetings filter
 *   GET    /api/zoom/recordings/:id          the meeting a recording came from (zoom.json)
 * MCP: formrec_zoom_import { action: list | import | status }. Files added to a recording: zoom-chat.md, zoom-audio.m4a.
 */
import type { IncomingMessage, ServerResponse } from 'node:http'
import { z } from 'zod'
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { readJsonBody } from '../../server/files.js'
import { OPEN_WORLD, reply } from '../../mcp/reply.js'
import type { Feature, FeatureContext, FeatureMcpDeps } from '../types.js'
import { checkNow, tick } from './auto.js'
import { accessToken, getMeeting, listRecordings, PAGE_SIZE, ZoomError, type ZoomMeeting } from './client.js'
import { importMeeting, pickFiles, zoomOf, ZOOM_FILES, type ImportOutcome } from './import.js'
import { beginSignIn, cancelSignIn, pendingFor } from './oauth.js'
import { disconnect, patchSettings, publicState, readImported, SettingsPatchSchema } from './settings.js'
import type { ImportHost } from '../library/index.js'

type Host = ImportHost & { dataDir: string }

function json(res: ServerResponse, status: number, body: unknown): true {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }).end(JSON.stringify(body))
  return true
}

async function body<T>(req: IncomingMessage, schema: z.ZodType<T>): Promise<T> {
  return schema.parse(await readJsonBody(req, 64 * 1024).catch(() => ({})))
}

const DATE = z.string().regex(/^\d{4}-\d{2}-\d{2}$/)
const UUIDS = z.array(z.string().min(1).max(300)).min(1).max(30)

/** One meeting as lists show it: what it is, what Zoom has for it, whether it came in. */
export function summarize(m: ZoomMeeting, imported: Record<string, { recordingId: string }>) {
  const picked = pickFiles(m.recording_files)
  return {
    uuid: m.uuid,
    meetingId: m.id === undefined ? undefined : String(m.id),
    topic: m.topic,
    startTime: m.start_time,
    durationMinutes: m.duration,
    hasVideo: Boolean(picked.video),
    transcript: Boolean(picked.transcript),
    chat: Boolean(picked.chat),
    audio: Boolean(picked.audio),
    imported: Boolean(imported[m.uuid]),
    recordingId: imported[m.uuid]?.recordingId,
  }
}

/** A page of the meetings Zoom has (30), marked with what is imported. */
export async function listPage(dataDir: string, q: { from?: string; to?: string; next?: string }) {
  const [list, have] = await Promise.all([listRecordings(dataDir, q), readImported(dataDir)])
  return { from: list.from, to: list.to, nextPageToken: list.next_page_token || undefined, pageSize: PAGE_SIZE, meetings: list.meetings.map((m) => summarize(m, have.items)) }
}

/** Import the meetings picked, each as its own step, so one that fails does not stop the rest. */
export async function importPicked(host: Host, uuids: readonly string[]) {
  const imported: ImportOutcome[] = []
  const errors: { uuid: string; message: string }[] = []
  for (const uuid of new Set(uuids)) {
    try {
      imported.push(await importMeeting(host, await getMeeting(host.dataDir, uuid)))
    } catch (error) {
      errors.push({ uuid, message: (error as Error).message })
    }
  }
  return { imported: imported.filter((o) => o.status === 'imported'), skipped: imported.filter((o) => o.status === 'skipped'), errors }
}

function routes(ctx: FeatureContext) {
  return async (req: IncomingMessage, res: ServerResponse, parts: string[], url: URL): Promise<boolean> => {
    if (parts[1] !== 'zoom') return false
    const method = req.method ?? 'GET'
    const [, , kind, arg] = parts
    try {
      if (!kind && method === 'GET') return json(res, 200, await publicState(ctx.dataDir))
      if (!kind && method === 'DELETE') { cancelSignIn(ctx.dataDir); await disconnect(ctx.dataDir); return json(res, 200, await publicState(ctx.dataDir)) }
      if (kind === 'settings' && !arg && method === 'PUT') {
        await patchSettings(ctx.dataDir, await body(req, SettingsPatchSchema))
        return json(res, 200, await publicState(ctx.dataDir))
      }
      if (kind === 'test' && method === 'POST') {
        try { await accessToken(ctx.dataDir, true) } catch (error) { return json(res, 400, { error: (error as Error).message }) }
        return json(res, 200, await publicState(ctx.dataDir))
      }
      if (kind === 'connect' && method === 'POST') {
        try {
          const p = await beginSignIn(ctx.dataDir)
          return json(res, 200, { authUrl: p.authUrl, redirectUri: p.redirectUri })
        } catch (error) {
          return json(res, 400, { error: (error as Error).message })
        }
      }
      if (kind === 'connect' && method === 'GET') {
        const p = pendingFor(ctx.dataDir)
        return json(res, 200, { state: p?.state ?? 'none', error: p?.error })
      }
      if (kind === 'recordings' && !arg && method === 'GET') {
        const from = DATE.safeParse(url.searchParams.get('from') ?? undefined)
        const to = DATE.safeParse(url.searchParams.get('to') ?? undefined)
        const next = url.searchParams.get('next') ?? undefined
        return json(res, 200, await listPage(ctx.dataDir, { from: from.success ? from.data : undefined, to: to.success ? to.data : undefined, next: next?.slice(0, 500) }))
      }
      if (kind === 'recordings' && arg && /^[a-z0-9][a-z0-9-]{0,80}$/.test(arg) && method === 'GET') {
        if (!(await ctx.library.exists(arg))) return json(res, 404, { error: `no recording ${arg}` })
        return json(res, 200, (await zoomOf(ctx, arg)) ?? null)
      }
      if (kind === 'import' && method === 'POST') return json(res, 200, await importPicked(ctx, (await body(req, z.object({ uuids: UUIDS }))).uuids))
      if (kind === 'check' && method === 'POST') return json(res, 200, await checkNow(ctx))
      if (kind === 'imported' && method === 'GET') {
        const have = (await readImported(ctx.dataDir)).items
        const alive = await Promise.all(Object.values(have).map(async (i) => ((await ctx.library.exists(i.recordingId)) ? i.recordingId : undefined)))
        return json(res, 200, { ids: alive.filter((x): x is string => x !== undefined) })
      }
      return json(res, 404, { error: 'no such zoom route' })
    } catch (error) {
      if (error instanceof z.ZodError) return json(res, 400, { error: error.issues.map((i) => `${i.path.join('.') || 'value'}: ${i.message}`) })
      if (error instanceof ZoomError) return json(res, 502, { error: error.message })
      throw error
    }
  }
}

// --- the timer ---

const timers = new Map<FeatureContext, NodeJS.Timeout>()

async function start(ctx: FeatureContext): Promise<void> {
  const old = timers.get(ctx)
  if (old) clearInterval(old)
  const t = setInterval(() => void tick(ctx).catch(() => undefined), 60_000)
  t.unref()
  timers.set(ctx, t)
}

async function stop(): Promise<void> {
  for (const t of timers.values()) clearInterval(t)
  timers.clear()
}

// --- MCP ---

const MeetingOut = z.object({
  uuid: z.string(), meetingId: z.string().optional(), topic: z.string(), startTime: z.string(), durationMinutes: z.number(),
  hasVideo: z.boolean(), transcript: z.boolean(), chat: z.boolean(), audio: z.boolean(), imported: z.boolean(), recordingId: z.string().optional(),
})
const OutcomeOut = z.object({ status: z.enum(['imported', 'skipped']), recordingId: z.string(), topic: z.string(), reason: z.string().optional(), transcript: z.boolean().optional(), chat: z.boolean().optional(), audio: z.boolean().optional(), warnings: z.array(z.string()).optional() })
const ZoomOut = {
  action: z.enum(['list', 'import', 'status']),
  connected: z.boolean().describe('whether a Zoom app is connected (Settings, Zoom)'),
  autoImport: z.boolean().optional(),
  lastCheck: z.string().optional(),
  lastError: z.string().optional(),
  importedCount: z.number().optional(),
  meetings: z.array(MeetingOut).optional().describe('list: one page of cloud meetings, 30 at most'),
  nextPageToken: z.string().optional().describe('list: pass it as next for the following page'),
  imported: z.array(OutcomeOut).optional().describe('import: the meetings brought into the library'),
  skipped: z.array(OutcomeOut).optional().describe('import: meetings imported before'),
  errors: z.array(z.object({ uuid: z.string(), message: z.string() })).optional(),
}

function mcp(server: McpServer, deps: FeatureMcpDeps): void {
  server.registerTool('formrec_zoom_import', {
    title: 'Import Zoom cloud recordings',
    description: 'Zoom cloud recordings, through the Zoom app the person connected in Settings, Zoom. action "list": one page (30) of cloud meetings, newest range first, optional from and to (yyyy-mm-dd, at most a month apart) and next (the previous page\'s nextPageToken), each marked with whether it is imported. action "import": give uuids from a list; each meeting\'s MP4 is imported into the library (with its transcript VTT, chat and audio when Zoom has them), once only. action "status": the connection, auto-import, the last check and the last error. Reads from and downloads from Zoom, so it needs the internet.',
    inputSchema: {
      action: z.enum(['list', 'import', 'status']),
      from: DATE.optional().describe('list: first day, yyyy-mm-dd UTC'),
      to: DATE.optional().describe('list: last day, yyyy-mm-dd UTC'),
      next: z.string().max(500).optional().describe('list: nextPageToken from the previous page'),
      uuids: UUIDS.optional().describe('import: meeting uuids from a list'),
    },
    outputSchema: ZoomOut,
    annotations: OPEN_WORLD,
  }, (input) => reply(async () => {
    const state = await publicState(deps.dataDir)
    const head = { action: input.action, connected: state.connected, autoImport: state.autoImport, lastCheck: state.lastCheck, lastError: state.lastError?.message, importedCount: state.imported }
    if (input.action === 'status') return head
    if (input.action === 'list') {
      const page = await listPage(deps.dataDir, { from: input.from, to: input.to, next: input.next })
      return { ...head, meetings: page.meetings, nextPageToken: page.nextPageToken }
    }
    if (!input.uuids?.length) throw new Error('give uuids from a list to import')
    return { ...head, ...(await importPicked(deps, input.uuids)) }
  }, { structured: true }))
}

export const feature: Feature = { id: 'zoom', files: ZOOM_FILES, routes, start, stop, mcp }
