/**
 * A real FormRec for the analytics tests: the app on a temp data folder, the real share listener (HTTPS, port 0), a
 * recording that is shared, and viewers who post the events the share page posts and the comments and reactions it
 * sends to engage. Nothing is faked here: what the analytics module reads is what share and engage wrote.
 */
import https from 'node:https'
import http from 'node:http'
import { writeFile } from 'node:fs/promises'
import path from 'node:path'
import type { AddressInfo } from 'node:net'
import { expect } from 'vitest'
import { createApp, type App } from '../src/app.js'
import { runtimeFor } from '../src/features/share/index.js'
import { tempDir } from './helpers.js'

export const TOKEN = 'a'.repeat(40)
const WEBM = Buffer.concat([Buffer.from([0x1a, 0x45, 0xdf, 0xa3]), Buffer.alloc(2000, 7)])

export interface Reply { status: number; body: any; text: string; headers: http.IncomingHttpHeaders }

export function request(url: string, method = 'GET', body?: unknown, headers: Record<string, string> = {}): Promise<Reply> {
  const u = new URL(url)
  const lib = u.protocol === 'https:' ? https : http
  const payload = body === undefined ? undefined : Buffer.isBuffer(body) ? body : Buffer.from(JSON.stringify(body))
  if (u.protocol === 'https:' && method !== 'GET' && !('Origin' in headers)) headers = { ...headers, Origin: u.origin }
  return new Promise((resolve, reject) => {
    const req = lib.request(u, { method, headers: { ...(payload && !Buffer.isBuffer(body) ? { 'Content-Type': 'application/json' } : {}), ...headers }, rejectUnauthorized: false }, (res) => {
      const chunks: Buffer[] = []
      res.on('data', (c: Buffer) => chunks.push(c))
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8')
        let parsed: unknown = text
        try { parsed = JSON.parse(text) } catch { /* text */ }
        resolve({ status: res.statusCode ?? 0, body: parsed, text, headers: res.headers })
      })
    })
    req.on('error', reject)
    req.end(payload)
  })
}

export interface World {
  app: App
  dataDir: string
  base: string
  shareBase: string
  owner(p: string, method?: string, body?: unknown): Promise<Reply>
  viewer(p: string, method?: string, body?: unknown, cookie?: string): Promise<Reply>
  /** Makes a shared recording; the share id. */
  recording(id: string, title: string, durationMs?: number): Promise<string>
  /** Posts share-page events for one visit. */
  visit(shareId: string, visit: string, events: Record<string, unknown>[]): Promise<void>
  close(): Promise<void>
}

export async function startWorld(): Promise<World> {
  const dataDir = await tempDir('formrec-analytics-')
  const app = createApp({ dataDir, token: TOKEN, webDir: path.resolve('dist/web') })
  await new Promise<void>((r) => app.server.listen(0, '127.0.0.1', r))
  const base = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`
  const owner = (p: string, method = 'GET', body?: unknown) => request(`${base}${p}`, method, body, { Authorization: `Bearer ${TOKEN}` })
  const on = await owner('/api/share/settings', 'PUT', { listener: { enabled: true, port: 0 } })
  const shareBase = `https://127.0.0.1:${on.body.listener.port}`
  expect((await owner('/api/workspace/policy', 'PATCH', { commentsNeedEmail: false })).status).toBe(200)
  const viewer = (p: string, method = 'GET', body?: unknown, cookie?: string) => request(`${shareBase}${p}`, method, body, cookie ? { Cookie: cookie } : {})
  return {
    app, dataDir, base, shareBase, owner, viewer,
    async recording(id, title, durationMs = 20_000) {
      const dir = await app.features.library.prepare(id)
      await writeFile(path.join(dir, 'video.webm'), WEBM)
      await app.features.library.save({ formrec: 1, id, title, summary: 'About it', source: 'person', createdAt: '2026-11-10T10:00:00.000Z', mode: 'camera', video: 'video.webm', durationMs, chapters: [] })
      const made = await owner(`/api/share/recordings/${id}`, 'PUT', { privacy: 'link', download: true })
      expect(made.status).toBe(200)
      return made.body.share.shareId as string
    },
    async visit(shareId, visit, events) {
      for (const e of events) expect((await viewer(`/s-api/${shareId}/events`, 'POST', { visit, ...e })).status).toBe(201)
    },
    async close() {
      await runtimeFor(app.features).stop()
      await app.close()
    },
  }
}
