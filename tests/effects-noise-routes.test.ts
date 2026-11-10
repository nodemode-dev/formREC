/**
 * The Noise filter's server side: the workspace default in the effects feature's own settings, the per-recording setting
 * in effects.json, the answer share pages and the player use (`noiseFilterFor`), and what the capture record stores.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { readFile, stat } from 'node:fs/promises'
import path from 'node:path'
import type { AddressInfo } from 'node:net'
import { createApp, type App } from '../src/app.js'
import { noiseFilterFor } from '../src/features/effects/noise.js'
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

describe('the workspace default (effects settings, playerNoiseFilterDefault)', () => {
  it('is off until someone turns it on, and is stored privately in the effects folder', async () => {
    expect((await req('/api/effects/-/noise', 'GET', undefined, false)).status).toBe(401)
    const first = await req('/api/effects/-/noise')
    expect(first.json).toEqual({ stored: false, settings: { effects: 1, playerNoiseFilterDefault: false, updatedAt: new Date(0).toISOString() } })
    const put = await req('/api/effects/-/noise', 'PUT', { playerNoiseFilterDefault: true })
    expect(put.json.stored).toBe(true)
    expect(put.json.settings.playerNoiseFilterDefault).toBe(true)
    const file = path.join(dataDir, 'effects', 'noise.json')
    expect((await stat(file)).mode & 0o777).toBe(0o600)
    expect(JSON.parse(await readFile(file, 'utf8')).playerNoiseFilterDefault).toBe(true)
    expect((await req('/api/effects/-/noise', 'PUT', { playerNoiseFilterDefault: 'yes' })).status).toBe(400)
    expect((await req('/api/effects/-/noise', 'PUT', { playerNoiseFilterDefault: true, extra: 1 })).status).toBe(400)
  })
})

describe('a recording\'s own Noise filter', () => {
  it('follows the default until it chooses, and choosing off beats a default of on', async () => {
    await req('/api/effects/-/noise', 'PUT', { playerNoiseFilterDefault: true })
    expect((await req('/api/effects/take-one/noise-filter')).json).toEqual({ recordingId: 'take-one', enabled: true, setting: null, default: true })
    const off = await req('/api/effects/take-one/noise-filter', 'PUT', { enabled: false })
    expect(off.json).toEqual({ recordingId: 'take-one', enabled: false, setting: false, default: true })
    await req('/api/effects/-/noise', 'PUT', { playerNoiseFilterDefault: false })
    const on = await req('/api/effects/take-one/noise-filter', 'PUT', { enabled: true })
    expect(on.json).toEqual({ recordingId: 'take-one', enabled: true, setting: true, default: false })
    // The setting lives in effects.json beside the bubble layout and survives a layout change.
    await req('/api/effects/take-one', 'PUT', { bubble: { shape: 'square' } })
    const fx = EffectsSchema.parse((await req('/api/effects/take-one')).json.effects)
    expect(fx.noiseFilter).toBe(true)
    expect(fx.bubble.shape).toBe('square')
    // null goes back to the default.
    const back = await req('/api/effects/take-one/noise-filter', 'PUT', { enabled: null })
    expect(back.json).toEqual({ recordingId: 'take-one', enabled: false, setting: null, default: false })
  })

  it('refuses bad bodies, unknown recordings and missing tokens', async () => {
    expect((await req('/api/effects/take-one/noise-filter', 'PUT', { enabled: 'on' })).status).toBe(400)
    expect((await req('/api/effects/take-one/noise-filter', 'PUT', {})).status).toBe(400)
    expect((await req('/api/effects/nothing-here/noise-filter')).status).toBe(404)
    expect((await req('/api/effects/take-one/noise-filter', 'GET', undefined, false)).status).toBe(401)
  })

  it('answers with the default when effects.json is missing or unreadable, never an error', async () => {
    await req('/api/effects/-/noise', 'PUT', { playerNoiseFilterDefault: true })
    expect((await noiseFilterFor(app.features.library, dataDir, 'take-one')).enabled).toBe(true)
    expect((await noiseFilterFor(app.features.library, dataDir, 'not-a-recording')).enabled).toBe(true)
    await req('/api/effects/-/noise', 'PUT', { playerNoiseFilterDefault: false })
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
