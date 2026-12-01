/**
 * The relay feature inside the app: the public link first in a share's links (crosses relay, share routes and the
 * integrations subject), the MCP process answering the same link and its four tools, republish on save, and the
 * Trash taking a recording down.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { buildServer } from '../src/mcp/server.js'
import { Library } from '../src/store/library.js'
import { shareLinks } from '../src/features/share/origin.js'
import { getShare } from '../src/features/share/store.js'
import { trash } from '../src/features/library/store.js'
import { queueFor } from '../src/features/share/renditions.js'
import { connect, makeRecording, request, startTestApp, startTestRelay, stopTestApp, type TestApp, type TestRelay } from './relay-kit.js'

let r: TestRelay
let t: TestApp
const REC = 'origin-alpha-2026-11-10-0r1g1n'
const REC2 = 'origin-bravo-2026-11-10-7ra5h0'
let shareId: string

beforeAll(async () => {
  r = await startTestRelay()
  t = await startTestApp()
  await makeRecording(t, REC, 'Origin tour')
  await makeRecording(t, REC2, 'Trash tour')
  const lan = await t.owner('/api/share/settings', 'PUT', { listener: { enabled: true, port: 0 } })
  expect(lan.body.listener.enabled).toBe(true)
  shareId = (await t.owner(`/api/share/recordings/${REC}`, 'PUT', { privacy: 'link' })).body.share.shareId
  await t.owner(`/api/share/recordings/${REC2}`, 'PUT', { privacy: 'link' })
})
afterAll(async () => {
  await stopTestApp(t)
  await r.relay.close()
})

const links = async (): Promise<string[]> => (await t.owner(`/api/share/recordings/${REC}`)).body.links

describe('the relay link comes first', () => {
  it('is only the LAN address before publishing', async () => {
    const before = await links()
    expect(before).toHaveLength(1)
    expect(before[0]).toMatch(new RegExp(`^https://[0-9.]+:\\d+/v/${shareId}$`))
  })

  it('leads GET /api/share/recordings/:id, the Shared list and the integrations links once published', async () => {
    await connect(t, r)
    expect((await t.owner(`/api/relay/recordings/${REC}`, 'PUT')).status).toBe(200)
    const after = await links()
    expect(after[0]).toBe(`${r.base}/v/${shareId}`)
    expect(after[1]).toMatch(/^https:\/\/[0-9.]+:\d+\/v\//)
    expect(after).toHaveLength(2)
    const describeBody = (await t.owner(`/api/share/recordings/${REC}`)).body
    expect(describeBody.embed.src).toBe(`${r.base}/e/${shareId}`)
    const list = (await t.owner('/api/share/shares')).body.shares.find((s: { recordingId: string }) => s.recordingId === REC)
    expect(list.links[0]).toBe(`${r.base}/v/${shareId}`)
    const targets = (await t.owner(`/api/integrations/targets/${REC}`)).body
    expect(targets.link).toBe(`${r.base}/v/${shareId}`)
    expect(JSON.stringify(targets)).toContain(encodeURIComponent(`${r.base}/v/${shareId}`))
  })

  it('is answered by another process that only has the data folder (the MCP server)', async () => {
    const library = new Library(t.dataDir)
    const share = (await getShare(library, REC))!
    expect((await shareLinks(library, REC, share, undefined))[0]).toBe(`${r.base}/v/${shareId}`)
    const [a, b] = InMemoryTransport.createLinkedPair()
    await buildServer({ library }, '0.5.0').connect(a)
    const client = new Client({ name: 'test', version: '1' })
    await client.connect(b)
    const shared = (await client.callTool({ name: 'formrec_share_links', arguments: { recording: REC } })) as { content: { text: string }[] }
    expect(shared.content[0]!.text).toContain(`${r.base}/v/${shareId}`)
  })

  it('goes back to the LAN address when the relay copy is taken down', async () => {
    expect((await t.owner(`/api/relay/recordings/${REC}`, 'DELETE')).body.removed).toBe(true)
    const back = await links()
    expect(back).toHaveLength(1)
    expect(back[0]).not.toContain(r.base)
    expect((await request(`${r.base}/v/${shareId}`)).status).toBe(404)
    await t.owner(`/api/relay/recordings/${REC}`, 'PUT')
  })
})

describe('keeping the relay current', () => {
  it('republishes a published recording when it is saved', async () => {
    const rec = (await t.app.features.library.get(REC))!
    await t.app.features.library.save({ ...rec, title: 'Origin tour, renamed' })
    let page = ''
    for (let i = 0; i < 40 && !page.includes('Origin tour, renamed'); i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 250))
      page = (await request(`${r.base}/v/${shareId}`)).text
    }
    expect(page).toContain('content="Origin tour, renamed"')
  })

  it('takes a recording down when it goes to the Trash, and a share change goes up on its own', async () => {
    const secondShare = (await t.owner(`/api/share/recordings/${REC2}`)).body.share.shareId
    await t.owner(`/api/relay/recordings/${REC2}`, 'PUT')
    expect((await request(`${r.base}/v/${secondShare}`)).status).toBe(200)
    await t.owner(`/api/share/recordings/${REC2}`, 'PUT', { message: 'Changed after publishing' })
    let page = ''
    for (let i = 0; i < 40 && !page.includes('Changed after publishing'); i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 250))
      page = (await request(`${r.base}/v/${secondShare}`)).text
    }
    expect(page).toContain('Changed after publishing')
    await trash(t.app.features.library, t.dataDir, [REC2])
    const sync = await t.owner('/api/relay/sync', 'POST')
    expect([...sync.body.unpublished]).toContain(REC2)
    expect((await request(`${r.base}/v/${secondShare}`)).status).toBe(404)
    const status = (await t.owner('/api/relay')).body
    expect(status.published.map((p: { recordingId: string }) => p.recordingId)).toEqual([REC])
  })
})

describe('MCP tools', () => {
  it('describes the four tools like the others and works end to end', async () => {
    const library = new Library(t.dataDir)
    const [a, b] = InMemoryTransport.createLinkedPair()
    await buildServer({ library }, '0.5.0').connect(a)
    const client = new Client({ name: 'test', version: '1' })
    await client.connect(b)
    const { tools } = await client.listTools()
    const mine = tools.filter((x) => x.name.startsWith('formrec_relay_'))
    expect(mine.map((x) => x.name).sort()).toEqual(['formrec_relay_publish', 'formrec_relay_status', 'formrec_relay_sync', 'formrec_relay_unpublish'])
    for (const tool of mine) {
      expect(tool.title).toMatch(/\w/)
      expect(tool.outputSchema?.type).toBe('object')
      for (const hint of ['readOnlyHint', 'destructiveHint', 'idempotentHint', 'openWorldHint'] as const) expect(typeof tool.annotations?.[hint], `${tool.name} ${hint}`).toBe('boolean')
    }
    expect(mine.find((x) => x.name === 'formrec_relay_status')?.annotations?.readOnlyHint).toBe(true)
    expect(mine.find((x) => x.name === 'formrec_relay_unpublish')?.annotations?.destructiveHint).toBe(true)
    type Out = { structuredContent?: Record<string, any>; isError?: boolean }
    const status = (await client.callTool({ name: 'formrec_relay_status', arguments: {} })) as Out
    expect(status.structuredContent).toMatchObject({ connected: true, url: r.base })
    expect(status.structuredContent!['published'][0].link).toBe(`${r.base}/v/${shareId}`)
    const off = (await client.callTool({ name: 'formrec_relay_unpublish', arguments: { id: REC } })) as Out
    expect(off.structuredContent).toEqual({ removed: true })
    expect((await request(`${r.base}/v/${shareId}`)).status).toBe(404)
    await queueFor(t.app.features.library).idle()
    const on = (await client.callTool({ name: 'formrec_relay_publish', arguments: { id: REC } })) as Out
    expect(on.structuredContent!['link']).toBe(`${r.base}/v/${shareId}`)
    expect((await request(`${r.base}/v/${shareId}`)).status).toBe(200)
    const synced = (await client.callTool({ name: 'formrec_relay_sync', arguments: {} })) as Out
    expect(synced.structuredContent).toMatchObject({ republished: [], unpublished: [] })
    const missing = (await client.callTool({ name: 'formrec_relay_publish', arguments: { id: 'nope-2026' } })) as Out
    expect(missing.isError).toBe(true)
    // the settings the app wrote are private
    const mode = (await import('node:fs/promises')).stat(path.join(t.dataDir, 'relay', 'key.json')).then((s) => (s.mode & 0o777).toString(8))
    expect(await mode).toBe('600')
    expect(JSON.parse(await readFile(path.join(t.dataDir, 'relay', 'connection.json'), 'utf8')).url).toBe(r.base)
  })

  it('tells a disconnected computer what to do', async () => {
    const lonely = await startTestApp()
    const status = (await lonely.owner('/api/relay')).body
    expect(status).toMatchObject({ connected: false, published: [] })
    const refused = await lonely.owner('/api/relay/sync', 'POST')
    expect(refused.status).toBe(409)
    const noCode = await lonely.owner('/api/relay/connect', 'POST', { url: 'http://example.com', code: 'FRR-AAAA-BBBB-CCCC' })
    expect(noCode.status).toBe(500)
    await stopTestApp(lonely)
  })
})
