/**
 * A share page on the relay looks and behaves exactly as it does on the LAN listener for the same recording and viewer
 * (crosses relay, share, workspace's per-video settings, effects' Noise filter, ai's avatar and edit's renditions).
 * Two recordings are shared and published with non-default values in every per-recording thing the page reads: speed,
 * downloads, comments, reactions, view counts, the branded player, the GIF thumbnail, the transcript, the Noise filter,
 * renditions (one) and the AI avatar with its voice and photo (the other). The relay's page, its boot data, its
 * engage state, its brand stylesheet and every media answer must equal the LAN listener's; and nothing the page does
 * not read (ai.json, effects.json) reaches the relay. Needs `npm run build` (serves dist/web) and FFmpeg.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import http from 'node:http'
import https from 'node:https'
import { copyFile, readFile, readdir, stat, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { AiEngine } from '../src/features/ai/engine.js'
import { AiFileSchema } from '../src/features/ai/schema.js'
import { writeSidecar } from '../src/features/store.js'
import { queueFor } from '../src/features/share/renditions.js'
import { speech, wavOf } from './avatar-helpers.js'
import { ff } from './edit-helpers.js'
import { connect, makeRecording, request, startTestApp, startTestRelay, stopTestApp, TOKEN, type TestApp, type TestRelay } from './relay-kit.js'

// The relay is told the https address a host's TLS would give it, so its links read as they do in production.
const PUBLIC = 'https://relay.example.test'
const A = 'parity-a-2026-11-10-a1a1a1'
const B = 'parity-b-2026-11-10-b2b2b2'
let r: TestRelay
let t: TestApp
let lan: string
let shareA: string
let shareB: string

interface Reply { status: number; headers: http.IncomingHttpHeaders; raw: Buffer; text: string }

function get(url: string, headers: Record<string, string> = {}): Promise<Reply> {
  const u = new URL(url)
  const lib = u.protocol === 'https:' ? https : http
  return new Promise((resolve, reject) => {
    const req = lib.request(u, { method: 'GET', headers, rejectUnauthorized: false }, (res) => {
      const chunks: Buffer[] = []
      res.on('data', (c: Buffer) => chunks.push(c))
      res.on('end', () => {
        const raw = Buffer.concat(chunks)
        resolve({ status: res.statusCode ?? 0, headers: res.headers, raw, text: raw.toString('utf8') })
      })
    })
    req.on('error', reject)
    req.end()
  })
}

const escaped = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
const neutral = (text: string): string => [lan, PUBLIC].reduce((out, origin) => out.replace(new RegExp(`${escaped(origin)}|${escaped(encodeURIComponent(origin))}`, 'g'), 'ORIGIN'), text)
const bootOf = (page: string): any => JSON.parse(/<script type="application\/json" data-sv-boot>([\s\S]*?)<\/script>/.exec(page)![1]!.replace(/\\u003c/g, '<'))

/** The same request to the LAN listener and to the relay. */
async function both(p: string, headers: Record<string, string> = {}): Promise<{ lan: Reply; relay: Reply }> {
  return { lan: await get(`${lan}${p}`, headers), relay: await get(`${r.base}${p}`, headers) }
}

/** The relay answers as the LAN does: status, type, the quality header and the bytes (text with the origin neutral). */
async function expectSame(p: string, headers: Record<string, string> = {}): Promise<{ lan: Reply; relay: Reply }> {
  const x = await both(p, headers)
  expect(x.relay.status, p).toBe(x.lan.status)
  expect(x.relay.headers['content-type'], p).toBe(x.lan.headers['content-type'])
  expect(x.relay.headers['x-formrec-quality'], p).toBe(x.lan.headers['x-formrec-quality'])
  expect(x.relay.headers['content-disposition'], p).toBe(x.lan.headers['content-disposition'])
  if (/text|json|css/.test(String(x.lan.headers['content-type']))) expect(neutral(x.relay.text), p).toBe(neutral(x.lan.text))
  else expect(x.relay.raw.equals(x.lan.raw), p).toBe(true)
  return x
}

