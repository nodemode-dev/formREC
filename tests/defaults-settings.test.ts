/**
 * Per-video settings with workspace defaults (R4-40), one setting at a time: the default is applied to a new recording
 * (the library's saved event writes it into the recording's own workspace.json), an override on one recording wins,
 * and changing the default afterwards leaves every existing recording alone. Then each feature that reads a setting is
 * checked through its real routes: engage (comments, reactions, replies, notifications, view count), transcripts,
 * share (speed, download, branded player, GIF thumbnail on a real share listener) and edit (stitch). Recordings that
 * predate workspace.json keep what engage, share and transcripts had stored.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import https from 'node:https'
import http from 'node:http'
import { copyFile, mkdir, readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
import type { AddressInfo } from 'node:net'
import { createApp, type App } from '../src/app.js'
import { Library } from '../src/store/library.js'
import { runtimeFor } from '../src/features/share/index.js'
import { recordingDefault, recordingNoiseFilter, stitchAllowed, VIDEO_KEYS } from '../src/features/workspace/video-settings.js'
import { tempDir, TEST_WINDOW, WINDOW_HEADERS } from './helpers.js'

const TOKEN = 'd'.repeat(40)
const ROOT = path.resolve(import.meta.dirname, '..')
const WEB = path.join(ROOT, 'dist', 'web')
const DEMO = path.join(ROOT, 'demos', 'self-tour')
let app: App
let base: string
let shareBase: string
let dataDir: string
let demo: Record<string, unknown>
let serial = 0

interface Reply { status: number; body: any; text: string }

function request(url: string, method = 'GET', body?: unknown, headers: Record<string, string> = {}): Promise<Reply> {
  const u = new URL(url)
  const lib = u.protocol === 'https:' ? https : http
  const payload = body === undefined ? undefined : Buffer.from(JSON.stringify(body))
  return new Promise((resolve, reject) => {
    const req = lib.request(u, { method, headers: { ...(payload ? { 'Content-Type': 'application/json' } : {}), ...headers }, rejectUnauthorized: false }, (res) => {
      const chunks: Buffer[] = []
      res.on('data', (c: Buffer) => chunks.push(c))
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8')
        let parsed: unknown = text
        try { parsed = JSON.parse(text) } catch { /* text */ }
        resolve({ status: res.statusCode ?? 0, body: parsed, text })
      })
    })
    req.on('error', reject)
    req.end(payload)
  })
}

const owner = (p: string, method = 'GET', body?: unknown) => request(`${base}${p}`, method, body, { Authorization: `Bearer ${TOKEN}`, ...WINDOW_HEADERS })
const viewer = (p: string, method = 'GET', body?: unknown) => request(`${shareBase}${p}`, method, body, method === 'GET' ? {} : { Origin: shareBase })
const setDefaults = (recordingDefaults: Record<string, unknown>) => owner('/api/workspace/policy', 'PATCH', { recordingDefaults })
const settingsOf = async (id: string) => (await owner(`/api/workspace/recordings/${id}/settings`)).body as Record<string, any>

/** Most recordings need a file to serve, not to play: a few bytes with a WebM header; the stitch test uses the real video. */
async function save(library: Library, id: string, title: string, real = false): Promise<void> {
  const dir = await library.prepare(id)
  if (real) await copyFile(path.join(DEMO, 'video.webm'), path.join(dir, 'video.webm'))
  else await writeFile(path.join(dir, 'video.webm'), Buffer.concat([Buffer.from([0x1a, 0x45, 0xdf, 0xa3]), Buffer.alloc(2000, 7)]))
  await library.save({ ...demo, id, title, createdAt: new Date().toISOString() } as never)
}

/** A new recording through the library, then wait for the workspace's saved listener to write its settings down. */
async function fresh(title: string, real = false): Promise<string> {
  const id = `defaults-${++serial}-2026-11-10-abc123`
  await save(app.features.library, id, title, real)
  const file = path.join(dataDir, 'recordings', id, 'workspace.json')
  for (let i = 0; i < 100; i++) {
    if (await readFile(file, 'utf8').then(() => true, () => false)) break
    await new Promise((r) => setTimeout(r, 20))
  }
  return id
}

