/**
 * The live feature: a studio take streams to RTMP or RTMPS destinations (YouTube, Twitch, LinkedIn, Facebook, a custom
 * server) while it records. What is sent is what the player would show; the recording never depends on it (stream.ts).
 *
 *   GET    /api/live/destinations            the destinations, keys masked: { destinations: [{ id, name, url, enabled, keySet }] }
 *   PUT    /api/live/destinations            { id?, name, url, key?, enabled? } add one, or change one (no key keeps the saved key)
 *   DELETE /api/live/destinations/:id        forget one (also ?id=)
 *   POST   /api/live/:sessionId              { destinationIds?, height? } start streaming the take now (default: every enabled
 *                                            destination, 720); takes that start while destinations are enabled stream on their own
 *   DELETE /api/live/:sessionId              stop streaming (the take goes on)
 *   GET    /api/live/:sessionId              { active, status? , error? }: live, reconnecting or failed per destination, seconds sent
 *
 * MCP: formrec_live_destinations, formrec_live_status. Status is also kept in <data>/live/status.json for the MCP process.
 * Stream keys are private: 0600 file, never in a reply, a log, an error or the status.
 */
import { z } from 'zod'
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import type { Feature, FeatureContext, FeatureMcpDeps } from '../types.js'
import { readFeatureJson, writeFeatureJson } from '../store.js'
import { sendJson } from '../../server/http.js'
import { readJsonBody } from '../../server/files.js'
import { SessionError, Sessions, takeEvents } from '../../store/sessions.js'
import { BadId } from '../../store/library.js'
import { ffmpegInfo, ffmpeg as ffmpegBin } from '../edit/media.js'
import { readBubble } from '../edit/adapters.js'
import { reply, READ_ONLY } from '../../mcp/reply.js'
import { HEIGHTS, type LiveHeight } from './compose.js'
import {
  DestinationError, readDestinations, removeDestination, redact, upsertDestination, masked, DestinationInputSchema, type Destination,
} from './destinations.js'
import { LiveStream, type StreamStatus } from './stream.js'

const ID = 'live'
const STATUS_FILE = 'status'

const StartSchema = z.object({
  destinationIds: z.array(z.string().regex(/^d-[a-f0-9]{8}$/)).min(1).max(8).optional(),
  height: z.number().refine((n): n is LiveHeight => (HEIGHTS as readonly number[]).includes(n), { message: `height is one of ${HEIGHTS.join(', ')}` }).optional(),
}).strict()

const StatusFileSchema = z.object({ updatedAt: z.string(), streams: z.array(z.any()) }).passthrough()

class LiveError extends Error {
  constructor(readonly status: number, message: string) {
    super(message)
  }
}

/** The streams of one app: at most one per take. */
class Live {
  private readonly streams = new Map<string, LiveStream>()
  private readonly latest = new Map<string, StreamStatus>()
  private readonly errors = new Map<string, string>()
  private readonly sessions: Sessions
  private saveTimer: NodeJS.Timeout | undefined
  private readonly onControl: (e: { root: string; id: string; action: string }) => void

  constructor(private readonly ctx: FeatureContext) {
    this.sessions = new Sessions(ctx.library)
    this.onControl = (e) => {
      if (e.root !== ctx.library.root) return
      if (e.action === 'start') void this.autoStart(e.id)
      if (e.action === 'stop') void this.streams.get(e.id)?.stop(true).catch(() => undefined)
    }
    takeEvents.on('control', this.onControl)
  }

  private async autoStart(id: string): Promise<void> {
    try {
      if ((await readDestinations(this.ctx.dataDir)).some((d) => d.enabled)) await this.start(id, {})
    } catch (error) {
      this.errors.set(id, (error as Error).message)
    }
  }

