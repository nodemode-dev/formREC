/**
 * Figma (Loom R4-70): the server half of FormRec's Figma and FigJam plugin (apps/figma), answering /apps/figma/... on
 * the public server. The plugin's UI runs in an iframe with a null origin (https://developers.figma.com/docs/plugins/making-network-requests/),
 * so every answer carries Access-Control-Allow-Origin: * and OPTIONS preflights are answered; the plugin's
 * manifest lists this server in networkAccess.allowedDomains.
 *
 *   GET /apps/figma/recent                     {"recordings":[{shareId,title,url,embedUrl,durationMs,createdAt,posterUrl?}]}
 *   GET /apps/figma/frames/<shareId>           {"shareId","title","url","embedUrl","steps":[{index,atMs,title,link,png}]}
 *   GET /apps/figma/frames/<shareId>/<n>.png   step n's picture, a PNG (src/features/ai/figma.ts framePng)
 *
 * Every route but OPTIONS needs "Authorization: Bearer <token>", compared in constant time with the tokens the owner
 * set in Settings (one per line or comma: one per designer, so one can be revoked alone). Steps are the share's
 * chapters (chapters.vtt from the share server); a recording without chapters is one step at 0:00. Pictures are cut
 * from the share's own video as the share server serves it, so a protected share, whose previews are hidden, is
 * refused here too (403) and never leaks a frame.
 */
import type { IncomingMessage, ServerResponse } from 'node:http'
import { framePng } from '../features/ai/figma.js'
import { ToolMissing } from '../features/ai/media.js'
import { SHARE_ID, timeParam } from '../features/share/model.js'
import type { AppContext, AppShareInfo, IntegrationApp } from './types.js'
import { bearer, safeEqualAny } from './token-check.js'

const MAX_STEPS = 100
const MAX_CONCURRENT_FRAMES = 2
const MIN_TOKEN = 20

export interface Step {
  index: number
  atMs: number
  title: string
  link: string
  png: string
}

let busy = 0
const waiting: (() => void)[] = []

/** At most MAX_CONCURRENT_FRAMES ffmpeg runs at once; the rest queue (a plugin asks for every step together). */
async function slot<T>(work: () => Promise<T>): Promise<T> {
  if (busy >= MAX_CONCURRENT_FRAMES) await new Promise<void>((resolve) => waiting.push(resolve))
  busy++
  try {
    return await work()
  } finally {
    busy--
    waiting.shift()?.()
  }
}

function cors(res: ServerResponse): void {
  res.setHeader('Access-Control-Allow-Origin', '*')
  res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type')
  res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS')
  res.setHeader('Access-Control-Max-Age', '600')
  res.setHeader('Cache-Control', 'no-store')
}

function send(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' }).end(JSON.stringify(body))
}

/** The tokens in Settings: split on newlines and commas, at least MIN_TOKEN characters each (a short one never counts). */
export function tokensOf(setting: string | undefined): string[] {
  return (setting ?? '').split(/[\s,]+/).filter((t) => t.length >= MIN_TOKEN)
}

function hms(text: string): number | undefined {
  const m = /^(?:(\d{1,3}):)?(\d{1,2}):(\d{2})\.(\d{3})$/.exec(text.trim())
  return m ? (((Number(m[1] ?? 0) * 60 + Number(m[2])) * 60 + Number(m[3])) * 1000) + Number(m[4]) : undefined
}

/** Chapters from a WebVTT file (what src/captions/vtt.ts chaptersVtt writes): the start of each cue and its text. */
export function parseChapters(vtt: string): { atMs: number; title: string }[] {
  const out: { atMs: number; title: string }[] = []
  for (const block of vtt.replace(/\r/g, '').split(/\n{2,}/)) {
    const lines = block.split('\n')
    const at = lines.findIndex((l) => l.includes('-->'))
    if (at < 0) continue
    const start = hms(lines[at]!.split('-->')[0]!)
    const title = lines.slice(at + 1).join(' ').replace(/\s+/g, ' ').trim()
    if (start !== undefined && title) out.push({ atMs: start, title: title.slice(0, 200) })
  }
  return out.slice(0, MAX_STEPS)
}