beforeAll(async () => {
  r = await startTestRelay({ publicUrl: PUBLIC })
  t = await startTestApp()
  // No background renditions or AI outputs: the files are made here, so both servers see the same ones.
  queueFor(t.app.features.library).stop()
  await t.owner('/api/ai/settings', 'PUT', { auto: [] })
  const lib = t.app.features.library
  await makeRecording(t, A, 'Parity alpha')
  await makeRecording(t, B, 'Parity beta')
  await t.owner('/api/workspace/branding', 'PATCH', { name: 'Parity team', accent: '#0a7cff' })
  const on = await t.owner('/api/share/settings', 'PUT', { listener: { enabled: true, port: 0 } })
  lan = `https://127.0.0.1:${on.body.listener.port}`

  // Recording A: every per-video setting away from its default, a GIF, a download, and renditions.
  const dirA = lib.folder(A)
  ff('-f', 'lavfi', '-i', 'testsrc2=s=160x90:r=5:d=1', path.join(dirA, 'share-preview.gif'))
  for (const [h, w] of [[360, 640], [720, 1280]] as const) {
    ff('-f', 'lavfi', '-i', `testsrc2=s=${w}x${h}:r=10:d=1`, '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', path.join(dirA, `share-${h}.mp4`))
  }
  await copyFile(path.join(dirA, 'share-360.mp4'), path.join(dirA, 'share-download.mp4'))
  const renditions = await Promise.all([[360, 640], [720, 1280]].map(async ([h, w]) => ({ name: `share-${h}.mp4`, height: h!, width: w!, kbps: 100, bytes: (await stat(path.join(dirA, `share-${h}.mp4`))).size })))
  await writeFile(path.join(dirA, 'share-renditions.json'), JSON.stringify({ source: 'a'.repeat(64), renditions }))
  shareA = (await t.owner(`/api/share/recordings/${A}`, 'PUT', { privacy: 'link', download: true })).body.share.shareId
  const set = await t.owner(`/api/workspace/recordings/${A}/settings`, 'PATCH', {
    speed: 1.5, download: true, comments: false, reactions: false, viewCounts: true, brandedPlayer: false, gifThumbnail: false, transcriptShown: false, noiseFilter: true,
  })
  expect(set.status).toBe(200)

  // Recording B: the AI avatar in the photo look, its voice and its photo; the other settings stay as they were.
  const dirB = lib.folder(B)
  const photo = path.join(t.dataDir, 'face.png')
  ff('-f', 'lavfi', '-i', 'color=c=0xe8b88f:s=600x480', '-frames:v', '1', photo)
  expect((await request(`${t.base}/api/ai/avatar/photo`, 'PUT', await readFile(photo), { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'image/png' })).status).toBe(200)
  await writeFile(path.join(dirB, 'ai-voice.wav'), wavOf(speech(24000), 24000), { mode: 0o600 })
  await writeSidecar(lib, B, 'ai', AiFileSchema, { ai: 1, outputs: { summary: { text: 'A private AI summary that must stay home', provider: 'local', at: '2026-11-10T12:00:00.000Z' } }, frames: [], voice: { file: 'ai-voice.wav', engine: 'test', script: 'Ah oo.', at: '2026-11-10T12:00:00.000Z' } })
  await new AiEngine({ library: lib, dataDir: t.dataDir }).avatar(B, true)
  shareB = (await t.owner(`/api/share/recordings/${B}`, 'PUT', { privacy: 'link' })).body.share.shareId
  await t.owner(`/api/workspace/recordings/${B}/settings`, 'PATCH', { speed: 0.75, noiseFilter: true })

  expect((await connect(t, r)).status).toBe(200)
  expect((await t.owner(`/api/relay/recordings/${A}`, 'PUT')).status).toBe(200)
  expect((await t.owner(`/api/relay/recordings/${B}`, 'PUT')).status).toBe(200)
  await t.owner('/api/relay/sync', 'POST')
}, 180_000)

afterAll(async () => {
  await stopTestApp(t)
  await r.relay.close()
})

describe('what is pushed', () => {
  it('carries the per-video settings, the avatar and the renditions, and nothing the page does not read', async () => {
    const a = (await readdir(path.join(r.dataDir, 'recordings', A))).sort()
    expect(a).toEqual(expect.arrayContaining(['workspace.json', 'share-360.mp4', 'share-720.mp4', 'share-renditions.json', 'share-download.mp4', 'captions.vtt']))
    // The GIF thumbnail is off for A: it is not sent at all.
    expect(a).not.toContain('share-preview.gif')
    const b = (await readdir(path.join(r.dataDir, 'recordings', B))).sort()
    expect(b).toEqual(expect.arrayContaining(['workspace.json', 'share-avatar.json', 'ai-voice.wav', 'ai-avatar-photo.jpg']))
    for (const names of [a, b]) for (const never of ['ai.json', 'effects.json', 'walkthrough.json']) expect(names).not.toContain(never)
    expect(await readFile(path.join(r.dataDir, 'recordings', B, 'share-avatar.json'), 'utf8')).not.toContain('private AI summary')
    const ws = JSON.parse(await readFile(path.join(r.dataDir, 'recordings', A, 'workspace.json'), 'utf8'))
    expect(ws.video).toMatchObject({ speed: 1.5, comments: false, reactions: false, viewCounts: true, brandedPlayer: false, gifThumbnail: false, transcriptShown: false, noiseFilter: true, download: true })
  })
})

