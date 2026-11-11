import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createHmac } from 'node:crypto'
import { intercomApp, sign, verifySignature } from '../src/apps/intercom.js'
import { contextFor, makeLibrary, PUBLIC_BASE, serve, shared, type Served } from './apps-support-helpers.js'

const SECRET = 'intercom-client-secret'

describe('signature verification', () => {
  const body = Buffer.from('{"workspace_id":"abc"}')

  it('is the hex HMAC-SHA256 of the body keyed with the client secret', () => {
    expect(sign(body, SECRET)).toBe(createHmac('sha256', SECRET).update(body).digest('hex'))
    expect(sign(body, SECRET)).toMatch(/^[0-9a-f]{64}$/)
  })

  it('accepts the right signature (any hex case) and rejects everything else', () => {
    const good = sign(body, SECRET)
    expect(verifySignature(body, good, SECRET)).toBe(true)
    expect(verifySignature(body, good.toUpperCase(), SECRET)).toBe(true)
    expect(verifySignature(body, good.slice(0, -1) + (good.endsWith('0') ? '1' : '0'), SECRET)).toBe(false)
    expect(verifySignature(body, good.slice(0, 40), SECRET)).toBe(false)
    expect(verifySignature(body, undefined, SECRET)).toBe(false)
    expect(verifySignature(body, '', SECRET)).toBe(false)
    expect(verifySignature(Buffer.from('{"workspace_id":"abd"}'), good, SECRET)).toBe(false)
    expect(verifySignature(body, sign(body, 'other'), SECRET)).toBe(false)
    expect(verifySignature(body, sign(body, ''), '')).toBe(false)
  })
})

