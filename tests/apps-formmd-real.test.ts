/**
 * Publishing a real FormRec recording to a real form.md. Finds a form-md binary (FORMMD_BIN, /tmp/formmd-bin/form-md, or
 * builds one from the clone FORMMD_SRC, default /home/claude/nodemode-dev/form.md, with Go on PATH) and skips with a
 * message when there is none. Starts it on a free port with a temp data folder, makes the owner the way form.md's
 * set-up screen does (POST /api/setup) and a personal API token (POST /api/me/tokens), then runs FormRec's integrations
 * routes against it: the first publish makes a page whose Markdown (GET /api/pages/{id}/markdown) has the title, the
 * share link alone on a line as a bookmark block, the chapters' timestamped links and the tasks; the second publish
 * replaces that body in the same page. A third part asks form.md's own unfurler (GET /api/unfurl) what it reads from
 * FormRec's real share page, with and without form.md's FORMMD_FETCH_PRIVATE. A fourth part is "Video in the page"
 * (R4-76): the recording's MP4 uploaded through POST /api/files, the page's Markdown reading back `![title](f:<id>)`,
 * its HTML holding a video element, the file streaming with a Range request, an unchanged MP4 not uploaded again, a
 * changed one replacing the file, and one over form.md's upload limit (set to 1 MB through its admin settings) falling
 * back to the card with the reason. Needs ffmpeg (the world makes a video).
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { execFileSync, spawn, type ChildProcess } from 'node:child_process'
import { existsSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { readFile, rm, writeFile } from 'node:fs/promises'
import net from 'node:net'
import path from 'node:path'
import type { AddressInfo } from 'node:net'
import type http from 'node:http'
import { createServer } from '../src/server/http.js'
import { feature } from '../src/features/integrations/index.js'
import { AiEngine } from '../src/features/ai/engine.js'
import type { FeatureContext } from '../src/features/types.js'
import type { Recording } from '../src/model/recording.js'
import { get, makeWorld, type World } from './apps-embeds-world.js'
import { tempDir, testWindow } from './helpers.js'

const SRC = process.env['FORMMD_SRC'] ?? '/home/claude/nodemode-dev/form.md'
const OUT = '/tmp/formmd-bin/form-md'
const OWNER = { name: 'Owner', email: 'owner@example.test', password: 'correct horse battery 9' }

function findBinary(): string | undefined {
  const given = process.env['FORMMD_BIN']
  if (given) return existsSync(given) ? given : undefined
  if (existsSync(OUT)) return OUT
  if (!existsSync(path.join(SRC, 'cmd', 'form-md'))) return undefined
  try {
    execFileSync('go', ['build', '-o', OUT, './cmd/form-md'], { cwd: SRC, stdio: 'ignore', timeout: 280_000, env: { ...process.env, GOTOOLCHAIN: 'auto', GOCACHE: process.env['GOCACHE'] ?? '/tmp/formmd-gocache' } })
    return existsSync(OUT) ? OUT : undefined
  } catch {
    return undefined
  }
}

const BIN = findBinary()
if (!BIN) console.warn('apps-formmd-real: skipped, no form-md binary (set FORMMD_BIN, or have Go and the form.md clone at FORMMD_SRC to build one)')

async function freePort(): Promise<number> {
  return new Promise((resolve) => {
    const s = net.createServer()
    s.listen(0, '127.0.0.1', () => { const { port } = s.address() as AddressInfo; s.close(() => resolve(port)) })
  })
}

interface Formmd { base: string; token: string; workspace: string; cookie: string; child: ChildProcess; call(method: string, p: string, body?: unknown): Promise<{ status: number; text: string; json: any }> }

async function startFormmd(env: Record<string, string>): Promise<Formmd> {
  const port = await freePort()
  const data = await tempDir('formmd-data-')
  const child = spawn(BIN!, [], { env: { PATH: process.env['PATH'] ?? '', HOME: data, FORMMD_ADDR: `127.0.0.1:${port}`, FORMMD_DATA: data, FORMMD_FAMILY: 'off', FORMMD_TERMINAL: 'off', ...env }, stdio: 'ignore' })
  const base = `http://127.0.0.1:${port}`
  for (let i = 0; i < 100; i++) {
    if (await fetch(`${base}/healthz`).then((r) => r.ok, () => false)) break
    await new Promise((r) => setTimeout(r, 100))
  }
  const setup = await fetch(`${base}/api/setup`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(OWNER) })
  expect(setup.status).toBe(200)
  const cookie = setup.headers.getSetCookie().map((c) => c.split(';')[0]).join('; ')
  const me = (await setup.json()) as { workspaces: { id: string; personal: boolean }[] }
  const made = await fetch(`${base}/api/me/tokens`, { method: 'POST', headers: { 'Content-Type': 'application/json', Cookie: cookie }, body: JSON.stringify({ name: 'FormRec', scope: 'write' }) })
  expect(made.status).toBe(201)
  const token = ((await made.json()) as { token: string }).token
  expect(token).toMatch(/^fmd_/)
  const call = async (method: string, p: string, body?: unknown) => {
    const res = await fetch(`${base}${p}`, { method, headers: { Authorization: `Bearer ${token}`, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) }, body: body === undefined ? undefined : JSON.stringify(body) })
    const text = await res.text()
    let json: unknown
    try { json = JSON.parse(text) } catch { json = undefined }
    return { status: res.status, text, json }
  }
  return { base, token, workspace: me.workspaces.find((w) => w.personal)!.id, cookie, child, call }
}

async function stopFormmd(f: Formmd | undefined): Promise<void> {
  if (!f) return
  f.child.kill('SIGTERM')
  await new Promise<void>((r) => { f.child.once('exit', () => r()); setTimeout(() => { f.child.kill('SIGKILL'); r() }, 5000) })
}

describe.skipIf(!BIN)('a FormRec recording lands in a real form.md page', () => {
  const TOKEN = 'r'.repeat(40)
  let formmd: Formmd
  let strict: Formmd | undefined
  let w: World
  let server: http.Server
  let base: string
  let shareId: string
  let link: string
  const REC = 'real-fmd'

  async function api(method: string, p: string, body?: unknown) {
    const res = await fetch(`${base}/api/integrations${p}`, { method, headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) })
    return { status: res.status, body: (await res.json().catch(() => ({}))) as Record<string, any> }
  }

  beforeAll(async () => {
    formmd = await startFormmd({ FORMMD_FETCH_PRIVATE: '1' })
    w = await makeWorld()
    shareId = await w.make(REC, 'Release notes tour', { privacy: 'link' })
    // The share server names itself in its tags (og:image, og:url): its real address, as a tunnel's origin would be.
    w.origin.value = w.base
    link = `${w.base}/v/${shareId}`
    // The share link a tunnel or relay would give (the world's share server is on a loopback port).
    const share = JSON.parse(await readFile(path.join(w.library.folder(REC), 'share.json'), 'utf8')) as Record<string, unknown>
    await writeFile(path.join(w.library.folder(REC), 'share.json'), JSON.stringify({ ...share, url: link }))
    const ai = new AiEngine({ library: w.library, dataDir: w.dataDir })
    await ai.set(REC, 'summary', { text: 'A tour of the release notes page.\n\nIt ends on the billing plans.', provider: 'agent' })
    await ai.set(REC, 'tasks', { text: 'Check the plans', items: [{ text: 'Check the plans table', atMs: 6000 }], provider: 'agent' })
    let port: number | undefined
    const ctx: FeatureContext = { library: w.library, dataDir: w.dataDir, token: TOKEN, events: w.library.events, port: () => port, now: () => new Date('2026-11-10T09:00:00Z'), webDir: w.dataDir }
    server = createServer({ library: w.library, token: TOKEN, webDir: w.dataDir, routes: [feature.routes!(ctx)], window: testWindow() })
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
    port = (server.address() as AddressInfo).port
    base = `http://127.0.0.1:${port}`
    await feature.start!(ctx)
  }, 60_000)

  afterAll(async () => {
    await feature.stop?.()
    await new Promise<void>((r) => server?.close(() => r()))
    await w?.close()
    await stopFormmd(formmd)
    await stopFormmd(strict)
  })

  it('connects with the owner\'s personal API token, lists the workspaces from form.md and tests the connection', async () => {
    const listed = await api('POST', '/formmd/workspaces', { address: formmd.base, token: formmd.token })
    expect(listed.status).toBe(200)
    expect(listed.body.user).toBe('Owner')
    expect(listed.body.workspaces.map((x: { id: string }) => x.id)).toContain(formmd.workspace)
    const saved = await api('PUT', '/services/formmd', { address: formmd.base, token: formmd.token, workspaceId: formmd.workspace })
    expect(saved.status).toBe(200)
    expect(JSON.stringify(saved.body)).not.toContain(formmd.token)
    const tested = await api('POST', '/services/formmd/test')
    expect(tested.body).toMatchObject({ ok: true })
    expect(tested.body.detail).toContain('signed in as Owner')
  })

  it('rejects a wrong token with form.md\'s own message', async () => {
    const r = await api('POST', '/formmd/workspaces', { address: formmd.base, token: 'fmd_wrongwrongwrongwrongwrongwrongwrong' })
    expect(r.status).toBe(502)
    expect(r.body.error).toMatch(/^form\.md answered 401: /)
  })

  let pageId = ''
  it('publishes: a page titled by the recording, the share link as a bookmark, the chapters as links, the tasks', async () => {
    const r = await api('POST', `/send/${REC}`, { to: 'formmd' })
    expect(r.status).toBe(200)
    pageId = r.body.id
    expect(r.body).toMatchObject({ service: 'formmd', updated: false, url: `${formmd.base}/p/${pageId}` })

    const page = await formmd.call('GET', `/api/pages/${pageId}`)
    expect(page.json.page).toMatchObject({ id: pageId, title: 'Release notes tour', workspace_id: formmd.workspace, kind: 'doc' })

    const md = (await formmd.call('GET', `/api/pages/${pageId}/markdown`)).text
    expect(md.split('\n').find((l) => l.trim())).toBe(`<${link}>`)
    expect(md).toContain('## Summary')
    expect(md).toContain('A tour of the release notes page.')
    expect(md).toContain('It ends on the billing plans.')
    // form.md writes a "<" back with a backslash; the title itself reached the page as typed.
    expect(md).toContain(`- [0:00 Open the \\<billing> page](${link}?t=0s)`)
    expect(md).toContain(`- [0:03 Pick a plan](${link}?t=3s)`)
    expect(md).toContain(`- [0:06 Confirm](${link}?t=6s)`)
    expect(md).toContain(`- [ ] [0:06](${link}?t=6s) Check the plans table`)

    // form.md read the link line as a bookmark block, and the chapters as ordinary links.
    const html = (await formmd.call('GET', `/api/pages/${pageId}/export?format=html`)).text
    expect(html).toContain('class="bookmark"')
    expect(html).toContain(`href="${link}"`)
    expect(html).not.toContain('class="embed"')
    expect(html).toContain(`href="${link}?t=3s"`)
  })

  it('publishes again: the same page, its body replaced', async () => {
    // The recording changed: a new summary and a renamed chapter; the old words must be gone from the page.
    const rec = await w.library.get(REC)
    await w.library.save({ ...rec, title: 'Release notes tour v2', summary: 'The second version of the tour.', chapters: rec.chapters.map((c, i) => (i === 1 ? { ...c, title: 'Choose a plan' } : c)) } as Recording)
    await new AiEngine({ library: w.library, dataDir: w.dataDir }).set(REC, 'summary', { text: 'Second version of the summary.', provider: 'agent' })

    const r = await api('POST', `/send/${REC}`, { to: 'formmd', transcript: false })
    expect(r.body).toMatchObject({ id: pageId, updated: true, url: `${formmd.base}/p/${pageId}` })

    const md = (await formmd.call('GET', `/api/pages/${pageId}/markdown`)).text
    expect(md).toContain('Second version of the summary.')
    expect(md).not.toContain('A tour of the release notes page.')
    expect(md).not.toContain('Pick a plan')
    expect(md).toContain(`- [0:03 Choose a plan](${link}?t=3s)`)
    expect(md.match(new RegExp(`<${link.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')}>`, 'g'))).toHaveLength(1)

    // Still one page, not two, and its title followed the recording.
    const listed = await formmd.call('GET', `/api/workspaces/${formmd.workspace}/pages?limit=100`)
    const titled = (listed.json.pages as { id: string; title: string }[]).filter((p) => p.title.startsWith('Release notes tour'))
    expect(titled).toEqual([expect.objectContaining({ id: pageId, title: 'Release notes tour v2' })])
  })

  it('puts the transcript on the page when the person chose it', async () => {
    await writeFile(path.join(w.library.folder(REC), 'transcripts.json'), JSON.stringify({
      language: 'en', engine: 'test', edited: false, words: [], segments: [{ startMs: 4000, endMs: 8000, text: 'Now pick the team plan.' }],
    }))
    const r = await api('POST', `/send/${REC}`, { to: 'formmd', transcript: true })
    expect(r.body).toMatchObject({ id: pageId, updated: true })
    const md = (await formmd.call('GET', `/api/pages/${pageId}/markdown`)).text
    expect(md).toContain('## Transcript')
    expect(md).toContain(`[0:04](${link}?t=4s) Now pick the team plan.`)
  })

  it('makes a new page when the first was moved to the trash, and again when it was deleted for good', async () => {
    expect((await formmd.call('DELETE', `/api/pages/${pageId}`)).status).toBe(200)
    const trashed = await api('POST', `/send/${REC}`, { to: 'formmd' })
    expect(trashed.status).toBe(200)
    expect(trashed.body.updated).toBe(false)
    expect(trashed.body.id).not.toBe(pageId)
    expect((await formmd.call('GET', `/api/pages/${trashed.body.id}/markdown`)).text).toContain(`<${link}>`)

    expect((await formmd.call('DELETE', `/api/pages/${trashed.body.id}`)).status).toBe(200)
    expect((await formmd.call('DELETE', `/api/pages/${trashed.body.id}/forever`)).status).toBe(204)
    const gone = await api('POST', `/send/${REC}`, { to: 'formmd' })
    expect(gone.body.updated).toBe(false)
    expect(gone.body.id).not.toBe(trashed.body.id)
    pageId = gone.body.id
  })

  it('shows form.md\'s unfurler what the share page carries: title, summary, picture and site name', async () => {
    const seen = await formmd.call('GET', `/api/unfurl?url=${encodeURIComponent(link)}&page_id=${pageId}`)
    expect(seen.status).toBe(200)
    expect(seen.json).toMatchObject({ kind: 'page', title: 'Release notes tour v2', site: 'FormREC' })
    expect(seen.json.description).toBe('The second version of the tour.')
    // The poster was fetched into form.md as an attachment (a file reference), so the card has its picture.
    expect(String(seen.json.image)).not.toBe('')
    // The player page allows framing, so a person can choose Embed for it in the editor (https only there).
    const player = await formmd.call('GET', `/api/unfurl?url=${encodeURIComponent(`${w.base}/e/${shareId}`)}&page_id=${pageId}`)
    expect(player.json.frameable).toBe(true)
  })

  it('does not preview a share on this computer when form.md keeps its default (private addresses refused)', async () => {
    strict = await startFormmd({})
    const made = await strict.call('POST', '/api/pages', { workspace_id: strict.workspace, title: 'x', kind: 'doc' })
    const seen = await strict.call('GET', `/api/unfurl?url=${encodeURIComponent(link)}&page_id=${made.json.page.id}`)
    expect(seen.status).toBe(400)
    expect(seen.json.error.code).toBe('private_address')
  })

  it('reads the same open graph tags straight from the share page', async () => {
    const page = await get(link)
    expect(page.text).toContain('<meta property="og:title" content="Release notes tour v2">')
    expect(page.text).toContain('<meta property="og:site_name" content="FormREC">')
    expect(page.text).toMatch(/<meta property="og:image" content="[^"]+\/media\/poster">/)
  })

  describe('video in the page', () => {
    const VREC = 'real-fmd-video'
    let vlink: string
    let vpage = ''
    let mp4: string
    const sha = (b: Buffer) => createHash('sha256').update(b).digest('hex')

    /** The share's MP4 (share-download.mp4, which the share page serves as the owner's download), made with FFmpeg. */
    function makeMp4(source: string, seconds = 2): void {
      execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', source, '-t', String(seconds), '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-movflags', '+faststart', mp4])
    }
    const choose = (video: 'card' | 'video') => api('PUT', '/services/formmd', { address: formmd.base, token: '', workspaceId: formmd.workspace, video })
    // form.md writes a video block back as ![caption](/files/<id>): the f:<id> it was written with is its internal reference.
    const files = async (md: string) => [...md.matchAll(/!\[([^\]]*)\]\(\/files\/([a-z0-9]+)\)/g)].map((m) => ({ caption: m[1]!, id: m[2]! }))
    const fetchFile = (id: string, headers: Record<string, string> = {}) => fetch(`${formmd.base}/files/${id}`, { headers: { Authorization: `Bearer ${formmd.token}`, ...headers } })

    beforeAll(async () => {
      const id = await w.make(VREC, 'Video tour')
      vlink = `${w.base}/v/${id}`
      const share = JSON.parse(await readFile(path.join(w.library.folder(VREC), 'share.json'), 'utf8')) as Record<string, unknown>
      await writeFile(path.join(w.library.folder(VREC), 'share.json'), JSON.stringify({ ...share, url: vlink }))
      mp4 = path.join(w.library.folder(VREC), 'share-download.mp4')
      makeMp4('testsrc=size=320x180:rate=25')
    })

    it('puts the MP4 in the page: the Markdown reads back the video, the HTML has the video element', async () => {
      expect((await choose('video')).status).toBe(200)
      const r = await api('POST', `/send/${VREC}`, { to: 'formmd' })
      expect(r.status).toBe(200)
      expect(r.body).toMatchObject({ service: 'formmd', updated: false, video: 'uploaded' })
      vpage = r.body.id
      const md = (await formmd.call('GET', `/api/pages/${vpage}/markdown`)).text
      const [video] = await files(md)
      expect(video).toMatchObject({ caption: 'Video tour' })
      expect(md.split('\n').find((l) => l.trim())).toBe(`![Video tour](/files/${video!.id})`)
      expect(md).not.toContain(`<${vlink}>`)
      expect(md).toContain(`[Open the recording](${vlink})`)
      expect(md).toContain('## Chapters')
      const html = (await formmd.call('GET', `/api/pages/${vpage}/export?format=html`)).text
      // The static export inlines the file into the video element; the caption is the title.
      expect(html.includes('<figure class="media media--video"')).toBe(true)
      expect(html.includes('<video src="data:video/mp4;base64,AAAA')).toBe(true)
      expect(html.includes('<figcaption class="media__caption">Video tour</figcaption>')).toBe(true)
      expect(html.includes('class="bookmark"')).toBe(false)
    })

    it('serves the uploaded file with ranges, byte for byte', async () => {
      const [video] = await files((await formmd.call('GET', `/api/pages/${vpage}/markdown`)).text)
      const whole = await readFile(mp4)
      const head = await fetchFile(video!.id, { Range: 'bytes=0-99' })
      expect(head.status).toBe(206)
      expect(head.headers.get('content-type')).toBe('video/mp4')
      expect(head.headers.get('content-range')).toBe(`bytes 0-99/${whole.length}`)
      expect(Buffer.from(await head.arrayBuffer()).equals(whole.subarray(0, 100))).toBe(true)
      const tail = await fetchFile(video!.id, { Range: `bytes=${whole.length - 50}-` })
      expect(tail.status).toBe(206)
      expect(Buffer.from(await tail.arrayBuffer()).equals(whole.subarray(whole.length - 50))).toBe(true)
      expect(sha(Buffer.from(await (await fetchFile(video!.id)).arrayBuffer()))).toBe(sha(whole))
    })

    it('publishing an unchanged recording again uploads nothing', async () => {
      const [first] = await files((await formmd.call('GET', `/api/pages/${vpage}/markdown`)).text)
      const listed = async () => ((await formmd.call('GET', `/api/workspaces/${formmd.workspace}/files`)).json.files as { id: string }[]).length
      const before = await listed()
      const r = await api('POST', `/send/${VREC}`, { to: 'formmd' })
      expect(r.body).toMatchObject({ id: vpage, updated: true, video: 'unchanged' })
      const [again] = await files((await formmd.call('GET', `/api/pages/${vpage}/markdown`)).text)
      expect(again!.id).toBe(first!.id)
      expect(await listed()).toBe(before)
      const kept = JSON.parse(await readFile(path.join(w.library.folder(VREC), 'formmd.json'), 'utf8')) as { video: { sha256: string; fileId: string } }
      expect(kept.video).toEqual({ sha256: sha(await readFile(mp4)), fileId: first!.id })
    })

    it('a changed recording replaces the file in the block', async () => {
      const [old] = await files((await formmd.call('GET', `/api/pages/${vpage}/markdown`)).text)
      makeMp4('testsrc2=size=320x180:rate=25', 3)
      const r = await api('POST', `/send/${VREC}`, { to: 'formmd' })
      expect(r.body).toMatchObject({ id: vpage, updated: true, video: 'uploaded' })
      const found = await files((await formmd.call('GET', `/api/pages/${vpage}/markdown`)).text)
      expect(found).toHaveLength(1)
      expect(found[0]!.id).not.toBe(old!.id)
      const now = Buffer.from(await (await fetchFile(found[0]!.id)).arrayBuffer())
      expect(sha(now)).toBe(sha(await readFile(mp4)))
    })

    it('uploads again when form.md no longer has the file', async () => {
      // A new page (the first deleted for good) cannot use a file that belongs to the old one.
      expect((await formmd.call('DELETE', `/api/pages/${vpage}`)).status).toBe(200)
      expect((await formmd.call('DELETE', `/api/pages/${vpage}/forever`)).status).toBe(204)
      const r = await api('POST', `/send/${VREC}`, { to: 'formmd' })
      expect(r.body).toMatchObject({ updated: false, video: 'uploaded' })
      expect(r.body.id).not.toBe(vpage)
      vpage = r.body.id
      expect(await files((await formmd.call('GET', `/api/pages/${vpage}/markdown`)).text)).toHaveLength(1)
    })

    it('a recording over form.md\'s upload limit falls back to the card and says why', async () => {
      const put = await fetch(`${formmd.base}/api/admin/settings`, { method: 'PUT', headers: { Cookie: formmd.cookie, 'Content-Type': 'application/json' }, body: JSON.stringify({ 'files.max_upload_mb': '1' }) })
      expect(put.status).toBe(200)
      try {
        makeMp4('color=c=black:s=1280x720:r=25,noise=alls=100:allf=t', 4)
        expect((await readFile(mp4)).length).toBeGreaterThan(1024 * 1024 + 4096)
        const r = await api('POST', `/send/${VREC}`, { to: 'formmd' })
        expect(r.status).toBe(200)
        expect(r.body).toMatchObject({ id: vpage, updated: true, video: 'card' })
        expect(r.body.videoNote).toContain('files can be up to 1 MB')
        const md = (await formmd.call('GET', `/api/pages/${vpage}/markdown`)).text
        expect(md.split('\n').find((l) => l.trim())).toBe(`<${vlink}>`)
        expect(await files(md)).toHaveLength(0)
      } finally {
        await fetch(`${formmd.base}/api/admin/settings`, { method: 'PUT', headers: { Cookie: formmd.cookie, 'Content-Type': 'application/json' }, body: JSON.stringify({ 'files.max_upload_mb': '50' }) })
      }
    })

    it('with no MP4 made yet, the share\'s own exporter makes it (no second encoder path)', async () => {
      await rm(mp4, { force: true })
      const r = await api('POST', `/send/${VREC}`, { to: 'formmd' })
      expect(r.body).toMatchObject({ id: vpage, video: 'uploaded' })
      const [video] = await files((await formmd.call('GET', `/api/pages/${vpage}/markdown`)).text)
      const sent = Buffer.from(await (await fetchFile(video!.id)).arrayBuffer())
      expect(sha(sent)).toBe(sha(await readFile(mp4)))
      expect(execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'stream=codec_name', '-of', 'csv=p=0', mp4]).toString()).toContain('h264')
    })

    it('keeps the card when the person chose the card', async () => {
      expect((await choose('card')).status).toBe(200)
      makeMp4('testsrc=size=320x180:rate=25')
      const r = await api('POST', `/send/${VREC}`, { to: 'formmd' })
      expect(r.body).toMatchObject({ id: vpage, video: 'card' })
      expect(r.body.videoNote).toBeUndefined()
      expect((await formmd.call('GET', `/api/pages/${vpage}/markdown`)).text.split('\n').find((l) => l.trim())).toBe(`<${vlink}>`)
    })
  })
})
