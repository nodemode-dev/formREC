/** The workspace feature's server side: profiles, the policy reader, people, the activity log, retention (with a fake clock), routes and MCP tools. */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises'
import path from 'node:path'
import type { AddressInfo } from 'node:net'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { createApp, type App } from '../src/app.js'
import { buildServer } from '../src/mcp/server.js'
import { Library } from '../src/store/library.js'
import {
  branding, clampExpiry, DEFAULT_POLICY, gatedEmailAllowed, mayCreateLink, passcodeAllowed, policy, PolicySchema, setPolicy,
} from '../src/features/workspace/policy.js'
import { activeDataDir, addProfile, forgetProfile, homeOf, moveRecordings, profilesView, switchProfile } from '../src/features/workspace/profiles.js'
import { activityCsv, csvField, logActivity, readActivity } from '../src/features/workspace/activity.js'
import { addPeople, deletePerson, knownEmail, parseContacts, updatePerson } from '../src/features/workspace/people.js'
import { DAY_MS, listTrash, planSweep, recordingState, restoreRecording, sweep } from '../src/features/workspace/retention.js'
import { scheduleSweeps } from '../src/features/workspace/index.js'
import { LibraryStore } from '../src/features/library/store.js'
import { insights, usage } from '../src/features/workspace/insights.js'
import { tempDir } from './helpers.js'

function rec(id: string, createdAt: string, title = id) {
  return { formrec: 1 as const, id, title, summary: '', source: 'person' as const, createdAt, durationMs: 60_000, chapters: [] }
}

describe('policy reader', () => {
  it('returns the defaults with no file and with a broken one, and merges changes', async () => {
    const dir = await tempDir()
    expect(await policy(dir)).toEqual(DEFAULT_POLICY)
    await mkdir(path.join(dir, 'workspace'), { recursive: true })
    await writeFile(path.join(dir, 'workspace', 'policy.json'), '{"networkLinks": 7')
    expect(await policy(dir)).toEqual(DEFAULT_POLICY)
    const { policy: next, changed } = await setPolicy(dir, { networkLinks: 'owner', limits: { maxRecordings: 3 }, retention: { folders: { work: { action: 'trash', days: 30 } } } })
    expect(next.networkLinks).toBe('owner')
    expect(next.limits).toEqual({ maxBytes: null, maxRecordings: 3, maxDurationMinutes: null })
    expect(changed.sort()).toEqual(['limits', 'networkLinks', 'retention'])
    expect((await policy(dir)).retention.folders.work).toEqual({ action: 'trash', days: 30 })
    await setPolicy(dir, { retention: { folders: { work: null } } })
    expect((await policy(dir)).retention.folders).toEqual({})
    expect(PolicySchema.parse(JSON.parse(await readFile(path.join(dir, 'workspace', 'policy.json'), 'utf8'))).networkLinks).toBe('owner')
    expect(((await stat(path.join(dir, 'workspace', 'policy.json'))).mode & 0o777).toString(8)).toBe('600')
    await expect(setPolicy(dir, { linkExpiryDefaultDays: 30, linkExpiryMaxDays: 7 })).rejects.toThrow(/longer than the maximum/)
    await expect(setPolicy(dir, { allowedDomains: ['not a domain'] })).rejects.toThrow()
    expect((await branding(dir)).hideFormrec).toBe(false)
  })

  it('decides links, expiry, passcodes and gated emails', () => {
    const p = PolicySchema.parse({ networkLinks: 'groups', networkLinkGroups: ['sales'], linkExpiryDefaultDays: 7, linkExpiryMaxDays: 30, requirePasscode: true, gatedAccess: 'domains', allowedDomains: ['example.com'] })
    expect(mayCreateLink(p, 'private', { kind: 'agent' }).ok).toBe(true)
    expect(mayCreateLink(p, 'network', { kind: 'owner' }).ok).toBe(true)
    expect(mayCreateLink(p, 'network', { kind: 'agent' }).ok).toBe(false)
    expect(mayCreateLink(p, 'network', { kind: 'person', groups: ['sales'] }).ok).toBe(true)
    expect(mayCreateLink({ ...p, networkLinks: 'nobody' }, 'network', { kind: 'owner' }).ok).toBe(false)
    expect(clampExpiry(p, undefined)).toBe(7)
    expect(clampExpiry(p, 90)).toBe(30)
    expect(clampExpiry(p, null)).toBe(30)
    expect(clampExpiry(DEFAULT_POLICY, null)).toBeNull()
    expect(passcodeAllowed(p, undefined).ok).toBe(false)
    expect(passcodeAllowed(p, '12345').ok).toBe(false)
    expect(passcodeAllowed(p, '123456').ok).toBe(true)
    const known = (e: string): boolean => e === 'ann@else.org'
    expect(gatedEmailAllowed(p, 'Ann@Else.org', known)).toBe(true)
    expect(gatedEmailAllowed(p, 'bob@example.com', known)).toBe(true)
    expect(gatedEmailAllowed(p, 'bob@evil.com', known)).toBe(false)
    expect(gatedEmailAllowed({ ...p, gatedAccess: 'people' }, 'bob@example.com', known)).toBe(false)
    expect(gatedEmailAllowed(p, 'example.com', known)).toBe(false)
  })
})

