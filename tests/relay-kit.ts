/**
 * Shared pieces of the relay tests: a real relay and a real FormRec app on port 0 in temp folders, recordings made
 * from the self-tour demo's real WebM, and a tiny HTTP helper. Nothing is faked: the app talks to the relay over HTTP.
 */
import { copyFile } from 'node:fs/promises'
import http from 'node:http'
import path from 'node:path'
import type { AddressInfo } from 'node:net'
import { createApp, type App } from '../src/app.js'
import { WINDOW_HEADER } from '../src/server/window-key.js'
import { startRelay, type Relay, type RelayOptions } from '../src/relay/server.js'
import { runtimeFor } from '../src/features/relay/runtime.js'
import { tempDir, TEST_WINDOW } from './helpers.js'

export const TOKEN = 'r'.repeat(40)
export const WEB = path.resolve('dist/web')
const DEMO = path.resolve('demos/self-tour')

export interface Reply { status: number; body: any; text: string; headers: http.IncomingHttpHeaders; raw: Buffer }

export function request(url: string, method = 'GET', body?: unknown, headers: Record<string, string> = {}): Promise<Reply> {
  const u = new URL(url)
  const payload = body === undefined ? undefined : Buffer.isBuffer(body) ? body : Buffer.from(JSON.stringify(body))
  return new Promise((resolve, reject) => {
    const req = http.request(u, { method, headers: { ...(payload && !Buffer.isBuffer(body) ? { 'Content-Type': 'application/json' } : {}), ...(method === 'GET' ? {} : { Origin: u.origin }), ...headers } }, (res) => {
      const chunks: Buffer[] = []
      res.on('data', (c: Buffer) => chunks.push(c))
      res.on('end', () => {
        const raw = Buffer.concat(chunks)
        const text = raw.toString('utf8')
        let parsed: unknown = text
        try { parsed = JSON.parse(text) } catch { /* text */ }
        resolve({ status: res.statusCode ?? 0, body: parsed, text, headers: res.headers, raw })
      })
    })
    req.on('error', reject)
    req.end(payload)
  })
}

export interface TestRelay { relay: Relay; base: string; dataDir: string; code: string }

export async function startTestRelay(extra: Partial<RelayOptions> = {}): Promise<TestRelay> {
  const dataDir = await tempDir('formrec-relay-')
  const relay = await startRelay({ dataDir, port: 0, host: '127.0.0.1', webDir: WEB, log: () => undefined, ...extra })
  return { relay, base: `http://localhost:${relay.port}`, dataDir, code: relay.firstCode?.code ?? '' }
}

export interface TestApp { app: App; base: string; dataDir: string; owner(p: string, method?: string, body?: unknown): Promise<Reply> }

/** The window key the test app's window holds: the one tests/setup-window.ts gives every request by default. */
export const WINDOW = TEST_WINDOW

export async function startTestApp(): Promise<TestApp> {
  const dataDir = await tempDir('formrec-relay-app-')
  const app = createApp({ dataDir, token: TOKEN, webDir: WEB, windowKey: WINDOW })
  await new Promise<void>((r) => app.server.listen(0, '127.0.0.1', r))
  const base = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`
  // The owner works in the FormREC window: the run's token and the window key (src/server/window-key.ts).
  return { app, base, dataDir, owner: (p, method = 'GET', body) => request(`${base}${p}`, method, body, { Authorization: `Bearer ${TOKEN}`, [WINDOW_HEADER]: WINDOW }) }
}

export async function stopTestApp(t: TestApp): Promise<void> {
  runtimeFor(t.app.features).stop()
  await t.app.close()
}

/** A saved recording with the demo's real video, captions and poster. */
export async function makeRecording(t: TestApp, id: string, title: string): Promise<void> {
  const lib = t.app.features.library
  await lib.prepare(id)
  const dir = lib.folder(id)
  await copyFile(path.join(DEMO, 'video.webm'), path.join(dir, 'video.webm'))
  await copyFile(path.join(DEMO, 'poster.png'), path.join(dir, 'edit-thumb.png'))
  await lib.save({
    formrec: 1, id, title, summary: `About ${title}`, source: 'person', createdAt: '2026-11-01T10:00:00.000Z', mode: 'walkthrough', video: 'video.webm', durationMs: 20_000,
    chapters: [
      { stepId: 'a', title: 'Opening', say: 'Hello there', startMs: 0, endMs: 8000, code: [] },
      { stepId: 'b', title: 'The second part', say: 'And then this', startMs: 8000, endMs: 20_000, code: [] },
    ],
  })
}

/** Connect the app to the relay with the relay's first enrollment code. */
export async function connect(t: TestApp, r: TestRelay, code = r.code): Promise<Reply> {
  return t.owner('/api/relay/connect', 'POST', { url: r.base, code, name: 'Test computer' })
}
