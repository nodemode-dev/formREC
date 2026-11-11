/**
 * Shared by the apps-slack tests: a fake Slack (a local HTTP server that records every request and answers the way
 * Slack's documented methods do), a test-local AppContext over a temp FormRec data folder built from share's store
 * functions (the relay's own factory is another piece), and signed-request helpers.
 */
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { writeFile } from 'node:fs/promises'
import path from 'node:path'
import { z } from 'zod'
import { Library } from '../src/store/library.js'
import { readFeatureJson, writeFeatureJson } from '../src/features/store.js'
import { findShare, listShares, readSettings, saveShare } from '../src/features/share/store.js'
import { mayPreview } from '../src/features/share/access.js'
import type { AppContext, AppEvent, AppId, AppShareInfo, IntegrationApp } from '../src/apps/types.js'
import { sign } from '../src/apps/slack.js'
import { tempDir } from './helpers.js'

export const SIGNING = 'signing-secret-for-tests'
export const BASE = 'https://relay.example.com'
export const NOW = new Date('2026-11-10T12:00:00Z')

export interface Seen { method: string; path: string; headers: http.IncomingHttpHeaders; raw: string; body: any }

export interface FakeSlack {
  url: string
  seen: Seen[]
  /** Replies by Web API method name; the default is { ok: true }. */
  replies: Record<string, unknown>
  hits(p: string): Seen[]
  waitFor(p: string, count?: number): Promise<Seen[]>
  close(): Promise<void>
}

export async function fakeSlack(): Promise<FakeSlack> {
  const seen: Seen[] = []
  const replies: Record<string, unknown> = {}
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (c: Buffer) => chunks.push(c))
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8')
      let body: unknown = raw
      const type = String(req.headers['content-type'] ?? '')
      if (type.includes('json')) body = JSON.parse(raw)
      else if (type.includes('x-www-form-urlencoded')) body = Object.fromEntries(new URLSearchParams(raw))
      seen.push({ method: req.method ?? '', path: req.url ?? '', headers: req.headers, raw, body })
      const name = (req.url ?? '').replace(/^\/api\//, '')
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(replies[name] ?? { ok: true }))
    })
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  const hits = (p: string): Seen[] => seen.filter((s) => s.path === p)
  return {
    url, seen, replies, hits,
    async waitFor(p, count = 1) {
      for (let i = 0; i < 200; i++) {
        if (hits(p).length >= count) return hits(p)
        await new Promise((r) => setTimeout(r, 25))
      }
      throw new Error(`no ${p} request reached the fake Slack; saw ${seen.map((s) => s.path).join(', ')}`)
    },
    close: () => new Promise((r) => { server.close(() => r()); server.closeAllConnections() }),
  }
}

export interface Kit {
  dataDir: string
  library: Library
  ctx: AppContext
  slack: FakeSlack
  config: Record<string, string>
  emit(event: AppEvent): void
  listeners: ((e: AppEvent) => void)[]
  logs: string[]
}