  async start(id: string, input: z.infer<typeof StartSchema>): Promise<StreamStatus> {
    const session = await this.sessions.get(id)
    if (session.state !== 'recording' && session.state !== 'paused') throw new LiveError(409, `the take is ${session.state}; a take streams while it records`)
    if (this.streams.get(id)?.active) throw new LiveError(409, 'this take is already streaming; stop it first')
    const all = await readDestinations(this.ctx.dataDir)
    const picked: Destination[] = input.destinationIds ? input.destinationIds.map((d) => all.find((x) => x.id === d) ?? fail(404, `no destination ${d}`)) : all.filter((d) => d.enabled)
    if (picked.length === 0) throw new LiveError(409, 'no destination to stream to: add one and turn it on')
    const info = await ffmpegInfo()
    if (!info.found) throw new LiveError(503, 'live streaming needs FFmpeg (with libx264 and RTMP); install it or set FORMREC_FFMPEG')
    this.errors.delete(id)
    const stream = new LiveStream({
      ffmpeg: ffmpegBin(),
      library: this.ctx.library,
      sessions: this.sessions,
      sessionId: id,
      destinations: picked,
      height: input.height ?? 720,
      bubble: () => readBubble(this.ctx.library, id),
      onStatus: (s) => this.note(s),
    })
    this.streams.set(id, stream)
    stream.start()
    return stream.status()
  }

  async stop(id: string): Promise<StreamStatus | undefined> {
    const stream = this.streams.get(id)
    if (!stream) return undefined
    await stream.stop(false)
    return stream.status()
  }

  status(id: string): { active: boolean; status?: StreamStatus; error?: string } {
    const stream = this.streams.get(id)
    const status = stream?.status() ?? this.latest.get(id)
    const error = this.errors.get(id)
    return { active: stream?.active ?? false, ...(status ? { status } : {}), ...(error ? { error } : {}) }
  }

  private note(status: StreamStatus): void {
    this.latest.set(status.sessionId, status)
    if (this.saveTimer) return
    this.saveTimer = setTimeout(() => {
      this.saveTimer = undefined
      void this.save().catch(() => undefined)
    }, 1000)
    this.saveTimer.unref()
  }

  private async save(): Promise<void> {
    await writeFeatureJson(this.ctx.dataDir, ID, STATUS_FILE, StatusFileSchema, { updatedAt: this.ctx.now().toISOString(), streams: [...this.latest.values()] })
  }

  async close(): Promise<void> {
    takeEvents.off('control', this.onControl)
    if (this.saveTimer) clearTimeout(this.saveTimer)
    await Promise.allSettled([...this.streams.values()].map((s) => s.stop(false)))
    await this.save().catch(() => undefined)
  }
}

function fail(status: number, message: string): never {
  throw new LiveError(status, message)
}

const lives = new Map<FeatureContext, Live>()
function liveOf(ctx: FeatureContext): Live {
  let live = lives.get(ctx)
  if (!live) {
    live = new Live(ctx)
    lives.set(ctx, live)
  }
  return live
}

function statusOf(error: unknown): number {
  if (error instanceof LiveError || error instanceof DestinationError || error instanceof SessionError) return error.status
  if (error instanceof z.ZodError || error instanceof SyntaxError) return 400
  if (error instanceof BadId) return 404
  return 500
}

/** An error message that cannot carry a key, whatever FFmpeg or a parser put in it. */
async function safe(dataDir: string, error: unknown): Promise<string> {
  const message = error instanceof z.ZodError ? error.issues.map((i) => `${i.path.join('.') || 'body'}: ${i.message}`).join('; ') : (error as Error).message
  return redact(message, await readDestinations(dataDir).catch(() => []))
}

function routes(ctx: FeatureContext) {
  const live = liveOf(ctx)
  return async (req: IncomingMessage, res: ServerResponse, parts: string[], url: URL): Promise<boolean> => {
    if (parts[1] !== ID) return false
    const [, , what, extra] = parts
    const method = req.method ?? 'GET'
    if (!what) return false
    try {
      if (what === 'destinations') {
        if (!extra && method === 'GET') {
          sendJson(res, 200, { destinations: (await readDestinations(ctx.dataDir)).map(masked) })
          return true
        }
        if (!extra && method === 'PUT') {
          sendJson(res, 200, await upsertDestination(ctx.dataDir, DestinationInputSchema.parse(await readJsonBody(req, 8 * 1024))))
          return true
        }
        if (method === 'DELETE') {
          const id = extra ?? url.searchParams.get('id') ?? ''
          if (!(await removeDestination(ctx.dataDir, id))) throw new DestinationError(404, `no destination ${id}`)
          sendJson(res, 200, { removed: id })
          return true
        }
        return false
      }
      if (extra) return false
      if (method === 'GET') {
        sendJson(res, 200, live.status(what))
        return true
      }
      if (method === 'POST') {
        const input = StartSchema.parse((await readJsonBody(req, 4096).catch(() => ({}))) ?? {})
        sendJson(res, 202, { active: true, status: await live.start(what, input) })
        return true
      }
      if (method === 'DELETE') {
        const stopped = await live.stop(what)
        if (!stopped) throw new LiveError(404, 'this take is not streaming')
        sendJson(res, 200, { active: false, status: stopped })
        return true
      }
      return false
    } catch (error) {
      sendJson(res, statusOf(error), { error: await safe(ctx.dataDir, error) })
      return true
    }
  }
}

