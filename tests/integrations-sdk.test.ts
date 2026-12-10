/** The recorder SDK listener (pairing, CORS, uploads), the MCP tools, and docs/api.md kept in step with the code. */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
import type { AddressInfo } from 'node:net'
import { request } from 'node:http'
import type http from 'node:http'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { Library } from '../src/store/library.js'
import { createSdkServer, SdkPairing } from '../src/features/integrations/sdk.js'
import { buildServer } from '../src/mcp/server.js'
import { playerKey } from '../src/server/player-link.js'
import { saveService, addWebhook } from '../src/features/integrations/connections.js'
import { apiDoc, routeLines } from '../src/features/integrations/api-doc.js'
import { fakeServices, type Fake } from './integrations-fake.js'
import { tempDir } from './helpers.js'

const ROOT = path.resolve(import.meta.dirname, '..')
const ORIGIN = 'https://app.example.com'

describe('recorder SDK listener', () => {
  let server: http.Server
  let base: string
  let library: Library
  let pairing: SdkPairing

  beforeAll(async () => {
    const dataDir = await tempDir('formrec-sdk-')
    library = new Library(dataDir)
    pairing = new SdkPairing(dataDir)
    const webDir = await tempDir('formrec-sdkweb-')
    await writeFile(path.join(webDir, 'formrec-sdk.js'), '/* sdk */')
    await writeFile(path.join(webDir, 'secret.js'), 'no')
    server = createSdkServer({ library, pairing, webDir, playerBase: () => 'http://127.0.0.1:9/' })
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  })
  afterAll(() => new Promise<void>((r) => server.close(() => r())))

  it('serves only its two scripts, cross-origin', async () => {
    const res = await fetch(`${base}/formrec-sdk.js`)
    expect(res.status).toBe(200)
    expect(res.headers.get('content-type')).toContain('javascript')
    expect(res.headers.get('cross-origin-resource-policy')).toBe('cross-origin')
    expect((await fetch(`${base}/secret.js`)).status).toBe(404)
    expect((await fetch(`${base}/api/info`)).status).toBe(404)
  })

  it('answers loopback host names only', async () => {
    // fetch will not send another Host, so this goes through node:http.
    const status = await new Promise<number>((resolve, reject) => {
      const req = request(`${base}/status`, { headers: { Host: 'evil.example' } }, (res) => { res.resume(); resolve(res.statusCode ?? 0) })
      req.on('error', reject)
      req.end()
    })
    expect(status).toBe(421)
  })

  it('pairs a page after the person approves its code, then takes its recording', async () => {
    const pre = await fetch(`${base}/pair`, { method: 'OPTIONS', headers: { Origin: ORIGIN, 'Access-Control-Request-Method': 'POST' } })
    expect(pre.status).toBe(204)
    expect(pre.headers.get('access-control-allow-origin')).toBe(ORIGIN)
    expect(pre.headers.get('access-control-allow-private-network')).toBe('true')
    // Unpaired: uploads are refused.
    expect((await fetch(`${base}/recordings`, { method: 'POST', headers: { Origin: ORIGIN }, body: 'x' })).status).toBe(401)
    const asked = await fetch(`${base}/pair`, { method: 'POST', headers: { Origin: ORIGIN, 'Content-Type': 'application/json' }, body: JSON.stringify({ name: 'Acme app' }) })
    expect(asked.status).toBe(201)
    const { pairing: id, code } = (await asked.json()) as { pairing: string; code: string }
    expect(code).toMatch(/^\d{6}$/)
    expect(pairing.waiting()).toEqual([{ id, origin: ORIGIN, name: 'Acme app', code }])
    expect(await (await fetch(`${base}/pair/${id}`)).json()).toEqual({ status: 'pending' })
    expect(await pairing.decide(id, true)).toBe(true)
    const approved = (await (await fetch(`${base}/pair/${id}`)).json()) as { status: string; key: string }
    expect(approved.status).toBe('approved')
    // The key is handed out once.
    expect(await (await fetch(`${base}/pair/${id}`)).json()).toEqual({ status: 'expired' })
    const key = approved.key
    expect(await (await fetch(`${base}/status`, { headers: { Origin: ORIGIN, Authorization: `Bearer ${key}` } })).json()).toEqual({ formrec: true, paired: true })
    // The key only works from its own origin.
    expect((await fetch(`${base}/recordings`, { method: 'POST', headers: { Origin: 'https://other.example', Authorization: `Bearer ${key}` }, body: 'x' })).status).toBe(401)
    const up = await fetch(`${base}/recordings?title=Checkout%20bug&durationMs=4200`, { method: 'POST', headers: { Origin: ORIGIN, Authorization: `Bearer ${key}`, 'Content-Type': 'video/webm' }, body: Buffer.from('webmbytes') })
    expect(up.status).toBe(201)
    expect(up.headers.get('access-control-allow-origin')).toBe(ORIGIN)
    const saved = (await up.json()) as { id: string; player: string }
    expect(saved.player).toBe(`http://127.0.0.1:9/#/f/${saved.id}`)
    const rec = await library.get(saved.id)
    expect(rec).toMatchObject({ title: 'Checkout bug', durationMs: 4200, mode: 'screen', video: 'video.webm', source: 'person' })
    expect(rec?.summary).toContain(ORIGIN)
    expect(await readFile(path.join(library.folder(saved.id), 'video.webm'), 'utf8')).toBe('webmbytes')
    // Forgotten pages can no longer upload; the stored key is a hash.
    expect(JSON.stringify(await pairing.paired())).not.toContain(key)
    await pairing.unpair(ORIGIN)
    expect((await fetch(`${base}/recordings`, { method: 'POST', headers: { Origin: ORIGIN, Authorization: `Bearer ${key}` }, body: 'x' })).status).toBe(401)
  })

  it('denies, and refuses pairing without a page origin', async () => {
    expect((await fetch(`${base}/pair`, { method: 'POST', body: '{}' })).status).toBe(400)
    const asked = (await (await fetch(`${base}/pair`, { method: 'POST', headers: { Origin: ORIGIN }, body: '{}' })).json()) as { pairing: string }
    await pairing.decide(asked.pairing, false)
    expect(await (await fetch(`${base}/pair/${asked.pairing}`)).json()).toEqual({ status: 'denied' })
  })
})

