/**
 * Audit of where keystroke labels go: the share page and its keys.json only when the owner turned the layer on for that
 * video, on the LAN/tunnel share server and on a relay; nothing a viewer is sent carries anything but a label; the
 * extension's route keeps only shortcuts and named keys, whatever a browser sends. Needs `npm run build`.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { readFile, readdir } from 'node:fs/promises'
import path from 'node:path'
import { planFiles } from '../src/features/relay/publish.js'
import { connect, makeRecording, request, startTestApp, startTestRelay, stopTestApp, type TestApp, type TestRelay } from './relay-kit.js'

const REC = 'keys-audit-2026-11-10-a1b2c3'
const KEYS = [{ atMs: 1000, label: 'Ctrl+K' }, { atMs: 2000, label: 'typed 12 characters' }, { atMs: 3000, label: 'Enter' }]
let r: TestRelay
let t: TestApp
let shareId = ''

beforeAll(async () => {
  r = await startTestRelay()
  t = await startTestApp()
  await makeRecording(t, REC, 'Keys tour')
  const lib = t.app.features.library
  await lib.save({ ...(await lib.get(REC))!, keys: KEYS })
  expect((await connect(t, r)).status).toBe(200)
  const made = await t.owner(`/api/share/recordings/${REC}`, 'PUT', { privacy: 'link' })
  shareId = made.body.share.shareId
}, 60_000)
afterAll(async () => {
  await stopTestApp(t)
  await r.relay.close()
})

describe('the relay', () => {
  it('a relay share shows no keys while the owner has not turned them on, and shows them once they have', async () => {
    expect((await t.owner(`/api/relay/recordings/${REC}`, 'PUT')).status).toBe(200)
    const off = await request(`${r.base}/s-api/${shareId}/media/keys.json`)
    expect(off.status).toBe(404)
    // While the layer is off for viewers nothing of the runner's keys is sent: not in recording.json, not as a file.
    const plan = await planFiles({ library: t.app.features.library, dataDir: t.dataDir }, (await t.app.features.library.get(REC))!)
    for (const f of plan) {
      const text = f.data ? f.data.toString('utf8') : f.name.endsWith('.json') ? await readFile(f.file!, 'utf8') : ''
      if (f.name === 'recording.json') expect(f.data, 'recording.json is sent made without the keys').toBeDefined()
      for (const k of KEYS) expect(text.includes(k.label), `${f.name} holds ${k.label}`).toBe(false)
    }
    expect(plan.map((f) => f.name)).not.toContain('keycast.json')
    const page = await request(`${r.base}/v/${shareId}`)
    expect(page.status).toBe(200)
    for (const k of KEYS) expect(page.text).not.toContain(k.label)
    expect(page.text).not.toContain('data-sv-keys')

    const on = await t.owner(`/api/keycast/${REC}`, 'PUT', { share: true })
    expect(on.body.share).toBe(true)
    expect((await t.owner(`/api/relay/recordings/${REC}`, 'PUT')).status).toBe(200)
    const shown = await request(`${r.base}/s-api/${shareId}/media/keys.json`)
    expect(shown.status).toBe(200)
    expect(shown.body.keys.map((k: { label: string }) => k.label)).toEqual(KEYS.map((k) => k.label))
  })

  it('switching sharing off locally and publishing again takes the keys away on the relay too', async () => {
    expect((await t.owner(`/api/keycast/${REC}`, 'PUT', { share: false })).body.share).toBe(false)
    expect((await t.owner(`/api/relay/recordings/${REC}`, 'PUT')).status).toBe(200)
    expect((await request(`${r.base}/s-api/${shareId}/media/keys.json`)).status).toBe(404)
  })

  it('prefs the owner chose reach the relay with the keys', async () => {
    await t.owner(`/api/keycast/${REC}`, 'PUT', { share: true, position: 'top-left', on: true })
    expect((await t.owner(`/api/relay/recordings/${REC}`, 'PUT')).status).toBe(200)
    const shown = await request(`${r.base}/s-api/${shareId}/media/keys.json`)
    expect(shown.body.prefs.position).toBe('top-left')
  })

  it('turning the layer off with "on" false hides it on the relay as well', async () => {
    await t.owner(`/api/keycast/${REC}`, 'PUT', { share: true, on: false })
    expect((await t.owner(`/api/relay/recordings/${REC}`, 'PUT')).status).toBe(200)
    expect((await request(`${r.base}/s-api/${shareId}/media/keys.json`)).status).toBe(404)
  })
})

describe('nothing but a label', () => {
  it('the extension route drops plain characters, counts and anything not a shortcut or a named key', async () => {
    const code = await t.owner('/api/extension/code', 'POST')
    const call = async (p: string, token: string | undefined, body: unknown): Promise<{ status: number; body: any }> => {
      const res = await fetch(`${t.base}${p}`, { method: 'POST', headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
      return { status: res.status, body: await res.json().catch(() => ({})) }
    }
    const paired = await call('/api/extension/pair', undefined, { code: code.body.pairing, name: 'Chrome', browser: 'chrome' })
    expect(paired.status).toBe(201)
    const ext = paired.body.token as string
    const sent = [
      { atMs: 1, label: 'a' }, { atMs: 2, label: 'Shift+A' }, { atMs: 3, label: 'Space' }, { atMs: 4, label: 'typed 3 characters' },
      { atMs: 5, label: 'hunter2' }, { atMs: 6, label: 'Ctrl+K' }, { atMs: 7, label: 'Enter' }, { atMs: 8, label: 'p4ssw0rd!' },
      { atMs: 9, label: 'Ctrl+<script>' }, { atMs: 10, label: 'Alt+Shift+Q' }, { atMs: 11, label: 'Tab x3' },
    ]
    const s = await call('/api/extension/x/sessions', ext, { title: 'Tab', mode: 'screen' })
    const sid = s.body.id as string
    await call(`/api/extension/x/sessions/${sid}/control`, ext, { action: 'start' })
    const tr = await call(`/api/extension/x/sessions/${sid}/tracks`, ext, { kind: 'screen', mime: 'video/webm', startedAt: Date.now() })
    await fetch(`${t.base}/api/extension/x/sessions/${sid}/tracks/${tr.body.id}/chunks?seq=0`, { method: 'POST', headers: { Authorization: `Bearer ${ext}`, 'Content-Type': 'application/octet-stream' }, body: Buffer.concat([Buffer.from([0x1a, 0x45, 0xdf, 0xa3]), Buffer.from('webm')]) })
    await call(`/api/extension/x/sessions/${sid}/tracks/${tr.body.id}/end`, ext, { durationMs: 5000 })
    await call(`/api/extension/x/sessions/${sid}/control`, ext, { action: 'stop' })
    const saved = await call(`/api/extension/x/sessions/${sid}/save`, ext, { title: 'Tab', durationMs: 5000 })
    const rid = saved.body.id as string
    const out = await call(`/api/extension/x/recordings/${rid}/keys`, ext, { keys: sent })
    expect(out.status).toBe(201)
    const kept = (await t.owner(`/api/keycast/${rid}`)).body.keys.map((k: { label: string }) => k.label)
    expect(kept).toEqual(['Ctrl+K', 'Enter', 'Alt+Shift+Q', 'Tab x3'])
    // Nothing a browser sent that was refused is on disk anywhere in the recording's folder.
    const dir = t.app.features.library.folder(rid)
    for (const name of await readdir(dir)) {
      if (!/\.(json|jsonl|vtt|txt)$/.test(name)) continue
      const text = await readFile(path.join(dir, name), 'utf8')
      for (const secret of ['hunter2', 'p4ssw0rd', '<script>']) expect(text, name).not.toContain(secret)
    }
  })
})
