/** The apps mount: /apps/<id>/... on the relay with an AppContext over the relay data (src/apps/context.ts), tested with a fake app. */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { z } from 'zod'
import { createAppContext, AppBus } from '../src/apps/context.js'
import type { AppEvent, IntegrationApp } from '../src/apps/types.js'
import { Library } from '../src/store/library.js'
import { connect, makeRecording, request, startTestApp, startTestRelay, stopTestApp, type TestApp, type TestRelay } from './relay-kit.js'
import { tempDir } from './helpers.js'

const events: AppEvent[] = []
let started = 0
const StateSchema = z.object({ hits: z.number() })

const fake: IntegrationApp = {
  id: 'slack',
  title: 'Fake',
  description: 'A fake app for tests',
  folder: 'apps/slack',
  fields: [{ key: 'signingSecret', label: 'Signing secret', secret: true }, { key: 'channel', label: 'Channel' }],
  start(ctx) {
    started += 1
    ctx.on((e) => events.push(e))
  },
  async handle(req, res, parts, url, ctx) {
    if (parts[0] === 'lookup') {
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ info: (await ctx.lookup(url.searchParams.get('link') ?? '')) ?? null, base: ctx.publicBase }))
      return true
    }
    if (parts[0] === 'recent') {
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(await ctx.recent(Number(url.searchParams.get('n') ?? 5))))
      return true
    }
    if (parts[0] === 'config') {
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(await ctx.config('slack')))
      return true
    }
    if (parts[0] === 'state' && req.method === 'POST') {
      const have = (await ctx.readState('slack', 'counter', StateSchema)) ?? { hits: 0 }
      await ctx.writeState('slack', 'counter', StateSchema, { hits: have.hits + 1 })
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(await ctx.readState('slack', 'counter', StateSchema)))
      return true
    }
    return false
  },
}

let r: TestRelay
let t: TestApp
const ids = { open: 'apps-open-2026-11-10-aaaaaa', secret: 'apps-secret-2026-11-10-bbbbbb', people: 'apps-people-2026-11-10-cccccc' }
const shares: Record<string, string> = {}
const get = (p: string) => request(`${r.base}${p}`)

beforeAll(async () => {
  r = await startTestRelay({ apps: [fake] })
  t = await startTestApp()
  await makeRecording(t, ids.open, 'Open tour')
  await makeRecording(t, ids.secret, 'Secret tour')
  await makeRecording(t, ids.people, 'People tour')
  // Viewers comment without signing in here (the workspace's rule travels to the relay with the sync).
  await t.owner('/api/workspace/policy', 'PATCH', { commentsNeedEmail: false })
  await connect(t, r)
  const open =await t.owner(`/api/share/recordings/${ids.open}`, 'PUT', { privacy: 'link', listed: true })
  const secret = await t.owner(`/api/share/recordings/${ids.secret}`, 'PUT', { privacy: 'password', password: 'hunter22' })
  const people = await t.owner(`/api/share/recordings/${ids.people}`, 'PUT', { privacy: 'people', people: ['ana@example.com'] })
  shares.open = open.body.share.shareId
  shares.secret = secret.body.share.shareId
  shares.people = people.body.share.shareId
  for (const id of Object.values(ids)) await t.owner(`/api/relay/recordings/${id}`, 'PUT')
  await t.owner('/api/relay/sync', 'POST')
})
afterAll(async () => {
  await stopTestApp(t)
  await r.relay.close()
})