const stored = async (id: string) => (JSON.parse(await readFile(path.join(dataDir, 'recordings', id, 'workspace.json'), 'utf8')) as { video: Record<string, unknown> }).video

beforeAll(async () => {
  demo = JSON.parse(await readFile(path.join(DEMO, 'recording.json'), 'utf8')) as Record<string, unknown>
  dataDir = await tempDir('formrec-defaults-')
  // Recordings from before per-video settings: engage, share and transcripts had stored values of their own.
  const old = new Library(dataDir)
  await save(old, 'legacy-a-2026-11-10-abc123', 'Legacy A')
  await writeFile(path.join(old.folder('legacy-a-2026-11-10-abc123'), 'engage.json'), JSON.stringify({ engage: 1, switches: { comments: false, reactions: true, replies: false, showViewCount: true, notifyComments: false } }))
  await writeFile(path.join(old.folder('legacy-a-2026-11-10-abc123'), 'share.json'), JSON.stringify({ shareId: 'x'.repeat(22), createdAt: 'x', updatedAt: 'x', privacy: 'link', speed: 2, download: true, showViews: true }))
  await save(old, 'legacy-b-2026-11-10-abc123', 'Legacy B')
  await mkdir(path.join(dataDir, 'transcripts'), { recursive: true })
  await writeFile(path.join(dataDir, 'transcripts', 'settings.json'), JSON.stringify({ hidden: ['legacy-a-2026-11-10-abc123'] }))
  app = createApp({ dataDir, token: TOKEN, webDir: WEB, windowKey: TEST_WINDOW })
  await new Promise<void>((r) => app.server.listen(0, '127.0.0.1', r))
  base = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`
  const on = await owner('/api/share/settings', 'PUT', { listener: { enabled: true, port: 0 } })
  shareBase = `https://127.0.0.1:${on.body.listener.port}`
})
afterAll(async () => {
  await runtimeFor(app.features).stop()
  await app.close()
})

const CASES: [string, unknown, unknown][] = [
  ['comments', true, false], ['reactions', true, false], ['replies', true, false], ['notifyComments', true, false],
  ['transcript', true, false], ['transcriptShown', true, false], ['viewCounts', false, true], ['brandedPlayer', true, false],
  ['speed', 1, 1.5], ['download', false, true], ['gifThumbnail', true, false], ['stitch', true, false], ['noiseFilter', false, true],
  ['keycast', false, true],
]

describe('every setting: the default reaches new recordings only, and an override wins', () => {
  it('lists exactly the settings the cases cover', () => {
    expect(CASES.map((c) => c[0]).sort()).toEqual([...VIDEO_KEYS].sort())
  })

  it.each(CASES)('%s', async (key, initial, changed) => {
    await setDefaults({ [key]: initial })
    const a = await fresh(`A ${key}`)
    expect((await settingsOf(a))[key]).toBe(initial)
    expect((await stored(a))[key]).toBe(initial)

    // The default changes: a recording made before is untouched, one made after takes the new value.
    await setDefaults({ [key]: changed })
    expect(await recordingDefault(dataDir, key as 'comments')).toBe(changed)
    expect((await settingsOf(a))[key]).toBe(initial)
    const b = await fresh(`B ${key}`)
    expect((await settingsOf(b))[key]).toBe(changed)
    expect((await stored(b))[key]).toBe(changed)

    // An override on one recording wins over the default and touches no other recording.
    const patched = await owner(`/api/workspace/recordings/${b}/settings`, 'PATCH', { [key]: initial })
    expect(patched.status).toBe(200)
    expect(patched.body[key]).toBe(initial)
    expect((await settingsOf(b))[key]).toBe(initial)
    expect((await settingsOf(a))[key]).toBe(initial)
    const c = await fresh(`C ${key}`)
    expect((await settingsOf(c))[key]).toBe(changed)

    // Changing the default back leaves all three as they were.
    await setDefaults({ [key]: initial })
    expect([(await settingsOf(a))[key], (await settingsOf(b))[key], (await settingsOf(c))[key]]).toEqual([initial, initial, changed])
  })

  it('refuses a setting that does not exist and a speed out of range', async () => {
    const id = await fresh('Bad patch')
    expect((await owner(`/api/workspace/recordings/${id}/settings`, 'PATCH', { colour: 'red' })).status).toBe(400)
    expect((await owner(`/api/workspace/recordings/${id}/settings`, 'PATCH', { speed: 9 })).status).toBe(400)
    expect((await owner('/api/workspace/recordings/nope-2026-11-10-abc123/settings')).status).toBe(404)
  })
})

