/**
 * Crosses apps and share: shares made by share's own saveShare in a temp data folder, found by the Zendesk and
 * Intercom apps through a context over that folder. Policy changes made through the workspace's setPolicy move
 * the previews the apps show.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { stopShareFor, makeLibrary, contextFor, PUBLIC_BASE, serve, shared, type Served } from './apps-support-helpers.js'
import { zendeskApp } from '../src/apps/zendesk.js'
import { intercomApp, sign } from '../src/apps/intercom.js'
import { setPolicy } from '../src/features/workspace/policy.js'

const SECRET = 'zd-secret'
const CLIENT = 'ic-secret'
const h = { 'X-FormRec-Secret': SECRET, 'Content-Type': 'application/json' }

describe('apps over real shares', () => {
  let lib: Awaited<ReturnType<typeof makeLibrary>>
  let zd: Served
  let ic: Served
  let open: string
  let locked: string
  let stopped: string

  beforeAll(async () => {
    lib = await makeLibrary()
    open = await shared(lib, 'open', 'Open walkthrough')
    locked = await shared(lib, 'locked', 'Locked walkthrough', { privacy: 'password', password: 'hunter22' })
    stopped = await shared(lib, 'stopped', 'Stopped walkthrough')
    const ctx = contextFor(lib, { zendesk: { sharedSecret: SECRET }, intercom: { clientSecret: CLIENT } })
    zd = await serve(zendeskApp, ctx)
    ic = await serve(intercomApp, ctx)
  })
  afterAll(async () => {
    await zd.close()
    await ic.close()
  })

  it('Zendesk recent lists the shares newest first; a protected one is only a link', async () => {
    const r = await zd.call('/apps/zendesk/recent', { headers: h })
    expect(r.status).toBe(200)
    const byId = Object.fromEntries(r.body.recordings.map((x: any) => [x.shareId, x]))
    expect(byId[open]).toMatchObject({ preview: true, title: 'Open walkthrough', durationMs: 83_000, gifUrl: `${PUBLIC_BASE}/v/${open}/preview.gif`, embedUrl: `${PUBLIC_BASE}/e/${open}` })
    expect(byId[locked]).toEqual({ shareId: locked, url: `${PUBLIC_BASE}/v/${locked}`, embedUrl: `${PUBLIC_BASE}/e/${locked}`, preview: false })
  })

  it('Zendesk insert builds the thumbnail comment for an open share and a bare link for a protected one', async () => {
    const a = await zd.call('/apps/zendesk/insert', { method: 'POST', headers: h, body: JSON.stringify({ shareId: open }) })
    expect(a.body.html).toContain(`<a href="${PUBLIC_BASE}/v/${open}"><img src="${PUBLIC_BASE}/v/${open}/preview.gif"`)
    expect(a.body.html).toContain('Open walkthrough (1:23)')
    const b = await zd.call('/apps/zendesk/insert', { method: 'POST', headers: h, body: JSON.stringify({ link: `${PUBLIC_BASE}/e/${locked}?t=4` }) })
    expect(b.body).toEqual({ shareId: locked, url: `${PUBLIC_BASE}/v/${locked}`, preview: false, html: `<p><a href="${PUBLIC_BASE}/v/${locked}">${PUBLIC_BASE}/v/${locked}</a></p>` })
  })

  it('Zendesk resolve finds the ticket\'s linked shares once each and drops strangers', async () => {
    const links = [`${PUBLIC_BASE}/v/${open}`, `${PUBLIC_BASE}/e/${open}`, `${PUBLIC_BASE}/v/${'Q'.repeat(22)}`, 'https://evil.example.net/v/' + open]
    const r = await zd.call('/apps/zendesk/resolve', { method: 'POST', headers: h, body: JSON.stringify({ links }) })
    expect(r.body.recordings.map((x: any) => x.shareId)).toEqual([open])
  })

  it('Intercom lists the same shares, signed with the client secret', async () => {
    const body = JSON.stringify({ workspace_id: 'w', admin: { id: '1' }, conversation: { id: '2' } })
    const r = await ic.call('/apps/intercom/initialize', { method: 'POST', body, headers: { 'X-Body-Signature': sign(body, CLIENT) } })
    const ids = r.body.canvas.content.components[1].items.map((i: any) => i.id)
    expect(ids).toEqual(expect.arrayContaining([`pick:${open}`, `pick:${locked}`]))
  })

  it('a workspace that turns previews off makes every share a plain link in both apps', async () => {
    await setPolicy(lib.dataDir, { previews: 'off' })
    const z = await zd.call('/apps/zendesk/insert', { method: 'POST', headers: h, body: JSON.stringify({ shareId: open }) })
    expect(z.body.preview).toBe(false)
    expect(z.body.html).not.toContain('<img')
    const body = JSON.stringify({ workspace_id: 'w', card_creation_options: { shareId: open } })
    const i = await ic.call('/apps/intercom/initialize', { method: 'POST', body, headers: { 'X-Body-Signature': sign(body, CLIENT) } })
    expect(JSON.stringify(i.body)).not.toMatch(/Open walkthrough|\.gif|sheet/)
    await setPolicy(lib.dataDir, { previews: 'all' })
    const all = await zd.call('/apps/zendesk/insert', { method: 'POST', headers: h, body: JSON.stringify({ shareId: locked }) })
    expect(all.body.preview).toBe(true)
  })

  it('a share that was stopped disappears from both apps', async () => {
    await stopShareFor(lib, 'stopped')
    const r = await zd.call('/apps/zendesk/insert', { method: 'POST', headers: h, body: JSON.stringify({ shareId: stopped }) })
    expect(r.status).toBe(404)
    const body = JSON.stringify({ workspace_id: 'w', card_creation_options: { shareId: stopped } })
    const i = await ic.call('/apps/intercom/initialize', { method: 'POST', body, headers: { 'X-Body-Signature': sign(body, CLIENT) } })
    expect(i.body.canvas.content.components[0].style).toBe('error')
  })
})