describe('profiles', () => {
  it('lists, adds, switches, remembers the active one and finds the list from any profile', async () => {
    const home = await tempDir()
    const first = await profilesView(home)
    expect(first.profiles).toHaveLength(1)
    expect(first.profiles[0]).toMatchObject({ id: 'personal', current: true, active: true })
    const work = await addProfile(home, { name: 'Client work' })
    expect(work.id).toBe('client-work')
    expect(work.dir).toBe(path.join(home, 'profiles', 'client-work'))
    expect(((await stat(work.dir)).mode & 0o777).toString(8)).toBe('700')
    await expect(addProfile(home, { name: 'x', dir: 'relative/path' })).rejects.toThrow(/absolute/)
    await expect(addProfile(home, { name: 'again', dir: work.dir })).rejects.toThrow(/already a profile/)
    expect(await homeOf(work.dir)).toBe(path.resolve(home))
    expect(await activeDataDir(home)).toBe(home)
    const switched = await switchProfile(home, 'client-work')
    expect(switched.restart).toBe(true)
    expect(await activeDataDir(home)).toBe(work.dir)
    expect(await activeDataDir(work.dir)).toBe(work.dir)
    const seen = await profilesView(work.dir)
    expect(seen.current).toBe('client-work')
    expect(seen.active).toBe('client-work')
    await expect(forgetProfile(home, 'client-work')).rejects.toThrow(/switch to another/)
    await expect(forgetProfile(home, 'personal')).rejects.toThrow(/home profile/)
    await switchProfile(work.dir, 'personal')
    await forgetProfile(home, 'client-work')
    expect((await profilesView(home)).profiles.map((p) => p.id)).toEqual(['personal'])
    expect(await stat(work.dir).then(() => true)).toBe(true)
  })

  it('moves recordings to another profile without ever overwriting', async () => {
    const home = await tempDir()
    const lib = new Library(home)
    await lib.save(rec('one', '2026-01-01T00:00:00.000Z'))
    await lib.save(rec('two', '2026-01-01T00:00:00.000Z'))
    const other = await addProfile(home, { name: 'Other' })
    await new Library(other.dir).save(rec('two', '2026-02-01T00:00:00.000Z', 'theirs'))
    const result = await moveRecordings(home, ['one', 'two', '../x', 'none'], 'other')
    expect(result.moved).toEqual(['one'])
    expect(result.skipped.map((s) => s.id)).toEqual(['two', '../x', 'none'])
    expect(await lib.exists('one')).toBe(false)
    expect((await new Library(other.dir).get('one'))?.title).toBe('one')
    expect((await new Library(other.dir).get('two'))?.title).toBe('theirs')
  })
})

describe('people', () => {
  it('imports CSV and vCard, gates emails, and deletes only after deactivation with the email typed', async () => {
    const dir = await tempDir()
    const csv = parseContacts('First Name,Last Name,E-mail Address\nAnn,Lee,ann@example.com\n"Bo, Jr",,BO@EXAMPLE.COM\nNo,Mail,\n', 'csv')
    expect(csv.contacts).toEqual([{ name: 'Ann Lee', email: 'ann@example.com' }, { name: 'Bo, Jr', email: 'bo@example.com' }])
    expect(csv.rejected).toBe(1)
    const vcf = parseContacts('BEGIN:VCARD\r\nVERSION:3.0\r\nFN:Cy\r\n Ng\r\nEMAIL;TYPE=work:cy@example.org\r\nEND:VCARD\r\nBEGIN:VCARD\r\nFN:Nobody\r\nEND:VCARD\r\n', 'vcard')
    expect(vcf.contacts).toEqual([{ name: 'CyNg', email: 'cy@example.org' }])
    expect(vcf.rejected).toBe(1)
    const { added, skipped } = await addPeople(dir, [...csv.contacts, ...vcf.contacts, { name: 'Dup', email: 'ann@example.com' }])
    expect(added).toHaveLength(3)
    expect(skipped).toEqual(['ann@example.com'])
    const known = await knownEmail(dir)
    expect(known('ANN@example.com')).toBe(true)
    const ann = added[0]!
    await expect(deletePerson(dir, ann.id, ann.email)).rejects.toThrow(/deactivate/)
    await updatePerson(dir, ann.id, { active: false })
    expect((await knownEmail(dir))('ann@example.com')).toBe(false)
    await expect(deletePerson(dir, ann.id, 'wrong@example.com')).rejects.toThrow(/confirm/)
    await deletePerson(dir, ann.id, 'ANN@example.com')
  })
})

