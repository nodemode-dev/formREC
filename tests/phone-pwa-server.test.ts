/**
 * The phone page as an installable web app and the native apps' upload, on the guest listener: the manifest and the
 * service worker are served with the right types, scope and headers; the install guidance picks words for the phone
 * in hand; and a native app's MP4 (made here with ffmpeg, fragmented as ReplayKit's segments and Android's muxer
 * feed it, and whole) goes up in uneven chunks over the pairing, survives a lost reply, and becomes a library recording
 * through the library's importer (the seam between the phone and library features). Real servers on port 0, real
 * files in a temp folder, real ffmpeg.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import https from 'node:https'
import http from 'node:http'
import { execFileSync } from 'node:child_process'
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises'
import path from 'node:path'
import type { AddressInfo } from 'node:net'
import { createApp, type App } from '../src/app.js'
import { MANIFEST, PAGE_FILES } from '../src/features/phone/handler.js'
import { OPEN_TAKES } from '../src/features/phone/takes.js'
import { featureFlags, installGuide, platformOf } from '../web/src/phone-install.js'
import { tempDir } from './helpers.js'

const TOKEN = 'n'.repeat(40)
let app: App
let base: string
let guestBase: string
let dataDir: string
let media: string

interface Reply { status: number; body: any; headers: http.IncomingHttpHeaders }

function request(url: string, method = 'GET', body?: unknown, headers: Record<string, string> = {}): Promise<Reply> {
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
        resolve({ status: res.statusCode ?? 0, body: parsed, headers: res.headers })
      })
    })
    req.on('error', reject)
    req.end(payload)
  })
}

const host = (p: string, method = 'GET', body?: unknown) => request(`${base}${p}`, method, body, { Authorization: `Bearer ${TOKEN}` })
const native = (cookie: string) => (p: string, method = 'GET', body?: unknown, headers: Record<string, string> = {}) =>
  request(`${guestBase}/phone/api/native${p}`, method, body, { Cookie: cookie, ...headers })

async function pairPhone(name: string): Promise<string> {
  const { body } = await host('/api/guests/code', 'POST')
  const res = await request(`${guestBase}/api/pair`, 'POST', { code: body.code, name })
  expect(res.status).toBe(201)
  return String(res.headers['set-cookie']?.[0]).split(';')[0]!
}

/** Cut a buffer at the given fractions (uneven on purpose: a chunk boundary may fall inside any box). */
function slices(buf: Buffer, cuts: number[]): Buffer[] {
  const points = [0, ...cuts.map((c) => Math.floor(buf.length * c)), buf.length]
  return points.slice(0, -1).map((from, i) => buf.subarray(from, points[i + 1]))
}

function ffmpeg(...args: string[]): void {
  execFileSync('ffmpeg', ['-v', 'error', '-y', ...args], { stdio: 'pipe' })
}

