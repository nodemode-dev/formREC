/**
 * Keystrokes on screen from the headless runner, end to end (crosses runner, keycast, workspace and mcp). A real walkthrough
 * in Chromium presses shortcuts and named keys, types into a field and fills a password from a secret. The recording keeps
 * the presses as labels and the typing as counts; the typed text is in no label; the secret is in no file of the recording's
 * folder. Then the keycast routes, the workspace's share switch and the MCP tool answer for that recording.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import http from 'node:http'
import { readdir, readFile } from 'node:fs/promises'
import path from 'node:path'
import type { AddressInfo } from 'node:net'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { chromium, type Browser } from 'playwright'
import { createApp, type App } from '../src/app.js'
import { recordWalkthrough } from '../src/runner/headless.js'
import { parseWalkthrough, type Walkthrough } from '../src/model/walkthrough.js'
import { FEATURES } from '../src/features/index.js'
import { tempDir } from './helpers.js'

const TOKEN = 'k'.repeat(40)
const SECRET = 's3cr3t-Pa55w0rd-ZZ'
const TYPED = 'meeting about invoices'
const PAGE = `<!doctype html><meta charset="utf-8"><title>Keys</title>
<h1>Keys</h1>
<label>Search <input id="q" aria-label="Search"></label>
<label>Notes <input id="n" aria-label="Notes"></label>
<label>Access code <input id="p" type="password" aria-label="Access code" autocomplete="current-password"></label>
<script>document.addEventListener('keydown', (e) => { if (e.ctrlKey && e.key === 'k') { e.preventDefault(); document.getElementById('q').focus() } })</script>`

let site: http.Server
let siteUrl: string
let browser: Browser
let app: App
let base: string
let id: string
let dataDir: string

const fast = { minHoldMs: 0, cursorMs: 50, settleMs: 100, typingDelayMs: 5 }

function parse(input: unknown): Walkthrough {
  const result = parseWalkthrough(input)
  if (!result.ok) throw new Error(result.errors.join('\n'))
  return result.walkthrough
}

async function owner(p: string, method = 'GET', body?: unknown): Promise<{ status: number; body: any }> {
  const res = await fetch(`${base}${p}`, { method, headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) })
  return { status: res.status, body: await res.json().catch(() => ({})) }
}

// The recording's features may still be writing (transcripts, AI outputs): an atomic write's `<name>.<tail>.tmp` or a
// `.part` is renamed away at any moment, so it is not listed; the file it becomes is, and is read below.
async function* files(dir: string): AsyncGenerator<string> {
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) yield* files(full)
    else if (!/\.(part|tmp)$/.test(entry.name)) yield full
  }
}

beforeAll(async () => {
  site = http.createServer((_req, res) => res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end(PAGE))
  await new Promise<void>((r) => site.listen(0, '127.0.0.1', r))
  siteUrl = `http://127.0.0.1:${(site.address() as AddressInfo).port}`
  browser = await chromium.launch()
  dataDir = await tempDir('formrec-keycast-')
  app = createApp({ dataDir, token: TOKEN, webDir: path.resolve(import.meta.dirname, '..', 'dist', 'web') })
  await new Promise<void>((r) => app.server.listen(0, '127.0.0.1', r))
  base = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`
  const walk = parse({
    formrec: 1, title: 'Keys walkthrough', goal: 'Press keys and type', baseUrl: siteUrl, viewport: { width: 800, height: 500 }, pace: fast,
    steps: [
      { id: 'open', title: 'Open', say: 'The page.', action: { kind: 'goto', url: '/' } },
      { id: 'search', title: 'Search', say: 'Jump to search.', action: { kind: 'press', key: 'Control+K' } },
      { id: 'notes', title: 'Notes', say: 'Write notes.', action: { kind: 'fill', target: { label: 'Notes' }, value: TYPED } },
      { id: 'code', title: 'Code', say: 'The code is a secret.', action: { kind: 'fill', target: { label: 'Access code' }, secret: 'SITE_PASSWORD' } },
      { id: 'tabs', title: 'Tab on', action: { kind: 'press', key: 'Tab', times: 3 } },
      { id: 'enter', title: 'Enter', action: { kind: 'press', key: 'Enter' } },
      { id: 'type', title: 'Type', action: { kind: 'type', text: 'hello' } },
      { id: 'letter', title: 'One letter', action: { kind: 'press', key: 'a' } },
    ],
  })
  const rec = await recordWalkthrough(walk, { library: app.features.library, browser, env: { FORMREC_SECRET_SITE_PASSWORD: SECRET }, quality: 'standard' })
  id = rec.id
}, 180_000)

afterAll(async () => {
  await browser?.close()
  await app?.close()
  await new Promise<void>((r) => site?.close(() => r()))
})

describe('the runner records keys', () => {
  it('keeps presses as labels and typing as counts, in order, on the timeline', async () => {
    const rec = (await owner(`/api/recordings/${id}`)).body
    expect(rec.keys.map((k: { label: string }) => k.label)).toEqual([
      'Ctrl+K', 'typed 22 characters', 'Tab x3', 'Enter', 'typed 5 characters', 'typed 1 character',
    ])
    const times = rec.keys.map((k: { atMs: number }) => k.atMs)
    expect([...times].sort((a, b) => a - b)).toEqual(times)
    expect(times[0]).toBeGreaterThan(0)
    expect(times[times.length - 1]).toBeLessThanOrEqual(rec.durationMs)
  })

  it('never keeps typed text in a label, and records nothing at all for the secret fill', async () => {
    const rec = (await owner(`/api/recordings/${id}`)).body
    const all = JSON.stringify(rec.keys)
    for (const text of [TYPED, 'hello', 'invoices', SECRET]) expect(all).not.toContain(text)
    // Six keys for eight steps: the goto, the secret fill (and the waits) make none.
    expect(rec.keys).toHaveLength(6)
  })

  it('leaves the secret in no file of the recording folder', async () => {
    const dir = app.features.library.folder(id)
    const seen: string[] = []
    for await (const file of files(dir)) {
      // A file deleted between the listing and the read (a work file removed when the work ends) holds nothing now.
      const bytes = await readFile(file).catch((e: NodeJS.ErrnoException) => { if (e.code === 'ENOENT') return undefined; throw e })
      if (!bytes) continue
      seen.push(path.relative(dir, file))
      expect(bytes.includes(Buffer.from(SECRET)), `${file} holds the secret`).toBe(false)
      expect(bytes.includes(Buffer.from(encodeURIComponent(SECRET))), `${file} holds the encoded secret`).toBe(false)
    }
    expect(seen).toContain('recording.json')
    expect(seen).toContain('video.webm')
  })
})

describe('the keycast routes', () => {
  it('answers with the keys, the source and the default choices', async () => {
    const got = await owner(`/api/keycast/${id}`)
    expect(got.status).toBe(200)
    expect(got.body.source).toBe('runner')
    expect(got.body.keys).toHaveLength(6)
    expect(got.body.prefs).toEqual({ on: true, position: 'bottom-center', size: 3, showMs: 1500 })
    expect(got.body.share).toBe(false)
  })

  it('needs the token, refuses nonsense and knows only recordings it has', async () => {
    expect((await fetch(`${base}/api/keycast/${id}`)).status).toBe(401)
    expect((await owner(`/api/keycast/${id}`, 'PUT', { size: 9 })).status).toBe(400)
    expect((await owner(`/api/keycast/${id}`, 'PUT', { position: 'middle' })).status).toBe(400)
    expect((await owner('/api/keycast/no-such-recording')).status).toBe(404)
  })

  it('saves choices, and the share switch is the workspace\'s per-video setting', async () => {
    const put = await owner(`/api/keycast/${id}`, 'PUT', { position: 'top-right', size: 5, showMs: 2500, share: true })
    expect(put.status).toBe(200)
    expect(put.body.prefs).toEqual({ on: true, position: 'top-right', size: 5, showMs: 2500 })
    expect(put.body.share).toBe(true)
    expect((await owner(`/api/keycast/${id}`)).body.prefs.position).toBe('top-right')
    // A change names what it changes: the other choices stay as they were.
    const one = await owner(`/api/keycast/${id}`, 'PUT', { size: 2 })
    expect(one.body.prefs).toEqual({ on: true, position: 'top-right', size: 2, showMs: 2500 })
    expect(one.body.share).toBe(true)
    const settings = await owner(`/api/workspace/recordings/${id}/settings`)
    expect(settings.body.settings?.keycast ?? settings.body.keycast).toBe(true)
    const defaults = await owner('/api/workspace/policy')
    expect(JSON.stringify(defaults.body)).toContain('"keycast":false')
    await owner(`/api/keycast/${id}`, 'PUT', { share: false, position: 'bottom-center', size: 3, showMs: 1500 })
  })
})

describe('formrec_keycast', () => {
  it('reads and changes the choices and answers with counts, never the keys', async () => {
    const server = new McpServer({ name: 'test', version: '1' })
    const feature = FEATURES.find((f) => f.id === 'keycast')!
    feature.mcp!(server, { library: app.features.library, dataDir, playerBase: async () => undefined })
    const [a, b] = InMemoryTransport.createLinkedPair()
    await server.connect(a)
    const client = new Client({ name: 'test', version: '1' })
    await client.connect(b)
    const tools = (await client.listTools()).tools
    const tool = tools.find((t) => t.name === 'formrec_keycast')!
    expect(tool.title).toBe('Keystrokes on screen')
    expect(tool.annotations?.readOnlyHint).toBe(false)
    const call = async (args: Record<string, unknown>): Promise<{ text: string; json: any; isError?: boolean }> => {
      const r = (await client.callTool({ name: 'formrec_keycast', arguments: args })) as { content: { text: string }[]; isError?: boolean }
      const text = r.content[0]!.text
      let json: any
      try { json = JSON.parse(text) } catch { json = undefined }
      return { text, json, isError: r.isError }
    }
    const read = await call({ recording: id })
    expect(read.json.counts).toEqual({ total: 6, shortcuts: 1, namedKeys: 2, typedCounts: 3 })
    expect(read.json.source).toBe('runner')
    for (const label of ['Ctrl+K', 'Tab x3', 'Enter', 'typed 22']) expect(read.text).not.toContain(label)
    const changed = await call({ recording: id, position: 'top-left', size: 2, share: true })
    expect(changed.json.prefs.position).toBe('top-left')
    expect(changed.json.share).toBe(true)
    expect((await owner(`/api/keycast/${id}`)).body.share).toBe(true)
    expect((await call({ recording: id, size: 9 })).isError).toBe(true)
    await client.close()
  })
})