describe('activity log', () => {
  it('appends lines, filters newest first, and exports CSV that a spreadsheet cannot run', async () => {
    const dir = await tempDir()
    await logActivity(dir, { actor: 'owner', action: 'saved', target: 'a' }, new Date('2026-01-01T00:00:00Z'))
    await logActivity(dir, { actor: 'agent', action: 'shared', target: 'a', detail: '=HYPERLINK("x")' }, new Date('2026-02-01T00:00:00Z'))
    expect(await logActivity(dir, { actor: 'owner', action: 'BAD ACTION' })).toBeUndefined()
    await writeFile(path.join(dir, 'workspace', 'activity.jsonl'), 'not json\n', { flag: 'a' })
    await logActivity(dir, { actor: 'owner', action: 'saved', target: 'b' }, new Date('2026-03-01T00:00:00Z'))
    const all = await readActivity(dir)
    expect(all.entries.map((e) => e.target)).toEqual(['b', 'a', 'a'])
    expect((await readActivity(dir, { action: 'saved' })).total).toBe(2)
    expect((await readActivity(dir, { since: '2026-02-01' })).total).toBe(2)
    const text = await readFile(path.join(dir, 'workspace', 'activity.jsonl'), 'utf8')
    expect(text.split('\n').filter(Boolean)).toHaveLength(4)
    const csv = activityCsv(all.entries)
    expect(csv.split('\r\n')[0]).toBe('at,actor,action,target,detail')
    expect(csv).toContain(`"'=HYPERLINK(""x"")"`)
    expect(csvField('-1')).toBe(`"'-1"`)
  })
})

describe('retention sweep', () => {
  it('archives or trashes by age on a fake clock, folder rules first, and restores', async () => {
    const dir = await tempDir()
    const lib = new Library(dir)
    await lib.save(rec('old', '2026-01-01T00:00:00.000Z'))
    await lib.save(rec('new', '2026-03-25T00:00:00.000Z'))
    await lib.save(rec('kept', '2026-01-01T00:00:00.000Z'))
    // The folder comes from the library's own organisation (its store), not a sidecar.
    const store = new LibraryStore(lib, dir)
    const keepers = await store.createFolder('Keepers')
    await store.place(['kept'], { folderId: keepers.id, mode: 'move' })
    const now = new Date('2026-04-01T00:00:00.000Z')
    expect(await planSweep(lib, dir, now)).toEqual([])
    await setPolicy(dir, { retention: { library: { action: 'archive', days: 30 }, folders: { [keepers.id]: { action: 'keep', days: 1 } } } })
    const plan = await planSweep(lib, dir, now)
    expect(plan.map((p) => [p.id, p.action])).toEqual([['old', 'archive']])
    await sweep(lib, dir, now)
    expect((await recordingState(lib, 'old')).archivedAt).toBe(now.toISOString())
    // The library's Archive tab reads the same mark.
    expect((await store.org()).placements['old']?.archivedAt).toBe(now.toISOString())
    expect(await planSweep(lib, dir, now)).toEqual([])
    await setPolicy(dir, { retention: { library: { action: 'trash', days: 60 } } })
    expect(await planSweep(lib, dir, now)).toHaveLength(1)
    const later = new Date(now.getTime() + 10 * DAY_MS)
    expect((await sweep(lib, dir, later)).map((p) => p.id)).toEqual(['old'])
    expect(await lib.exists('old')).toBe(false)
    expect(await lib.exists('kept')).toBe(true)
    // One Trash index: the library's Trash tab lists it, and so does the workspace's view of it.
    expect((await store.trashList()).map((t) => t.recording.id)).toEqual(['old'])
    expect((await listTrash(lib, dir)).map((i) => i.id)).toEqual(['old'])
    const log = await readActivity(dir)
    expect(log.entries.map((e) => [e.action, e.actor])).toEqual([['retention-trashed', 'system'], ['retention-archived', 'system']])
    // Restoring from the library's Trash clears the workspace's view too (nothing left behind in another index).
    await store.restore(['old'])
    expect(await lib.exists('old')).toBe(true)
    expect(await listTrash(lib, dir)).toEqual([])
    await sweep(lib, dir, later)
    await restoreRecording(lib, dir, 'old')
    expect((await store.trashList())).toEqual([])
    expect((await readActivity(dir, { action: 'restored' })).total).toBe(2)
  })

  it('schedules a first sweep and a daily one on the timers it is given', () => {
    const calls: [string, number][] = []
    const fake = {
      setTimeout: ((fn: () => void, ms: number) => { calls.push(['once', ms]); return { unref() {} } }) as unknown as typeof setTimeout,
      setInterval: ((fn: () => void, ms: number) => { calls.push(['daily', ms]); return { unref() {} } }) as unknown as typeof setInterval,
    }
    scheduleSweeps(new Library('/nonexistent'), '/nonexistent', () => new Date(0), fake)
    expect(calls).toEqual([['once', 5000], ['daily', DAY_MS]])
  })
})

