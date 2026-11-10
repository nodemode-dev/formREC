/**
 * The desktop feature's distraction and display routes and MCP tools, on a real server (port 0, a temp data folder).
 * The operating system's tools are replaced by a recorder that answers reads like GNOME would and checks the exact
 * commands run; what the commands do is the system's, and is not run here.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { existsSync } from 'node:fs'
import { readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
import type { AddressInfo } from 'node:net'
import { createApp, type App } from '../src/app.js'
import { feature } from '../src/features/desktop/index.js'
import { Distractions, useDistractions } from '../src/features/desktop/distractions.js'
import { statePath } from '../src/features/desktop/tidy.js'
import { Library } from '../src/store/library.js'
import { tempDir } from './helpers.js'

const TOKEN = 'n'.repeat(40)
let app: App
let dataDir: string
let base: string
const ran: string[][] = []

const answers: Record<string, string | undefined> = {
  'gsettings get org.gnome.desktop.notifications show-banners': 'true\n',
  'gnome-extensions list --enabled': 'appindicatorsupport@rgcjonas.gmail.com\nding@rastersoft.com\n',
}
const exec = async (argv: string[]): Promise<string | undefined> => {
  ran.push(argv)
  return argv.join(' ') in answers ? answers[argv.join(' ')] : ''
}

async function call(p: string, method = 'GET', body?: unknown): Promise<{ status: number; json: any }> {
  const res = await fetch(`${base}${p}`, { method, headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) })
  return { status: res.status, json: await res.json() }
}

beforeAll(async () => {
  dataDir = await tempDir('formrec-desktop-native-')
  useDistractions(dataDir, new Distractions(path.join(dataDir, 'desktop'), { os: 'linux', desktop: 'gnome' }, exec))
  app = createApp({ dataDir, token: TOKEN, webDir: path.resolve(import.meta.dirname, '..', 'dist', 'web'), guestPort: 0, guestHost: '127.0.0.1', addresses: () => ['127.0.0.1'] })
  await new Promise<void>((r) => app.server.listen(0, '127.0.0.1', r))
  base = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`
})
afterAll(async () => {
  await app?.close()
})

describe('distraction routes', () => {
  it('need the token', async () => {
    expect((await fetch(`${base}/api/desktop/distractions`)).status).toBe(401)
  })

  it('say what this computer would change, and that nothing is changed yet', async () => {
    const { json } = await call('/api/desktop/distractions')
    expect(json).toMatchObject({ os: 'linux', desktop: 'gnome', active: { hide: [], quiet: [] } })
    expect(json.hide.changes).toEqual(['desktop icons'])
    expect(json.quiet.changes).toEqual(['notification banners'])
    expect(json.quiet.guidance).toContain('banners')
  })

  it('apply saves the undo commands first, changes only what is not as wanted, and restore puts it back', async () => {
    ran.length = 0
    const applied = await call('/api/desktop/distractions/apply', 'POST', { hide: true, quiet: true })
    expect(applied.status).toBe(200)
    expect(applied.json.active).toEqual({ hide: ['desktop icons'], quiet: ['notification banners'] })
    expect(ran).toContainEqual(['gnome-extensions', 'disable', 'ding@rastersoft.com'])
    expect(ran).toContainEqual(['gsettings', 'set', 'org.gnome.desktop.notifications', 'show-banners', 'false'])
    expect(ran).not.toContainEqual(['gnome-extensions', 'disable', 'desktop-icons@csoriano'])
    const saved = JSON.parse(await readFile(statePath(path.join(dataDir, 'desktop'), 'quiet'), 'utf8'))
    expect(saved.applied[0].undo).toEqual([['gsettings', 'set', 'org.gnome.desktop.notifications', 'show-banners', 'true']])
    const twice = await call('/api/desktop/distractions/apply', 'POST', { hide: true, quiet: true })
    expect(twice.json.active.quiet).toEqual(['notification banners'])
    ran.length = 0
    const restored = await call('/api/desktop/distractions/restore', 'POST', {})
    expect(restored.json.active).toEqual({ hide: [], quiet: [] })
    expect(ran).toContainEqual(['gnome-extensions', 'enable', 'ding@rastersoft.com'])
    expect(ran).toContainEqual(['gsettings', 'set', 'org.gnome.desktop.notifications', 'show-banners', 'true'])
    expect(existsSync(statePath(path.join(dataDir, 'desktop'), 'quiet'))).toBe(false)
  })

  it('a start after a crash undoes the state the crash left', async () => {
    const dir = path.join(dataDir, 'desktop')
    await writeFile(statePath(dir, 'quiet'), JSON.stringify({ formrec: 1, applied: [{ what: 'notification banners', undo: [['gsettings', 'set', 'org.gnome.desktop.notifications', 'show-banners', 'true']] }] }))
    expect((await call('/api/desktop/distractions')).json.active.quiet).toEqual(['unfinished take'])
    ran.length = 0
    await feature.start!({ dataDir } as never)
    expect(ran).toEqual([['gsettings', 'set', 'org.gnome.desktop.notifications', 'show-banners', 'true']])
    expect((await call('/api/desktop/distractions')).json.active.quiet).toEqual([])
  })

  it('refuses a bad body, and has nothing to set up on GNOME', async () => {
    expect((await call('/api/desktop/distractions/apply', 'POST', { hide: 'yes' })).status).toBe(400)
    expect((await call('/api/desktop/distractions/setup', 'POST', {})).status).toBe(404)
  })

  it('opens the set up where the system has one', async () => {
    const mac = new Distractions(path.join(dataDir, 'desktop'), { os: 'macos', desktop: 'other' }, exec)
    ran.length = 0
    expect(await mac.setupQuiet()).toBe(true)
    expect(ran).toEqual([['open', 'shortcuts://create-shortcut']])
  })
})

describe('display routes', () => {
  const displays = [
    { id: '0,0,1920x1080', index: 0, name: 'DP-1', x: 0, y: 0, width: 1920, height: 1080, scale: 1, primary: true },
    { id: '1920,0,2560x1440', index: 1, name: 'HDMI-1', x: 1920, y: 0, width: 2560, height: 1440, scale: 1, primary: false },
  ]

  it('keeps the list a shell or browser reports, and the pick', async () => {
    expect((await call('/api/desktop/displays')).json).toMatchObject({ source: 'none', displays: [], picked: null })
    const put = await call('/api/desktop/displays', 'PUT', { formrec: 1, source: 'shell', displays })
    expect(put.json.displays).toHaveLength(2)
    const pick = await call('/api/desktop/display', 'PUT', { id: '1920,0,2560x1440' })
    expect(pick.json.picked).toBe('1920,0,2560x1440')
    expect((await call('/api/desktop/settings')).json.display).toBe('1920,0,2560x1440')
    expect((await call('/api/desktop/display', 'PUT', { id: 'nope' })).status).toBe(404)
    expect((await call('/api/desktop/display', 'PUT', { id: null })).json.picked).toBeNull()
  })

  it('refuses a list with a display that is not one', async () => {
    expect((await call('/api/desktop/displays', 'PUT', { source: 'shell', displays: [{ id: 'x', index: 0, name: 'x', x: 0, y: 0, width: 0, height: 10 }] })).status).toBe(400)
    expect((await call('/api/desktop/displays', 'PUT', { source: 'cloud', displays: [] })).status).toBe(400)
  })

  it('a name saved by an older version still finds its display', async () => {
    await call('/api/desktop/settings', 'PUT', { ...(await call('/api/desktop/settings')).json, display: 'HDMI-1' })
    expect((await call('/api/desktop/displays')).json.picked).toBe('1920,0,2560x1440')
  })
})

describe('MCP tools', () => {
  const tools = new Map<string, { config: any; handler: (a: any) => Promise<any> }>()
  beforeAll(() => {
    const server = { registerTool: (name: string, config: any, handler: any) => tools.set(name, { config, handler }) }
    feature.mcp!(server as never, { library: new Library(dataDir), dataDir, playerBase: async () => undefined })
  })
  const text = async (name: string, args: unknown) => JSON.parse((await tools.get(name)!.handler(args)).content[0].text)

  it('formrec_desktop_distractions reads, applies and restores', async () => {
    expect(tools.get('formrec_desktop_distractions')!.config.annotations.readOnlyHint).toBe(false)
    expect((await text('formrec_desktop_distractions', { action: 'status' })).active.quiet).toEqual([])
    expect((await text('formrec_desktop_distractions', { action: 'apply', quiet: true })).active.quiet).toEqual(['notification banners'])
    expect((await text('formrec_desktop_distractions', { action: 'restore' })).active.quiet).toEqual([])
  })

  it('formrec_desktop_displays lists the displays and picks one that is in the list', async () => {
    await call('/api/desktop/displays', 'PUT', { formrec: 1, source: 'browser', displays: [{ id: '0,0,1280x720', index: 0, name: 'Only', x: 0, y: 0, width: 1280, height: 720, scale: 1, primary: true }] })
    expect((await text('formrec_desktop_displays', {})).picked).toBeNull()
    expect((await text('formrec_desktop_displays', { pick: '0,0,1280x720' })).picked).toBe('0,0,1280x720')
    expect((await text('formrec_desktop_displays', { pick: 'elsewhere' })).picked).toBe('0,0,1280x720')
    expect((await text('formrec_desktop_displays', { pick: null })).picked).toBeNull()
  })
})