describe('recordings from before per-video settings keep what they had', () => {
  it('reads engage, share and transcripts values once, then ignores later defaults', async () => {
    await setDefaults({ comments: true, replies: true, notifyComments: true, viewCounts: false, speed: 1, download: false })
    const a = await settingsOf('legacy-a-2026-11-10-abc123')
    expect(a).toMatchObject({ comments: false, reactions: true, replies: false, notifyComments: false, viewCounts: true, speed: 2, download: true })
    // A recording with nothing stored takes the defaults at the first read.
    const b = await settingsOf('legacy-b-2026-11-10-abc123')
    expect(b).toMatchObject({ comments: true, replies: true, viewCounts: false, speed: 1, download: false })
    await setDefaults({ comments: false, viewCounts: true, speed: 2.5 })
    expect(await settingsOf('legacy-a-2026-11-10-abc123')).toEqual(a)
    expect(await settingsOf('legacy-b-2026-11-10-abc123')).toEqual(b)
    await setDefaults({ comments: true, viewCounts: false, speed: 1 })
  })

  it('the transcripts feature\'s old hidden list becomes the recording\'s own setting', async () => {
    expect((await settingsOf('legacy-a-2026-11-10-abc123')).transcriptShown).toBe(false)
    expect((await settingsOf('legacy-b-2026-11-10-abc123')).transcriptShown).toBe(true)
  })
})

describe('engage reads the recording\'s settings', () => {
  beforeAll(async () => {
    // Viewers comment without giving an email here; the policy for that is the workspace's and tested elsewhere.
    expect((await owner('/api/workspace/policy', 'PATCH', { commentsNeedEmail: false })).status).toBe(200)
  })

  it('comments, reactions and replies off refuse viewers on the share page API and hide what exists; the owner still can', async () => {
    await setDefaults({ comments: false, reactions: false, replies: false })
    const id = await fresh('Engage off')
    await setDefaults({ comments: true, reactions: true, replies: true })
    const shareId = (await owner(`/api/share/recordings/${id}`, 'PUT', { privacy: 'link' })).body.share.shareId as string
    const state = (await viewer(`/s-api/${shareId}/engage/state`)).body
    expect(state.switches).toMatchObject({ comments: false, reactions: false, replies: false })
    expect((await viewer(`/s-api/${shareId}/engage/comments`, 'POST', { text: 'hello' })).status).toBe(403)
    expect((await viewer(`/s-api/${shareId}/engage/reactions`, 'POST', { kind: 'idea', atMs: 1000 })).status).toBe(403)
    expect((await owner(`/api/engage/rec/${id}/comments`, 'POST', { text: 'owner note' })).status).toBe(201)
    expect((await viewer(`/s-api/${shareId}/engage/state`)).body.comments).toEqual([])
    // The owner's switch in the player is the same value the Settings panel shows.
    expect((await owner(`/api/engage/rec/${id}/switches`, 'PATCH', { comments: true })).status).toBe(200)
    expect((await settingsOf(id)).comments).toBe(true)
    const allowed = await viewer(`/s-api/${shareId}/engage/comments`, 'POST', { text: 'now allowed' })
    expect([allowed.status, allowed.body]).toEqual([201, expect.anything()])
    expect((await owner(`/api/workspace/recordings/${id}/settings`, 'PATCH', { reactions: true })).status).toBe(200)
    expect((await viewer(`/s-api/${shareId}/engage/reactions`, 'POST', { kind: 'idea', atMs: 1000 })).status).toBe(201)
  })

  it('email notifications follow notifyComments and the view count follows viewCounts', async () => {
    await setDefaults({ notifyComments: false, viewCounts: true })
    const quiet = await fresh('Quiet')
    await setDefaults({ notifyComments: true, viewCounts: false })
    const loud = await fresh('Loud')
    const unread = async () => (await owner('/api/engage/notifications')).body.unread as number
    const before = await unread()
    const q = (await owner(`/api/share/recordings/${quiet}`, 'PUT', { privacy: 'link' })).body.share.shareId as string
    expect((await viewer(`/s-api/${q}/engage/comments`, 'POST', { text: 'to the quiet one' })).status).toBe(201)
    expect(await unread()).toBe(before)
    const l = (await owner(`/api/share/recordings/${loud}`, 'PUT', { privacy: 'link' })).body.share.shareId as string
    expect((await viewer(`/s-api/${l}/engage/comments`, 'POST', { text: 'to the loud one' })).status).toBe(201)
    expect(await unread()).toBe(before + 1)
    expect((await viewer(`/s-api/${q}/engage/state`)).body.viewCount).toBeTypeOf('number')
    expect((await viewer(`/s-api/${l}/engage/state`)).body.viewCount).toBeUndefined()
  })
})