async function start(ctx: FeatureContext): Promise<void> {
  liveOf(ctx)
}

async function stop(): Promise<void> {
  const all = [...lives.values()]
  lives.clear()
  await Promise.allSettled(all.map((l) => l.close()))
}

function mcp(server: McpServer, deps: FeatureMcpDeps): void {
  server.registerTool('formrec_live_destinations', {
    title: 'Live streaming destinations',
    description: 'Where a studio take can stream while it records (YouTube, Twitch, LinkedIn, Facebook or a custom RTMP or RTMPS server). action "list": the destinations, with the stream key masked. "add": name, url (the ingest address, such as rtmps://a.rtmps.youtube.com:443/live2) and key. "update": id, and any of name, url, key, enabled (a missing key keeps the saved one). "remove": id. Stream keys are secrets: they are saved on this computer only, in a private file, and are never returned. A take streams to every enabled destination when it starts, and the record bar shows the state.',
    inputSchema: {
      action: z.enum(['list', 'add', 'update', 'remove']),
      id: z.string().regex(/^d-[a-f0-9]{8}$/).optional().describe('update, remove: the destination id from list'),
      name: z.string().max(60).optional(),
      url: z.string().max(500).optional().describe('the ingest address, rtmp:// or rtmps://, without the key'),
      key: z.string().max(500).optional().describe('the stream key (never shown again)'),
      enabled: z.boolean().optional(),
    },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
  }, (input) => reply(async () => {
    try {
      if (input.action === 'list') return { destinations: (await readDestinations(deps.dataDir)).map(masked) }
      if (input.action === 'remove') {
        if (!input.id || !(await removeDestination(deps.dataDir, input.id))) throw new DestinationError(404, `no destination ${input.id ?? ''}`.trim())
        return { removed: input.id }
      }
      if (input.action === 'update' && !input.id) throw new DestinationError(400, 'update needs the destination id')
      const old = input.id ? (await readDestinations(deps.dataDir)).find((d) => d.id === input.id) : undefined
      if (input.action === 'update' && !old) throw new DestinationError(404, `no destination ${input.id}`)
      return { destination: await upsertDestination(deps.dataDir, DestinationInputSchema.parse({
        ...(input.id ? { id: input.id } : {}),
        name: input.name ?? old?.name,
        url: input.url ?? old?.url,
        ...(input.key ? { key: input.key } : {}),
        enabled: input.enabled ?? old?.enabled ?? true,
      })) }
    } catch (error) {
      throw new Error(await safe(deps.dataDir, error))
    }
  }))
  server.registerTool('formrec_live_status', {
    title: 'Live streaming status',
    description: 'How the studio takes that streamed live are doing: per take (sessionId) the state (starting, live, reconnecting, failed, stopped), and per destination its state, the reason it is not live (an FFmpeg message, never a key), the seconds sent and the failed tries in a row. Read from the running app\'s status file, so updatedAt says how recent it is. Recording never depends on the stream.',
    inputSchema: { sessionId: z.string().max(100).optional().describe('only this take') },
    annotations: READ_ONLY,
  }, (input) => reply(async () => {
    const file = await readFeatureJson(deps.dataDir, ID, STATUS_FILE, StatusFileSchema)
    const streams = (file?.streams ?? []).filter((s: { sessionId?: string }) => !input.sessionId || s.sessionId === input.sessionId)
    return { updatedAt: file?.updatedAt ?? null, streams }
  }))
}

export const feature: Feature = { id: ID, routes, start, stop, mcp }