describe('AppContext on the relay', () => {
  it('starts the app once and hears when a recording is published', async () => {
    expect(started).toBe(1)
    expect(events.filter((e) => e.type === 'shared').map((e) => e.title).sort()).toEqual(['Open tour', 'People tour', 'Secret tour'])
  })

  it('looks up /v/ and /e/ links on the relay\'s origin, and nothing else', async () => {
    const v = (await get(`/apps/slack/lookup?link=${encodeURIComponent(`${r.base}/v/${shares.open}?t=30s`)}`)).body
    expect(v.base).toBe(r.base)
    expect(v.info).toMatchObject({ url: `${r.base}/v/${shares.open}`, embedUrl: `${r.base}/e/${shares.open}`, shareId: shares.open, preview: true, title: 'Open tour', summary: 'About Open tour', durationMs: 20_000 })
    expect(v.info.posterUrl).toBe(`${r.base}/s-api/${shares.open}/media/poster`)
    expect(v.info.videoUrl).toBe(`${r.base}/s-api/${shares.open}/media/video`)
    const e = (await get(`/apps/slack/lookup?link=${encodeURIComponent(`${r.base}/e/${shares.open}`)}`)).body
    expect(e.info.shareId).toBe(shares.open)
    for (const other of [`https://elsewhere.example/v/${shares.open}`, `${r.base}/v/short`, `${r.base}/s-api/${shares.open}/media/video`, `${r.base}/v/${'Z'.repeat(22)}`, 'not a link']) {
      expect((await get(`/apps/slack/lookup?link=${encodeURIComponent(other)}`)).body.info).toBeNull()
    }
  })

  it('shows a protected share as a plain link: no title, picture or video, as oEmbed does', async () => {
    const info = (await get(`/apps/slack/lookup?link=${encodeURIComponent(`${r.base}/v/${shares.secret}`)}`)).body.info
    expect(info.preview).toBe(false)
    expect(info.title).toBe('A FormRec recording')
    expect(info.summary).toBe('')
    expect(info.posterUrl).toBeUndefined()
    expect(info.videoUrl).toBeUndefined()
    expect(JSON.stringify(info)).not.toContain('Secret tour')
    const oembed = await get(`/oembed?url=${encodeURIComponent(`${r.base}/v/${shares.secret}`)}`)
    expect(oembed.status).toBe(401)
  })

  it('follows the workspace preview policy: all previews protected titles but never the video; off hides open ones too', async () => {
    await t.owner('/api/workspace/policy', 'PATCH', { previews: 'all' })
    await t.owner('/api/relay/sync', 'POST')
    const people = (await get(`/apps/slack/lookup?link=${encodeURIComponent(`${r.base}/v/${shares.people}`)}`)).body.info
    expect(people.preview).toBe(true)
    expect(people.title).toBe('People tour')
    expect(people.videoUrl).toBeUndefined()
    expect((await get(`/oembed?url=${encodeURIComponent(`${r.base}/v/${shares.people}`)}`)).status).toBe(200)
    await t.owner('/api/workspace/policy', 'PATCH', { previews: 'off' })
    await t.owner('/api/relay/sync', 'POST')
    const open = (await get(`/apps/slack/lookup?link=${encodeURIComponent(`${r.base}/v/${shares.open}`)}`)).body.info
    expect(open.preview).toBe(false)
    expect(open.title).toBe('A FormRec recording')
    expect(open.posterUrl).toBeUndefined()
    expect((await get(`/oembed?url=${encodeURIComponent(`${r.base}/v/${shares.open}`)}`)).status).toBe(401)
    await t.owner('/api/workspace/policy', 'PATCH', { previews: 'public' })
    await t.owner('/api/relay/sync', 'POST')
  })

  it('offers recent listed or link shares, newest first, never a password or people share', async () => {
    await t.owner(`/api/share/recordings/${ids.secret}`, 'PUT', { privacy: 'link' })
    await t.owner('/api/relay/sync', 'POST')
    const recent = (await get('/apps/slack/recent?n=10')).body
    expect(recent.map((x: { title: string }) => x.title).sort()).toEqual(['Open tour', 'Secret tour'])
    expect(recent[0].createdAt >= recent[1].createdAt).toBe(true)
    expect((await get('/apps/slack/recent?n=1')).body).toHaveLength(1)
  })

  it('takes config the owner pushes with a signed PUT, and keeps state under apps/<id>/', async () => {
    expect((await get('/apps/slack/config')).body).toEqual({ signingSecret: '', channel: '' })
    const put = await t.owner('/api/relay/apps/slack', 'PUT', { config: { signingSecret: 'shh', channel: '#demos' } })
    expect(put.status).toBe(200)
    expect((await get('/apps/slack/config')).body).toEqual({ signingSecret: 'shh', channel: '#demos' })
    expect((await t.owner('/api/relay/apps/nope', 'PUT', { config: {} })).status).toBe(404)
    expect((await request(`${r.base}/apps/slack/state`, 'POST', {})).body).toEqual({ hits: 1 })
    expect((await request(`${r.base}/apps/slack/state`, 'POST', {})).body).toEqual({ hits: 2 })
    expect(JSON.parse(await readFile(path.join(r.dataDir, 'apps', 'slack', 'counter.json'), 'utf8'))).toEqual({ hits: 2 })
    expect(JSON.parse(await readFile(path.join(r.dataDir, 'apps', 'slack.json'), 'utf8')).signingSecret).toBe('shh')
  })

  it('hears views and comments made on the relay, and answers 404 for apps that are not mounted', async () => {
    await t.owner(`/api/share/recordings/${ids.secret}`, 'PUT', { privacy: 'link' })
    await request(`${r.base}/s-api/${shares.open}/events`, 'POST', { type: 'view', visit: 'visitAPPS0001', atMs: 0 })
    const c = await request(`${r.base}/s-api/${shares.open}/engage/comments`, 'POST', { text: 'Looks good', atMs: 1000 })
    expect(c.status).toBe(201)
    await new Promise((resolve) => setTimeout(resolve, 200))
    expect(events.map((e) => e.type)).toEqual(expect.arrayContaining(['viewed', 'commented']))
    const said = events.find((e) => e.type === 'commented')!
    expect(said).toMatchObject({ shareId: shares.open, title: 'Open tour', detail: 'Looks good', url: `${r.base}/v/${shares.open}` })
    expect((await get('/apps/google/anything')).status).toBe(404)
    expect((await get('/apps/slack/unknown')).status).toBe(404)
  })
})

describe('createAppContext over any data folder (the tunnel reuses it)', () => {
  it('works over a plain library with a bus, and refuses a state name that is not a file name', async () => {
    const dir = await tempDir('formrec-appctx-')
    const bus = new AppBus()
    const ctx = createAppContext({ library: new Library(dir), dataDir: dir, publicBase: 'https://t.example/', bus })
    expect(ctx.publicBase).toBe('https://t.example')
    expect(await ctx.recent(5)).toEqual([])
    expect(await ctx.lookup('https://t.example/v/' + 'A'.repeat(22))).toBeUndefined()
    const seen: string[] = []
    ctx.on((e) => seen.push(e.type))
    ctx.on(() => { throw new Error('a listener that throws') })
    bus.emit({ type: 'viewed', shareId: 'x', url: 'u', title: 't', who: 'w', ts: 'now' })
    expect(seen).toEqual(['viewed'])
    await expect(ctx.writeState('slack', '../escape', StateSchema, { hits: 1 })).rejects.toThrow(/not a state name/)
    expect(await ctx.readState('slack', 'nothing', StateSchema)).toBeUndefined()
  })
})
