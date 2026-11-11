/**
 * The relay's changes journal is compacted instead of failing at its cap (R4-50). Part one drives the Journal on its own with
 * a small cap: entries every enrolled install has acknowledged go, the slower install keeps what it needs, a revoked
 * install holds nothing, sequence numbers are never reused (also across a restart), a cursor older than the oldest kept
 * entry is told to do the full pull, a sleeping install cannot make it grow without end, and a sealed journal stays sealed
 * through compaction. Part two runs a real sealed relay with a small cap and two real FormRec apps: nothing is lost, the
 * full pull brings a computer that fell behind to the same comments as one that kept up, and a revoked key stops
 * holding the journal. Needs `npm run build`.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { randomBytes } from 'node:crypto'
import { readFile, stat, writeFile } from 'node:fs/promises'
import { logActivity } from '../src/features/workspace/activity.js'
import path from 'node:path'
import { Journal, type Change, type ChangeBody, type Since } from '../src/relay/changes.js'
import { clientFor } from '../src/features/relay/publish.js'
import { runtimeFor } from '../src/features/relay/runtime.js'
import { readText, setJsonSealer } from '../src/store/sealed.js'
import { connect, makeRecording, request, startTestApp, startTestRelay, stopTestApp, type TestApp, type TestRelay } from './relay-kit.js'
import { tempDir } from './helpers.js'

const KEY = randomBytes(32)
const NOW = (): Date => new Date('2026-11-10T10:00:00.000Z')
const click = (n: number): ChangeBody => ({ type: 'cta-click', title: `Clicked ${n}`, body: `padding-${'x'.repeat(180)}` })

async function fill(j: Journal, from: number, to: number): Promise<void> {
  for (let n = from; n <= to; n += 1) await j.append('rec-one', [click(n)])
}

/** The changes of a page that is not "behind". */
function changesOf(page: Since): Change[] {
  if ('behind' in page) throw new Error('the cursor is behind the journal')
  return page.changes
}

const seqs = (changes: Change[]): number[] => changes.map((c) => c.seq)
const range = (a: number, b: number): number[] => Array.from({ length: b - a + 1 }, (_, i) => a + i)
const sizeOf = async (dir: string): Promise<number> => (await stat(path.join(dir, 'relay', 'changes.jsonl'))).size