describe('insights and usage', () => {
  it('counts recordings per month and warns near a limit', async () => {
    const dir = await tempDir()
    const lib = new Library(dir)
    await lib.save(rec('a', '2026-01-03T00:00:00.000Z'))
    await lib.save(rec('b', '2026-01-09T00:00:00.000Z'))
    await lib.save(rec('c', '2026-02-09T00:00:00.000Z'))
    const ins = await insights(lib, dir, new Date('2026-03-01T00:00:00Z'))
    expect(ins.recordings).toBe(3)
    expect(ins.perMonth).toEqual([{ month: '2026-01', count: 2 }, { month: '2026-02', count: 1 }])
    expect(ins.profiles[0]!.recordings).toBe(3)
    expect(ins.largest).toHaveLength(3)
    expect((await usage(lib, dir)).state).toBe('ok')
    await setPolicy(dir, { limits: { maxRecordings: 3 } })
    expect((await usage(lib, dir)).state).toBe('near')
    await setPolicy(dir, { limits: { maxRecordings: 2 } })
    expect((await usage(lib, dir)).state).toBe('over')
  })
})

describe('routes and MCP', () => {
  const TOKEN = 'w'.repeat(40)
  let app: App
  let base: string
  let dir: string
  beforeAll(async () => {
    dir = await tempDir()
    app = createApp({ dataDir: dir, token: TOKEN, guestPort: 0, guestHost: '127.0.0.1', addresses: () => ['127.0.0.1'] })
    await new Promise<void>((r) => app.server.listen(0, '127.0.0.1', r))
    base = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`
  })
  afterAll(async () => { await app?.close() })
  const call = async (p: string, method = 'GET', body?: unknown, raw?: Buffer): Promise<{ status: number; json: any; text: string }> => {
    const res = await fetch(`${base}/api/workspace/${p}`, {
      method,
      headers: { Authorization: `Bearer ${TOKEN}`, ...(body ? { 'Content-Type': 'application/json' } : {}) },
      body: raw ?? (body ? JSON.stringify(body) : undefined),
    })
    const text = await res.text()
    let json: unknown
    try { json = JSON.parse(text) } catch { json = undefined }
    return { status: res.status, json, text }
  }

  it('needs the token', async () => {
    expect((await fetch(`${base}/api/workspace/policy`)).status).toBe(401)
  })

  it('answers profiles, people, policy, branding, activity, insights and privacy', async () => {
    expect((await call('profiles')).json.current).toBe('personal')
    const added = await call('profiles', 'POST', { name: 'Team' })
    expect(added.status).toBe(201)
    expect((await call('profiles/team/switch', 'POST')).json.restart).toBe(true)
    expect((await call('profiles/nope/switch', 'POST')).status).toBe(404)
    expect((await call('people', 'POST', { name: 'Ann', email: 'ann@example.com' })).status).toBe(201)
    expect((await call('people', 'POST', { name: 'Ann', email: 'ann@example.com' })).status).toBe(409)
    expect((await call('people/import', 'POST', { format: 'csv', text: 'name,email\nBo,bo@example.com\n' })).json).toEqual({ added: 1, skipped: 0, rejected: 0 })
    expect((await call('groups', 'POST', { name: 'Sales' })).json.id).toBe('sales')
    expect((await call('policy', 'PATCH', { downloads: false, bogus: 1 })).status).toBe(400)
    expect((await call('policy', 'PATCH', { downloads: false })).json.downloads).toBe(false)
    expect((await call('branding', 'PATCH', { accent: '#112233', hideFormrec: true })).json.accent).toBe('#112233')
    expect((await call('branding', 'PATCH', { accent: 'red' })).status).toBe(400)
    expect((await call('branding/logo', 'PUT', undefined, Buffer.from('<svg/>'))).status).toBe(415)
    const png = Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d4944415478da63f8ffff3f0005fe02fea7d6a4e30000000049454e44ae426082', 'hex')
    expect((await call('branding/logo', 'PUT', undefined, png)).json.kind).toBe('png')
    const logo = await fetch(`${base}/api/workspace/branding/logo`, { headers: { Authorization: `Bearer ${TOKEN}` } })
    expect(logo.headers.get('content-type')).toBe('image/png')
    expect((await call('account', 'PATCH', { name: 'Mac', email: 'mac@example.com' })).json.name).toBe('Mac')
    expect((await call('account/avatar', 'PUT', undefined, png)).json.kind).toBe('png')
    expect((await call('account')).json).toMatchObject({ name: 'Mac', email: 'mac@example.com', avatar: 'png' })
    const avatar = await fetch(`${base}/api/workspace/account/avatar`, { headers: { Authorization: `Bearer ${TOKEN}` } })
    expect(avatar.headers.get('content-type')).toBe('image/png')
    expect((await call('account/avatar', 'DELETE')).json).toEqual({ ok: true })
    expect((await call('account')).json.avatar).toBeNull()
    await app.features.library.save(rec('one', '2026-01-01T00:00:00.000Z'))
    expect((await call('archive/one', 'POST', { archived: true })).json.archivedAt).toBeTruthy()
    expect((await call('archive/Bad_Id', 'POST', { archived: true })).status).toBe(400)
    const log = await call('activity?limit=50')
    const actions = log.json.entries.map((e: { action: string }) => e.action)
    expect(actions).toEqual(expect.arrayContaining(['profile-added', 'profile-switched', 'person-added', 'people-imported', 'policy-changed', 'branding-changed', 'saved', 'archived']))
    const csv = await call('activity.csv')
    expect(csv.text.startsWith('at,actor,action,target,detail')).toBe(true)
    const ins = await call('insights')
    expect(ins.json.recordings).toBe(1)
    expect(ins.json.usage.state).toBe('ok')
    expect((await call('retention')).json.plan).toEqual([])
    expect((await call('trash')).json.items).toEqual([])
    const priv = await call('privacy')
    expect(priv.json.folderMode).toBe('0700')
    expect(priv.json.loose).toEqual([])
    expect((await call('nothing-here')).status).toBe(404)
  })

  it('gives agents profiles, switch, activity, policy get and set, and insights', async () => {
    const [a, b] = InMemoryTransport.createLinkedPair()
    await buildServer({ library: new Library(dir) }, '0.4.0').connect(a)
    const client = new Client({ name: 'test', version: '1' })
    await client.connect(b)
    const { tools } = await client.listTools()
    const mine = tools.filter((t) => ['formrec_profiles', 'formrec_profile_switch', 'formrec_activity', 'formrec_policy_get', 'formrec_policy_set', 'formrec_library_insights'].includes(t.name))
    expect(mine).toHaveLength(6)
    for (const t of mine) expect(t.annotations?.readOnlyHint).toBeTypeOf('boolean')
    const text = (r: unknown): string => ((r as { content: { text: string }[] }).content[0]!.text)
    const profiles = JSON.parse(text(await client.callTool({ name: 'formrec_profiles', arguments: {} })))
    expect(profiles.readingNow).toBe(path.resolve(dir))
    expect(profiles.profiles.find((p: { id: string }) => p.id === 'team').connect).toContain('FORMREC_DATA=')
    const sw = JSON.parse(text(await client.callTool({ name: 'formrec_profile_switch', arguments: { id: 'personal' } })))
    expect(sw.active).toBe('personal')
    const set = JSON.parse(text(await client.callTool({ name: 'formrec_policy_set', arguments: { patch: { requirePasscode: true } } })))
    expect(set.changed).toEqual(['requirePasscode'])
    expect(JSON.parse(text(await client.callTool({ name: 'formrec_policy_get', arguments: {} }))).policy.requirePasscode).toBe(true)
    const log = JSON.parse(text(await client.callTool({ name: 'formrec_activity', arguments: { action: 'policy-changed' } })))
    expect(log.entries[0].actor).toBe('agent')
    expect(JSON.parse(text(await client.callTool({ name: 'formrec_library_insights', arguments: {} }))).recordings).toBe(1)
    const bad = await client.callTool({ name: 'formrec_profile_switch', arguments: { id: 'none' } })
    expect(bad.isError).toBe(true)
  })
})