describe('MCP tools', () => {
  let fake: Fake
  let client: Client
  let library: Library
  const text = (r: unknown) => ((r as { content: { text: string }[] }).content[0]?.text ?? '')

  beforeAll(async () => {
    fake = await fakeServices()
    const dataDir = await tempDir('formrec-imcp-')
    library = new Library(dataDir)
    await library.save({ formrec: 1, id: 'tour-2026-11-10', title: 'Tour', summary: 'A tour.', source: 'agent', createdAt: '2026-11-10T00:00:00.000Z', durationMs: 5000, chapters: [] })
    await saveService(dataDir, 'slack', { webhookUrl: `${fake.base}/slack-hook-secret` })
    await saveService(dataDir, 'github', { repo: 'acme/app' })
    await addWebhook(dataDir, { label: 'n8n', url: `${fake.base}/n8n`, events: ['saved'] })
    const [a, b] = InMemoryTransport.createLinkedPair()
    await buildServer({ library, playerBase: 'http://127.0.0.1:8770/' }, '0.4.0').connect(a)
    client = new Client({ name: 'test', version: '1' })
    await client.connect(b)
  })
  afterAll(async () => { await client.close(); await fake.close() })

  it('registers the tools with truthful annotations', async () => {
    const { tools } = await client.listTools()
    const mine = tools.filter((t) => ['formrec_integrations', 'formrec_post_message', 'formrec_create_issue', 'formrec_export_page', 'formrec_share_links', 'formrec_webhook_test', 'formrec_meetings'].includes(t.name))
    expect(mine).toHaveLength(7)
    expect(mine.find((t) => t.name === 'formrec_integrations')?.annotations?.readOnlyHint).toBe(true)
    expect(mine.find((t) => t.name === 'formrec_post_message')?.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true })
    for (const t of mine) expect(t.title).toBeTruthy()
  })

  it('lists connections without secrets, posts to Slack, gives a prefilled issue, exports a page, tests a webhook', async () => {
    const list = text(await client.callTool({ name: 'formrec_integrations', arguments: {} }))
    expect(list).not.toContain('slack-hook-secret')
    const hookId = (JSON.parse(list) as { webhooks: { id: string }[] }).webhooks[0]!.id
    fake.on('POST /slack-hook-secret', { text: 'ok' })
    const posted = await client.callTool({ name: 'formrec_post_message', arguments: { recording: 'tour-2026-11-10', to: 'slack', note: 'From the agent' } })
    expect(JSON.parse(text(posted))).toMatchObject({ posted: true, link: `http://127.0.0.1:8770/?player=${await playerKey(library.dataDir, 'tour-2026-11-10')}#/f/tour-2026-11-10`, local: true })
    expect(JSON.stringify(fake.seen.at(-1)!.json)).toContain('From the agent')
    const issue = JSON.parse(text(await client.callTool({ name: 'formrec_create_issue', arguments: { recording: 'tour-2026-11-10', service: 'github' } })))
    expect(issue.created).toBe(false)
    expect(issue.prefilledUrl).toContain('https://github.com/acme/app/issues/new?title=Tour')
    const page = text(await client.callTool({ name: 'formrec_export_page', arguments: { recording: 'tour-2026-11-10', format: 'markdown' } }))
    expect(page.startsWith('# Tour')).toBe(true)
    fake.on('POST /n8n', { status: 200 })
    const tested = JSON.parse(text(await client.callTool({ name: 'formrec_webhook_test', arguments: { id: hookId } })))
    expect(tested).toMatchObject({ ok: true, event: 'test' })
    const none = await client.callTool({ name: 'formrec_post_message', arguments: { recording: 'missing', to: 'teams' } })
    expect((none as { isError?: boolean }).isError).toBe(true)
  })
})

describe('docs/api.md', () => {
  it('reads route lines, splitting "A | B"', () => {
    const lines = routeLines('/**\n *   GET    /api/rtc?after=n | POST /api/rtc   signalling\n *   DELETE /api/x/:id\n */\n', 'f.ts')
    expect(lines.map((l) => `${l.method} ${l.path}`)).toEqual(['GET /api/rtc?after=n', 'POST /api/rtc', 'DELETE /api/x/:id'])
  })

  it('is generated from the code and up to date (FORMREC_WRITE_API_DOC=1 rewrites it)', async () => {
    const want = await apiDoc(ROOT)
    for (const route of ['/api/recordings', '/api/sessions', '/api/integrations/send/:recording', '/pair']) expect(want).toContain(`\`${route}\``)
    const file = path.join(ROOT, 'docs', 'api.md')
    if (process.env['FORMREC_WRITE_API_DOC'] === '1') await writeFile(file, want)
    expect(await readFile(file, 'utf8')).toBe(want)
  })
})
