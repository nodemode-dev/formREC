/**
 * Shared by the Salesforce and HubSpot app tests: a test-local AppContext over a temp FormRec data folder (shares
 * come from the share store, state files live under <data>/apps/<id>/), a tiny host that routes /apps/<id>/... to an
 * app's handle(), and recording servers that stand in for the vendors' APIs and keep every request they got.
 */
import http from 'node:http'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
import type { AddressInfo } from 'node:net'
import type { z } from 'zod'
import { Library } from '../src/store/library.js'
import { findShare, listShares, shareNews } from '../src/features/share/store.js'
import type { AppContext, AppEvent, AppId, AppShareInfo, IntegrationApp } from '../src/apps/types.js'
import type { Share } from '../src/features/share/model.js'

export interface Seen {
  method: string
  url: string
  headers: http.IncomingHttpHeaders
  body: string
}

export interface TestCtx extends AppContext {
  setConfig(appId: AppId, values: Record<string, string>): void
  setNow(date: Date): void
  logs: string[]
  emit(event: AppEvent): void
  /** Turns share events (a viewer's email and progress) into AppEvents the way the relay's context does. */
  bridgeShareEvents(): void
}

export function makeCtx(library: Library, publicBase: () => string): TestCtx {
  const configs = new Map<AppId, Record<string, string>>()
  const listeners: ((e: AppEvent) => void)[] = []
  let now = new Date()
  let moved = false
  const logs: string[] = []
  const infoOf = async (shareId: string, share: Share, recordingId: string): Promise<AppShareInfo | undefined> => {
    const rec = await library.get(recordingId)
    if (!rec) return undefined
    return {
      url: `${publicBase()}/v/${shareId}`,
      shareId,
      embedUrl: `${publicBase()}/e/${shareId}`,
      preview: share.privacy === 'link',
      title: rec.title,
      summary: rec.summary,
      durationMs: rec.durationMs ?? 0,
      width: 1280,
      height: 720,
      createdAt: share.createdAt,
    }
  }
  const ctx: TestCtx = {
    get publicBase() {
      return publicBase()
    },
    async lookup(link) {
      const m = /\/(?:v|e)\/([A-Za-z0-9_-]{22})/.exec(link)
      const found = m ? await findShare(library, m[1]!) : undefined
      return found ? infoOf(found.share.shareId, found.share, found.recordingId) : undefined
    },
    async recent(limit) {
      const out: AppShareInfo[] = []
      for (const s of (await listShares(library)).slice(0, limit)) {
        const info = await infoOf(s.share.shareId, s.share, s.recordingId)
        if (info) out.push(info)
      }
      return out
    },
    async config(appId) {
      return configs.get(appId) ?? {}
    },
    async readState<T>(appId: AppId, name: string, schema: z.ZodType<T>) {
      const text = await readFile(path.join(library.dataDir, 'apps', appId, `${name}.json`), 'utf8').catch(() => undefined)
      return text === undefined ? undefined : schema.parse(JSON.parse(text))
    },
    async writeState<T>(appId: AppId, name: string, schema: z.ZodType<T>, value: T) {
      const dir = path.join(library.dataDir, 'apps', appId)
      await mkdir(dir, { recursive: true, mode: 0o700 })
      await writeFile(path.join(dir, `${name}.json`), JSON.stringify(schema.parse(value)), { mode: 0o600 })
    },
    on(listener) {
      listeners.push(listener)
    },
    fetch: (input, init) => fetch(input, init),
    now: () => (moved ? now : new Date()),
    log(_appId, message) {
      logs.push(message)
    },
    setConfig(appId, values) {
      configs.set(appId, values)
    },
    setNow(date) {
      now = date
      moved = true
    },
    logs,
    emit(event) {
      for (const l of listeners) l(event)
    },
    bridgeShareEvents() {
      let tail: Promise<unknown> = Promise.resolve()
      shareNews.on('event', (dataDir, recordingId, e) => {
        if (dataDir !== library.dataDir || !e.email || !['view', 'progress', 'complete'].includes(e.type)) return
        tail = tail.then(() => library.get(recordingId)).then((rec) =>
          ctx.emit({
            type: 'viewed',
            shareId: e.shareId,
            url: `${publicBase()}/v/${e.shareId}`,
            title: rec?.title ?? 'Recording',
            who: e.email!,
            detail: `${Math.round(e.type === 'complete' ? 100 : (e.percent ?? 0))}%`,
            atMs: e.atMs,
            ts: e.ts,
          }),
        )
      })
    },
  }
  return ctx
}

/** An HTTP server that answers /apps/<id>/<parts...> with the app's handle(), as the relay does. */
export async function serveApp(apps: IntegrationApp | IntegrationApp[], ctx: AppContext): Promise<{ base: string; close(): Promise<void> }> {
  const list = Array.isArray(apps) ? apps : [apps]
  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://x')
    const parts = url.pathname.split('/').filter(Boolean)
    const app = list.find((a) => a.id === parts[1])
    if (parts[0] !== 'apps' || !app?.handle) {
      res.writeHead(404).end()
      return
    }
    app.handle(req, res, parts.slice(2), url, ctx).then(
      (done) => {
        if (!done) res.writeHead(404).end()
      },
      () => res.writeHead(500).end(),
    )
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  return {
    base: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    close: () => new Promise<void>((r) => server.close(() => r())),
  }
}

export type Responder = (req: Seen) => { status?: number; body?: unknown; headers?: Record<string, string> } | undefined

/** A fake vendor API: records every request, answers with the responder (404 when it returns undefined). */
export async function fakeApi(respond: Responder): Promise<{ base: string; seen: Seen[]; close(): Promise<void> }> {
  const seen: Seen[] = []
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (c: Buffer) => chunks.push(c))
    req.on('end', () => {
      const entry: Seen = { method: req.method ?? 'GET', url: req.url ?? '/', headers: req.headers, body: Buffer.concat(chunks).toString('utf8') }
      seen.push(entry)
      const r = respond(entry)
      res.writeHead(r ? (r.status ?? 200) : 404, { 'content-type': 'application/json', ...(r?.headers ?? {}) })
      res.end(JSON.stringify(r?.body ?? {}))
    })
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  return { base: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, seen, close: () => new Promise<void>((r) => server.close(() => r())) }
}

/** A share of a small recording, ready for lookup. */
export async function shared(library: Library, id: string, title: string): Promise<{ shareId: string; recordingId: string }> {
  const { saveShare } = await import('../src/features/share/store.js')
  await library.prepare(id)
  await writeFile(path.join(library.folder(id), 'video.webm'), Buffer.concat([Buffer.from([0x1a, 0x45, 0xdf, 0xa3]), Buffer.alloc(64)]))
  await library.save({ formrec: 1, id, title, summary: '', source: 'person', createdAt: '2026-11-10T09:00:00.000Z', mode: 'camera', video: 'video.webm', durationMs: 90_000, chapters: [] })
  const share = await saveShare(library, id, { privacy: 'link' }, 'person')
  return { shareId: share.shareId, recordingId: id }
}

export async function waitFor(check: () => boolean, ms = 5000): Promise<void> {
  const end = Date.now() + ms
  while (!check()) {
    if (Date.now() > end) throw new Error('timed out waiting')
    await new Promise((r) => setTimeout(r, 20))
  }
}