async function stepsOf(ctx: AppContext, info: AppShareInfo): Promise<Step[]> {
  const reply = await ctx.fetch(`${ctx.publicBase}/s-api/${info.shareId}/media/chapters.vtt`).catch(() => undefined)
  const chapters = reply?.ok ? parseChapters(await reply.text()) : []
  const list = chapters.length > 0 ? chapters : [{ atMs: 0, title: info.title }]
  return list.map((c, i) => ({
    index: i + 1,
    atMs: c.atMs,
    title: c.title,
    link: `${info.url}?t=${timeParam(c.atMs)}`,
    png: `/apps/figma/frames/${info.shareId}/${i + 1}.png`,
  }))
}

async function recent(res: ServerResponse, ctx: AppContext): Promise<void> {
  const list = await ctx.recent(30)
  send(res, 200, {
    recordings: list.map((s) => ({
      shareId: s.shareId,
      title: s.preview ? s.title : 'A FormREC recording',
      url: s.url,
      embedUrl: s.embedUrl,
      durationMs: s.preview ? s.durationMs : 0,
      createdAt: s.createdAt,
      ...(s.preview && s.posterUrl ? { posterUrl: s.posterUrl } : {}),
    })),
  })
}

async function frames(res: ServerResponse, ctx: AppContext, shareId: string, n: string | undefined): Promise<void> {
  const info = SHARE_ID.test(shareId) ? await ctx.lookup(`${ctx.publicBase}/v/${shareId}`) : undefined
  if (!info) return send(res, 404, { error: 'not a share' })
  if (!info.preview) return send(res, 403, { error: 'this recording is protected' })
  const steps = await stepsOf(ctx, info)
  if (n === undefined) return send(res, 200, { shareId: info.shareId, title: info.title, url: info.url, embedUrl: info.embedUrl, steps })
  const step = steps[Number(n) - 1]
  if (!step) return send(res, 404, { error: 'no such step' })
  try {
    const png = await slot(() => framePng(`${ctx.publicBase}/s-api/${info.shareId}/media/video`, step.atMs))
    res.writeHead(200, { 'Content-Type': 'image/png', 'Content-Length': png.length }).end(png)
  } catch (error) {
    if (error instanceof ToolMissing) return send(res, 501, { error: error.message })
    send(res, 502, { error: 'no picture at that step' })
  }
}

function allowed(req: IncomingMessage, tokens: string[]): boolean {
  const given = bearer(req)
  return given.length > 0 && safeEqualAny(given, tokens)
}

export const figmaApp: IntegrationApp = {
  id: 'figma',
  title: 'Figma',
  description: 'A Figma and FigJam plugin that lists your recordings and places a frame for each step, with its picture, title and timestamped link.',
  folder: 'apps/figma',
  fields: [
    { key: 'token', label: 'Plugin tokens', secret: true, multiline: true, required: true, help: 'At least 20 random characters; one per designer, on separate lines. Each designer pastes theirs into the plugin once.' },
  ],
  async handle(req, res, parts, _url, ctx) {
    const [route, shareId, file] = parts
    const method = req.method ?? 'GET'
    const known = (route === 'recent' && parts.length === 1) || (route === 'frames' && (parts.length === 2 || (parts.length === 3 && /^\d{1,3}\.png$/.test(file ?? ''))))
    if (!known) return false
    cors(res)
    if (method === 'OPTIONS') return (res.writeHead(204).end(), true)
    if (method !== 'GET') return (send(res, 405, { error: 'method not allowed' }), true)
    if (!allowed(req, tokensOf((await ctx.config('figma'))['token']))) {
      res.setHeader('WWW-Authenticate', 'Bearer realm="formrec-figma"')
      return (send(res, 401, { error: 'the plugin token is missing or wrong' }), true)
    }
    if (route === 'recent') await recent(res, ctx)
    else await frames(res, ctx, shareId!, file === undefined ? undefined : file.slice(0, -4))
    return true
  },
}
