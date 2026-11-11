/** The engage handlers with a temporary library: comments, threads, mentions, reactions, CTAs, tasks, replies, requests. */
import { describe, expect, it } from 'vitest'
import { Readable } from 'node:stream'
import { readFile, stat, writeFile, mkdir } from 'node:fs/promises'
import path from 'node:path'
import { Library } from '../src/store/library.js'
import { EngageStore, OWNER_ID, viewerIdFor, type Viewer } from '../src/features/engage/store.js'
import {
  createRequest, findMentions, fulfilRequest, handleEngage, ownerViewer, requestInfo, snippetAt, suggestCtas,
} from '../src/features/engage/handlers.js'
import { digest, maybeDigest, recentlyWatched, scanShareEvents } from '../src/features/engage/hub.js'
import { tempDir } from './helpers.js'

const WEBM = Buffer.concat([Buffer.from([0x1a, 0x45, 0xdf, 0xa3]), Buffer.alloc(60, 1)])

async function setup(now = new Date('2026-11-10T12:00:00Z')) {
  const dataDir = await tempDir('formrec-engage-')
  const library = new Library(dataDir)
  await library.save({
    formrec: 1, id: 'demo-rec', title: 'Demo', summary: 'See https://example.com/docs.', source: 'agent', createdAt: '2026-11-09T10:00:00Z', video: 'video.webm', durationMs: 60_000,
    chapters: [
      { stepId: 'a', title: 'Open', say: 'Welcome to the tour', startMs: 0, endMs: 20_000, pageUrl: 'https://app.example.com/home', code: [] },
      { stepId: 'b', title: 'Save', say: 'Now we save', startMs: 20_000, endMs: 60_000, pageUrl: 'javascript:alert(1)', code: [] },
    ],
  })
  let clock = now
  const store = new EngageStore(library, dataDir, () => clock)
  return { store, library, dataDir, owner: await ownerViewer(store), tick: (ms: number) => { clock = new Date(clock.getTime() + ms) } }
}

const ann: Viewer = { id: viewerIdFor({ email: 'ann@example.com' }), name: 'Ann', email: 'ann@example.com', owner: false }
const bob: Viewer = { id: viewerIdFor({ email: 'bob@example.com' }), name: 'Bob Stone', email: 'bob@example.com', owner: false }

