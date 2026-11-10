/**
 * What viewers do on the relay comes home: crosses relay, share and engage. A view and a comment made on the relay
 * land in the local stores with insights counting them; the owner's reply goes up; replays change nothing.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { shareNews } from '../src/features/share/store.js'
import { addTombstones, diffAgainst, mergeEngage, snapshotOf, updatedAtOf } from '../src/relay/merge.js'
import { EngageSchema } from '../src/features/engage/model.js'
import { connect, makeRecording, request, startTestApp, startTestRelay, stopTestApp, type Reply, type TestApp, type TestRelay } from './relay-kit.js'

let r: TestRelay
let t: TestApp
const REC = 'sync-alpha-2026-11-10-c0ffee'
let shareId: string
let ctaId: string
let commentId: string
const heard: string[] = []
const onEvent = (dir: string, id: string, e: { type: string }): void => {
  if (dir === t.dataDir) heard.push(`${id}:${e.type}`)
}
const viewer = (p: string, method = 'GET', body?: unknown, cookie?: string): Promise<Reply> => request(`${r.base}${p}`, method, body, cookie ? { Cookie: cookie } : {})
const sync = async (): Promise<any> => (await t.owner('/api/relay/sync', 'POST')).body
const engageState = async (): Promise<any> => (await t.owner(`/api/engage/rec/${REC}`)).body

beforeAll(async () => {
  r = await startTestRelay()
  t = await startTestApp()
  shareNews.on('event', onEvent)
  await makeRecording(t, REC, 'Sync tour')
  const made = await t.owner(`/api/share/recordings/${REC}`, 'PUT', { privacy: 'link', showViews: true })
  shareId = made.body.share.shareId
  const cta = await t.owner(`/api/engage/rec/${REC}/ctas`, 'POST', { label: 'Book a call', url: 'https://example.com/call' })
  ctaId = cta.body.id
  // Viewers comment without signing in here (the workspace's rule travels to the relay with the sync).
  await t.owner('/api/workspace/policy', 'PATCH', { commentsNeedEmail: false })
  await connect(t, r)
  expect((await t.owner(`/api/relay/recordings/${REC}`, 'PUT')).status).toBe(200)
  await sync()
})
afterAll(async () => {
  shareNews.off('event', onEvent)
  await stopTestApp(t)
  await r.relay.close()
})

describe('viewer activity on the relay comes home', () => {
  it('the call to action data went up with the publish and the relay serves it', async () => {
    const state = await viewer(`/s-api/${shareId}/engage/state`)
    expect(state.body.ctas.map((c: { label: string }) => c.label)).toEqual(['Book a call'])
  })

  it('a view, a comment, a reaction, a follow and a CTA click on the relay are merged here, and insights count them', async () => {
    const visit = 'visitAAAA1111'
    expect((await viewer(`/s-api/${shareId}/events`, 'POST', { type: 'view', visit, atMs: 0 })).status).toBe(201)
    await viewer(`/s-api/${shareId}/events`, 'POST', { type: 'play', visit, atMs: 0 })
    await viewer(`/s-api/${shareId}/events`, 'POST', { type: 'complete', visit, atMs: 20_000, percent: 100 })
    const first = await viewer(`/s-api/${shareId}/engage/comments`, 'POST', { text: 'Nice walkthrough', atMs: 3000 })
    expect(first.status).toBe(201)
    const cookie = String(first.headers['set-cookie']?.[0] ?? '').split(';')[0]!
    commentId = first.body.id
    expect((await viewer(`/s-api/${shareId}/engage/reactions`, 'POST', { kind: 'love', atMs: 2000 }, cookie)).status).toBe(201)
    expect((await viewer(`/s-api/${shareId}/engage/follow`, 'PUT', {}, cookie)).status).toBe(200)
    expect((await viewer(`/s-api/${shareId}/engage/ctas/${ctaId}/click`, 'POST', {}, cookie)).status).toBe(200)
    await new Promise((resolve) => setTimeout(resolve, 150))

    expect((await t.owner(`/api/engage/rec/${REC}/insights`)).body.views).toBe(0)
    const done = await sync()
    expect(done.pulled).toBe(7)

    const insights = (await t.owner(`/api/engage/rec/${REC}/insights`)).body
    expect(insights.views).toBe(1)
    expect(insights.completionRate).toBe(1)
    expect(insights.comments).toBe(1)
    expect(insights.reactions).toBe(1)
    expect(insights.ctaClicks).toBe(0)
    const state = await engageState()
    expect(state.comments.map((c: { text: string; authorName: string }) => c.text)).toEqual(['Nice walkthrough'])
    expect(state.comments[0].id).toBe(commentId)
    expect(state.reactions).toHaveLength(1)
    const notes = (await t.owner('/api/engage/notifications')).body.items.map((n: { kind: string }) => n.kind)
    expect(notes).toEqual(expect.arrayContaining(['comment', 'reaction', 'cta-click', 'first-view']))
    // The share feature's own event hook fired here, which is what integrations' webhooks listen to.
    expect(heard).toContain(`${REC}:view`)
    const local = await readFile(path.join(t.app.features.library.folder(REC), 'share-events.jsonl'), 'utf8')
    expect(local.split('\n').filter(Boolean)).toHaveLength(3)
  })

  it('applying the same changes again changes nothing, even from the start of the journal', async () => {
    expect((await sync()).pulled).toBe(0)
    const file = path.join(t.dataDir, 'relay', 'connection.json')
    const conn = JSON.parse(await readFile(file, 'utf8'))
    await writeFile(file, JSON.stringify({ ...conn, cursor: 'c0' }))
    const again = await sync()
    expect(again.pulled).toBe(7)
    expect((await engageState()).comments).toHaveLength(1)
    expect((await engageState()).reactions).toHaveLength(1)
    const local = await readFile(path.join(t.app.features.library.folder(REC), 'share-events.jsonl'), 'utf8')
    expect(local.split('\n').filter(Boolean)).toHaveLength(3)
    const notes = (await t.owner('/api/engage/notifications')).body.items.filter((n: { kind: string }) => n.kind === 'comment' || n.kind === 'cta-click')
    expect(notes).toHaveLength(2)
    expect((await t.owner(`/api/engage/rec/${REC}/insights`)).body.views).toBe(1)
  })

  it('identified emails become people the owner can mention', async () => {
    await viewer(`/s-api/${shareId}/events`, 'POST', { type: 'view', visit: 'visitBBBB2222', atMs: 0 }, `frs_id=none`)
    const anon = await viewer(`/v/${shareId}?anon_email=ana%40example.com`)
    const cookie = String(anon.headers['set-cookie']?.[0] ?? '').split(';')[0]!
    // anon_email only names the viewer when the share asks for an email; make it ask, then view as Ana.
    await t.owner(`/api/share/recordings/${REC}`, 'PUT', { requireEmail: 'ask' })
    await sync()
    const again = await viewer(`/v/${shareId}?anon_email=ana%40example.com`)
    const idc = String(again.headers['set-cookie']?.[0] ?? cookie).split(';')[0]!
    await viewer(`/s-api/${shareId}/events`, 'POST', { type: 'view', visit: 'visitCCCC3333', atMs: 0 }, idc)
    await new Promise((resolve) => setTimeout(resolve, 100))
    await sync()
    const people = (await t.owner('/api/engage/people')).body
    expect(JSON.stringify(people)).toContain('ana@example.com')
    await t.owner(`/api/share/recordings/${REC}`, 'PUT', { requireEmail: 'off' })
    await sync()
  })
})

describe('the computer\'s replies go up', () => {
  it('pushes a local reply, merged by id, without echoing it back', async () => {
    const reply = await t.owner(`/api/engage/rec/${REC}/comments`, 'POST', { text: 'Thank you!', parentId: commentId })
    expect(reply.status).toBe(201)
    const replyId = reply.body.id
    const out = await sync()
    expect(out.pushed).toBeGreaterThanOrEqual(1)
    const seen = await viewer(`/s-api/${shareId}/engage/state`)
    expect(seen.body.comments.map((c: { text: string }) => c.text).sort()).toEqual(['Nice walkthrough', 'Thank you!'])
    expect((await sync()).pulled).toBe(0)
    expect((await sync()).pushed).toBe(0)

    // Deleted here, it is gone there as a tombstone, and a stale copy cannot bring it back.
    expect((await t.owner(`/api/engage/rec/${REC}/comments/${replyId}`, 'DELETE')).status).toBe(200)
    expect((await sync()).pushed).toBeGreaterThanOrEqual(1)
    expect((await viewer(`/s-api/${shareId}/engage/state`)).body.comments.map((c: { text: string }) => c.text)).toEqual(['Nice walkthrough'])
    const stale = JSON.parse(JSON.stringify(reply.body))
    const { RelayClient } = await import('../src/features/relay/client.js')
    const keys = JSON.parse(await readFile(path.join(t.dataDir, 'relay', 'key.json'), 'utf8'))
    await new RelayClient(r.base, keys).json('POST', `/relay-api/recordings/${REC}/engage`, { comments: [stale] })
    expect((await viewer(`/s-api/${shareId}/engage/state`)).body.comments).toHaveLength(1)
  })

  it('a viewer deleting their own comment on the relay deletes it here', async () => {
    const mine = await viewer(`/s-api/${shareId}/engage/comments`, 'POST', { text: 'Oops, wrong video' })
    const cookie = String(mine.headers['set-cookie']?.[0] ?? '').split(';')[0]!
    await new Promise((resolve) => setTimeout(resolve, 100))
    await sync()
    expect((await engageState()).comments.map((c: { text: string }) => c.text)).toContain('Oops, wrong video')
    expect((await viewer(`/s-api/${shareId}/engage/comments/${mine.body.id}`, 'DELETE', undefined, cookie)).status).toBe(200)
    await new Promise((resolve) => setTimeout(resolve, 100))
    await sync()
    expect((await engageState()).comments.map((c: { text: string }) => c.text)).toEqual(['Nice walkthrough'])
  })
})

describe('video request answers', () => {
  it('a person answers on the relay and the recording arrives here', async () => {
    const made = await t.owner('/api/engage/requests', 'POST', { title: 'Show me the bug', toName: 'Sam' })
    expect(made.status).toBeLessThan(300)
    await sync()
    const secret = made.body.secret ?? made.body.item?.secret
    const webm = await readFile(path.resolve('demos/self-tour/video.webm'))
    const up = await request(`${r.base}/r/${secret}?durationMs=4000&name=Sam&note=Here%20it%20is`, 'POST', webm, { 'Content-Type': 'video/webm' })
    expect(up.status).toBe(201)
    await new Promise((resolve) => setTimeout(resolve, 150))
    await sync()
    const list = (await t.owner('/api/engage/requests')).body
    const item = (list.items ?? list).find((x: { id: string }) => x.id === made.body.id)
    expect(item.status).toBe('fulfilled')
    const rec = (await t.app.features.library.list()).find((x) => x.title === 'Show me the bug')
    expect(rec?.summary).toBe('Here it is')
    expect(item.recordingId).toBe(rec?.id)
    const notes = (await t.owner('/api/engage/notifications')).body.items.map((n: { kind: string }) => n.kind)
    expect(notes).toContain('request')
  })
})

describe('merging', () => {
  const comment = (id: string, createdAt: string, extra: Record<string, unknown> = {}) => ({ id, authorId: 'v-x', authorName: 'X', text: id, createdAt, mentions: [], resolved: false, ...extra })
  const base = EngageSchema.parse({})

  it('unions by id, the latest updatedAt wins for edits, tombstones win, applying twice is the same', () => {
    const a = EngageSchema.parse({ comments: [comment('c-one', '2026-11-01T00:00:00.000Z')] })
    const edited = comment('c-one', '2026-11-01T00:00:00.000Z', { text: 'edited', editedAt: '2026-11-02T00:00:00.000Z' })
    const merged = mergeEngage(a, { comments: [edited, comment('c-two', '2026-11-03T00:00:00.000Z')] })
    expect(merged.comments.map((c) => c.text)).toEqual(['edited', 'c-two'])
    // an older copy does not undo the edit
    expect(mergeEngage(merged, { comments: [comment('c-one', '2026-11-01T00:00:00.000Z')] }).comments[0]!.text).toBe('edited')
    const dead = mergeEngage(merged, { comments: [edited] }, [{ kind: 'comment', id: 'c-one', at: '2026-11-04T00:00:00.000Z' }])
    expect(dead.comments.map((c) => c.id)).toEqual(['c-two'])
    expect(mergeEngage(dead, { comments: [edited, comment('c-two', '2026-11-03T00:00:00.000Z')] }, [{ kind: 'comment', id: 'c-one', at: '2026-11-04T00:00:00.000Z' }])).toEqual(dead)
    expect(updatedAtOf(edited as never)).toBe('2026-11-02T00:00:00.000Z')
  })

  it('a follow made after its tombstone survives it; diffs find new, changed and gone items', () => {
    const tomb = [{ kind: 'follow' as const, id: 'v-a', at: '2026-11-05T00:00:00.000Z' }]
    expect(mergeEngage(base, { follows: [{ personId: 'v-a', since: '2026-11-04T00:00:00.000Z' }] }, tomb).follows).toEqual([])
    expect(mergeEngage(base, { follows: [{ personId: 'v-a', since: '2026-11-06T00:00:00.000Z' }] }, tomb).follows).toHaveLength(1)
    const was = mergeEngage(base, { comments: [comment('c-one', '2026-11-01T00:00:00.000Z'), comment('c-two', '2026-11-01T00:00:00.000Z')] })
    const now = mergeEngage(was, { comments: [comment('c-one', '2026-11-01T00:00:00.000Z', { text: 'e', editedAt: '2026-11-02T00:00:00.000Z' })] }, [{ kind: 'comment', id: 'c-two', at: 'z' }])
    const d = diffAgainst(now, snapshotOf(was), '2026-11-09T00:00:00.000Z')
    expect(d.comments.map((c) => c.id)).toEqual(['c-one'])
    expect(d.gone.map((g) => g.id)).toEqual(['c-two'])
    expect(addTombstones(tomb, [{ kind: 'follow', id: 'v-a', at: '2026-11-09T00:00:00.000Z' }])[0]!.at).toBe('2026-11-09T00:00:00.000Z')
  })
})
