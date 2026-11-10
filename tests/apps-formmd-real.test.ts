/**
 * Publishing a real FormRec recording to a real form.md. Finds a form-md binary (FORMMD_BIN, /tmp/formmd-bin/form-md, or
 * builds one from the clone FORMMD_SRC, default /home/claude/nodemode-dev/form.md, with Go on PATH) and skips with a
 * message when there is none. Starts it on a free port with a temp data folder, makes the owner the way form.md's
 * set-up screen does (POST /api/setup) and a personal API token (POST /api/me/tokens), then runs FormRec's integrations
 * routes against it: the first publish makes a page whose Markdown (GET /api/pages/{id}/markdown) has the title, the
 * share link alone on a line as a bookmark block, the chapters' timestamped links and the tasks; the second publish
 * replaces that body in the same page. A third part asks form.md's own unfurler (GET /api/unfurl) what it reads from
 * FormRec's real share page, with and without form.md's FORMMD_FETCH_PRIVATE. Needs ffmpeg (the world makes a video).
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { execFileSync, spawn, type ChildProcess } from 'node:child_process'
import { existsSync } from 'node:fs'
import { readFile, writeFile } from 'node:fs/promises'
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
import { tempDir } from './helpers.js'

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

interface Formmd { base: string; token: string; workspace: string; child: ChildProcess; call(method: string, p: string, body?: unknown): Promise<{ status: number; text: string; json: any }> }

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
  return { base, token, workspace: me.workspaces.find((w) => w.personal)!.id, child, call }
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
    server = createServer({ library: w.library, token: TOKEN, webDir: w.dataDir, routes: [feature.routes!(ctx)] })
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
    expect(seen.json).toMatchObject({ kind: 'page', title: 'Release notes tour v2', site: 'FormRec' })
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
    expect(page.text).toContain('<meta property="og:site_name" content="FormRec">')
    expect(page.text).toMatch(/<meta property="og:image" content="[^"]+\/media\/poster">/)
  })
})
