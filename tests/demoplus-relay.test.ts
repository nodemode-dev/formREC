/**
 * Demo events through the relay (the builder did not run them): a demo of a recording is published to a relay, a
 * viewer there walks it, forged events (a hidden step, a step of another share, a flood) are refused or capped on the
 * relay as on the LAN, the relay's copy holds no word of a hidden step (title, words, picture, translation), `?lang=`
 * with hostile values opens the original, and the events come home with the sync so the owner's insights count them.
 * Needs `npm run build` and FFmpeg.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { readFile, readdir } from 'node:fs/promises'
import path from 'node:path'
import { writeTranscript } from '../src/features/transcripts/store.js'
import { setTranslator } from '../src/features/transcripts/translate.js'
import { queueFor } from '../src/features/share/renditions.js'
import { connect, makeRecording, request, startTestApp, startTestRelay, stopTestApp, type TestApp, type TestRelay } from './relay-kit.js'

let r: TestRelay
let t: TestApp
const REC = 'demo-relay-2026-11-10-aa11bb'
const OTHER = 'demo-other-2026-11-10-cc22dd'
let shareId: string
let otherShare: string
const viewer = (p: string, method = 'GET', body?: unknown, headers: Record<string, string> = {}) => request(`${r.base}${p}`, method, body, headers)
const ev = (id: string, body: Record<string, unknown>) => viewer(`/s-api/${id}/events`, 'POST', { atMs: 1, ...body }, { Origin: r.base })
const insights = async (): Promise<any> => (await t.owner(`/api/interactive/${REC}/insights`)).body
const sync = async (): Promise<any> => (await t.owner('/api/relay/sync', 'POST')).body

beforeAll(async () => {
  r = await startTestRelay()
  t = await startTestApp()
  queueFor(t.app.features.library).stop()
  await makeRecording(t, REC, 'Relay demo')
  await makeRecording(t, OTHER, 'Other demo')
  for (const id of [REC, OTHER]) expect((await t.owner(`/api/interactive/${id}/build`, 'POST')).status).toBe(200)
  await writeTranscript(t.app.features.library, REC, { language: 'en', engine: 'test', words: [], segments: [], edited: false, translations: { es: [] } })
  setTranslator(async (text, to) => text.map((l) => `[${to}] ${l}`))
  expect((await t.owner(`/api/interactive/${REC}/translate/es`, 'POST')).status).toBe(200)
  // The second step is hidden after it was translated: its translation must not leave.
  expect((await t.owner(`/api/interactive/${REC}`, 'PUT', { steps: [{ id: 'b', hidden: true }] })).status).toBe(200)
  shareId = (await t.owner(`/api/share/recordings/${REC}`, 'PUT', { privacy: 'link' })).body.share.shareId
  otherShare = (await t.owner(`/api/share/recordings/${OTHER}`, 'PUT', { privacy: 'link' })).body.share.shareId
  await connect(t, r)
  expect((await t.owner(`/api/relay/recordings/${REC}`, 'PUT')).status).toBe(200)
  expect((await t.owner(`/api/relay/recordings/${OTHER}`, 'PUT')).status).toBe(200)
}, 240_000)
afterAll(async () => {
  setTranslator(undefined)
  if (t) await stopTestApp(t)
  await r?.relay.close()
})

describe('a demo through the relay', () => {
  it('serves only the shown steps and no word of the hidden one, in any language, on any path', async () => {
    const page = await viewer(`/i/${shareId}?lang=es`)
    expect(page.status).toBe(200)
    for (const needle of ['The second part', 'And then this', '[es] The second part', '[es] And then this']) expect(page.text, needle).not.toContain(needle)
    expect(page.text).toContain('[es] Opening')
    const dir = path.join(r.dataDir, 'recordings', REC)
    const files = await readdir(dir).catch(() => [] as string[])
    expect(files).toContain('interactive.json')
    // The video's own chapters and captions travel with the video share by design; the demo's file is what is checked.
    for (const f of files.filter((n) => /^interactive.*\.(json|jsonl)$/.test(n))) {
      const text = await readFile(path.join(dir, f), 'utf8')
      for (const needle of ['The second part', 'And then this']) expect(text.includes(needle), `${f} holds ${needle}`).toBe(false)
    }
    expect((await viewer(`/s-api/${shareId}/interactive/2.webp`)).status).toBe(404)
  })

  it('refuses a forged event on the relay and caps a flood, and takes a true one', async () => {
    expect((await ev(shareId, { type: 'demo-step', step: 'b', via: 'next', visit: 'forge-visit-1' })).status).toBe(400)
    expect((await ev(shareId, { type: 'demo-view', step: 'a', visit: 'forge-visit-1' })).status).toBe(201)
    expect((await ev(otherShare, { type: 'demo-view', step: 'b', visit: 'forge-visit-2' })).status).toBe(201)
    const codes: number[] = []
    for (let i = 0; i < 130; i += 1) codes.push((await ev(shareId, { type: 'demo-step', step: 'a', via: 'next', visit: 'flood-visit-1', atMs: i })).status)
    expect(codes).toContain(429)
    expect(codes.filter((c) => c === 201).length).toBeLessThanOrEqual(120)
  }, 120_000)

  it('hostile ?lang= values open the original', async () => {
    for (const q of ['__proto__', 'constructor', 'toString', 'es%00', 'es"><script>1</script>', '..%2f..%2fetc', 'xx', 'ES', 'es,fr', 'a'.repeat(5000)]) {
      const page = await viewer(`/i/${shareId}?lang=${q}`)
      expect(page.status, q).toBe(200)
      expect(page.text, q).toContain('<title>Relay demo</title>')
      expect(page.text, q).not.toContain('<script>1</script>')
    }
  })

  it('brings the events home with the sync, and the owner\'s insights count the true visit only', async () => {
    const done = await sync()
    expect(done.error, JSON.stringify(done)).toBeUndefined()
    const ins = await insights()
    expect(ins.views).toBeGreaterThanOrEqual(2)
    expect(JSON.stringify(ins)).not.toContain('The second part')
    expect(ins.steps.map((s: { id: string }) => s.id)).toEqual(['a'])
    // The other share's event is in the other recording only.
    const other = (await t.owner(`/api/interactive/${OTHER}/insights`)).body
    expect(other.views).toBe(1)
  })
})
