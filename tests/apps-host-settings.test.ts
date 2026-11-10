/**
 * Settings, Integrations, Apps on the server: the twelve apps in APPS order with their install folder and guide, the
 * fields (secrets write-only), the address the apps use (none, the relay, the tunnel) and its status, and the config
 * push to a real relay with the signed PUT /relay-api/apps/:id (crossing integrations, relay and apps). Also the
 * formrec_integrations MCP tool reporting the apps. Needs `npm run build` (dist/web).
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { existsSync } from 'node:fs'
import { readFile, stat } from 'node:fs/promises'
import path from 'node:path'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { APPS } from '../src/apps/index.js'
import { buildServer } from '../src/mcp/server.js'
import { APP_ROWS } from '../web/src/features/integrations-apps-list.js'
import { connect, request, startTestApp, startTestRelay, stopTestApp, type TestApp, type TestRelay } from './relay-kit.js'

const ROOT = path.resolve(import.meta.dirname, '..')
let t: TestApp
let r: TestRelay

const apps = async (check = false) => (await t.owner(`/api/integrations/apps${check ? '?check=1' : ''}`)).body
const save = (id: string, values: Record<string, string>) => t.owner(`/api/integrations/apps/${id}`, 'PUT', { values })

beforeAll(async () => {
  t = await startTestApp()
  r = await startTestRelay()
})
afterAll(async () => {
  await stopTestApp(t)
  await r.relay.close()
})

describe('the Apps list', () => {
  it('lists every app in APPS order with its folder and an install guide that exists', async () => {
    const list = await apps()
    expect(list.apps.map((a: { id: string }) => a.id)).toEqual(APPS.map((a) => a.id))
    expect(APP_ROWS.map((a) => [a.id, a.title])).toEqual(APPS.map((a) => [a.id, a.title]))
    for (const a of list.apps) {
      const app = APPS.find((x) => x.id === a.id)!
      expect(a).toMatchObject({ title: app.title, description: app.description, folder: app.folder })
      expect(existsSync(path.join(ROOT, a.doc.path))).toBe(true)
      expect(a.doc.url).toMatch(/^https:\/\/github\.com\/.+\/apps\/.+\.md$/)
      expect(a.fields.map((f: { key: string }) => f.key)).toEqual(app.fields.map((f) => f.key))
      // Nothing is configured until its required fields are saved; form.md has none (publishing uses the service block).
      expect(a.configured).toBe(!app.fields.some((f) => f.required))
    }
  })

  it('has no address while there is no relay and no tunnel, and says so', async () => {
    const list = await apps(true)
    expect(list.base.kind).toBe('none')
    expect(list.base.note).toMatch(/relay|public link/i)
    expect(list.apps.every((a: { reachable: { ok: boolean } }) => a.reachable.ok === false)).toBe(true)
  })
})

describe('saving fields', () => {
  it('keeps them on this computer (0600), shows secrets only as set, and keeps a secret when its box is left empty', async () => {
    const put = await save('slack', { client_id: 'cid', client_secret: 'csecret', signing_secret: 'sign-it', notification_channel: 'C0123' })
    expect(put.status).toBe(200)
    expect(put.body.pushed).toBeUndefined()
    expect(put.body.app.configured).toBe(true)
    expect(((await stat(path.join(t.dataDir, 'apps', 'slack.json'))).mode & 0o777).toString(8)).toBe('600')
    const row = (await apps()).apps.find((a: { id: string }) => a.id === 'slack')
    const field = (key: string) => row.fields.find((f: { key: string }) => f.key === key)
    expect(field('client_secret')).toMatchObject({ secret: true, set: true })
    expect(field('client_secret').value).toBeUndefined()
    expect(field('client_id')).toMatchObject({ set: true, value: 'cid' })
    expect(JSON.stringify(row)).not.toContain('csecret')
    await save('slack', { client_id: 'cid2', client_secret: '', signing_secret: '', notification_channel: '' })
    const saved = JSON.parse(await readFile(path.join(t.dataDir, 'apps', 'slack.json'), 'utf8'))
    expect(saved).toEqual({ client_id: 'cid2', client_secret: 'csecret', signing_secret: 'sign-it' })
  })

  it('refuses a field the app does not have and an app that does not exist', async () => {
    expect((await save('slack', { nope: 'x' })).status).toBe(400)
    expect((await save('nope', {})).status).toBe(404)
  })
})

describe('with a relay connected', () => {
  it('uses the relay address, finds it reachable, and pushes saved fields with the signed request', async () => {
    await connect(t, r)
    const list = await apps(true)
    expect(list.base).toMatchObject({ kind: 'relay', url: r.base })
    expect(list.apps.every((a: { reachable: { ok: boolean } }) => a.reachable.ok)).toBe(true)
    const put = await save('github', { appId: '12', privateKey: '-----BEGIN KEY-----\nabc\n-----END KEY-----', webhookSecret: 'whs', apiBase: '' })
    expect(put.body.pushed).toEqual({ ok: true })
    const onRelay = JSON.parse(await readFile(path.join(r.dataDir, 'apps', 'github.json'), 'utf8'))
    expect(onRelay).toEqual({ appId: '12', privateKey: '-----BEGIN KEY-----\nabc\n-----END KEY-----', webhookSecret: 'whs' })
    expect(await r.relay.appContext.config('github')).toMatchObject({ webhookSecret: 'whs' })
  })

  it('accepts only a signed request on the relay', async () => {
    expect((await request(`${r.base}/relay-api/apps/github`, 'PUT', { config: { webhookSecret: 'evil' } })).status).toBe(401)
    expect((await r.relay.appContext.config('github')).webhookSecret).toBe('whs')
  })

  it('keeps the fields locally and says so when the relay does not take them', async () => {
    await r.relay.close()
    const put = await save('linear', { webhookSecret: 'lin-secret' })
    expect(put.status).toBe(200)
    expect(put.body.pushed.ok).toBe(false)
    expect(put.body.pushed.error).toBeTruthy()
    expect(JSON.parse(await readFile(path.join(t.dataDir, 'apps', 'linear.json'), 'utf8'))).toEqual({ webhookSecret: 'lin-secret' })
    const list = await apps(true)
    expect(list.apps.every((a: { reachable: { ok: boolean } }) => !a.reachable.ok)).toBe(true)
  })
})

describe('formrec_integrations', () => {
  it('reports the apps and their status, without secrets', async () => {
    const [a, b] = InMemoryTransport.createLinkedPair()
    await buildServer({ library: t.app.features.library, playerBase: 'http://127.0.0.1:8770/' }, '0.5.0').connect(a)
    const client = new Client({ name: 'test', version: '1' })
    await client.connect(b)
    const out = (await client.callTool({ name: 'formrec_integrations', arguments: {} })) as { content: { text: string }[] }
    const body = JSON.parse(out.content[0]!.text)
    expect(body.simplified).toBeUndefined()
    expect(body.apps.apps.map((x: { id: string }) => x.id)).toEqual(APPS.map((x) => x.id))
    expect(body.apps.apps.find((x: { id: string }) => x.id === 'slack').configured).toBe(true)
    expect(out.content[0]!.text).not.toContain('csecret')
    await client.close()
  })
})