describe('transcripts read the recording\'s settings', () => {
  it('transcripts off refuse a transcription; hidden is the recording\'s own and reaches the share page', async () => {
    await setDefaults({ transcript: false, transcriptShown: false })
    const id = await fresh('No transcript')
    await setDefaults({ transcript: true, transcriptShown: true })
    expect((await owner(`/api/transcripts/${id}/transcribe`, 'POST', {})).status).toBe(409)
    expect((await owner(`/api/transcripts/${id}`)).body.hidden).toBe(true)
    // A walkthrough's transcript is made from its chapters' words as it is saved.
    for (let i = 0; i < 100 && !(await owner(`/api/transcripts/${id}`)).body.transcript; i++) await new Promise((r) => setTimeout(r, 30))
    const shareId = (await owner(`/api/share/recordings/${id}`, 'PUT', { privacy: 'link' })).body.share.shareId as string
    expect((await viewer(`/v/${shareId}`)).text).not.toContain('Home starts a screen')
    // Showing it again for this recording only.
    expect((await owner(`/api/transcripts/${id}/visibility`, 'PUT', { hidden: false })).status).toBe(200)
    expect((await settingsOf(id)).transcriptShown).toBe(true)
    expect((await viewer(`/v/${shareId}`)).text).toContain('Home starts a screen')
    expect((await owner(`/api/workspace/recordings/${id}/settings`, 'PATCH', { transcript: true })).status).toBe(200)
    expect((await owner(`/api/transcripts/${id}/transcribe`, 'POST', {})).status).not.toBe(409)
  })
})