describe('the share page', () => {
  it('is the same page on the relay and on the LAN, with the per-video settings in its boot data', async () => {
    for (const [share, speed] of [[shareA, 1.5], [shareB, 0.75]] as const) {
      const { lan: l, relay } = await expectSame(`/v/${share}`)
      expect(relay.status).toBe(200)
      const boot = bootOf(relay.text)
      expect(JSON.parse(neutral(JSON.stringify(boot)))).toEqual(JSON.parse(neutral(JSON.stringify(bootOf(l.text)))))
      expect(boot.speed).toBe(speed)
      expect(boot.noiseFilter).toBe(true)
    }
    const a = bootOf((await get(`${r.base}/v/${shareA}`)).text)
    expect(a.qualities.map((q: { height: number }) => q.height)).toEqual([360, 720])
    const embed = await expectSame(`/e/${shareA}?speed=2&autoplay=1`)
    expect(bootOf(embed.relay.text).speed).toBe(2)
    await expectSame(`/oembed?url=${encodeURIComponent(`${lan}/v/${shareA}`)}&format=json`)
  })

  it('hides what the owner hid (transcript, views of a branded player) and shows the rest, as on the LAN', async () => {
    const page = (await get(`${r.base}/v/${shareA}`)).text
    const other = (await get(`${r.base}/v/${shareB}`)).text
    expect(page).not.toMatch(/data-sv-cue(?![-\w])/)
    expect(other).toMatch(/data-sv-cue(?![-\w])/)
    expect(page).not.toContain('Parity team')
    expect(other).toContain('Parity team')
    await expectSame(`/s-api/${shareA}/brand.css`)
    await expectSame(`/s-api/${shareB}/brand.css`)
    expect((await get(`${r.base}/s-api/${shareB}/brand.css`)).text).toContain('#0a7cff')
    expect((await get(`${r.base}/s-api/${shareA}/brand.css`)).text).toBe('')
    // Each visitor gets a random id on first use; everything else in engage's state is the same.
    const state = await both(`/s-api/${shareA}/engage/state`)
    const strip = (text: string): any => { const v = JSON.parse(text); delete v.me.id; return v }
    expect(strip(state.relay.text)).toEqual(strip(state.lan.text))
    expect(strip(state.relay.text).switches).toMatchObject({ comments: false, reactions: false })
  })
})

describe('the media', () => {
  it('answers the same on the relay for the picture, its qualities, the poster, the GIF, the captions and the download', async () => {
    for (const p of ['video', 'video?q=360', 'video?q=720', 'video?q=original', 'video?q=1080', 'poster', 'gif', 'captions.vtt', 'chapters.vtt', 'download']) await expectSame(`/s-api/${shareA}/media/${p}`)
    await expectSame(`/s-api/${shareA}/media/video`, { Range: 'bytes=100-399' })
    const q = await get(`${r.base}/s-api/${shareA}/media/video?q=360`)
    expect(q.headers['x-formrec-quality']).toBe('360')
    // The GIF is off for A on both; the download is on (the rendition-sized MP4 sent for it).
    expect((await get(`${r.base}/s-api/${shareA}/media/gif`)).status).toBe(404)
    expect((await get(`${r.base}/s-api/${shareA}/media/download`)).status).toBe(200)
  })

  it('serves the avatar view, its voice and its photo as the LAN does', async () => {
    const view = await expectSame(`/s-api/${shareB}/media/avatar.json`)
    expect(view.relay.status).toBe(200)
    expect(JSON.parse(view.relay.text)).toMatchObject({ look: 'photo', photo: true, photoFile: 'ai-avatar-photo.jpg', ownVoice: true })
    const voice = await expectSame(`/s-api/${shareB}/media/avatar-voice`)
    expect(voice.relay.headers['content-type']).toBe('audio/wav')
    const photo = await expectSame(`/s-api/${shareB}/media/avatar-photo`)
    expect(photo.relay.headers['content-type']).toBe('image/jpeg')
    const page = bootOf((await get(`${r.base}/v/${shareB}`)).text)
    expect(page.mode).toBe('network')
    expect((await get(`${r.base}/v/${shareB}`)).text).toContain('data-avatar')
    // A has renditions, so the exporter drew the avatar in (and A has none anyway): no avatar files on either.
    expect((await get(`${r.base}/s-api/${shareA}/media/avatar.json`)).status).toBe(404)
  })
})

describe('a change on the owner\'s computer reaches the relay page', () => {
  it('republishes when a per-video setting changes', async () => {
    await t.owner(`/api/workspace/recordings/${B}/settings`, 'PATCH', { speed: 2, noiseFilter: false, gifThumbnail: false })
    const sync = (await t.owner('/api/relay/sync', 'POST')).body
    expect(sync.republished).toContain(B)
    const { relay } = await expectSame(`/v/${shareB}`)
    expect(bootOf(relay.text)).toMatchObject({ speed: 2, noiseFilter: false })
    // And the workspace remains the single owner of the value: the route that reports it says the same.
    expect((await t.owner(`/api/effects/${B}/noise-filter`)).body).toMatchObject({ enabled: false, setting: false })
  })
})
