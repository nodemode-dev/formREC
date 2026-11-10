/**
 * The analytics schema on real data: a recording shared through the real share listener, viewers posting the events the
 * share page posts and the comments and reactions it sends to engage, the owner's own play in the app, tags, a space and
 * a folder in the library. The tables are built from the files those features wrote (crossing share, engage, library and
 * the analytics module), the view rows agree with what engage's Insights report, and the numbers in each column are the
 * ones the events say.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { collectFacts } from '../src/features/analytics/facts.js'
import { TABLES, schemaDoc, SCHEMA_VERSION, tableSpec } from '../src/features/analytics/schema.js'
import { LibraryStore } from '../src/features/library/store.js'
import { viewerIdFor } from '../src/features/engage/store.js'
import { startWorld, type World } from './analytics-world.js'

let w: World
let shareId: string
const REC = 'an-2026-11-10-aaaaaa'
const NOW = () => new Date('2026-11-10T12:00:00.000Z')

beforeAll(async () => {
  w = await startWorld()
  shareId = await w.recording(REC, 'Alpha, "quoted" tour')
  await w.visit(shareId, 'visit-aaaa-0001', [
    { type: 'view', atMs: 0, quality: 720 },
    { type: 'play', atMs: 0, quality: 720 },
    { type: 'speed', atMs: 1000, speed: 1.5, quality: 720 },
    { type: 'seek', atMs: 8000, quality: 720 },
    { type: 'progress', atMs: 10_000, percent: 50, quality: 720 },
    { type: 'cta', atMs: 12_000, label: '=Book a call', quality: 720 },
    { type: 'download', atMs: 12_500, quality: 720 },
    { type: 'complete', atMs: 20_000, percent: 100, quality: 720 },
  ])
  await w.visit(shareId, 'visit-bbbb-0002', [{ type: 'view', atMs: 0 }, { type: 'play', atMs: 0 }, { type: 'pause', atMs: 2000 }])
  await w.visit(shareId, 'visit-cccc-0003', [{ type: 'view', atMs: 0 }, { type: 'play', atMs: 0 }, { type: 'progress', atMs: 16_000, percent: 75 }])
  // A guest comments and reacts through the listener; the owner comments and resolves it in the app.
  const state = await w.viewer(`/s-api/${shareId}/engage/state`)
  const vid = (state.headers['set-cookie'] ?? []).map((c) => c.split(';')[0]!).find((c) => c.startsWith('frs_vid='))!
  const comment = await w.viewer(`/s-api/${shareId}/engage/comments`, 'POST', { text: 'Nice step, @owner', atMs: 4000 }, vid)
  expect(comment.status).toBe(201)
  expect((await w.viewer(`/s-api/${shareId}/engage/reactions`, 'POST', { kind: 'clap', atMs: 5000 }, vid)).status).toBe(201)
  expect((await w.owner(`/api/engage/rec/${REC}/comments/${comment.body.id}`, 'PATCH', { resolved: true })).status).toBe(200)
  // The owner's own play in the app.
  for (const p of [{ type: 'start', positionMs: 0 }, { type: 'complete', positionMs: 20_000 }]) expect((await w.owner(`/api/engage/rec/${REC}/plays`, 'POST', { ...p, viewId: 'own-view-1' })).status).toBe(201)
  // The library: a folder, a tag, a space.
  const lib = new LibraryStore(w.app.features.library, w.dataDir)
  const folder = await lib.createFolder('Sales calls')
  await lib.place([REC], { folderId: folder.id, mode: 'move' })
  await lib.tag([REC], ['onboarding', 'q4'])
  await lib.pinTag('q4', true)
  const space = await lib.createSpace({ name: 'Team', visibility: 'open', kind: 'local' })
  await lib.place([REC], { spaceId: space.id, mode: 'add' })
}, 60_000)
afterAll(async () => w?.close())

const facts = () => collectFacts({ library: w.app.features.library, dataDir: w.dataDir, now: NOW })

describe('the schema', () => {
  it('is versioned, documented column by column, and every row has exactly the columns of its table', async () => {
    expect(schemaDoc().version).toBe(SCHEMA_VERSION)
    for (const t of TABLES) {
      expect(t.description.length, t.name).toBeGreaterThan(10)
      for (const c of t.columns) expect(c.description.length, `${t.name}.${c.name}`).toBeGreaterThan(3)
      for (const k of t.key) expect(t.columns.map((c) => c.name), `${t.name} key ${k}`).toContain(k)
      if (t.kind === 'fact') expect(t.columns.map((c) => c.name)).toContain('updated_at')
    }
    const tables = await facts()
    for (const spec of TABLES) {
      for (const row of tables[spec.name] ?? []) expect(Object.keys(row).sort(), spec.name).toEqual(spec.columns.map((c) => c.name).sort())
    }
    expect(() => tableSpec('nope')).toThrow(/no table nope/)
  })
})

describe('facts from real share and engage data', () => {
  it('fact_views: one row per visit with viewer, percent, watch time, speed, quality, CTA clicks and downloads', async () => {
    const views = (await facts())['fact_views']!
    const shared = views.filter((r) => r['source'] === 'share')
    expect(shared.map((r) => r['view_id']).sort()).toEqual(['visit-aaaa-0001', 'visit-bbbb-0002', 'visit-cccc-0003'])
    const a = shared.find((r) => r['view_id'] === 'visit-aaaa-0001')!
    expect(a).toMatchObject({
      recording_id: REC, share_id: shareId, source: 'share', is_owner: false, duration_ms: 20_000, percent: 100, watched_ms: 20_000,
      plays: 1, seeks: 1, speed: 1.5, quality: 720, cta_clicks: 1, downloads: 1, completed: true, qualified: true,
    })
    expect(a['viewer_id']).toBe(viewerIdFor({ id: 'visit-aaaa-0001' }))
    const b = shared.find((r) => r['view_id'] === 'visit-bbbb-0002')!
    expect(b).toMatchObject({ percent: 10, watched_ms: 2000, speed: 1, quality: null, completed: false, qualified: false })
    const c = shared.find((r) => r['view_id'] === 'visit-cccc-0003')!
    expect(c).toMatchObject({ percent: 80, watched_ms: 16_000, completed: false, qualified: true })
    expect(String(a['started_at'])).toMatch(/^\d{4}-\d\d-\d\dT.*Z$/)
    expect(String(a['updated_at']) >= String(a['started_at'])).toBe(true)
  })

  it('agrees with Insights: qualified views, completions and CTA clicks add up to what engage reports', async () => {
    const views = (await facts())['fact_views']!.filter((r) => r['is_owner'] === false)
    const ins = (await w.owner(`/api/engage/rec/${REC}/insights`)).body
    expect(views.filter((r) => r['qualified']).length).toBe(ins.views)
    expect(views.filter((r) => r['qualified'] && r['completed']).length / ins.views).toBeCloseTo(ins.completionRate, 2)
    expect(views.reduce((n, r) => n + Number(r['cta_clicks']), 0)).toBe(ins.ctaClicks)
    const mean = views.filter((r) => r['qualified']).reduce((n, r) => n + Number(r['watched_ms']), 0) / ins.views
    expect(Math.round(mean)).toBe(ins.avgWatchMs)
  })

  it('the owner\'s own play is a local view marked is_owner', async () => {
    const own = (await facts())['fact_views']!.filter((r) => r['source'] === 'local')
    expect(own).toHaveLength(1)
    expect(own[0]).toMatchObject({ view_id: 'own-view-1', viewer_id: 'owner', viewer_name: 'You', is_owner: true, completed: true, qualified: true, share_id: null })
  })

  it('fact_cta_clicks and fact_downloads carry the event, the view and the share', async () => {
    const t = await facts()
    expect(t['fact_cta_clicks']).toHaveLength(1)
    expect(t['fact_cta_clicks']![0]).toMatchObject({ recording_id: REC, view_id: 'visit-aaaa-0001', share_id: shareId, label: '=Book a call', at_ms: 12_000 })
    expect(String(t['fact_cta_clicks']![0]!['event_id'])).toMatch(/^[a-f0-9]{24}$/)
    expect(t['fact_downloads']).toHaveLength(1)
    expect(t['fact_downloads']![0]).toMatchObject({ view_id: 'visit-aaaa-0001', share_id: shareId })
  })

  it('fact_comments and fact_reactions come from engage, with the resolved state', async () => {
    const t = await facts()
    expect(t['fact_comments']).toHaveLength(1)
    expect(t['fact_comments']![0]).toMatchObject({ recording_id: REC, body: 'Nice step, @owner', at_ms: 4000, resolved: true, parent_id: null, has_recorded_reply: false })
    expect(String(t['fact_comments']![0]!['updated_at']) >= String(t['fact_comments']![0]!['created_at'])).toBe(true)
    expect(t['fact_comments']![0]!['resolved_at']).not.toBeNull()
    expect(t['fact_reactions']).toHaveLength(1)
    expect(t['fact_reactions']![0]).toMatchObject({ recording_id: REC, kind: 'clap', at_ms: 5000 })
  })

  it('fact_activity holds the workspace log, with the recording id when the target is one', async () => {
    const act = (await facts())['fact_activity']!
    expect(act.length).toBeGreaterThan(0)
    expect(act.some((a) => a['action'] === 'shared' && a['recording_id'] === REC)).toBe(true)
  })
})

describe('dimensions', () => {
  it('describe recordings, people, spaces, tags and shares, and join to the facts', async () => {
    const t = await facts()
    const rec = t['dim_recordings']!.find((r) => r['recording_id'] === REC)!
    expect(rec).toMatchObject({ title: 'Alpha, "quoted" tour', duration_ms: 20_000, source: 'person', mode: 'camera', folder_name: 'Sales calls', tags: 'onboarding;q4', share_id: shareId })
    expect(String(rec['spaces'])).toContain('team')
    expect(t['dim_tags']!.map((x) => [x['tag'], x['recordings'], x['pinned']])).toEqual([['onboarding', 1, false], ['q4', 1, true]])
    expect(t['dim_recording_tags']).toEqual([{ recording_id: REC, tag: 'onboarding' }, { recording_id: REC, tag: 'q4' }])
    expect(t['dim_recording_spaces']).toEqual([{ recording_id: REC, space_id: 'team' }])
    expect(t['dim_spaces']![0]).toMatchObject({ space_id: 'team', name: 'Team', visibility: 'open', kind: 'local', archived: false })
    expect(t['dim_shares']![0]).toMatchObject({ share_id: shareId, recording_id: REC, privacy: 'link', download: true })
    const people = new Set(t['dim_people']!.map((p) => p['person_id']))
    expect(people.has('owner')).toBe(true)
    expect(people.has(String(t['fact_comments']![0]!['author_id']))).toBe(true)
    const ids = new Set(t['dim_recordings']!.map((r) => r['recording_id']))
    for (const r of t['fact_views']!) expect(ids.has(r['recording_id'])).toBe(true)
  })
})
