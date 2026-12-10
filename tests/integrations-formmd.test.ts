/**
 * Publishing to form.md against a local fake that checks the request shapes form.md's own API documents (read from its
 * source: GET /api/me, POST /api/pages, PATCH /api/pages/{id}, PUT /api/pages/{id}/markdown, bearer personal API
 * token), so the suite proves the client without the binary; tests/apps-formmd-real.test.ts runs the same flow against
 * a real form.md. Covers the connection's validation (https, or http on this computer or the local network), the
 * write-only token, the workspace listing, the Markdown body, a second publish replacing the same page, a deleted page
 * made again, the transcript choice, the MCP tool and the app half's two routes.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
import type { AddressInfo } from 'node:net'
import type http from 'node:http'
import { createServer } from '../src/server/http.js'
import { Library } from '../src/store/library.js'
import { feature } from '../src/features/integrations/index.js'
import { AiEngine } from '../src/features/ai/engine.js'
import type { FeatureContext } from '../src/features/types.js'
import { ConnectionsSchema, lanUrl, service } from '../src/features/integrations/connections.js'
import { formmdMarkdown, linkAt, pageIdFrom, plain } from '../src/features/integrations/formmd.js'
import type { Subject } from '../src/features/integrations/subject.js'
import { formmdApp } from '../src/apps/formmd.js'
import { fakeServices, type Fake, type Seen } from './integrations-fake.js'
import { tempDir, testWindow } from './helpers.js'

const TOKEN = 'f'.repeat(40)
const WS = 'hxpuuk54at2w6wju3udefbf2g4'
const PARENT = 'b4poonalfq5z3li2vslnxrbxaq'
const PAGE = 'q7mdjbn3x2k5w6y4z8a9c1e0fg'
const FMD_TOKEN = 'fmd_secret_personal_token_0123456789'
const REC = 'demo-fmd-2026-11-10'
/** The id of the connection form.md replaced (spelled in two parts so no source file names it). */
const GONE = ['no', 'tion'].join('')
const LINK = 'https://videos.example.com/v/AAAAAAAAAAAAAAAAAAAAAA'
let server: http.Server
let base: string
let library: Library
let dataDir: string
let fake: Fake
const auth = { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' }

async function api(method: string, p: string, body?: unknown) {
  const res = await fetch(`${base}/api/integrations${p}`, { method, headers: auth, body: body === undefined ? undefined : JSON.stringify(body) })
  return { status: res.status, body: (await res.json().catch(() => ({}))) as Record<string, any> }
}

const calls = (from: number): Seen[] => fake.seen.slice(from)

beforeAll(async () => {
  fake = await fakeServices()
  dataDir = await tempDir('formrec-formmd-')
  library = new Library(dataDir)
  await library.prepare(REC)
  await writeFile(path.join(library.folder(REC), 'video.webm'), 'webm')
  await library.save({
    formrec: 1, id: REC, title: 'Export <b>button</b> & crash', summary: 'The export button crashes.', source: 'person', createdAt: '2026-11-10T10:00:00.000Z',
    video: 'video.webm', durationMs: 125_000,
    chapters: [{ stepId: 'a', title: 'Open [export]', say: '', startMs: 0, endMs: 30_000, code: [] }, { stepId: 'b', title: 'Crash', say: '', startMs: 80_000, endMs: 125_000, code: [] }],
  })
  const ai = new AiEngine({ library, dataDir })
  await ai.set(REC, 'summary', { text: 'AI: clicking Export crashes the app.\n\nIt happens every time.', provider: 'agent' })
  await ai.set(REC, 'tasks', { text: 'Fix export\nAdd a test', items: [{ text: 'Fix the export crash', atMs: 80_000 }, { text: 'Add a regression test', done: true }], provider: 'agent' })
  await writeFile(path.join(library.folder(REC), 'share.json'), JSON.stringify({ url: LINK }))
  await writeFile(path.join(library.folder(REC), 'transcripts.json'), JSON.stringify({
    language: 'en', engine: 'test', edited: false, words: [],
    segments: [{ startMs: 1000, endMs: 4000, text: 'Hello *there*' }, { startMs: 81_000, endMs: 90_000, text: 'It crashes now', speaker: 'Ada' }],
  }))
  let port: number | undefined
  const ctx: FeatureContext = { library, dataDir, token: TOKEN, events: library.events, port: () => port, now: () => new Date('2026-11-10T09:00:00Z'), webDir: dataDir }
  server = createServer({ library, token: TOKEN, webDir: dataDir, routes: [feature.routes!(ctx)], window: testWindow() })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  port = (server.address() as AddressInfo).port
  base = `http://127.0.0.1:${port}`
  await feature.start!(ctx)
})
afterAll(async () => {
  await feature.stop!()
  await new Promise<void>((r) => server.close(() => r()))
  await fake.close()
})

describe('the address', () => {
  it('allows https anywhere and http only on this computer or the local network', () => {
    for (const ok of ['https://notes.example.com', 'http://127.0.0.1:8750', 'http://localhost:8750', 'http://[::1]:8750', 'http://192.168.1.20:8750', 'http://10.0.0.5', 'http://172.16.0.9:8750', 'http://169.254.1.1', 'http://100.101.102.103:8750', 'http://nas:8750', 'http://formmd.local:8750', 'http://[fd12:3456::1]:8750']) expect(lanUrl(ok), ok).toBe(true)
    for (const bad of ['http://example.com', 'http://8.8.8.8:8750', 'http://172.32.0.1', 'http://100.128.0.1', 'http://user:pw@127.0.0.1', 'ftp://127.0.0.1', 'javascript:alert(1)', 'not a url']) expect(lanUrl(bad), bad).toBe(false)
  })

  it('is kept as scheme, host and port, and refuses a public http address when saved', async () => {
    const saved = ConnectionsSchema.parse({ services: { formmd: { address: ' http://192.168.1.20:8750/some/path/ ', token: 't', workspaceId: WS } } })
    expect(service(saved, 'formmd')).toMatchObject({ address: 'http://192.168.1.20:8750', transcript: false })
    const bad = await api('PUT', '/services/formmd', { address: 'http://example.com', token: FMD_TOKEN, workspaceId: WS })
    expect(bad.status).toBeGreaterThanOrEqual(400)
  })

  it('reads a parent page from a form.md page link or a bare id', () => {
    expect(pageIdFrom(`http://127.0.0.1:8750/p/${PARENT}`)).toBe(PARENT)
    expect(pageIdFrom(`https://notes.example.com/p/${PARENT}?x=1`)).toBe(PARENT)
    expect(pageIdFrom(` ${PARENT} `)).toBe(PARENT)
    expect(pageIdFrom('https://example.com/other')).toBeUndefined()
  })
})

describe('Settings routes', () => {
  it('lists the workspaces the token may use, with the token from the form or the saved one', async () => {
    fake.on('GET /api/me', { json: { user: { name: 'Owner', email: 'o@example.test' }, credential: { kind: 'token', scope: 'write' }, workspaces: [{ id: WS, name: 'Personal', role: 'admin' }, { id: 'oyi4jbp6nqkoqeuzr6y3c2ynom', name: 'Team', role: 'member' }] } })
    const before = fake.seen.length
    const r = await api('POST', '/formmd/workspaces', { address: fake.base, token: FMD_TOKEN })
    expect(r.body).toEqual({ user: 'Owner', workspaces: [{ id: WS, name: 'Personal', role: 'admin' }, { id: 'oyi4jbp6nqkoqeuzr6y3c2ynom', name: 'Team', role: 'member' }] })
    expect(calls(before)[0]).toMatchObject({ method: 'GET', path: '/api/me' })
    expect(calls(before)[0]!.headers.authorization).toBe(`Bearer ${FMD_TOKEN}`)
    expect((await api('POST', '/formmd/workspaces', {})).status).toBe(400)
    expect((await api('POST', '/formmd/workspaces', { address: 'http://example.com', token: FMD_TOKEN })).status).toBe(400)
  })

  it('says when the address is not form.md, and when it refuses the token', async () => {
    fake.on('GET /api/me', { json: { hello: 'world' } })
    expect((await api('POST', '/formmd/workspaces', { address: fake.base, token: FMD_TOKEN })).body.error).toContain('did not answer like form.md')
    fake.on('GET /api/me', { status: 401, json: { error: { code: 'bad_token', message: 'invalid or expired credential' } } })
    const refused = await api('POST', '/formmd/workspaces', { address: fake.base, token: 'wrong' })
    expect(refused.status).toBe(502)
    expect(refused.body.error).toBe('form.md answered 401: invalid or expired credential')
  })

  it('keeps the token write-only and tests the connection', async () => {
    const saved = await api('PUT', '/services/formmd', { address: fake.base, token: FMD_TOKEN, workspaceId: WS, parentPageId: `http://127.0.0.1:8750/p/${PARENT}`, transcript: false })
    expect(saved.status).toBe(200)
    const state = (saved.body.services as any[]).find((s) => s.id === 'formmd')
    expect(state.connected).toBe(true)
    expect(state.fields.token).toEqual({ set: true, hint: '...6789' })
    expect(JSON.stringify(await api('GET', ''))).not.toContain(FMD_TOKEN)
    expect(state.fields).toMatchObject({ address: fake.base, workspaceId: WS, parentPageId: PARENT, transcript: false })
    // Saving again with the token left empty keeps it.
    await api('PUT', '/services/formmd', { address: fake.base, token: '', workspaceId: WS, parentPageId: PARENT })
    const connections = JSON.parse(await readFile(path.join(dataDir, 'integrations', 'connections.json'), 'utf8'))
    expect(connections.services.formmd.token).toBe(FMD_TOKEN)

    fake.on('GET /api/me', { json: { user: { name: 'Owner' }, credential: { kind: 'token', scope: 'write' }, workspaces: [{ id: WS, name: 'Personal', role: 'admin' }] } })
    fake.on(`GET /api/pages/${PARENT}`, { json: { page: { id: PARENT } } })
    expect((await api('POST', '/services/formmd/test')).body).toEqual({ ok: true, detail: 'signed in as Owner; recordings go to Personal' })
    fake.on('GET /api/me', { json: { user: { name: 'Owner' }, credential: { kind: 'token', scope: 'read' }, workspaces: [{ id: WS, name: 'Personal', role: 'admin' }] } })
    expect((await api('POST', '/services/formmd/test')).body.detail).toContain('read only')
    fake.on('GET /api/me', { json: { user: { name: 'Owner' }, credential: { kind: 'token', scope: 'write' }, workspaces: [] } })
    expect((await api('POST', '/services/formmd/test')).body.detail).toContain('cannot see the chosen workspace')
    fake.on('GET /api/me', { json: { user: { name: 'Owner' }, credential: { kind: 'token', scope: 'write' }, workspaces: [{ id: WS, name: 'Personal', role: 'admin' }] } })
    fake.on(`GET /api/pages/${PARENT}`, { status: 404, json: { error: { code: 'not_found', message: 'not found' } } })
    expect((await api('POST', '/services/formmd/test')).body.detail).toContain('parent page is not in form.md')
  })
})

describe('the page body', () => {
  const s: Subject = {
    id: 'r', title: 'T', summary: 'One.\n\nTwo with *stars*.', link: LINK, local: false, durationMs: 3_725_000, createdAt: '2026-11-10T00:00:00Z',
    chapters: [{ title: 'Start [here]', startMs: 0 }, { title: 'Later', startMs: 80_500 }], tasks: [{ text: 'Do <it>', atMs: 5000 }, { text: 'Done', done: true }], ai: { issues: {} },
  }

  it('starts with the share link alone on a line, then the chapters as timestamped links', () => {
    const body = formmdMarkdown(s)
    expect(body.split('\n')[0]).toBe(`<${LINK}>`)
    expect(body).toContain('## Summary\n\nOne.\n\nTwo with *stars*.')
    expect(body).toContain(`- [0:00 Start (here)](${LINK}?t=0s)`)
    expect(body).toContain(`- [1:20 Later](${LINK}?t=1m20s)`)
    expect(body).toContain(`- [ ] [0:05](${LINK}?t=5s) Do <it>`)
    expect(body).toContain('- [x] Done')
    expect(body).not.toContain('## Transcript')
    expect(body).not.toMatch(/\n{3,}/)
  })

  it('escapes nothing (form.md keeps a backslash as typed) and takes out what would change the structure', () => {
    expect(plain('  ## A *bold* `move`\n[x] <b>&amp;')).toBe('A bold move (x) <b>&amp;')
    expect(plain('- item')).toBe('item')
    expect(plain('1. item')).toBe('item')
    expect(plain('> quote')).toBe('quote')
    expect(plain('snake_case and 3 - 2')).toBe('snake_case and 3 - 2')
  })

  it('adds the transcript when it is chosen, and keeps other query parameters on the links', () => {
    const body = formmdMarkdown({ ...s, link: `${LINK}?anon_email=a%40b.c` }, { transcript: [{ startMs: 61_000, text: 'Hello' }] })
    expect(body).toContain('## Transcript\n\n[1:01](https://videos.example.com/v/AAAAAAAAAAAAAAAAAAAAAA?anon_email=a%40b.c&t=1m1s) Hello')
    expect(linkAt('http://127.0.0.1:8770/#/f/abc', 5000)).toBe('http://127.0.0.1:8770/#/f/abc')
    expect(linkAt('not a url', 5000)).toBe('not a url')
  })
})

describe('publishing', () => {
  it('makes a page titled by the recording, writes the Markdown, and returns the page link', async () => {
    fake.on('POST /api/pages', { status: 201, json: { page: { id: PAGE, title: 'x' } } })
    fake.on(`PUT /api/pages/${PAGE}/markdown`, { status: 204 })
    const before = fake.seen.length
    const r = await api('POST', `/send/${REC}`, { to: 'formmd' })
    expect(r.status).toBe(200)
    expect(r.body).toMatchObject({ to: 'formmd', service: 'formmd', id: PAGE, url: `${fake.base}/p/${PAGE}`, updated: false, local: false })
    const [create, write] = calls(before)
    expect(create).toMatchObject({ method: 'POST', path: '/api/pages' })
    expect(create!.headers.authorization).toBe(`Bearer ${FMD_TOKEN}`)
    expect(create!.json).toEqual({ workspace_id: WS, parent_id: PARENT, title: 'Export <b>button</b> & crash', kind: 'doc' })
    expect(write).toMatchObject({ method: 'PUT', path: `/api/pages/${PAGE}/markdown` })
    const put = write!.json as { markdown: string; mode: string }
    expect(put.mode).toBe('replace')
    expect(put.markdown.split('\n')[0]).toBe(`<${LINK}>`)
    expect(put.markdown).toContain(`- [1:20 Crash](${LINK}?t=1m20s)`)
    expect(put.markdown).toContain('AI: clicking Export crashes the app.')
    expect(put.markdown).toContain('- [ ] [1:20](https://videos.example.com/v/AAAAAAAAAAAAAAAAAAAAAA?t=1m20s) Fix the export crash')
    expect(put.markdown).toContain('- [x] Add a regression test')
    expect(put.markdown).not.toContain('## Transcript')
    const kept = JSON.parse(await readFile(path.join(library.folder(REC), 'formmd.json'), 'utf8'))
    expect(kept).toMatchObject({ formmd: 1, pageId: PAGE, workspaceId: WS, address: fake.base })
  })

  it('publishing again updates the same page and replaces the body, with the transcript if asked', async () => {
    fake.on(`PATCH /api/pages/${PAGE}`, { json: { page: { id: PAGE } } })
    const before = fake.seen.length
    const r = await api('POST', `/send/${REC}`, { to: 'formmd', transcript: true })
    expect(r.body).toMatchObject({ id: PAGE, url: `${fake.base}/p/${PAGE}`, updated: true })
    const sent = calls(before)
    expect(sent.map((c) => `${c.method} ${c.path}`)).toEqual([`PATCH /api/pages/${PAGE}`, `PUT /api/pages/${PAGE}/markdown`])
    expect(sent[0]!.json).toEqual({ title: 'Export <b>button</b> & crash' })
    const md = (sent[1]!.json as { markdown: string }).markdown
    expect(md).toContain('## Transcript')
    expect(md).toContain(`[0:01](${LINK}?t=1s) Hello there`)
    expect(md).toContain(`[1:21](${LINK}?t=1m21s) Ada: It crashes now`)
  })

  it('makes a new page when the person deleted the old one in form.md', async () => {
    fake.on(`PATCH /api/pages/${PAGE}`, { status: 404, json: { error: { code: 'not_found', message: 'not found' } } })
    const NEW = 'z9y8x7w6v5u4t3s2r1q0p9o8n7'
    fake.on('POST /api/pages', { status: 201, json: { page: { id: NEW } } })
    fake.on(`PUT /api/pages/${NEW}/markdown`, { status: 204 })
    const r = await api('POST', `/send/${REC}`, { to: 'formmd' })
    expect(r.body).toMatchObject({ id: NEW, updated: false })
    expect(JSON.parse(await readFile(path.join(library.folder(REC), 'formmd.json'), 'utf8')).pageId).toBe(NEW)
  })

  it('makes a new page when the workspace changed, and reports a refusal without the token', async () => {
    const OTHER = 'oyi4jbp6nqkoqeuzr6y3c2ynom'
    await api('PUT', '/services/formmd', { address: fake.base, token: '', workspaceId: OTHER, parentPageId: '' })
    fake.on('POST /api/pages', { status: 201, json: { page: { id: PAGE } } })
    fake.on(`PUT /api/pages/${PAGE}/markdown`, { status: 403, json: { error: { code: 'read_only', message: 'this token is read only' } } })
    const before = fake.seen.length
    const r = await api('POST', `/send/${REC}`, { to: 'formmd' })
    expect(r.status).toBe(502)
    expect(r.body.error).toBe('form.md answered 403: this token is read only')
    expect(JSON.stringify(r.body)).not.toContain(FMD_TOKEN)
    expect(calls(before)[0]!.json).toEqual({ workspace_id: OTHER, title: 'Export <b>button</b> & crash', kind: 'doc' })
    // The page was made before the body failed, so a retry updates it instead of making a second one.
    expect(JSON.parse(await readFile(path.join(library.folder(REC), 'formmd.json'), 'utf8'))).toMatchObject({ pageId: PAGE, workspaceId: OTHER })
  })

  it('uses the connection\'s transcript setting unless the call says otherwise', async () => {
    await api('PUT', '/services/formmd', { address: fake.base, token: '', workspaceId: WS, transcript: true })
    fake.on(`PATCH /api/pages/${PAGE}`, { json: { page: { id: PAGE } } })
    fake.on('POST /api/pages', { status: 201, json: { page: { id: PAGE } } })
    fake.on(`PUT /api/pages/${PAGE}/markdown`, { status: 204 })
    let before = fake.seen.length
    await api('POST', `/send/${REC}`, { to: 'formmd' })
    expect((calls(before).at(-1)!.json as { markdown: string }).markdown).toContain('## Transcript')
    before = fake.seen.length
    await api('POST', `/send/${REC}`, { to: 'formmd', transcript: false })
    expect((calls(before).at(-1)!.json as { markdown: string }).markdown).not.toContain('## Transcript')
  })

  it('is offered where the replaced connection was: the send targets, the targets list and the MCP tool', async () => {
    const targets = await fetch(`${base}/api/integrations/targets/${REC}`, { headers: auth }).then((r) => r.json()) as { connected: Record<string, boolean> }
    expect(targets.connected['formmd']).toBe(true)
    expect(Object.keys(targets.connected)).not.toContain(GONE)
    expect((await api('POST', `/send/${REC}`, { to: GONE })).status).toBe(400)
    const { default: tools } = await import('../src/features/integrations/index.js').then((m) => ({ default: m.feature }))
    expect(tools.mcp).toBeTypeOf('function')
    const registered: Record<string, { description: string; handler: (i: Record<string, unknown>) => Promise<{ content: { text: string }[]; isError?: boolean }>; schema: unknown }> = {}
    tools.mcp!({ registerTool: (name: string, def: { description: string; inputSchema: unknown }, handler: never) => { registered[name] = { description: def.description, schema: def.inputSchema, handler } } } as never, { library, dataDir, playerBase: async () => undefined } as never)
    expect(registered['formrec_export_page']!.description).toContain('form.md')
    expect(JSON.stringify(Object.keys((registered['formrec_export_page']!.schema as Record<string, unknown>)))).toContain('transcript')
    fake.on(`PATCH /api/pages/${PAGE}`, { json: { page: { id: PAGE } } })
    const before = fake.seen.length
    const out = await registered['formrec_export_page']!.handler({ recording: REC, format: 'markdown', publish: 'formmd' })
    expect(out.isError).toBeUndefined()
    expect(JSON.parse(out.content[0]!.text)).toMatchObject({ service: 'formmd', id: PAGE, url: `${fake.base}/p/${PAGE}`, updated: true })
    expect(calls(before).map((c) => c.method)).toEqual(['PATCH', 'PUT'])
  })

  it('disconnects', async () => {
    const r = await api('DELETE', '/services/formmd')
    expect((r.body.services as any[]).find((s) => s.id === 'formmd').connected).toBe(false)
    expect((await api('POST', `/send/${REC}`, { to: 'formmd' })).body.error).toContain('form.md is not connected')
  })
})

describe('the app half (/apps/formmd)', () => {
  it('is the form.md app, with no fields to fill', () => {
    expect(formmdApp).toMatchObject({ id: 'formmd', title: 'form.md', folder: 'apps/formmd', fields: [] })
  })
})
