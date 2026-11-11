/**
 * The Noise filter's server side: the workspace owns the default (policy recordingDefaults.noiseFilter) and each
 * recording's value (its per-video settings); the effects routes read and write them there, the answer share pages and
 * the player use (`noiseFilterFor`) comes from them, what earlier builds kept in the effects feature is moved once, and
 * the capture record stores which cleaner ran.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises'
import path from 'node:path'
import type { AddressInfo } from 'node:net'
import { createApp, type App } from '../src/app.js'
import { Library } from '../src/store/library.js'
import { migrateNoise, noiseFilterFor } from '../src/features/effects/noise.js'
import { recordingDefault, videoSettings } from '../src/features/workspace/video-settings.js'
import { applyPatch, defaultEffects, EffectsPatchSchema, EffectsSchema } from '../src/features/effects/schema.js'
import { tempDir } from './helpers.js'

const TOKEN = 'g'.repeat(40)
let app: App
let base: string
let dataDir: string

async function req(p: string, method = 'GET', body?: unknown, auth = true): Promise<{ status: number; json: any }> {
  const res = await fetch(`${base}${p}`, { method, headers: { ...(auth ? { Authorization: `Bearer ${TOKEN}` } : {}), 'Content-Type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) })
  return { status: res.status, json: await res.json().catch(() => undefined) }
}

beforeAll(async () => {
  dataDir = await tempDir()
  app = createApp({ dataDir, token: TOKEN, guestPort: 0, guestHost: '127.0.0.1', addresses: () => ['127.0.0.1'] })
  await new Promise<void>((r) => app.server.listen(0, '127.0.0.1', r))
  base = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`
  await app.features.library.save({ formrec: 1, id: 'take-one', title: 'one', summary: '', source: 'person', createdAt: new Date().toISOString(), durationMs: 1000, chapters: [] })
})
afterAll(async () => { await app?.close() })

describe('the workspace default (policy recordingDefaults.noiseFilter)', () => {
  it('is off until someone turns it on, and is stored privately in the workspace policy', async () => {
    expect((await req('/api/effects/-/noise', 'GET', undefined, false)).status).toBe(401)
    const first = await req('/api/effects/-/noise')
    expect(first.json).toEqual({ stored: false, settings: { playerNoiseFilterDefault: false } })
    const put = await req('/api/effects/-/noise', 'PUT', { playerNoiseFilterDefault: true })
    expect(put.json.stored).toBe(true)
    expect(put.json.settings.playerNoiseFilterDefault).toBe(true)
    const file = path.join(dataDir, 'workspace', 'policy.json')
    expect((await stat(file)).mode & 0o777).toBe(0o600)
    expect(JSON.parse(await readFile(file, 'utf8')).recordingDefaults.noiseFilter).toBe(true)
    expect(await recordingDefault(dataDir, 'noiseFilter')).toBe(true)
    await expect(stat(path.join(dataDir, 'effects', 'noise.json'))).rejects.toThrow()
    expect((await req('/api/effects/-/noise', 'PUT', { playerNoiseFilterDefault: 'yes' })).status).toBe(400)
    expect((await req('/api/effects/-/noise', 'PUT', { playerNoiseFilterDefault: true, extra: 1 })).status).toBe(400)
  })
})

describe('a recording\'s own Noise filter', () => {
  it('took the default when it was saved, and choosing off beats a default of on', async () => {
    // take-one was saved while the default was off: changing the default later does not change it.
    await req('/api/effects/-/noise', 'PUT', { playerNoiseFilterDefault: true })
    expect((await req('/api/effects/take-one/noise-filter')).json).toEqual({ recordingId: 'take-one', enabled: false, setting: false, default: true })
    const on0 = await req('/api/effects/take-one/noise-filter', 'PUT', { enabled: true })
    expect(on0.json).toEqual({ recordingId: 'take-one', enabled: true, setting: true, default: true })
    const off = await req('/api/effects/take-one/noise-filter', 'PUT', { enabled: false })
    expect(off.json).toEqual({ recordingId: 'take-one', enabled: false, setting: false, default: true })
    await req('/api/effects/-/noise', 'PUT', { playerNoiseFilterDefault: false })
    const on = await req('/api/effects/take-one/noise-filter', 'PUT', { enabled: true })
    expect(on.json).toEqual({ recordingId: 'take-one', enabled: true, setting: true, default: false })
    // The value is the workspace's per-video setting; the layout in effects.json holds none and survives a layout change.
    await req('/api/effects/take-one', 'PUT', { bubble: { shape: 'square' } })
    const fx = (await req('/api/effects/take-one')).json.effects
    expect(fx.noiseFilter).toBeUndefined()
    expect(fx.bubble.shape).toBe('square')
    expect((await videoSettings(app.features.library, 'take-one')).noiseFilter).toBe(true)
    // The old patch field still works and sets the same value; null sets the workspace default as it is now.
    await req('/api/effects/take-one', 'PUT', { noiseFilter: false })
    expect((await videoSettings(app.features.library, 'take-one')).noiseFilter).toBe(false)
    await req('/api/effects/-/noise', 'PUT', { playerNoiseFilterDefault: true })
    const back = await req('/api/effects/take-one/noise-filter', 'PUT', { enabled: null })
    expect(back.json).toEqual({ recordingId: 'take-one', enabled: true, setting: true, default: true })
    await req('/api/effects/-/noise', 'PUT', { playerNoiseFilterDefault: false })
  })

  it('refuses bad bodies, unknown recordings and missing tokens', async () => {
    expect((await req('/api/effects/take-one/noise-filter', 'PUT', { enabled: 'on' })).status).toBe(400)
    expect((await req('/api/effects/take-one/noise-filter', 'PUT', {})).status).toBe(400)
    expect((await req('/api/effects/nothing-here/noise-filter')).status).toBe(404)
    expect((await req('/api/effects/take-one/noise-filter', 'GET', undefined, false)).status).toBe(401)
  })

  it('answers with the default for a recording that is not there, never an error', async () => {
    await req('/api/effects/-/noise', 'PUT', { playerNoiseFilterDefault: true })
    expect((await noiseFilterFor(app.features.library, dataDir, 'not-a-recording')).enabled).toBe(true)
    await req('/api/effects/-/noise', 'PUT', { playerNoiseFilterDefault: false })
  })
})

describe('moving what earlier builds kept in the effects feature', () => {
  it('copies the old default and each recording\'s old choice to the workspace once, and does not run twice', async () => {
    // A data folder as 0.5.0 builds before this one left it: the default in the effects folder, each choice in
    // effects.json, and the workspace's own per-video settings holding the plain default.
    const dir = await tempDir()
    const before = new Library(dir)
    await mkdir(path.join(dir, 'effects'), { recursive: true })
    await writeFile(path.join(dir, 'effects', 'noise.json'), JSON.stringify({ effects: 1, playerNoiseFilterDefault: true, updatedAt: '2026-11-01T00:00:00.000Z' }))
    const layout = { effects: 1, bubble: { shape: 'circle', size: 3, position: { corner: 'bottom-right' }, frame: { style: 'ring', color: '#ffffff' } }, spans: [], updatedAt: '2026-11-01T00:00:00.000Z' }
    for (const id of ['on-one', 'off-one', 'none-one']) {
      await before.save({ formrec: 1, id, title: id, summary: '', source: 'person', createdAt: new Date().toISOString(), durationMs: 1000, chapters: [] })
      await videoSettings(before, id)
    }
    await writeFile(path.join(before.folder('on-one'), 'effects.json'), JSON.stringify({ ...layout, noiseFilter: true }))
    await writeFile(path.join(before.folder('off-one'), 'effects.json'), JSON.stringify({ ...layout, noiseFilter: false }))
    const old = createApp({ dataDir: dir, token: TOKEN, guestPort: 0, guestHost: '127.0.0.1', addresses: () => ['127.0.0.1'] })
    try {
      const lib = old.features.library
      const fxFile = (id: string): string => path.join(lib.folder(id), 'effects.json')
      await migrateNoise(lib, dir, new Date())
      expect(await recordingDefault(dir, 'noiseFilter')).toBe(true)
      await expect(stat(path.join(dir, 'effects', 'noise.json'))).rejects.toThrow()
      expect((await noiseFilterFor(lib, dir, 'on-one')).enabled).toBe(true)
      expect((await noiseFilterFor(lib, dir, 'off-one')).enabled).toBe(false)
      expect(JSON.parse(await readFile(fxFile('on-one'), 'utf8')).noiseFilter).toBeUndefined()
      // Later choices are the workspace's; a second run must not copy anything back.
      await writeFile(fxFile('off-one'), JSON.stringify({ ...layout, noiseFilter: true }))
      await migrateNoise(lib, dir, new Date())
      expect((await noiseFilterFor(lib, dir, 'off-one')).enabled).toBe(false)
    } finally {
      await old.close()
    }
  })
})

describe('the schema', () => {
  it('merges noiseFilter like the bubble: set, keep, and reset with null', () => {
    const now = new Date(0)
    const base = defaultEffects(now)
    const on = applyPatch(base, EffectsPatchSchema.parse({ noiseFilter: true }), now)
    expect(on.noiseFilter).toBe(true)
    expect(applyPatch(on, EffectsPatchSchema.parse({ bubble: { size: 2 } }), now).noiseFilter).toBe(true)
    expect(applyPatch(on, EffectsPatchSchema.parse({ noiseFilter: null }), now).noiseFilter).toBeUndefined()
    expect(EffectsPatchSchema.safeParse({ noiseFilter: 'yes' }).success).toBe(false)
  })

  it('stores which cleaner ran on the microphone', () => {
    const capture = { source: 'camera', mirror: false, filter: 'none', touchUp: 0, autoLight: false, background: 'none', segmentation: 'none', noiseSuppression: false, strongNoiseFilter: true, noiseMode: 'ml', noiseStrength: 0.8 }
    expect(EffectsSchema.parse({ ...defaultEffects(new Date(0)), capture }).capture?.noiseMode).toBe('ml')
    expect(EffectsSchema.safeParse({ ...defaultEffects(new Date(0)), capture: { ...capture, noiseMode: 'loud' } }).success).toBe(false)
    expect(EffectsSchema.safeParse({ ...defaultEffects(new Date(0)), capture: { ...capture, noiseStrength: 2 } }).success).toBe(false)
    // Takes recorded by 0.4 have neither field.
    const { noiseMode: _a, noiseStrength: _b, ...old } = capture
    expect(EffectsSchema.safeParse({ ...defaultEffects(new Date(0)), capture: old }).success).toBe(true)
  })
})