describe('the journal on its own', () => {
  it('drops what every enrolled install acknowledged and keeps what the slower one needs', async () => {
    const dir = await tempDir('formrec-journal-')
    const j = new Journal(dir, NOW, { cap: 12_000, activeKeys: async () => ['fast', 'slow'] })
    await fill(j, 1, 30)
    expect(await sizeOf(dir)).toBeLessThan(12_000)
    await j.since('c30', 500, 'fast')
    await j.since('c24', 500, 'slow')
    await fill(j, 31, 60)
    expect(await sizeOf(dir)).toBeLessThan(12_000 + 400)
    // the slow install gets exactly what came after its cursor, in order, nothing missing and nothing twice
    expect(seqs(changesOf(await j.since('c24', 500, 'slow')))).toEqual(range(25, 60))
    expect(seqs(changesOf(await j.since('c30', 500, 'fast')))).toEqual(range(31, 60))
    // what both had was dropped: a cursor below it is behind, at it is not
    expect('behind' in (await j.since('c23', 500, 'slow'))).toBe(true)
    expect('behind' in (await j.since('c24', 500, 'slow'))).toBe(false)
  })

  it('does not let a revoked install hold the journal', async () => {
    const dir = await tempDir('formrec-journal-')
    let active = ['fast', 'gone']
    const j = new Journal(dir, NOW, { cap: 12_000, activeKeys: async () => active })
    await fill(j, 1, 30)
    await j.since('c30', 500, 'fast')
    await j.since('c27', 500, 'gone')
    await fill(j, 31, 50)
    // while 'gone' is enrolled the journal keeps what it has not acknowledged
    expect(seqs(changesOf(await j.since('c27', 500, 'gone')))).toEqual(range(28, 50))
    active = ['fast']
    await j.since('c50', 500, 'fast')
    await fill(j, 51, 80)
    expect('behind' in (await j.since('c27', 500, 'gone'))).toBe(true)
    expect(seqs(changesOf(await j.since('c50', 500, 'fast')))).toEqual(range(51, 80))
    expect(await sizeOf(dir)).toBeLessThan(12_000 + 400)
  })

  it('never reuses a sequence number, through compaction and a restart', async () => {
    const dir = await tempDir('formrec-journal-')
    const j = new Journal(dir, NOW, { cap: 4000, activeKeys: async () => ['a'] })
    for (let n = 1; n <= 40; n += 1) {
      const [made] = await j.append('rec-one', [click(n)])
      expect(made!.seq).toBe(n)
      await j.since(`c${n}`, 500, 'a')
    }
    // everything was acknowledged, so compaction dropped all but the newest entries; the file is far smaller than 40 entries
    expect(await sizeOf(dir)).toBeLessThan(4000 + 400)
    const again = new Journal(dir, NOW, { cap: 4000, activeKeys: async () => ['a'] })
    const [next] = await again.append('rec-one', [click(41)])
    expect(next!.seq).toBe(41)
    expect(next!.cursor).toBe('c41')
    expect(seqs(changesOf(await again.since('c40', 500, 'a')))).toEqual([41])
    expect(await again.head()).toBe(41)
  })

  it('cannot be made to grow without end by an install that never asks', async () => {
    const dir = await tempDir('formrec-journal-')
    const j = new Journal(dir, NOW, { cap: 6000, activeKeys: async () => ['asleep'] })
    for (let n = 1; n <= 200; n += 1) await j.append('rec-one', [click(n)])
    expect(await sizeOf(dir)).toBeLessThan(6000 + 400)
    const behind = await j.since('', 500, 'asleep')
    expect('behind' in behind && behind.head).toBe(200)
    expect(seqs(changesOf(await j.since('c197', 500, 'asleep')))).toEqual([198, 199, 200])
  })

  it('stays sealed through compaction', async () => {
    const dir = await tempDir('formrec-journal-')
    setJsonSealer(dir, KEY)
    try {
      const j = new Journal(dir, NOW, { cap: 12_000, activeKeys: async () => ['a'] })
      await fill(j, 1, 20)
      await j.since('c20', 500, 'a')
      await fill(j, 21, 45)
      expect(await sizeOf(dir)).toBeLessThan(12_000 + 500)
      for (const name of ['changes.jsonl', 'changes-state.json']) {
        const raw = await readFile(path.join(dir, 'relay', name))
        expect(raw.subarray(0, 8).toString(), name).toBe('FRSEALJ1')
        expect(raw.includes(Buffer.from('padding-')), name).toBe(false)
        expect(raw.includes(Buffer.from('Clicked')), name).toBe(false)
      }
      expect(JSON.parse(await readText(path.join(dir, 'relay', 'changes-state.json'))).dropped).toBe(20)
      expect(seqs(changesOf(await j.since('c20', 500, 'a')))).toEqual(range(21, 45))
    } finally {
      setJsonSealer(dir, undefined)
    }
  })
})