describe('Canvas Kit endpoints', () => {
  let open: Served
  let unset: Served
  let linkId: string
  let lockedId: string
  beforeAll(async () => {
    const lib = await makeLibrary()
    linkId = await shared(lib, 'open', 'Open tour')
    lockedId = await shared(lib, 'locked', 'Locked tour', { privacy: 'password', password: 'hunter22' })
    open = await serve(intercomApp, contextFor(lib, { intercom: { clientSecret: SECRET } }))
    unset = await serve(intercomApp, contextFor(lib))
  })
  afterAll(async () => {
    await open.close()
    await unset.close()
  })

  const post = (served: Served, route: string, json: unknown, secret: string | null = SECRET) => {
    const body = typeof json === 'string' ? json : JSON.stringify(json)
    return served.call(`/apps/intercom/${route}`, { method: 'POST', body, headers: { 'Content-Type': 'application/json', ...(secret === null ? {} : { 'X-Body-Signature': sign(body, secret) }) } })
  }
  const inbox = { workspace_id: 'w1', admin: { type: 'admin', id: '1' }, conversation: { type: 'conversation', id: '9' } }

  it('refuses an unsigned or wrongly signed request on both URLs, and answers 503 with no secret saved', async () => {
    for (const route of ['initialize', 'submit']) {
      expect((await post(open, route, inbox, null)).status).toBe(401)
      expect((await post(open, route, inbox, 'wrong')).status).toBe(401)
      expect((await post(unset, route, inbox)).status).toBe(503)
    }
    const body = JSON.stringify(inbox)
    const tampered = await open.call('/apps/intercom/initialize', { method: 'POST', body: body.replace('w1', 'w2'), headers: { 'X-Body-Signature': sign(body, SECRET) } })
    expect(tampered.status).toBe(401)
  })

  it('rejects a signed body that is not JSON or not an object, and leaves other paths and GET alone', async () => {
    expect((await post(open, 'initialize', 'not json')).status).toBe(400)
    expect((await post(open, 'initialize', '[1]')).status).toBe(400)
    expect((await open.call('/apps/intercom/initialize')).status).toBe(404)
    expect((await post(open, 'configure', inbox)).status).toBe(404)
  })

  it('initialize in the Inbox returns a Canvas Kit canvas: a header and a list of recordings that submit', async () => {
    const r = await post(open, 'initialize', inbox)
    expect(r.status).toBe(200)
    const [header, list] = r.body.canvas.content.components
    expect(header).toMatchObject({ type: 'text', style: 'header' })
    expect(list.type).toBe('list')
    expect(list.items).toHaveLength(2)
    const item = list.items.find((i: any) => i.id === `pick:${linkId}`)
    expect(item).toEqual({
      type: 'item', id: `pick:${linkId}`, title: 'Open tour', subtitle: '1:23',
      image: `${PUBLIC_BASE}/v/${linkId}/preview.gif`, image_width: 64, image_height: 36, rounded_image: true, action: { type: 'submit' },
    })
    const locked = list.items.find((i: any) => i.id === `pick:${lockedId}`)
    expect(locked).toEqual({ type: 'item', id: `pick:${lockedId}`, title: 'Shared recording', action: { type: 'submit' } })
  })

  it('submit on a pick previews the recording with Insert into reply; Insert answers card_creation_options', async () => {
    const preview = await post(open, 'submit', { ...inbox, component_id: `pick:${linkId}`, input_values: {}, current_canvas: {} })
    const comps = preview.body.canvas.content.components
    expect(comps[0]).toMatchObject({ type: 'image', url: `${PUBLIC_BASE}/v/${linkId}/preview.gif`, width: 300, height: 169, action: { type: 'url', url: `${PUBLIC_BASE}/v/${linkId}` } })
    expect(comps.find((c: any) => c.id === `insert:${linkId}`)).toMatchObject({ type: 'button', label: 'Insert into reply', action: { type: 'submit' } })
    expect(comps.find((c: any) => c.id === 'play')).toBeUndefined()
    const insert = await post(open, 'submit', { ...inbox, component_id: `insert:${linkId}` })
    expect(insert.body).toEqual({ card_creation_options: { shareId: linkId } })
    const back = await post(open, 'submit', { ...inbox, component_id: 'back' })
    expect(back.body.canvas.content.components[1].type).toBe('list')
  })

  it('initialize for the card (Messenger or reply) shows picture, Watch, and Play here as a sheet', async () => {
    const r = await post(open, 'initialize', { workspace_id: 'w1', card_creation_options: { shareId: linkId }, context: { location: 'conversation' } })
    const comps = r.body.canvas.content.components
    expect(comps.map((c: any) => c.type)).toEqual(['image', 'text', 'text', 'button', 'button'])
    expect(comps[1]).toMatchObject({ text: 'Open tour', style: 'header' })
    expect(comps[3]).toMatchObject({ label: 'Watch', action: { type: 'url', url: `${PUBLIC_BASE}/v/${linkId}` } })
    expect(comps[4]).toMatchObject({ label: 'Play here', action: { type: 'sheet', url: `${PUBLIC_BASE}/e/${linkId}` } })
    for (const c of comps) if (c.type === 'image') expect(Number.isInteger(c.width) && Number.isInteger(c.height)).toBe(true)
  })

  it('honours preview false: the card is a plain Watch link, no title, picture or player', async () => {
    const r = await post(open, 'initialize', { workspace_id: 'w1', card_creation_options: { shareId: lockedId } })
    const text = JSON.stringify(r.body)
    expect(r.body.canvas.content.components.map((c: any) => c.type)).toEqual(['text', 'button'])
    expect(text).not.toMatch(/Locked tour|\.gif|sheet|"image"/)
    expect(text).toContain(`${PUBLIC_BASE}/v/${lockedId}`)
    const pick = await post(open, 'submit', { ...inbox, component_id: `pick:${lockedId}` })
    expect(JSON.stringify(pick.body)).not.toMatch(/Locked tour|\.gif/)
  })

  it('says so when a recording is no longer shared, and ignores a made-up share id', async () => {
    for (const shareId of ['Z'.repeat(22), '../../etc']) {
      const r = await post(open, 'initialize', { workspace_id: 'w1', card_creation_options: { shareId } })
      expect(r.body.canvas.content.components[0]).toMatchObject({ type: 'text', style: 'error' })
    }
    const insert = await post(open, 'submit', { ...inbox, component_id: `insert:${'Z'.repeat(22)}` })
    expect(insert.body.card_creation_options).toBeUndefined()
  })

  it('a Messenger home request with no card shows a short hint', async () => {
    const r = await post(open, 'initialize', { workspace_id: 'w1', context: { location: 'home' } })
    expect(r.body.canvas.content.components).toHaveLength(1)
  })
})