describe('engage handlers', () => {
  it('threads comments, finds mentions and notifies the owner, the mentioned and followers', async () => {
    const { store, owner } = await setup()
    const call = (v: Viewer, method: string, p: string[], body?: unknown) => handleEngage(store, v, 'demo-rec', { method, path: p, body })
    // Bob becomes known by following; Ann then mentions him.
    expect((await call(bob, 'PUT', ['follow'])).status).toBe(200)
    const made = await call(ann, 'POST', ['comments'], { text: 'Nice, @Bob Stone look at this', atMs: 5000 })
    expect(made.status).toBe(201)
    const c = (made as { body: any }).body
    expect(c.mentions).toEqual([bob.id])
    expect(c.atMs).toBe(5000)
    const answer = (await call(owner, 'POST', ['comments'], { text: 'Thanks', parentId: c.id }) as { body: any }).body
    // An answer to an answer joins the root thread.
    const deep = (await call(bob, 'POST', ['comments'], { text: 'Agreed', parentId: answer.id }) as { body: any }).body
    expect(deep.parentId).toBe(c.id)
    const { items } = await store.notifications()
    const kinds = items.map((n) => `${n.kind}:${n.to}`)
    expect(kinds).toContain(`mention:${bob.id}`)
    expect(kinds).toContain(`comment:${OWNER_ID}`)
    // The owner's own answer notifies Bob, who follows.
    expect(items.filter((n) => n.to === bob.id && n.kind === 'comment').length).toBeGreaterThanOrEqual(1)
    // The snippet is the caption spoken at 5 s.
    expect(items.find((n) => n.kind === 'mention')?.snippet).toBe('Welcome to the tour')
    const state = (await call(ann, 'GET', ['state']) as { body: any }).body
    expect(state.comments).toHaveLength(3)
    expect(state.viewCount).toBeUndefined()
  })

  it('resolves threads only for the owner or the thread starter, and edits only by the author', async () => {
    const { store, owner } = await setup()
    const call = (v: Viewer, method: string, p: string[], body?: unknown) => handleEngage(store, v, 'demo-rec', { method, path: p, body })
    const c = (await call(ann, 'POST', ['comments'], { text: 'Question' }) as { body: any }).body
    expect((await call(bob, 'PATCH', ['comments', c.id], { resolved: true })).status).toBe(403)
    expect((await call(owner, 'PATCH', ['comments', c.id], { text: 'changed' })).status).toBe(403)
    const resolved = (await call(owner, 'PATCH', ['comments', c.id], { resolved: true }) as { body: any }).body
    expect(resolved).toMatchObject({ resolved: true, resolvedBy: OWNER_ID })
    expect((await call(ann, 'PATCH', ['comments', c.id], { resolved: false }) as { body: any }).body.resolved).toBe(false)
    expect((await call(bob, 'DELETE', ['comments', c.id])).status).toBe(403)
    expect((await call(ann, 'DELETE', ['comments', c.id]) as { body: any }).body.deleted).toEqual([c.id])
    expect((await call(ann, 'PATCH', ['comments', 'c-nope'], { text: 'x' })).status).toBe(404)
  })

  it('honours the recording switches and validates input', async () => {
    const { store, owner } = await setup()
    const call = (v: Viewer, method: string, p: string[], body?: unknown) => handleEngage(store, v, 'demo-rec', { method, path: p, body })
    expect((await call(ann, 'PATCH', ['switches'], { comments: false })).status).toBe(403)
    await call(owner, 'PATCH', ['switches'], { comments: false, reactions: false, showViewCount: true })
    expect((await call(ann, 'POST', ['comments'], { text: 'hi' })).status).toBe(403)
    expect((await call(ann, 'POST', ['reactions'], { kind: 'love', atMs: 1 })).status).toBe(403)
    expect((await call(ann, 'GET', ['state']) as { body: any }).body.viewCount).toBe(0)
    await call(owner, 'PATCH', ['switches'], { reactions: true })
    expect((await call(ann, 'POST', ['reactions'], { kind: 'heart', atMs: 1 })).status).toBe(400)
    const r = await call(ann, 'POST', ['reactions'], { kind: 'clap', atMs: 999_999 })
    expect((r as { body: any }).body.atMs).toBe(60_000)
    expect((await handleEngage(store, ann, 'no-such', { method: 'GET', path: ['state'] })).status).toBe(404)
    expect((await handleEngage(store, ann, '../etc', { method: 'GET', path: ['state'] })).status).toBe(404)
    expect((await call(ann, 'GET', ['insights'])).status).toBe(404)
  })

  it('keeps CTAs http(s) only, owner only, and suggests the pages visited', async () => {
    const { store, owner, library } = await setup()
    const call = (v: Viewer, method: string, p: string[], body?: unknown) => handleEngage(store, v, 'demo-rec', { method, path: p, body })
    expect((await call(owner, 'POST', ['ctas'], { label: 'Bad', url: 'javascript:alert(1)' })).status).toBe(400)
    expect((await call(ann, 'POST', ['ctas'], { label: 'Mine', url: 'https://x.example' })).status).toBe(403)
    expect((await call(owner, 'POST', ['ctas'], { label: 'Win', url: 'https://x.example', show: 'window', startMs: 9, endMs: 3 })).status).toBe(400)
    const cta = (await call(owner, 'POST', ['ctas'], { label: 'Book a demo', url: 'https://x.example/book', show: 'end', style: 'outline' }) as { body: any }).body
    expect(cta).toMatchObject({ show: 'end', style: 'outline', source: 'manual', enabled: true })
    const rec = (await library.get('demo-rec'))!
    const suggested = suggestCtas(rec, [])
    expect(suggested.map((s) => s.url)).toEqual(['https://app.example.com/home', 'https://example.com/docs'])
    expect(suggested[0]).toMatchObject({ show: 'window', startMs: 0, endMs: 20_000, enabled: false, source: 'suggested' })
    const added = (await call(owner, 'POST', ['ctas', 'suggest']) as { body: any }).body
    expect(added).toHaveLength(2)
    // Viewers see only accepted CTAs.
    expect((await call(ann, 'GET', ['state']) as { body: any }).body.ctas.map((c: any) => c.id)).toEqual([cta.id])
    await call(owner, 'PATCH', ['ctas', added[0].id], { accept: true, enabled: true })
    expect((await call(ann, 'GET', ['state']) as { body: any }).body.ctas).toHaveLength(2)
    expect((await call(ann, 'POST', ['ctas', cta.id, 'click']) as { body: any }).body.url).toBe('https://x.example/book')
    expect((await store.activity()).some((a) => a.kind === 'cta-click')).toBe(true)
  })

  it('lets viewers check tasks off but only the owner write them', async () => {
    const { store, owner } = await setup()
    const call = (v: Viewer, method: string, p: string[], body?: unknown) => handleEngage(store, v, 'demo-rec', { method, path: p, body })
    expect((await call(ann, 'POST', ['tasks'], { text: 'x' })).status).toBe(403)
    const t = (await call(owner, 'POST', ['tasks'], { text: 'Update the docs', atMs: 3000 }) as { body: any }).body
    expect((await call(ann, 'PATCH', ['tasks', t.id], { text: 'mine now' })).status).toBe(403)
    const done = (await call(ann, 'PATCH', ['tasks', t.id], { done: true }) as { body: any }).body
    expect(done).toMatchObject({ done: true, doneBy: ann.id })
    expect((await store.notifications()).items.some((n) => n.kind === 'task')).toBe(true)
    expect((await call(owner, 'DELETE', ['tasks', t.id])).status).toBe(200)
  })

  it('stores a recorded reply as a WebM in the recording folder and serves it by comment id', async () => {
    const { store, library } = await setup()
    const bad = await handleEngage(store, ann, 'demo-rec', { method: 'POST', path: ['replies'], stream: Readable.from([Buffer.from('<html>not a video</html>')]), query: new URLSearchParams() })
    expect(bad.status).toBe(400)
    const res = await handleEngage(store, ann, 'demo-rec', { method: 'POST', path: ['replies'], stream: Readable.from([WEBM]), query: new URLSearchParams({ kind: 'screen', durationMs: '4200', atMs: '1000' }) })
    expect(res.status).toBe(201)
    const c = (res as { body: any }).body
    expect(c.reply).toMatchObject({ kind: 'screen', durationMs: 4200, bytes: WEBM.length })
    const file = await handleEngage(store, ann, 'demo-rec', { method: 'GET', path: ['replies', c.id] })
    expect('file' in file && path.dirname(file.file)).toBe(library.folder('demo-rec'))
    const info = await stat((file as { file: string }).file)
    expect(info.mode & 0o777).toBe(0o600)
    expect((await store.notifications()).items.some((n) => n.kind === 'reply')).toBe(true)
  })

  it('answers a video request with a new recording in the library', async () => {
    const { store, owner, library } = await setup()
    const req = await createRequest(store, owner, { title: 'Show me the bug', toName: 'Ann' })
    expect((await requestInfo(store, 'x'.repeat(32))).status).toBe(404)
    expect(((await requestInfo(store, req.secret)) as { body: any }).body).toEqual({ title: 'Show me the bug', message: '', toName: 'Ann', status: 'open' })
    const done = await fulfilRequest(store, req.secret, ann, Readable.from([WEBM]), new URLSearchParams({ durationMs: '3000' }))
    expect(done.status).toBe(201)
    const id = (done as { body: any }).body.recordingId
    expect((await library.get(id))?.title).toBe('Show me the bug')
    expect((await fulfilRequest(store, req.secret, ann, Readable.from([WEBM]), new URLSearchParams())).status).toBe(404)
    expect((await store.requests())[0]).toMatchObject({ status: 'fulfilled', recordingId: id, fulfilledBy: 'Ann' })
    expect((await store.notifications()).items.some((n) => n.kind === 'request')).toBe(true)
  })

  it('notifies the first view once, builds the digest, and keeps the video history', async () => {
    const { store, dataDir, owner, tick } = await setup()
    await mkdir(path.join(dataDir, 'share'), { recursive: true })
    const lines = [
      { type: 'view-started', at: '2026-11-10T11:00:00Z', recordingId: 'demo-rec', viewId: 'v1', email: 'Ann@Example.com', name: 'Ann' },
      { type: 'progress', at: '2026-11-10T11:00:05Z', recordingId: 'demo-rec', viewId: 'v1', positionMs: 5000 },
      'not json',
      { type: 'view-started', at: '2026-11-10T11:10:00Z', recordingId: 'demo-rec', viewId: 'v2' },
    ].map((l) => (typeof l === 'string' ? l : JSON.stringify(l))).join('\n') + '\n'
    await writeFile(path.join(dataDir, 'share', 'share-events.jsonl'), lines)
    expect(await scanShareEvents(store)).toBe(1)
    expect(await scanShareEvents(store)).toBe(0)
    await handleEngage(store, ann, 'demo-rec', { method: 'POST', path: ['comments'], body: { text: 'hi' } })
    const d = await digest(store, new Date('2026-11-10T00:00:00Z'))
    expect(d).toMatchObject({ views: 2, comments: 1 })
    expect(d.recordings[0]?.id).toBe('demo-rec')
    await store.setSettings({ digest: { hour: 0, send: true } })
    let sent = 0
    store.events.on('digest', () => { sent += 1 })
    expect(await maybeDigest(store)).toBeDefined()
    expect(await maybeDigest(store)).toBeUndefined()
    expect(sent).toBe(1)
    await handleEngage(store, owner, 'demo-rec', { method: 'POST', path: ['plays'], body: { type: 'start', positionMs: 0, viewId: 'local-1' } })
    expect((await recentlyWatched(store)).map((h) => h.recordingId)).toEqual(['demo-rec'])
    tick(8 * 24 * 3600_000)
    await store.addPlay({ recordingId: 'other-rec', viewerId: OWNER_ID, viewId: 'local-2', type: 'start', positionMs: 0, at: store.iso() })
    expect((await store.history()).items.map((h) => h.recordingId)).toEqual(['other-rec'])
    // Muting a kind in the settings stops it.
    await store.setSettings({ kinds: { comment: false } })
    expect(await store.notify({ kind: 'comment', to: OWNER_ID, title: 't', body: 'b' })).toBeUndefined()
    const file = JSON.parse(await readFile(path.join(dataDir, 'engage', 'settings.json'), 'utf8'))
    expect(file.kinds.comment).toBe(false)
  })

  it('finds mentions by whole names and reads caption snippets', async () => {
    const people = [{ id: 'p-ann', name: 'Ann' }, { id: 'p-anna', name: 'Anna' }]
    expect(findMentions('hey @Anna and @ann!', [], people).sort()).toEqual(['p-ann', 'p-anna'])
    expect(findMentions('hey @Annabel', [], people)).toEqual([])
    expect(findMentions('x', ['p-ann', 'p-nobody'], people)).toEqual(['p-ann'])
    const { store } = await setup()
    expect(await snippetAt(store, 'demo-rec', 25_000)).toBe('Now we save')
    expect(await snippetAt(store, 'demo-rec', undefined)).toBeUndefined()
  })
})