describe('share reads the recording\'s settings', () => {
  it('speed, download, branded player and the GIF thumbnail come from the recording, not from share', async () => {
    expect((await owner('/api/workspace/branding', 'PATCH', { name: 'Defaults team', accent: '#2255aa' })).status).toBe(200)
    await setDefaults({ speed: 1.5, download: false, brandedPlayer: false, gifThumbnail: false })
    const plain = await fresh('Plain')
    await setDefaults({ speed: 1, download: true, brandedPlayer: true, gifThumbnail: true })
    const rich = await fresh('Rich')
    await writeFile(path.join(dataDir, 'recordings', plain, 'share-preview.gif'), Buffer.from('GIF89a'))
    await writeFile(path.join(dataDir, 'recordings', rich, 'share-preview.gif'), Buffer.from('GIF89a'))
    const p = (await owner(`/api/share/recordings/${plain}`, 'PUT', { privacy: 'link' })).body.share
    const r = (await owner(`/api/share/recordings/${rich}`, 'PUT', { privacy: 'link' })).body.share
    expect(p).toMatchObject({ speed: 1.5, download: false })
    expect(r).toMatchObject({ speed: 1, download: true })
    const plainPage = (await viewer(`/v/${p.shareId}`)).text
    const richPage = (await viewer(`/v/${r.shareId}`)).text
    // The speed select is the control bar's, drawn by the page's script from the boot data (share-bar-e2e checks the select).
    expect(plainPage).toMatch(/data-sv-boot>[^<]*"speed":1\.5[,}]/)
    expect(plainPage).not.toContain('Defaults team')
    expect((await viewer(`/s-api/${p.shareId}/brand.css`)).text).toBe('')
    expect((await viewer(`/s-api/${p.shareId}/media/download`)).status).toBe(403)
    expect((await viewer(`/s-api/${p.shareId}/media/gif`)).status).toBe(404)
    expect(richPage).toMatch(/data-sv-boot>[^<]*"speed":1[,}]/)
    expect(richPage).toContain('Defaults team')
    expect((await viewer(`/s-api/${r.shareId}/brand.css`)).text).toContain('#2255aa')
    expect((await viewer(`/s-api/${r.shareId}/media/download`)).status).toBe(200)
    expect((await viewer(`/s-api/${r.shareId}/media/gif`)).status).toBe(200)
    // Saving the share with a speed overrides it for this recording, and the settings panel shows the same value.
    await owner(`/api/share/recordings/${plain}`, 'PUT', { speed: 2 })
    expect((await settingsOf(plain)).speed).toBe(2)
    expect((await viewer(`/v/${p.shareId}`)).text).toMatch(/data-sv-boot>[^<]*"speed":2[,}]/)
    // The workspace's Downloads policy still wins over a recording that allows them.
    await owner('/api/workspace/policy', 'PATCH', { downloads: false })
    expect((await viewer(`/s-api/${r.shareId}/media/download`)).status).toBe(403)
    await owner('/api/workspace/policy', 'PATCH', { downloads: true })
  })
})

describe('edit reads the recording\'s settings', () => {
  it('a recording is a clip in another\'s stitch only when it allows stitching', async () => {
    await setDefaults({ stitch: false })
    const closed = await fresh('Closed to stitching', true)
    await setDefaults({ stitch: true })
    const open = await fresh('Open to stitching', true)
    const target = await fresh('Target', true)
    expect(await stitchAllowed(app.features.library, closed)).toBe(false)
    const refused = await owner(`/api/edit/${target}/ops`, 'POST', { op: 'insert', at: 'end', recordingId: closed, startMs: 0, endMs: 1000 })
    expect(refused.status).toBe(400)
    expect(JSON.stringify(refused.body)).toMatch(/stitching is turned off/)
    const allowed = await owner(`/api/edit/${target}/ops`, 'POST', { op: 'insert', at: 'end', recordingId: open, startMs: 0, endMs: 1000 })
    expect(allowed.status).toBe(200)
    expect((await owner(`/api/workspace/recordings/${closed}/settings`, 'PATCH', { stitch: true })).status).toBe(200)
    expect((await owner(`/api/edit/${target}/ops`, 'POST', { op: 'insert', at: 'end', recordingId: closed, startMs: 0, endMs: 1000 })).status).toBe(200)
  })
})

describe('the seam for the noise filter', () => {
  it('recordingNoiseFilter is the recording\'s value, taken from the workspace default when it was saved', async () => {
    await setDefaults({ noiseFilter: true })
    const on = await fresh('Filtered')
    await setDefaults({ noiseFilter: false })
    const off = await fresh('Unfiltered')
    expect(await recordingNoiseFilter(app.features.library, on)).toBe(true)
    expect(await recordingNoiseFilter(app.features.library, off)).toBe(false)
    expect(await recordingDefault(dataDir, 'noiseFilter')).toBe(false)
  })
})