describe('a sealed relay with a small journal and two computers', () => {
  let r: TestRelay
  let owner: TestApp
  let creator: TestApp
  let shareId = ''
  let ip = 0
  const REC = 'journal-tour-2026-11-10-aaaaaa'

  const comment = (n: number): Promise<{ status: number }> => {
    const at = (ip += 1)
    return request(`${r.base}/s-api/${shareId}/engage/comments`, 'POST', { text: `ramp-note-${n} ${'y'.repeat(200)}`, atMs: n * 10 }, { 'X-Forwarded-For': `10.1.${at >> 8}.${at & 255}` })
  }
  const head = async (): Promise<number> => {
    const lines = (await readText(path.join(r.dataDir, 'relay', 'changes.jsonl')).catch(() => '')).split('\n').filter(Boolean)
    return lines.length ? (JSON.parse(lines.at(-1)!) as { seq: number }).seq : 0
  }
  /** Comments from the number after the last post up to `to`, then wait until the journal has heard of every one. */
  let posted = 0
  /** Journal entries that are not comments (call-to-action clicks), which move the head too. */
  let others = 0
  const post = async (count: number): Promise<void> => {
    for (let n = posted + 1; n <= posted + count; n += 1) expect((await comment(n)).status).toBe(201)
    posted += count
    await expect.poll(head, { timeout: 30_000 }).toBe(posted + others)
  }
  const onComputer = async (): Promise<{ id: string; text: string }[]> => (JSON.parse(await readFile(path.join(creator.dataDir, 'recordings', REC, 'engage.json'), 'utf8').catch(() => '{"comments":[]}')) as { comments: { id: string; text: string }[] }).comments
  const stateOf = async (): Promise<{ dropped: number; acks: Record<string, number> }> => JSON.parse(await readText(path.join(r.dataDir, 'relay', 'changes-state.json')))
  const sync = async (t: TestApp): Promise<{ pulled: number }> => (await t.owner('/api/relay/sync', 'POST')).body

  beforeAll(async () => {
    r = await startTestRelay({ sealKey: KEY.toString('base64'), journalCap: 30_000, trustProxy: true })
    owner = await startTestApp()
    creator = await startTestApp()
    await owner.owner('/api/workspace/account', 'PATCH', { name: 'Olive', email: 'olive@acme.test' })
    // viewers comment without signing in here (the workspace's rule travels to the relay with the owner's push)
    await owner.owner('/api/workspace/policy', 'PATCH', { commentsNeedEmail: false })
    expect((await connect(owner, r)).status).toBe(200)
    const { client } = await clientFor(runtimeFor(owner.app.features).env)
    const made = await client.json<{ code: string }>('POST', '/relay-api/enrollments', { role: 'creator', email: 'cora@acme.test' })
    expect((await connect(creator, r, made.code)).status).toBe(200)
    await makeRecording(creator, REC, 'Journal tour')
    shareId = (await creator.owner(`/api/share/recordings/${REC}`, 'PUT', { privacy: 'link' })).body.share.shareId
    expect((await creator.owner(`/api/relay/recordings/${REC}`, 'PUT')).status).toBe(200)
    await sync(owner)
    await sync(creator)
  }, 180_000)

  afterAll(async () => {
    if (creator) await stopTestApp(creator)
    if (owner) await stopTestApp(owner)
    await r?.relay.close()
  })

  it('keeps what the slower computer needs while the faster one is acknowledged', async () => {
    await post(40)
    await sync(owner)
    await sync(creator)
    expect((await onComputer()).length).toBe(40)
    // a computer acknowledges what it has by asking for the changes after it, so the next pass is what counts
    await sync(owner)
    await sync(creator)
    const acked = await stateOf()
    expect(Object.values(acked.acks).sort()).toEqual([40, 40])
    // the creator's computer then stops syncing while 40 more arrive and the journal passes its cap
    await post(40)
    expect((await stat(path.join(r.dataDir, 'relay', 'changes.jsonl'))).size).toBeLessThan(30_000 + 800)
    const state = await stateOf()
    expect(state.dropped).toBe(40)
    const done = await sync(creator)
    expect(done.pulled).toBe(40)
    const ids = (await onComputer()).map((c) => c.id)
    expect(ids.length).toBe(80)
    expect(new Set(ids).size).toBe(80)
    await sync(owner)
  }, 120_000)

  it('tells a computer that fell behind to do the full pull, and loses nothing', async () => {
    // neither computer syncs while 80 more arrive: what they are owed no longer fits, so the oldest go
    await post(80)
    const state = await stateOf()
    expect(state.dropped).toBeGreaterThan(Math.max(...Object.values(state.acks)))
    const { client } = await clientFor(runtimeFor(creator.app.features).env)
    const asked = await client.json<{ resync?: boolean; cursor: string; changes: { type: string }[] }>('GET', '/relay-api/changes?since=c1&limit=5')
    expect(asked.resync).toBe(true)
    expect(asked.cursor).toBe(`c${posted}`)
    expect(asked.changes.filter((c) => c.type === 'comment').length).toBe(posted)
    const done = await sync(creator)
    expect(done.pulled).toBeGreaterThan(0)
    const comments = await onComputer()
    expect(comments.length).toBe(posted)
    expect(new Set(comments.map((c) => c.id)).size).toBe(posted)
    const texts = new Set(comments.map((c) => c.text.split(' ')[0]))
    for (let n = 1; n <= posted; n += 1) expect(texts.has(`ramp-note-${n}`), `ramp-note-${n}`).toBe(true)
    // after the full pull the cursor is on the journal again and the next pass has nothing new
    expect((await sync(creator)).pulled).toBe(0)
  }, 180_000)

  it('brings back the call-to-action clicks a computer missed, and not the ones it already heard', async () => {
    const made = await creator.owner(`/api/engage/rec/${REC}/ctas`, 'POST', { label: 'Book a call', url: 'https://example.com/call' })
    expect(made.status).toBeLessThan(300)
    expect((await creator.owner(`/api/relay/recordings/${REC}`, 'PUT')).status).toBe(200)
    await sync(creator)
    await sync(owner)
    const clicks = async (): Promise<{ title: string; body: string }[]> => (await creator.owner('/api/engage/notifications')).body.items.filter((n: { kind: string }) => n.kind === 'cta-click')
    const click = async (): Promise<void> => {
      const at = (ip += 1)
      expect((await request(`${r.base}/s-api/${shareId}/engage/ctas/${made.body.id}/click`, 'POST', {}, { 'X-Forwarded-For': `10.2.${at >> 8}.${at & 255}` })).status).toBe(200)
    }
    const logged = async (): Promise<number> => (await readText(path.join(r.dataDir, 'workspace', 'activity.jsonl')).catch(() => '')).split('\n').filter((l) => l.includes('"cta-click"')).length
    // one click this computer hears of through the journal
    await click()
    await expect.poll(logged, { timeout: 30_000 }).toBe(1)
    await expect.poll(async () => (await sync(creator)) && (await clicks()).length, { timeout: 30_000 }).toBe(1)
    // one from long ago whose journal entry is gone (written the way the relay writes its own log)
    await logActivity(r.dataDir, { actor: 'old@acme.test', action: 'cta-click', target: REC, detail: 'Book a call' }, new Date(Date.now() - 3_600_000))
    // the computer sleeps while one more click and enough comments to compact the journal arrive
    await click()
    await expect.poll(logged, { timeout: 30_000 }).toBe(3)
    others += 2
    await post(80)
    const asked = await (await clientFor(runtimeFor(creator.app.features).env)).client.json<{ resync?: boolean }>('GET', '/relay-api/changes?since=c1&limit=5')
    expect(asked.resync).toBe(true)
    await sync(creator)
    const heard = await clicks()
    // the click made while it slept is news; the one it heard and the old one are not heard twice
    expect(heard.length).toBe(2)
    expect(heard.every((n) => n.body === 'https://example.com/call' && n.title.includes('"Book a call"'))).toBe(true)
    // pulling everything again (a stale cursor) changes nothing
    const file = path.join(creator.dataDir, 'relay', 'connection.json')
    await writeFile(file, JSON.stringify({ ...JSON.parse(await readFile(file, 'utf8')), cursor: 'c1' }))
    await sync(creator)
    expect((await clicks()).length).toBe(2)
  }, 180_000)

  it('stops being held by a key that was revoked, and stays sealed', async () => {
    await sync(owner)
    await sync(owner)
    const { client } = await clientFor(runtimeFor(owner.app.features).env)
    const keys = (await client.json<{ keys: { keyId: string; email?: string }[] }>('GET', '/relay-api/keys')).keys
    const cora = keys.find((k) => k.email === 'cora@acme.test')!
    await post(20)
    await sync(owner)
    await sync(owner)
    const ownerAck = (await stateOf()).acks[keys.find((k) => k.email !== 'cora@acme.test')!.keyId]!
    await client.json('DELETE', `/relay-api/keys/${cora.keyId}`)
    await post(40)
    const after = await stateOf()
    expect(after.dropped).toBeGreaterThanOrEqual(ownerAck)
    expect(Object.keys(after.acks)).not.toContain(cora.keyId)
    for (const name of ['changes.jsonl', 'changes-state.json']) {
      const raw = await readFile(path.join(r.dataDir, 'relay', name))
      expect(raw.subarray(0, 8).toString(), name).toBe('FRSEALJ1')
      expect(raw.includes(Buffer.from('ramp-note-')), name).toBe(false)
    }
    // the owner's computer, which kept up, still hears every new comment
    expect((await sync(owner)).pulled).toBeGreaterThan(0)
  }, 180_000)
})
