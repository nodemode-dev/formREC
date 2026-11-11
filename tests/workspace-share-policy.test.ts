/**
 * One owner for the sharing policy and branding (LOOM_PARITY item 8, item 32's preview switch): what Settings,
 * Policies, People and Branding save through /api/workspace/... is what the share listener enforces and shows, and what
 * integrations' messages read. Every change goes through the workspace's own routes; every check through the share
 * listener's network routes, share's own saveShare, or integrations' readConnections.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import https from 'node:https'
import http from 'node:http'
import { readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
import type { AddressInfo } from 'node:net'
import { createApp, type App } from '../src/app.js'
import { runtimeFor } from '../src/features/share/index.js'
import { readSettings, saveShare } from '../src/features/share/store.js'
import { mayWatch } from '../src/features/share/access.js'
import { readActivity } from '../src/features/workspace/activity.js'
import { readConnections, updateConnections } from '../src/features/integrations/connections.js'
import { tempDir } from './helpers.js'

const TOKEN = 'p'.repeat(40)
const WEB = path.resolve('dist/web')
let app: App
let base: string
let shareBase: string
let dataDir: string

interface Reply { status: number; body: any; text: string; headers: http.IncomingHttpHeaders }

function request(url: string, method = 'GET', body?: unknown, headers: Record<string, string> = {}): Promise<Reply> {
  const u = new URL(url)
  const lib = u.protocol === 'https:' ? https : http
  const payload = body === undefined ? undefined : Buffer.isBuffer(body) ? body : Buffer.from(JSON.stringify(body))
  return new Promise((resolve, reject) => {
    const req = lib.request(u, { method, headers: { ...(payload && !Buffer.isBuffer(body) ? { 'Content-Type': 'application/json' } : {}), ...headers }, rejectUnauthorized: false }, (res) => {
      const chunks: Buffer[] = []
      res.on('data', (c: Buffer) => chunks.push(c))
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8')
        let parsed: unknown = text
        try { parsed = JSON.parse(text) } catch { /* text */ }
        resolve({ status: res.statusCode ?? 0, body: parsed, text, headers: res.headers })
      })
    })
    req.on('error', reject)
    req.end(payload)
  })
}

const owner = (p: string, method = 'GET', body?: unknown) => request(`${base}${p}`, method, body, { Authorization: `Bearer ${TOKEN}` })
const viewer = (p: string) => request(`${shareBase}${p}`)
const policy = (patch: Record<string, unknown>) => owner('/api/workspace/policy', 'PATCH', patch)

async function recording(id: string, title: string): Promise<void> {
  await app.features.library.prepare(id)
  await writeFile(path.join(app.features.library.folder(id), 'video.webm'), Buffer.concat([Buffer.from([0x1a, 0x45, 0xdf, 0xa3]), Buffer.alloc(2000, 7)]))
  await app.features.library.save({
    formrec: 1, id, title, summary: `About ${title}`, source: 'person', createdAt: new Date().toISOString(), mode: 'walkthrough', video: 'video.webm', durationMs: 20_000, chapters: [],
  })
}

beforeAll(async () => {
  dataDir = await tempDir('formrec-wsshare-')
  app = createApp({ dataDir, token: TOKEN, webDir: WEB })
  await new Promise<void>((r) => app.server.listen(0, '127.0.0.1', r))
  base = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`
  const on = await owner('/api/share/settings', 'PUT', { listener: { enabled: true, port: 0 } })
  shareBase = `https://127.0.0.1:${on.body.listener.port}`
  await recording('policy-a', 'Policy tour')
  await recording('policy-b', 'Second tour')
})
afterAll(async () => {
  await runtimeFor(app.features).stop()
  await app.close()
})

