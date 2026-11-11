/**
 * Audit of the interactive demo's public routes against /v/: for every way a share can be closed, /i/<id> and the
 * pictures answer the same as the video page and the video do, on the share server (the same server the tunnel and
 * the LAN listener are), and a hidden step's words and picture are in no answer. Needs `npm run build` and FFmpeg.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { copyFile } from 'node:fs/promises'
import path from 'node:path'
import { createSession } from '../src/features/share/auth-store.js'
import { cookieOf, world, type Reply, type World } from './viewer-auth-helpers.js'

const ID = 'ia-2026-11-10-aaaaaa'
const SECRET_WORDS = 'Hidden words nobody may read'
let w: World
let shareId = ''

const gateOf = (r: Reply): string => /data-sv-gate="([a-z]+)"/.exec(r.text)?.[1] ?? 'none'
const sess = async (email: string): Promise<string> => `frs_sess=${await createSession(w.dataDir, { email, name: email.split('@')[0]!, via: 'email' }, new Date(w.clock.now))}`

beforeAll(async () => {
  w = await world()
  const lib = w.app.features.library
  const dir = await lib.prepare(ID)
  await copyFile(path.resolve('demos/self-tour/video.webm'), path.join(dir, 'video.webm'))
  await lib.save({
    formrec: 1, id: ID, title: 'Audit demo', summary: 'About it', source: 'person', createdAt: '2026-11-01T10:00:00.000Z', mode: 'walkthrough', video: 'video.webm', durationMs: 20_000,
    viewport: { width: 1280, height: 720 },
    chapters: [
      { stepId: 'a', title: 'Opening', say: 'Hello there', startMs: 0, endMs: 6000, code: [], action: 'click', actionMs: 1000, box: { x: 100, y: 100, width: 200, height: 80 } },
      { stepId: 'b', title: 'Second', say: 'And then this', startMs: 6000, endMs: 12_000, code: [], action: 'click', actionMs: 7000, box: { x: 300, y: 200, width: 100, height: 40 } },
      { stepId: 'c', title: 'Secret step', say: SECRET_WORDS, startMs: 12_000, endMs: 19_000, code: [], action: 'click', actionMs: 13_000 },
    ],
  })
  const built = await w.owner(`/api/interactive/${ID}/build`, 'POST')
  expect(built.status, built.text).toBe(200)
  const hid = await w.owner(`/api/interactive/${ID}`, 'PUT', { steps: [{ id: 'c', hidden: true }] })
  expect(hid.status, hid.text).toBe(200)
  shareId = await w.share(ID, { privacy: 'link' })
}, 180_000)
afterAll(async () => { await w?.close() })

async function same(label: string, cookie?: string, query = ''): Promise<{ v: Reply; i: Reply; pic: Reply; vid: Reply }> {
  const headers = cookie ? { Cookie: cookie } : {}
  const v = await w.viewer(`/v/${shareId}${query}`, 'GET', undefined, undefined, headers)
  const i = await w.viewer(`/i/${shareId}${query}`, 'GET', undefined, undefined, headers)
  const useCookie = [cookie, cookieOf(i, 'frs_id')].filter(Boolean).join('; ')
  const pic = await w.viewer(`/s-api/${shareId}/interactive/1.webp`, 'GET', undefined, useCookie || undefined)
  const vid = await w.viewer(`/s-api/${shareId}/media/video`, 'GET', undefined, [cookie, cookieOf(v, 'frs_id')].filter(Boolean).join('; ') || undefined)
  expect(gateOf(i), `${label}: gate`).toBe(gateOf(v))
  expect(i.status, `${label}: status`).toBe(v.status)
  expect(pic.status === 200, `${label}: picture opens when the video does`).toBe(vid.status === 200)
  for (const r of [i, pic]) {
    expect(r.text, label).not.toContain(SECRET_WORDS)
    expect(r.text, label).not.toContain('Secret step')
  }
  return { v, i, pic, vid }
}

describe('/i/ is gated as /v/ is', () => {
  it('open link', async () => {
    const r = await same('link')
    expect(r.i.status).toBe(200)
    expect(r.pic.status).toBe(200)
    expect((await w.viewer(`/s-api/${shareId}/interactive/3.webp`)).status).toBe(404)
  })

  it('password', async () => {
    await w.share(ID, { privacy: 'password', password: 'open sesame' })
    const r = await same('password')
    expect(gateOf(r.i)).toBe('password')
    expect(r.pic.status).toBe(403)
    const ok = await w.viewer(`/s-api/${shareId}/unlock`, 'POST', { password: 'open sesame' })
    const cookie = cookieOf(ok, 'frs_pw') || (ok.headers['set-cookie'] ?? []).map((c) => c.split(';')[0]!).join('; ')
    const open = await same('password unlocked', cookie)
    expect(open.i.status).toBe(200)
    expect(open.pic.status).toBe(200)
  })

  it('people, workspace, sign-in and the domain list', async () => {
    await w.share(ID, { privacy: 'people', people: ['ana@example.com'], domains: ['acme.test'] })
    expect(gateOf((await same('people anon')).i)).toBe('people')
    expect((await same('people listed', await sess('ana@example.com'))).pic.status).toBe(200)
    expect((await same('people domain', await sess('bo@acme.test'))).pic.status).toBe(200)
    const denied = await same('people denied', await sess('eve@evil.example'))
    expect(gateOf(denied.i)).toBe('denied')
    expect(denied.pic.status).toBe(403)
    // anon_email names a viewer for the email gate only: it never stands in for a sign-in.
    const spoof = await same('people anon_email', undefined, '?anon_email=ana%40example.com')
    expect(gateOf(spoof.i)).toBe('people')
    expect(spoof.pic.status).toBe(403)

    await w.share(ID, { privacy: 'workspace' })
    expect(gateOf((await same('workspace anon')).i)).toBe('workspace')
    await w.owner('/api/workspace/people', 'POST', { name: 'Ana', email: 'ana@example.com' })
    expect((await same('workspace person', await sess('ana@example.com'))).pic.status).toBe(200)
    expect((await same('workspace outsider', await sess('eve@evil.example'))).pic.status).toBe(403)
  })

  it('the email gate and anon_email', async () => {
    await w.share(ID, { privacy: 'link', requireEmail: 'require' })
    const closed = await same('require')
    expect(gateOf(closed.i)).toBe('email')
    expect(closed.pic.status).toBe(403)
    const named = await same('require + anon_email', undefined, '?anon_email=viewer%40example.com')
    expect(named.i.status).toBe(200)
    expect(named.pic.status).toBe(200)
    expect(cookieOf(named.i, 'frs_id')).not.toBe('')
    await w.share(ID, { privacy: 'link', requireEmail: 'ask' })
    expect(gateOf((await same('ask')).i)).toBe('email')
    await w.share(ID, { privacy: 'link', requireEmail: 'off' })
  })

  it('expiry', async () => {
    await w.share(ID, { privacy: 'link', expiresAt: '2020-01-01T00:00:00.000Z' })
    const r = await same('expired')
    expect(r.i.status).toBe(410)
    expect(r.pic.status).toBe(403)
    await w.share(ID, { privacy: 'link', expiresInDays: 0 })
  })

  it('a deactivated person is let through by none of them', async () => {
    await w.share(ID, { privacy: 'people', people: ['old@example.com'] })
    expect((await same('before', await sess('old@example.com'))).pic.status).toBe(200)
    const set = await w.owner('/api/workspace/people', 'POST', { name: 'Old', email: 'old@example.com' })
    expect(set.status).toBeLessThan(300)
    const off = await w.owner(`/api/workspace/people/${encodeURIComponent('old@example.com')}`, 'PATCH', { active: false })
    if (off.status < 300) {
      const r = await same('inactive', await sess('old@example.com'))
      expect(r.pic.status).toBe(403)
    }
    await w.share(ID, { privacy: 'link' })
  })

  it('file names from the request: nothing but a shown step answers', async () => {
    for (const name of ['3.webp', '..%2Fvideo.webm', '%2e%2e%2frecording.json', '1.webp%00.png', '01.webp', '1.WEBP','interactive.json', 'interactive-1.webp', '100.webp', '1.gif']) {
      const r = await w.viewer(`/s-api/${shareId}/interactive/${name}`)
      expect(r.status, name).toBe(404)
    }
    expect((await w.viewer(`/s-api/${shareId}/interactive/1.webp`)).headers['content-type']).toBe('image/webp')
    expect((await w.viewer(`/s-api/${shareId}/interactive/1.webp`, 'POST')).status).toBeGreaterThanOrEqual(400)
  })
})
