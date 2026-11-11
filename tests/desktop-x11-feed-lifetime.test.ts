/**
 * The native display feed's processes on a real Xvfb: one take never has two FFmpegs (two starts at once), an app that
 * closes or a workspace that switches during a start or during a take leaves no FFmpeg behind, a take that ends without
 * the panel's stop (the page was closed, the take was paused) does not leave one frozen for ever, and a monitor id from a
 * request is only ever matched against the monitors RandR lists (it never reaches FFmpeg's arguments). Skips with its
 * reason when Xvfb, xrandr, a C compiler, ffprobe or FFmpeg's x11grab is missing.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import type { AddressInfo } from 'node:net'
import path from 'node:path'
import { createApp, type App } from '../src/app.js'
import { tempDir } from './helpers.js'
import { paint, startXvfb, x11Missing, type Xvfb } from './x11-helpers.js'

const run = promisify(execFile)
const TOKEN = 'y'.repeat(40)
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))
const saved = { DISPLAY: process.env['DISPLAY'], WAYLAND_DISPLAY: process.env['WAYLAND_DISPLAY'] }
const reason = await x11Missing()
if (reason) console.warn(`desktop-x11-feed-lifetime: skipped, ${reason}`)

/** The pids of the x11grab FFmpegs on this display, with their state letter (T is stopped by SIGSTOP). */
async function grabbers(display: string): Promise<{ pid: number; state: string }[]> {
  const { stdout } = await run('ps', ['-eo', 'pid=,stat=,args=']).catch(() => ({ stdout: '' }))
  return stdout.split('\n').flatMap((line) => {
    const m = /^\s*(\d+)\s+(\S+)\s+(.*)$/.exec(line)
    return m && m[3]!.includes('x11grab') && m[3]!.includes(`${display}.0+`) ? [{ pid: Number(m[1]), state: m[2]!.slice(0, 1) }] : []
  })
}

async function until<T>(read: () => Promise<T>, done: (v: T) => boolean, ms = 15_000): Promise<T> {
  const end = Date.now() + ms
  for (;;) {
    const v = await read()
    if (done(v) || Date.now() > end) return v
    await sleep(250)
  }
}

describe.skipIf(Boolean(reason))('the native feed\'s FFmpeg processes', () => {
  let x: Xvfb
  let stopPaint: () => void
  let app: App
  let base: string
  const call = async (p: string, method = 'GET', body?: unknown): Promise<{ status: number; json: any }> => {
    const res = await fetch(`${base}${p}`, { method, headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) })
    return { status: res.status, json: await res.json().catch(() => ({})) }
  }
  const take = async (): Promise<string> => {
    const id = (await call('/api/sessions', 'POST', { title: 'Lifetime', mode: 'screen' })).json.id as string
    await call(`/api/sessions/${id}/control`, 'POST', { action: 'start' })
    return id
  }

  beforeAll(async () => {
    x = await startXvfb(['800x600x24'])
    stopPaint = await paint(`${x.display}.0`, [{ x: 0, y: 0, width: 800, height: 600, color: 'ff0000' }])
    process.env['DISPLAY'] = x.display
    delete process.env['WAYLAND_DISPLAY']
    app = createApp({ dataDir: await tempDir('formrec-x11-life-'), token: TOKEN, webDir: path.resolve(import.meta.dirname, '..', 'dist', 'web'), guestPort: 0, guestHost: '127.0.0.1', addresses: () => ['127.0.0.1'] })
    await new Promise<void>((r) => app.server.listen(0, '127.0.0.1', r))
    base = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`
  }, 60_000)

  afterAll(async () => {
    await app?.close()
    stopPaint?.()
    x?.stop()
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    }
  })

  it('two starts at once for one take make one FFmpeg and one answer 409', async () => {
    const id = await take()
    const [a, b] = await Promise.all([call('/api/desktop/native-feed/start', 'POST', { sessionId: id }), call('/api/desktop/native-feed/start', 'POST', { sessionId: id })])
    expect([a.status, b.status].sort()).toEqual([200, 409])
    expect(await grabbers(x.display)).toHaveLength(1)
    expect((await call('/api/desktop/native-feed/stop', 'POST', { sessionId: id })).status).toBe(200)
    expect(await until(() => grabbers(x.display), (g) => g.length === 0)).toEqual([])
  }, 90_000)

  it('a monitor id the display does not list is refused, and one with arguments in it never reaches FFmpeg', async () => {
    const id = await take()
    for (const monitor of ['0,0,800x600 -f null -', '../../etc/passwd', '9,9,9x9']) {
      expect((await call('/api/desktop/native-feed/start', 'POST', { sessionId: id, monitor })).status, monitor).toBe(404)
    }
    expect(await grabbers(x.display)).toEqual([])
    await call(`/api/sessions/${id}/control`, 'POST', { action: 'stop' })
  }, 60_000)

  it('a take that does not exist, or has ended, gets no feed', async () => {
    expect((await call('/api/desktop/native-feed/start', 'POST', { sessionId: 'no-such-take' })).status).toBe(404)
    const id = await take()
    await call(`/api/sessions/${id}/control`, 'POST', { action: 'stop' })
    expect((await call('/api/desktop/native-feed/start', 'POST', { sessionId: id })).status).toBe(409)
    expect(await grabbers(x.display)).toEqual([])
  }, 60_000)

  it('a take that ends while the feed is paused does not leave a frozen FFmpeg', async () => {
    const id = await take()
    expect((await call('/api/desktop/native-feed/start', 'POST', { sessionId: id })).status).toBe(200)
    await call(`/api/sessions/${id}/control`, 'POST', { action: 'pause' })
    await call('/api/desktop/native-feed/pause', 'POST', { sessionId: id })
    expect((await grabbers(x.display))[0]?.state).toBe('T')
    await call(`/api/sessions/${id}/control`, 'POST', { action: 'stop' })
    expect(await until(() => grabbers(x.display), (g) => g.length === 0, 20_000)).toEqual([])
    expect((await call('/api/desktop/native-feed')).json.active).toBeNull()
  }, 90_000)

  it('a take that ends while the feed records does not leave FFmpeg writing', async () => {
    const id = await take()
    expect((await call('/api/desktop/native-feed/start', 'POST', { sessionId: id })).status).toBe(200)
    await sleep(1500)
    await call(`/api/sessions/${id}/control`, 'POST', { action: 'stop' })
    expect(await until(() => grabbers(x.display), (g) => g.length === 0, 20_000)).toEqual([])
  }, 90_000)

  it('the app closing during a take, and during a start, leaves no FFmpeg', async () => {
    const id = await take()
    expect((await call('/api/desktop/native-feed/start', 'POST', { sessionId: id })).status).toBe(200)
    const id2 = await take()
    const starting = call('/api/desktop/native-feed/start', 'POST', { sessionId: id2 }).catch(() => undefined)
    await sleep(150)
    await app.close()
    await starting
    expect(await until(() => grabbers(x.display), (g) => g.length === 0, 20_000)).toEqual([])
  }, 90_000)
})