export async function makeKit(app: IntegrationApp, extraConfig: Record<string, string> = {}, over?: { dataDir: string; library: Library }): Promise<Kit> {
  const dataDir = over?.dataDir ?? (await tempDir('formrec-slack-'))
  const library = over?.library ?? new Library(dataDir)
  const slack = await fakeSlack()
  const config: Record<string, string> = { client_id: 'cid', client_secret: 'csecret', signing_secret: SIGNING, notification_channel: '', api_base: `${slack.url}/api`, ...extraConfig }
  const listeners: ((e: AppEvent) => void)[] = []
  const logs: string[] = []
  const info = async (recordingId: string, share: Awaited<ReturnType<typeof findShare>> & {}): Promise<AppShareInfo | undefined> => {
    const rec = await library.get(recordingId).catch(() => undefined)
    if (!rec) return undefined
    const settings = await readSettings(dataDir)
    const preview = mayPreview(share.share, settings, NOW)
    const id = share.share.shareId
    return {
      url: `${BASE}/v/${id}`, shareId: id, embedUrl: `${BASE}/e/${id}`, preview,
      title: preview ? rec.title : '', summary: preview ? rec.summary ?? '' : '', durationMs: rec.durationMs, width: 1280, height: 720,
      ...(preview ? { posterUrl: `${BASE}/s-api/${id}/media/poster` } : {}), ownerName: preview ? 'Mack' : undefined, createdAt: share.share.createdAt,
    }
  }
  const ctx: AppContext = {
    publicBase: BASE,
    async lookup(link) {
      let u: URL
      try { u = new URL(link) } catch { return undefined }
      const m = /^\/(?:v|e)\/([A-Za-z0-9_-]{22})$/.exec(u.pathname)
      const found = m ? await findShare(library, m[1]!) : undefined
      return found ? info(found.recordingId, found) : undefined
    },
    async recent(limit) {
      const out: AppShareInfo[] = []
      for (const s of (await listShares(library)).slice(0, limit)) {
        const i = await info(s.recordingId, s)
        if (i) out.push(i)
      }
      return out
    },
    config: async () => ({ ...config }),
    readState: <T,>(id: AppId, name: string, schema: z.ZodType<T>) => readFeatureJson(dataDir, `apps-${id}`, name, schema),
    writeState: async <T,>(id: AppId, name: string, schema: z.ZodType<T>, value: T) => { await writeFeatureJson(dataDir, `apps-${id}`, name, schema, value) },
    on: (l) => { listeners.push(l) },
    fetch: globalThis.fetch,
    now: () => NOW,
    log: (_id, message) => { logs.push(message) },
  }
  return { dataDir, library, ctx, slack, config, listeners, logs, emit: (e) => listeners.forEach((l) => l(e)) }
}

/** A recording with a poster, shared. */
export async function shareRecording(kit: Kit, id: string, title: string, input: Parameters<typeof saveShare>[2] = { privacy: 'link' }): Promise<string> {
  await kit.library.prepare(id)
  await writeFile(path.join(kit.library.folder(id), 'video.webm'), Buffer.concat([Buffer.from([0x1a, 0x45, 0xdf, 0xa3]), Buffer.alloc(2000, 7)]))
  await kit.library.save({
    formrec: 1, id, title, summary: `About ${title}`, source: 'person', createdAt: '2026-11-01T10:00:00.000Z', mode: 'walkthrough', video: 'video.webm', durationMs: 83_000,
    chapters: [{ stepId: 'a', title: 'Opening', say: 'Hello there', startMs: 0, endMs: 83_000, code: [] }],
  })
  return (await saveShare(kit.library, id, input, 'person', NOW)).shareId
}

/** POST to a handler with a Slack-signed body. Returns the status and body. */
export async function post(app: IntegrationApp, kit: Kit, route: string, body: string, opts: { secret?: string; ts?: number; contentType?: string; signature?: string } = {}): Promise<{ status: number; text: string }> {
  const ts = String(opts.ts ?? Math.floor(NOW.getTime() / 1000))
  const headers = { 'content-type': opts.contentType ?? 'application/json', 'x-slack-request-timestamp': ts, 'x-slack-signature': opts.signature ?? sign(opts.secret ?? SIGNING, ts, body) }
  return call(app, kit, 'POST', route, body, headers)
}

export async function call(app: IntegrationApp, kit: Kit, method: string, route: string, body: string, headers: Record<string, string> = {}): Promise<{ status: number; text: string; headers: http.IncomingHttpHeaders }> {
  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? '/', BASE)
    const parts = url.pathname.split('/').filter(Boolean).slice(2)
    app.handle!(req, res, parts, url, kit.ctx).then((done) => { if (!done) res.writeHead(404).end('no') }, (e: Error) => res.writeHead(500).end(e.message))
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  try {
    const r = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/apps/slack/${route}`, { method, headers, body: method === 'GET' ? undefined : body, redirect: 'manual' })
    return { status: r.status, text: await r.text(), headers: Object.fromEntries(r.headers) as http.IncomingHttpHeaders }
  } finally {
    server.closeAllConnections()
    await new Promise<void>((r) => server.close(() => r()))
  }
}

export const TEAM = { teamId: 'T1', teamName: 'Acme', botToken: 'xoxb-test-token', botUserId: 'UBOT', installerId: 'U_OWNER', installedAt: NOW.toISOString() }

export async function install(kit: Kit): Promise<void> {
  await kit.ctx.writeState('slack', 'installations', z.any(), { teams: { T1: TEAM } })
}
