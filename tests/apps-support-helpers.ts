/**
 * Shared by the apps-support tests: an AppContext over a real FormRec data folder (a temp one), answering lookups and
 * the recent list from the share feature's own store functions, and a real HTTP server that gives an app's handle the
 * requests the way the relay will (path segments after /apps/<id>/).
 */
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { stat, writeFile } from 'node:fs/promises'
import path from 'node:path'
import type { z } from 'zod'
import { Library } from '../src/store/library.js'
import { GIF } from '../src/features/share/content.js'
import { findShare, listShares, readSettings, saveShare, stopShare } from '../src/features/share/store.js'
import type { ShareInput } from '../src/features/share/model.js'
import type { AppContext, AppId, AppShareInfo, IntegrationApp } from '../src/apps/types.js'
import { tempDir } from './helpers.js'

export const PUBLIC_BASE = 'https://rec.example.com'
const GIF_BYTES = Buffer.from('R0lGODlhAQABAAAAACw=', 'base64')

export async function makeLibrary(): Promise<Library> {
  return new Library(await tempDir('formrec-apps-support-'))
}

/** A recording with a video and a GIF preview, shared by share's own saveShare. */
export async function shared(lib: Library, id: string, title: string, input: ShareInput = { privacy: 'link' }, withGif = true): Promise<string> {
  await lib.prepare(id)
  await writeFile(path.join(lib.folder(id), 'video.webm'), Buffer.concat([Buffer.from([0x1a, 0x45, 0xdf, 0xa3]), Buffer.alloc(500, 3)]))
  if (withGif) await writeFile(path.join(lib.folder(id), GIF), GIF_BYTES)
  await lib.save({
    formrec: 1, id, title, summary: `About ${title}`, source: 'person', createdAt: '2026-11-01T10:00:00.000Z', mode: 'walkthrough', video: 'video.webm', durationMs: 83_000,
    chapters: [{ stepId: 'a', title: 'One', say: 'Hello', startMs: 0, endMs: 83_000, code: [] }],
  })
  const share = await saveShare(lib, id, input, 'person')
  return share.shareId
}

export async function stopShareFor(lib: Library, recordingId: string): Promise<void> {
  await stopShare(lib, recordingId)
}

async function info(lib: Library, recordingId: string, shareId: string): Promise<AppShareInfo | undefined> {
  const found = await findShare(lib, shareId)
  if (!found) return undefined
  const rec = await lib.get(recordingId)
  if (!rec) return undefined
  const settings = await readSettings(lib.dataDir)
  const previews = settings.policy.rules.previews
  const preview = previews === 'off' ? false : found.share.privacy === 'link' || previews === 'all'
  const hasGif = await stat(path.join(lib.folder(recordingId), GIF)).then(() => true, () => false)
  return {
    url: `${PUBLIC_BASE}/v/${shareId}`,
    shareId,
    embedUrl: `${PUBLIC_BASE}/e/${shareId}`,
    preview,
    title: rec.title,
    summary: rec.summary ?? '',
    durationMs: rec.durationMs ?? 0,
    width: 1280,
    height: 720,
    ...(preview && hasGif ?{ gifUrl: `${PUBLIC_BASE}/v/${shareId}/preview.gif` } : {}),
    createdAt: found.share.createdAt,
  }
}

export function contextFor(lib: Library, config: Partial<Record<AppId, Record<string, string>>> = {}): AppContext {
  return {
    publicBase: PUBLIC_BASE,
    async lookup(link) {
      const m = /^https:\/\/rec\.example\.com\/(?:v|e)\/([A-Za-z0-9_-]{22})(?:[/?#].*)?$/.exec(link)
      if (!m) return undefined
      const found = await findShare(lib, m[1]!)
      return found ? info(lib, found.recordingId, m[1]!) : undefined
    },
    async recent(limit) {
      const out: AppShareInfo[] = []
      for (const { recordingId, share } of (await listShares(lib)).slice(0, limit)) {
        const one = await info(lib, recordingId, share.shareId)
        if (one) out.push(one)
      }
      return out
    },
    async config(appId) {
      return config[appId] ?? {}
    },
    async readState<T>(_appId: AppId, _name: string, _schema: z.ZodType<T>): Promise<T | undefined> {
      return undefined
    },
    async writeState() {},
    on() {},
    fetch: globalThis.fetch,
    now: () => new Date('2026-11-10T00:00:00Z'),
    log() {},
  }
}

export interface Reply { status: number; body: any; text: string }

export interface Served {
  call(path: string, init?: { method?: string; headers?: Record<string, string>; body?: string | Buffer }): Promise<Reply>
  close(): Promise<void>
}

/** The app answers /apps/<id>/...; everything else is 404, like the relay for a path no app claims. */
export async function serve(app: IntegrationApp, ctx: AppContext): Promise<Served> {
  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://localhost')
    const parts = url.pathname.split('/').filter(Boolean)
    const run = parts[0] === 'apps' && parts[1] === app.id && app.handle ? app.handle(req, res, parts.slice(2), url, ctx) : Promise.resolve(false)
    run.then((answered) => {
      if (!answered) { res.writeHead(404); res.end('{}') }
    }, () => { res.writeHead(500); res.end('{}') })
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  return {
    async call(p, init = {}) {
      const res = await fetch(base + p, { method: init.method ?? 'GET', headers: init.headers, body: init.body })
      const text = await res.text()
      let body: unknown = text
      try { body = JSON.parse(text) } catch { /* text */ }
      return { status: res.status, body, text }
    },
    close: () => new Promise<void>((r) => { server.closeAllConnections(); server.close(() => r()) }),
  }
}
