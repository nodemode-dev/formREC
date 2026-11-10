/**
 * Shared pieces of the zoom tests: a fake Zoom (token endpoint for Server-to-Server and PKCE, the recordings list with
 * paging by next_page_token, one meeting's files, and downloads that check the Bearer token), a real MP4 and M4A made
 * with ffmpeg, a VTT and a chat file, and a real FormRec app on port 0 in a temp folder. The fake checks the request
 * shapes Zoom documents (developers.zoom.us: S2S OAuth, PKCE, List all recordings, Get meeting recordings).
 */
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdir, readFile } from 'node:fs/promises'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import path from 'node:path'
import { createApp, type App } from '../src/app.js'
import { tempDir } from './helpers.js'

export const TOKEN = 'z'.repeat(40)
export const WEB = path.resolve('dist/web')
export const ACCOUNT = 'acct_123'
export const CLIENT = 'client_abc'
export const SECRET = 'sekret-value-xyz'

export const VTT = 'WEBVTT\n\n1\n00:00:00.000 --> 00:00:01.000\nAlice: Welcome to the weekly sync\n\n2\n00:00:01.000 --> 00:00:02.000\nAlice: Let us look at the roadmap\n'
export const CHAT = '00:00:05\tAlice:\tHello everyone\n00:00:09\tBob:\tHi Alice, link is in the doc\n'

export interface Media { mp4: Buffer; m4a: Buffer }

export async function makeMedia(): Promise<Media> {
  const dir = await tempDir('formrec-zoom-media-')
  const mp4 = path.join(dir, 'meeting.mp4')
  const m4a = path.join(dir, 'audio.m4a')
  execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc=size=160x90:rate=10:duration=2', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=2', '-shortest', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', mp4])
  execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'sine=frequency=330:duration=2', '-c:a', 'aac', m4a])
  return { mp4: await readFile(mp4), m4a: await readFile(m4a) }
}

export interface FakeMeeting {
  uuid: string
  id: number
  topic: string
  start: string
  minutes: number
  withVtt?: boolean
  withChat?: boolean
  withAudio?: boolean
  noVideo?: boolean
}

export interface FakeZoom {
  base: string
  meetings: FakeMeeting[]
  tokens: { issued: number; refreshes: number; basic: string[] }
  requests: string[]
  codes: Map<string, { challenge: string }>
  /** Tokens the API accepts. Clearing it makes the next call a 401. */
  valid: Set<string>
  expiresIn: number
  close(): Promise<void>
}

const day = (iso: string): string => iso.slice(0, 10)

