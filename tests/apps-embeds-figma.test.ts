import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { readFile } from 'node:fs/promises'
import type { IncomingMessage, ServerResponse } from 'node:http'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { figmaApp, parseChapters, tokensOf } from '../src/apps/figma.js'
import { APPS, appById } from '../src/apps/index.js'
import { get, makeWorld, type World } from './apps-embeds-world.js'

const TOKEN = 'figma-token-aaaaaaaaaaaaaaaaaaaa'
const SECOND = 'figma-token-bbbbbbbbbbbbbbbbbbbb'
let w: World
let app: http.Server
let api: string
let open: string
let locked: string
let plain: string

beforeAll(async () => {
  w = await makeWorld()
  open = await w.make('walk1', 'Billing tour', { privacy: 'link', listed: true })
  locked = await w.make('lock1', 'Locked tour', { privacy: 'password', password: 'correct horse battery', listed: true })
  plain = await w.make('plain1', 'No chapters', { privacy: 'link' })
  // A recording without chapters: take them away (a new value saved over the old).
  await w.library.save({ ...(await w.library.get('plain1')), chapters: [] })
  w.config['figma'] = { token: `${TOKEN}\n${SECOND}, short` }
  // The relay mounts /apps/<id>/...; this is that mount, for the one app.
  app = http.createServer((req: IncomingMessage, res: ServerResponse) => {
    const url = new URL(req.url ?? '/', 'https://x.invalid')
    const parts = url.pathname.split('/').filter(Boolean)
    if (parts[0] !== 'apps' || parts[1] !== 'figma') return void res.writeHead(404).end()
    figmaApp.handle!(req, res, parts.slice(2), url, w.ctx).then((answered) => { if (!answered) res.writeHead(404).end() }, () => res.writeHead(500).end())
  })
  await new Promise<void>((r) => app.listen(0, '127.0.0.1', r))
  api = `http://127.0.0.1:${(app.address() as AddressInfo).port}/apps/figma`
})
afterAll(async () => {
  app.close()
  await w.close()
})

const auth = (token = TOKEN): RequestInit => ({ headers: { Authorization: `Bearer ${token}` } })