beforeAll(async () => {
  dataDir = await tempDir()
  media = await tempDir('formrec-native-')
  const webDir = await tempDir('formrec-web-')
  await mkdir(path.join(webDir, 'brand'))
  await mkdir(path.join(webDir, 'styles'))
  for (const file of Object.values(PAGE_FILES)) await writeFile(path.join(webDir, file), file.endsWith('.html') ? '<!doctype html><title>phone</title>' : 'x')
  await writeFile(path.join(webDir, 'styles', 'phone.css'), '.rv-phone{}')
  await writeFile(path.join(webDir, 'guest.html'), '<!doctype html>')
  await writeFile(path.join(webDir, 'index.html'), '<!doctype html>')
  app = createApp({ dataDir, token: TOKEN, webDir, guestPort: 0, guestHost: '127.0.0.1', addresses: () => ['192.0.2.10'] })
  await new Promise<void>((r) => app.server.listen(0, '127.0.0.1', r))
  base = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`
  const on = await host('/api/guests', 'PUT', { enabled: true })
  guestBase = `https://127.0.0.1:${on.body.port}`
  // A fragmented MP4, as ReplayKit's HLS segments and a fragmenting muxer write it: ftyp and an empty moov first, then moof and mdat pairs.
  ffmpeg('-f', 'lavfi', '-i', 'testsrc=size=320x240:rate=15', '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=44100', '-t', '2',
    '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-g', '15', '-c:a', 'aac', '-movflags', 'frag_keyframe+empty_moov+default_base_moof', path.join(media, 'screen-fragmented.mp4'))
  // What an iOS broadcast writes: the picture, the app's sound and the microphone as two audio tracks, fragmented.
  ffmpeg('-f', 'lavfi', '-i', 'testsrc=size=320x240:rate=15', '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=44100', '-f', 'lavfi', '-i', 'sine=frequency=880:sample_rate=44100', '-t', '2',
    '-map', '0:v', '-map', '1:a', '-map', '2:a', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-g', '15', '-c:a', 'aac', '-movflags', 'frag_keyframe+empty_moov+default_base_moof', path.join(media, 'ios-two-audio.mp4'))
  // A whole MP4 with only sound, as an Android microphone-only recording would be.
  ffmpeg('-f', 'lavfi', '-i', 'sine=frequency=330:sample_rate=44100', '-t', '2', '-c:a', 'aac', path.join(media, 'voice.mp4'))
  // An iOS broadcast with the microphone left off: the second audio track exists and holds no sound (an input read past its end).
  ffmpeg('-f', 'lavfi', '-i', 'testsrc=size=320x240:rate=15', '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=44100', '-ss', '10', '-i', path.join(media, 'voice.mp4'), '-t', '2',
    '-map', '0:v', '-map', '1:a', '-map', '2:a', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-movflags', 'frag_keyframe+empty_moov+default_base_moof', path.join(media, 'ios-empty-mic.mp4'))
}, 120_000)
afterAll(() => app.close())

describe('the phone page as a web app', () => {
  it('serves the manifest with its type, scope and icons, and the service worker with its scope header', async () => {
    const manifest = await request(`${guestBase}/phone/manifest.webmanifest`)
    expect(manifest.status).toBe(200)
    expect(manifest.headers['content-type']).toBe('application/manifest+json; charset=utf-8')
    expect(manifest.body).toMatchObject({ display: 'standalone', start_url: '/phone/', scope: '/phone/', id: '/phone/', orientation: 'any' })
    for (const icon of MANIFEST.icons) {
      expect(icon.src.startsWith('/phone/')).toBe(true)
      expect((await request(`${guestBase}${icon.src}`)).headers['content-type']).toBe('image/png')
    }
    expect(MANIFEST.icons.map((i) => i.purpose)).toEqual(['any', 'any', 'maskable'])

    const sw = await request(`${guestBase}/phone/sw.js`)
    expect(sw.status).toBe(200)
    expect(sw.headers['content-type']).toBe('text/javascript; charset=utf-8')
    expect(sw.headers['service-worker-allowed']).toBe('/phone/')
    expect(sw.headers['cache-control']).toBe('no-store')
    // Only that one file carries the scope header, and the worker is not reachable outside /phone/.
    expect((await request(`${guestBase}/phone/phone.js`)).headers['service-worker-allowed']).toBeUndefined()
    expect((await request(`${guestBase}/sw.js`)).status).toBe(404)
    expect((await request(`${guestBase}/phone/phone-sw.js`)).status).toBe(404)
  })

  it('chooses the Add to Home Screen words for the phone in hand', () => {
    const iphone = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_4 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Mobile/15E148 Safari/604.1'
    const pixel = 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Mobile Safari/537.36'
    const ipadDesktop = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Safari/605.1.15'
    expect(platformOf(iphone)).toBe('ios')
    expect(platformOf(pixel)).toBe('android')
    expect(platformOf(ipadDesktop, 5)).toBe('ios')
    expect(platformOf(ipadDesktop, 0)).toBe('other')
    expect(installGuide(iphone, 5, false).steps.join(' ')).toMatch(/Share.*Add to Home Screen/)
    expect(installGuide(pixel, 5, false).steps.join(' ')).toMatch(/Install app/)
    expect(installGuide(pixel, 5, true)).toMatchObject({ installed: true, steps: [] })
    expect(featureFlags({})).toEqual({ wakeLock: false, orientationLock: false, mediaSession: false, backgroundSync: false })
    expect(featureFlags({ wakeLock: {}, orientation: { lock() {} }, mediaSession: {}, serviceWorker: {}, syncManager: true })).toEqual({ wakeLock: true, orientationLock: true, mediaSession: true, backgroundSync: true })
  })
})

describe('the native apps upload an MP4 over the pairing', () => {
  it('takes a fragmented MP4 in uneven chunks, survives a lost reply and a gap, and makes a library recording', async () => {
    const cookie = await pairPhone('Pixel 8')
    const api = native(cookie)
    const bytes = await readFile(path.join(media, 'screen-fragmented.mp4'))
    const parts = slices(bytes, [0.05, 0.31, 0.32, 0.8])

    const made = await api('/uploads', 'POST', { mode: 'screen', title: 'Pixel screen', source: 'android-projection' })
    expect(made.status).toBe(201)
    expect(made.body).toMatchObject({ next: 0, chunkLimit: 16 * 1024 * 1024 })
    const id = made.body.id as string

    const first = await api(`/uploads/${id}/chunks?seq=0`, 'POST', parts[0])
    expect(first.body).toMatchObject({ accepted: true, next: 1, bytes: parts[0]!.length })
    // The reply to chunk 0 was lost on the phone: it sends it again and is told what the computer holds.
    const again = await api(`/uploads/${id}/chunks?seq=0`, 'POST', parts[0])
    expect(again.body).toMatchObject({ accepted: false, next: 1, bytes: parts[0]!.length })
    // A chunk sent ahead of the ones before it is refused with the count held.
    const gap = await api(`/uploads/${id}/chunks?seq=3`, 'POST', parts[3])
    expect(gap.status).toBe(409)
    expect(gap.body).toMatchObject({ next: 1 })
    expect((await api(`/uploads/${id}`)).body).toMatchObject({ state: 'receiving', next: 1 })
    for (let seq = 1; seq < parts.length; seq += 1) expect((await api(`/uploads/${id}/chunks?seq=${seq}`, 'POST', parts[seq])).body.accepted).toBe(true)
    expect((await api(`/uploads/${id}`)).body).toMatchObject({ next: parts.length, bytes: bytes.length })

    const done = await api(`/uploads/${id}/complete`, 'POST', { title: 'Pixel screen tour' })
    expect(done.status).toBe(200)
    expect(done.body).toMatchObject({ title: 'Pixel screen tour' })
    expect(done.body.durationMs).toBeGreaterThan(1500)
    expect(done.body.durationMs).toBeLessThan(2800)

    const rec = (await host(`/api/recordings/${done.body.id}`)).body
    expect(rec).toMatchObject({ title: 'Pixel screen tour', mode: 'screen', video: 'library-import.mp4', viewport: { width: 320, height: 240 } })
    const stored = path.join(dataDir, 'recordings', done.body.id, 'library-import.mp4')
    expect((await stat(stored)).size).toBeGreaterThan(5000)
    // The importer made it playable: moov in front of mdat (faststart), a seek index the fragmented source did not have.
    const head = (await readFile(stored)).subarray(0, 4096).toString('latin1')
    expect(head.indexOf('moov')).toBeGreaterThan(-1)
    expect(head.indexOf('moov')).toBeLessThan((await readFile(stored)).indexOf('mdat'))
    const sidecar = JSON.parse(await readFile(path.join(dataDir, 'recordings', done.body.id, 'phone.json'), 'utf8'))
    expect(sidecar).toMatchObject({ name: 'Pixel 8', source: 'native' })
    expect(JSON.stringify((await host('/api/recordings')).body)).toContain(done.body.id)

    // Completing again answers the same recording and makes no second one; a finished upload takes no more chunks.
    const twice = await api(`/uploads/${id}/complete`, 'POST', {})
    expect(twice.body.id).toBe(done.body.id)
    expect((await api(`/uploads/${id}/chunks?seq=${parts.length}`, 'POST', Buffer.from('late'))).status).toBe(409)
    expect((await api(`/uploads/${id}`)).body).toMatchObject({ state: 'complete', recording: { id: done.body.id } })
  }, 60_000)

  it('mixes an iOS broadcast\'s app sound and microphone into the one audio track a browser plays', async () => {
    const api = native(await pairPhone('iPhone'))
    const bytes = await readFile(path.join(media, 'ios-two-audio.mp4'))
    const id = (await api('/uploads', 'POST', { mode: 'screen', source: 'ios-broadcast' })).body.id as string
    for (const [seq, part] of slices(bytes, [0.2, 0.6]).entries()) expect((await api(`/uploads/${id}/chunks?seq=${seq}`, 'POST', part)).body.accepted).toBe(true)
    const done = await api(`/uploads/${id}/complete`, 'POST', { title: 'iPhone broadcast' })
    expect(done.status).toBe(200)
    const stored = path.join(dataDir, 'recordings', done.body.id, 'library-import.mp4')
    const streams = execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'stream=codec_type,codec_name', '-of', 'csv=p=0', stored], { encoding: 'utf8' }).trim().split('\n').sort()
    expect(streams).toEqual(['aac,audio', 'h264,video'])
    expect(done.body.durationMs).toBeGreaterThan(1500)
  }, 60_000)

  it('drops the empty microphone track of an iOS broadcast made with the microphone off', async () => {
    const api = native(await pairPhone('iPhone quiet'))
    const bytes = await readFile(path.join(media, 'ios-empty-mic.mp4'))
    const id = (await api('/uploads', 'POST', { mode: 'screen', source: 'ios-broadcast' })).body.id as string
    for (const [seq, part] of slices(bytes, [0.5]).entries()) expect((await api(`/uploads/${id}/chunks?seq=${seq}`, 'POST', part)).body.accepted).toBe(true)
    const done = await api(`/uploads/${id}/complete`, 'POST', {})
    expect(done.status).toBe(200)
    const stored = path.join(dataDir, 'recordings', done.body.id, 'library-import.mp4')
    const streams = execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'stream=codec_type', '-of', 'csv=p=0', stored], { encoding: 'utf8' }).trim().split('\n').sort()
    expect(streams).toEqual(['audio', 'video'])
    const packets = execFileSync('ffprobe', ['-v', 'error', '-select_streams', 'a', '-show_entries', 'packet=stream_index', '-of', 'csv=p=0', stored], { encoding: 'utf8' }).trim().split('\n')
    expect(packets.length).toBeGreaterThan(10)
  }, 60_000)

  it('takes a finished audio-only MP4 and makes an audio recording', async () => {
    const api = native(await pairPhone('Pixel mic'))
    const bytes = await readFile(path.join(media, 'voice.mp4'))
    const made = await api('/uploads', 'POST', { mode: 'audio' })
    const id = made.body.id as string
    const parts = slices(bytes, [0.5])
    for (const [seq, part] of parts.entries()) expect((await api(`/uploads/${id}/chunks?seq=${seq}`, 'POST', part)).status).toBe(200)
    const done = await api(`/uploads/${id}/complete`, 'POST', { title: 'Voice note' })
    expect(done.status).toBe(200)
    const rec = (await host(`/api/recordings/${done.body.id}`)).body
    expect(rec).toMatchObject({ title: 'Voice note', mode: 'audio' })
    expect(done.body.durationMs).toBeGreaterThan(1500)
  }, 60_000)

  it('refuses what is not an MP4, other phones, strangers, cross-site posts and too many open uploads', async () => {
    const cookie = await pairPhone('Pixel guard')
    const api = native(cookie)
    const id = (await api('/uploads', 'POST', { mode: 'screen' })).body.id as string

    const notMp4 = await api(`/uploads/${id}/chunks?seq=0`, 'POST', Buffer.from('this is not a video file at all'))
    expect(notMp4.status).toBe(415)
    expect((await api(`/uploads/${id}`)).body).toMatchObject({ next: 0, bytes: 0 })
    expect((await api(`/uploads/${id}/complete`, 'POST', {})).status).toBe(409)
    expect((await api(`/uploads/${id}/chunks?seq=0`, 'POST', Buffer.alloc(0))).status).toBe(400)

    const other = native(await pairPhone('Pixel other'))
    expect((await other(`/uploads/${id}`)).status).toBe(404)
    expect((await other(`/uploads/${id}/chunks?seq=0`, 'POST', Buffer.from('x'))).status).toBe(404)
    expect((await other(`/uploads/${id}/discard`, 'POST', {})).status).toBe(404)
    expect((await native('')('/uploads', 'POST', { mode: 'screen' })).status).toBe(401)
    expect((await api('/uploads', 'POST', { mode: 'screen' }, { Origin: 'https://evil.example' })).status).toBe(403)
    expect((await api('/uploads', 'POST', { mode: 'hologram' })).status).toBe(400)
    expect((await api('/uploads/..%2f..%2fx')).status).toBe(404)

    expect((await api(`/uploads/${id}/discard`, 'POST', {})).body).toEqual({ discarded: id })
    expect((await api(`/uploads/${id}`)).status).toBe(404)

    const open: string[] = []
    for (let i = 0; i < OPEN_TAKES; i += 1) open.push((await api('/uploads', 'POST', { mode: 'audio' })).body.id)
    expect((await api('/uploads', 'POST', { mode: 'audio' })).status).toBe(429)
    for (const o of open) await api(`/uploads/${o}/discard`, 'POST', {})
  }, 30_000)
})