export async function startFakeZoom(media: Media, meetings: FakeMeeting[]): Promise<FakeZoom> {
  const f: FakeZoom = { base: '', meetings, tokens: { issued: 0, refreshes: 0, basic: [] }, requests: [], codes: new Map(), valid: new Set(), expiresIn: 3600, close: async () => undefined }
  let refresh = 'refresh-0'
  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? '/', f.base)
    f.requests.push(`${req.method} ${url.pathname}${url.search}`)
    const json = (status: number, body: unknown): void => { res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(body)) }
    const bearer = (): boolean => {
      const t = /^Bearer (.+)$/.exec(req.headers.authorization ?? '')?.[1]
      if (t && f.valid.has(t)) return true
      json(401, { code: 124, message: 'Invalid access token.' })
      return false
    }
    if (req.method === 'POST' && url.pathname === '/oauth/token') {
      let raw = ''
      req.on('data', (c: Buffer) => { raw += c.toString() })
      req.on('end', () => {
        const form = new URLSearchParams(raw)
        const grant = form.get('grant_type')
        const issue = (extra: Record<string, unknown> = {}): void => {
          f.tokens.issued += 1
          const access = `access-${f.tokens.issued}`
          f.valid.add(access)
          json(200, { access_token: access, token_type: 'bearer', expires_in: f.expiresIn, scope: 'recording:read:admin', api_url: 'https://api.zoom.us', ...extra })
        }
        if (req.headers['content-type'] !== 'application/x-www-form-urlencoded') return json(400, { reason: 'content type', error: 'invalid_request' })
        if (grant === 'account_credentials') {
          const basic = req.headers.authorization ?? ''
          f.tokens.basic.push(basic)
          if (basic !== `Basic ${Buffer.from(`${CLIENT}:${SECRET}`).toString('base64')}` || form.get('account_id') !== ACCOUNT) return json(400, { reason: 'Invalid client_id or client_secret', error: 'invalid_client' })
          return issue()
        }
        if (grant === 'authorization_code') {
          const hit = f.codes.get(form.get('code') ?? '')
          const verifier = form.get('code_verifier') ?? ''
          if (!hit || form.get('client_id') !== CLIENT || req.headers.authorization) return json(400, { reason: 'Invalid authorization code', error: 'invalid_grant' })
          if (createHash('sha256').update(verifier).digest('base64url') !== hit.challenge) return json(400, { reason: 'code_verifier does not match', error: 'invalid_grant' })
          f.codes.delete(form.get('code')!)
          return issue({ refresh_token: refresh })
        }
        if (grant === 'refresh_token') {
          if (form.get('refresh_token') !== refresh || form.get('client_id') !== CLIENT) return json(400, { reason: 'Invalid refresh token', error: 'invalid_grant' })
          f.tokens.refreshes += 1
          refresh = `refresh-${f.tokens.refreshes}`
          return issue({ refresh_token: refresh })
        }
        return json(400, { error: 'unsupported_grant_type' })
      })
      return
    }
    if (req.method === 'GET' && url.pathname.startsWith('/download/')) {
      if (!bearer()) return
      const [, , meeting, kind] = url.pathname.split('/')
      void meeting
      if (kind === 'mp4') return void res.writeHead(200, { 'Content-Type': 'video/mp4', 'Content-Length': media.mp4.length }).end(media.mp4)
      if (kind === 'm4a') return void res.writeHead(200, { 'Content-Type': 'audio/mp4' }).end(media.m4a)
      if (kind === 'vtt') return void res.writeHead(200, { 'Content-Type': 'text/vtt' }).end(VTT)
      if (kind === 'chat') return void res.writeHead(200, { 'Content-Type': 'text/plain' }).end(CHAT)
      return json(404, { message: 'no such file' })
    }
    const files = (m: FakeMeeting) => [
      ...(m.noVideo ? [] : [{ id: `${m.id}-mp4`, file_type: 'MP4', file_extension: 'MP4', recording_type: 'shared_screen_with_speaker_view', status: 'completed', file_size: media.mp4.length, download_url: `${f.base}/download/${m.id}/mp4`, recording_start: m.start, recording_end: new Date(Date.parse(m.start) + m.minutes * 60_000).toISOString() }]),
      ...(m.withAudio ? [{ id: `${m.id}-m4a`, file_type: 'M4A', file_extension: 'M4A', recording_type: 'audio_only', status: 'completed', download_url: `${f.base}/download/${m.id}/m4a`, recording_end: new Date(Date.parse(m.start) + m.minutes * 60_000).toISOString() }] : []),
      ...(m.withVtt ? [{ id: `${m.id}-vtt`, file_type: 'TRANSCRIPT', file_extension: 'VTT', recording_type: 'audio_transcript', status: 'completed', download_url: `${f.base}/download/${m.id}/vtt` }] : []),
      ...(m.withChat ? [{ id: `${m.id}-chat`, file_type: 'CHAT', file_extension: 'TXT', recording_type: 'chat_file', status: 'completed', download_url: `${f.base}/download/${m.id}/chat` }] : []),
    ]
    const shape = (m: FakeMeeting) => ({ uuid: m.uuid, id: m.id, topic: m.topic, start_time: m.start, duration: m.minutes, recording_count: files(m).length, recording_files: files(m) })
    const user = /^\/v2\/users\/([^/]+)\/recordings$/.exec(url.pathname)
    if (req.method === 'GET' && user) {
      if (!bearer()) return
      const from = url.searchParams.get('from') ?? new Date().toISOString().slice(0, 10)
      const to = url.searchParams.get('to') ?? from
      const size = Number(url.searchParams.get('page_size') ?? '30')
      const inRange = f.meetings.filter((m) => day(m.start) >= from && day(m.start) <= to).sort((a, b) => b.start.localeCompare(a.start))
      const at = url.searchParams.get('next_page_token') ? Number(Buffer.from(url.searchParams.get('next_page_token')!, 'base64url').toString()) : 0
      const page = inRange.slice(at, at + size)
      const next = at + size < inRange.length ? Buffer.from(String(at + size)).toString('base64url') : ''
      return json(200, { from, to, page_size: size, total_records: inRange.length, next_page_token: next, meetings: page.map(shape) })
    }
    const one = /^\/v2\/meetings\/([^/]+)\/recordings$/.exec(url.pathname)
    if (req.method === 'GET' && one) {
      if (!bearer()) return
      const m = f.meetings.find((x) => x.uuid === decodeURIComponent(one[1]!))
      return m ? json(200, shape(m)) : json(404, { code: 3301, message: 'This recording does not exist.' })
    }
    json(404, { message: 'not found' })
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  f.base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  f.close = () => new Promise<void>((r) => { server.closeAllConnections(); server.close(() => r()) })
  return f
}

export interface Reply { status: number; body: any; text: string }

export interface TestApp { app: App; base: string; dataDir: string; owner(p: string, method?: string, body?: unknown): Promise<Reply> }

export async function startTestApp(): Promise<TestApp> {
  const dataDir = await tempDir('formrec-zoom-app-')
  await mkdir(dataDir, { recursive: true })
  const app = createApp({ dataDir, token: TOKEN, webDir: WEB })
  await new Promise<void>((r) => app.server.listen(0, '127.0.0.1', r))
  const base = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`
  const owner = async (p: string, method = 'GET', body?: unknown): Promise<Reply> => {
    const res = await fetch(`${base}${p}`, { method, headers: { Authorization: `Bearer ${TOKEN}`, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) }, body: body === undefined ? undefined : JSON.stringify(body) })
    const text = await res.text()
    let parsed: unknown
    try { parsed = JSON.parse(text) } catch { parsed = undefined }
    return { status: res.status, body: parsed, text }
  }
  return { app, base, dataDir, owner }
}

export async function stopTestApp(t: TestApp): Promise<void> {
  await t.app.close()
}

/** Connect the app to the fake as a Server-to-Server OAuth app. */
export async function connectS2S(t: TestApp, z: FakeZoom, extra: Record<string, unknown> = {}): Promise<Reply> {
  const put = await t.owner('/api/zoom/settings', 'PUT', { method: 's2s', accountId: ACCOUNT, clientId: CLIENT, clientSecret: SECRET, userId: 'host@example.com', endpoints: { oauth: z.base, api: `${z.base}/v2` }, ...extra })
  if (put.status !== 200) return put
  return t.owner('/api/zoom/test', 'POST')
}