describe('the workspace policy is the one the share listener enforces', () => {
  it('network links off closes open links on the listener at once, and refuses new ones', async () => {
    const id = (await owner('/api/share/recordings/policy-a', 'PUT', { privacy: 'link' })).body.share.shareId as string
    expect((await viewer(`/v/${id}`)).status).toBe(200)
    expect((await policy({ networkLinks: 'nobody' })).status).toBe(200)
    expect((await viewer(`/v/${id}`)).status).toBe(410)
    expect((await viewer(`/s-api/${id}/media/video`)).status).toBe(403)
    expect((await owner('/api/share/recordings/policy-b', 'PUT', { privacy: 'link' })).status).toBe(403)
    await policy({ networkLinks: 'owner' })
    expect((await viewer(`/v/${id}`)).status).toBe(200)
    // The owner (the person) may make network links; an agent over MCP may not.
    await expect(saveShare(app.features.library, 'policy-b', { privacy: 'link' }, 'agent')).rejects.toThrow(/only the library owner/)
    expect((await owner('/api/share/recordings/policy-b', 'PUT', { privacy: 'link' })).status).toBe(200)
    await policy({ networkLinks: 'anyone' })
  })

  it('downloads, passcodes and the longest expiry come from the workspace', async () => {
    const id = (await owner('/api/share/recordings/policy-a', 'PUT', { privacy: 'link', download: true })).body.share.shareId as string
    expect((await viewer(`/s-api/${id}/media/download`)).status).toBe(200)
    await policy({ downloads: false })
    expect((await viewer(`/s-api/${id}/media/download`)).status).toBe(403)
    await policy({ downloads: true })

    await policy({ requirePasscode: true, passcodeMinLength: 8 })
    expect((await viewer(`/v/${id}`)).status).toBe(410)
    expect((await owner('/api/share/recordings/policy-b', 'PUT', { privacy: 'password', password: 'short1' })).status).toBe(400)
    const pw = await owner('/api/share/recordings/policy-b', 'PUT', { privacy: 'password', password: 'long-enough-1' })
    expect(pw.status).toBe(200)
    await policy({ requirePasscode: false })

    await policy({ linkExpiryDefaultDays: 3, linkExpiryMaxDays: 10 })
    const fresh = (await owner('/api/share/recordings/policy-a', 'PUT', { expiresInDays: 400 })).body.share
    const days = (Date.parse(fresh.expiresAt) - Date.now()) / 86_400_000
    expect(days).toBeGreaterThan(9.9)
    expect(days).toBeLessThanOrEqual(10)
    expect((await readSettings(dataDir)).defaults.expiryDays).toBe(3)
    await policy({ linkExpiryDefaultDays: null, linkExpiryMaxDays: null })
  })

  it('one previews switch: share pages and integrations messages both follow it', async () => {
    const id = (await owner('/api/share/recordings/policy-a', 'PUT', { privacy: 'link', expiresInDays: 0 })).body.share.shareId as string
    expect((await viewer(`/v/${id}`)).text).toContain('<meta property="og:title" content="Policy tour">')
    expect((await readConnections(dataDir)).previews).toBe(true)
    await policy({ previews: 'off' })
    expect((await viewer(`/v/${id}`)).text).not.toContain('content="Policy tour"')
    expect((await readConnections(dataDir)).previews).toBe(false)
    // Integrations' own toggle writes the same switch.
    await updateConnections(dataDir, (c) => ({ ...c, previews: true }))
    expect((await owner('/api/workspace/policy')).body.previews).toBe('public')
    expect((await viewer(`/v/${id}`)).text).toContain('content="Policy tour"')
  })

  it('branding saved in Settings, Branding is what share pages show; share keeps no copy', async () => {
    expect((await owner('/api/workspace/branding', 'PATCH', { name: 'Workspace team', accent: '#2255aa', hideFormrec: true })).status).toBe(200)
    const png = await readFile(path.join(WEB, 'brand/icon-dark-32.png'))
    expect((await request(`${base}/api/workspace/branding/logo`, 'PUT', png, { Authorization: `Bearer ${TOKEN}` })).status).toBe(200)
    const id = (await owner('/api/share/recordings/policy-a')).body.share.shareId as string
    const page = await viewer(`/v/${id}`)
    expect(page.text).toContain('Workspace team')
    expect(page.text).toMatch(/data-sv-made hidden/)
    expect((await viewer(`/s-api/${id}/brand.css`)).text).toContain('#2255aa')
    expect((await viewer('/s-api/brand/logo')).status).toBe(200)
    const stored = JSON.parse(await readFile(path.join(dataDir, 'share', 'settings.json'), 'utf8')) as Record<string, unknown>
    expect(stored['policy']).toBeUndefined()
    expect(stored['branding']).toBeUndefined()
    // Branded player off for this recording: its share page uses FormRec's own look. The default only reaches new ones.
    await policy({ recordingDefaults: { brandedPlayer: false } })
    expect((await viewer(`/v/${id}`)).text).toContain('Workspace team')
    await owner('/api/workspace/recordings/policy-a/settings', 'PATCH', { brandedPlayer: false })
    expect((await viewer(`/v/${id}`)).text).not.toContain('Workspace team')
    await owner('/api/workspace/recordings/policy-a/settings', 'PATCH', { brandedPlayer: true })
    await policy({ recordingDefaults: { brandedPlayer: true } })
  })

  it('people shares open for workspace groups and the allowed domains; deactivated people are let through by none', async () => {
    await owner('/api/workspace/groups', 'POST', { name: 'Design' })
    const ada = (await owner('/api/workspace/people', 'POST', { name: 'Ada', email: 'ada@team.example', groups: ['design'] })).body
    const made = await owner('/api/share/recordings/policy-b', 'PUT', { privacy: 'people', people: [], groups: ['design'] })
    expect(made.status).toBe(200)
    let settings = await readSettings(dataDir)
    const share = made.body.share
    expect(mayWatch(share, settings, 'ada@team.example')).toBe(true)
    expect(mayWatch(share, settings, 'bob@other.example')).toBe(false)
    await policy({ gatedAccess: 'domains', allowedDomains: ['other.example'] })
    settings = await readSettings(dataDir)
    expect(mayWatch(share, settings, 'bob@other.example')).toBe(true)
    await owner(`/api/workspace/people/${ada.id}`, 'PATCH', { active: false })
    settings = await readSettings(dataDir)
    expect(mayWatch(share, settings, 'ada@team.example')).toBe(false)
  })

  it('shares and documents\' renames are logged in the one activity log', async () => {
    expect((await owner('/api/documents/recordings/policy-b', 'PATCH', { title: 'Second tour, renamed' })).status).toBe(200)
    const { entries } = await readActivity(dataDir)
    expect(entries.some((e) => e.action === 'renamed' && e.target === 'policy-b' && e.detail === 'Second tour, renamed')).toBe(true)
    expect(entries.some((e) => e.action === 'shared' && e.target === 'policy-a' && e.actor === 'owner')).toBe(true)
    expect(entries.some((e) => e.action === 'share-changed')).toBe(true)
  })
})