/** The first 24 bytes of a PNG: signature, then the IHDR width and height. */
function pngSize(bytes: Buffer): { width: number; height: number } {
  expect([...bytes.subarray(0, 8)]).toEqual([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
  expect(bytes.subarray(12, 16).toString('latin1')).toBe('IHDR')
  return { width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) }
}

describe('the Figma plugin manifest against Figma documented fields (developers.figma.com/docs/plugins/manifest/)', () => {
  it('has the required fields with the documented types and values', async () => {
    const m = JSON.parse(await readFile('apps/figma/manifest.json', 'utf8')) as Record<string, any>
    const documented = ['name', 'id', 'api', 'main', 'ui', 'editorType', 'documentAccess', 'networkAccess', 'parameters', 'parameterOnly', 'menu', 'relaunchButtons', 'enableProposedApi', 'enablePrivatePluginApi', 'build', 'permissions', 'capabilities', 'codegenLanguages', 'codegenPreferences']
    for (const key of Object.keys(m)) expect(documented, `unknown manifest field ${key}`).toContain(key)
    for (const key of ['name', 'id', 'api', 'main', 'editorType']) expect(m[key], key).toBeDefined()
    for (const key of ['name', 'id', 'api', 'main', 'ui']) expect(typeof m[key]).toBe('string')
    expect(m.editorType).toEqual(['figma', 'figjam'])
    expect(m.editorType.every((t: string) => ['figma', 'figjam', 'dev', 'slides', 'buzz'].includes(t))).toBe(true)
    // ["figjam", "dev"] is unsupported; ours is not that.
    expect(m.editorType).not.toEqual(['figjam', 'dev'])
    expect(m.documentAccess).toBe('dynamic-page')
    expect(m.main).toBe('code.js')
    expect(m.ui).toBe('ui.html')
    const net = m.networkAccess
    expect(Object.keys(net).every((k) => ['allowedDomains', 'reasoning', 'devAllowedDomains'].includes(k))).toBe(true)
    expect(net.allowedDomains.length).toBeGreaterThan(0)
    expect(net.allowedDomains).not.toContain('*')
    expect(net.allowedDomains.every((d: string) => d.startsWith('https://'))).toBe(true)
    expect(typeof net.reasoning).toBe('string')
    expect(Array.isArray(net.devAllowedDomains)).toBe(true)
  })

  it('ships main and ui files, and code.js is the plain tsc output of code.ts', async () => {
    const js = await readFile('apps/figma/code.js', 'utf8')
    const ts = await readFile('apps/figma/code.ts', 'utf8')
    expect(js).not.toMatch(/^\s*(import|export)\s/m)
    // The documented API the plugin relies on is used by the compiled file.
    for (const call of ['figma.showUI(__html__', 'figma.createFrame()', 'layoutMode', 'figma.createImage(', "type: 'IMAGE'", 'figma.loadFontAsync', 'setRangeHyperlink', 'createLinkPreviewAsync', 'figma.ui.onmessage', 'clientStorage']) {
      expect(ts, call).toContain(call)
      expect(js, call).toContain(call)
    }
    expect(ts).toContain("layoutMode = 'HORIZONTAL'")
    const ui = await readFile('apps/figma/ui.html', 'utf8')
    expect(ui).toContain('parent.postMessage({ pluginMessage')
    expect(ui).toContain('/apps/figma/')
    expect(ui).not.toMatch(/innerHTML/)
  })
})

describe('/apps/figma on the public server', () => {
  it('is listed in the apps index with a secret token field', () => {
    expect(appById('figma')).toBe(figmaApp)
    expect(APPS.map((a) => a.id)).toContain('figma')
    expect(figmaApp.fields[0]).toMatchObject({ key: 'token', secret: true, required: true })
    expect(figmaApp.folder).toBe('apps/figma')
  })

  it('checks the token: none, wrong, too short and a prefix are refused; each configured token works', async () => {
    expect((await get(`${api}/recent`)).status).toBe(401)
    expect((await get(`${api}/recent`, auth('nope'))).status).toBe(401)
    expect((await get(`${api}/recent`, auth('short'))).status).toBe(401)
    expect((await get(`${api}/recent`, auth(TOKEN.slice(0, -1)))).status).toBe(401)
    expect((await get(`${api}/recent`, auth(`${TOKEN}x`))).status).toBe(401)
    expect((await get(`${api}/recent`, auth(TOKEN))).status).toBe(200)
    expect((await get(`${api}/recent`, auth(SECOND))).status).toBe(200)
    expect((await get(`${api}/frames/${open}/1.png`)).status).toBe(401)
    const none = await get(`${api}/recent`)
    expect(none.headers.get('www-authenticate')).toContain('Bearer')
    expect(tokensOf(`${TOKEN}\n${SECOND}, short`)).toEqual([TOKEN, SECOND])
    w.config['figma'] = { token: '' }
    expect((await get(`${api}/recent`, auth(''))).status).toBe(401)
    w.config['figma'] = { token: `${TOKEN}\n${SECOND}, short` }
  })

  it('answers CORS for the plugin UI (a null origin), preflight without a token', async () => {
    const pre = await get(`${api}/frames/${open}`, { method: 'OPTIONS', headers: { Origin: 'null', 'Access-Control-Request-Method': 'GET', 'Access-Control-Request-Headers': 'authorization' } })
    expect(pre.status).toBe(204)
    expect(pre.headers.get('access-control-allow-origin')).toBe('*')
    expect(pre.headers.get('access-control-allow-headers')).toContain('Authorization')
    const r = await get(`${api}/recent`, auth())
    expect(r.headers.get('access-control-allow-origin')).toBe('*')
    expect((await get(`${api}/recent`, { ...auth(), method: 'DELETE' })).status).toBe(405)
  })

  it('recent lists shared recordings, hiding titles of protected ones', async () => {
    const r = (await get(`${api}/recent`, auth())).json
    const byId = new Map<string, any>(r.recordings.map((x: any) => [x.shareId, x]))
    expect(byId.get(open)).toMatchObject({ title: 'Billing tour', url: `${w.base}/v/${open}`, embedUrl: `${w.base}/e/${open}`, durationMs: 9000 })
    expect(byId.get(open).posterUrl).toContain('/media/poster')
    expect(byId.get(locked)).toMatchObject({ title: 'A FormRec recording', durationMs: 0 })
    expect(byId.get(locked).posterUrl).toBeUndefined()
    expect(JSON.stringify(r)).not.toContain('Locked tour')
  })

  it('frames: one step per chapter with a timestamped link, and a single step without chapters', async () => {
    const r = (await get(`${api}/frames/${open}`, auth())).json
    expect(r).toMatchObject({ shareId: open, title: 'Billing tour', url: `${w.base}/v/${open}` })
    expect(r.steps.map((s: any) => [s.index, s.atMs, s.title, s.link])).toEqual([
      [1, 0, 'Open the <billing> page', `${w.base}/v/${open}?t=0s`],
      [2, 3000, 'Pick a plan', `${w.base}/v/${open}?t=3s`],
      [3, 6000, 'Confirm', `${w.base}/v/${open}?t=6s`],
    ])
    expect(r.steps[1].png).toBe(`/apps/figma/frames/${open}/2.png`)
    const one = (await get(`${api}/frames/${plain}`, auth())).json
    expect(one.steps).toHaveLength(1)
    expect(one.steps[0]).toMatchObject({ index: 1, atMs: 0, title: 'No chapters' })
  })

  it('serves a PNG for each step of a recording with chapters (apps crossing ai figma frames)', async () => {
    const sizes: { width: number; height: number }[] = []
    const frames: Buffer[] = []
    for (const n of [1, 2, 3]) {
      const res = await fetch(`${api}/frames/${open}/${n}.png`, auth())
      expect(res.status).toBe(200)
      expect(res.headers.get('content-type')).toBe('image/png')
      const bytes = Buffer.from(await res.arrayBuffer())
      expect(Number(res.headers.get('content-length'))).toBe(bytes.length)
      sizes.push(pngSize(bytes))
      frames.push(bytes)
    }
    expect(sizes).toEqual([{ width: 320, height: 180 }, { width: 320, height: 180 }, { width: 320, height: 180 }])
    // The pictures are of different moments (the test pattern's clock moves), not the same frame three times.
    expect(frames[0]!.equals(frames[2]!)).toBe(false)
    // The same frames the AI feature's zip would hold: framePng is the one function.
    const { framePng } = await import('../src/features/ai/figma.js')
    const direct = await framePng(`${w.base}/s-api/${open}/media/video`, 3000)
    expect(direct.equals(frames[1]!)).toBe(true)
  })

  it('refuses a missing step, a bad share id, a non-numeric step and a protected share', async () => {
    expect((await get(`${api}/frames/${open}/9.png`, auth())).status).toBe(404)
    expect((await get(`${api}/frames/${open}/x.png`, auth())).status).toBe(404)
    expect((await get(`${api}/frames/not-a-share`, auth())).status).toBe(404)
    expect((await get(`${api}/frames/AAAAAAAAAAAAAAAAAAAAAA`, auth())).status).toBe(404)
    const protectedList = await get(`${api}/frames/${locked}`, auth())
    expect(protectedList.status).toBe(403)
    expect((await get(`${api}/frames/${locked}/1.png`, auth())).status).toBe(403)
    expect(protectedList.text).not.toContain('Locked tour')
    expect((await get(`${api}/other`, auth())).status).toBe(404)
  })

  it('parses chapters.vtt cues', () => {
    expect(parseChapters('WEBVTT\n\na\n00:00:00.000 --> 00:00:03.000\nOne\n\nb\n01:02.500 --> 01:10.000\nTwo\nlines\n\n1:00:00.000 --> 1:00:01.000\nHour\n')).toEqual([
      { atMs: 0, title: 'One' }, { atMs: 62_500, title: 'Two lines' }, { atMs: 3_600_000, title: 'Hour' },
    ])
    expect(parseChapters('not vtt')).toEqual([])
  })
})
