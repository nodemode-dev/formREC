/**
 * Picture guides (documents/guide.ts): a recording with steps becomes numbered steps with their pictures. Real FFmpeg
 * (the hotspot is read back by pixel from the picture it was drawn into, and the demo's own picture is shown to be
 * unchanged), real Chromium (the HTML page loads every picture; the PDF is printed by it), a real unzip, the real
 * form.md binary (the page's Markdown reads back the pictures in order and form.md serves them) and a Confluence that
 * checks the request shapes Atlassian documents (it is not reachable here).
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { readdir, readFile } from 'node:fs/promises'
import http from 'node:http'
import net from 'node:net'
import type { AddressInfo } from 'node:net'
import path from 'node:path'
import { spawn, type ChildProcess } from 'node:child_process'
import { chromium } from 'playwright'
import { createApp, type App } from '../src/app.js'
import { buildServer } from '../src/mcp/server.js'
import { Library } from '../src/store/library.js'
import { renderMarkdown, plainLine } from '../src/features/documents/guide.js'
import { recorderBrowsers } from '../src/runner/browsers.js'
import { tempDir } from './helpers.js'
import type { Recording } from '../src/model/recording.js'

const TOKEN = 'g'.repeat(40)
const REC = 'guide-rec'
const auth = { Authorization: `Bearer ${TOKEN}` }
const FORMMD = process.env['FORMMD_BIN'] ?? '/tmp/formmd-bin/form-md'

function ffmpegThere(): boolean {
  try { execFileSync('ffmpeg', ['-version'], { stdio: 'ignore' }); return true } catch { return false }
}
const FFMPEG = ffmpegThere()
const BLUE = [0x22, 0x55, 0xaa]
const ORANGE = [0xf9, 0x73, 0x16]

let app: App
let library: Library
let dataDir: string
let base: string

const sha = (b: Buffer): string => createHash('sha256').update(b).digest('hex')

async function api(method: string, p: string, body?: unknown): Promise<{ status: number; json: any }> {
  const res = await fetch(`${base}${p}`, { method, headers: { ...auth, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) }, body: body === undefined ? undefined : JSON.stringify(body) })
  return { status: res.status, json: await res.json().catch(() => ({})) }
}

/** The RGB of one pixel of a picture, decoded by FFmpeg. */
function pixel(file: string, x: number, y: number, width: number, height: number): number[] {
  const raw = execFileSync('ffmpeg', ['-v', 'error', '-i', file, '-frames:v', '1', '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-'], { maxBuffer: 64 * 1024 * 1024 })
  expect(raw.length).toBe(width * height * 3)
  const at = (y * width + x) * 3
  return [raw[at]!, raw[at + 1]!, raw[at + 2]!]
}

const near = (got: number[], want: number[], slack = 28): boolean => got.every((v, i) => Math.abs(v - want[i]!) <= slack)

beforeAll(async () => {
  dataDir = await tempDir('formrec-guide-')
  library = new Library(dataDir)
  await library.prepare(REC)
  const dir = library.folder(REC)
  if (FFMPEG) execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'color=c=0x2255aa:size=640x360:rate=10', '-t', '9', '-c:v', 'libx264', '-pix_fmt', 'yuv444p', path.join(dir, 'video.mp4')])
  await library.save({
    formrec: 1, id: REC, title: 'Release notes tour', summary: 'A tour of the <release> notes page.\n\nIt ends on the billing plans.', source: 'person', createdAt: '2026-11-01T10:00:00.000Z',
    mode: 'walkthrough', video: 'video.mp4', durationMs: 9000, viewport: { width: 640, height: 360 },
    chapters: [
      { stepId: 'a', title: 'Open the <billing> page', say: 'Click the *Billing* tab.\n\nIt is on the left.', startMs: 0, endMs: 3000, code: [], action: 'click', actionMs: 1000, box: { x: 100, y: 80, width: 200, height: 100 } },
      { stepId: 'b', title: 'Pick [a] plan', say: 'Choose the team plan.', startMs: 3000, endMs: 6000, code: [], action: 'click', actionMs: 4000, box: { x: 400, y: 200, width: 120, height: 60 } },
      { stepId: 'c', title: 'Confirm', say: 'Done.', startMs: 6000, endMs: 9000, code: [] },
    ],
  } as Recording)
  app = createApp({ dataDir, token: TOKEN, addresses: () => [] })
  await new Promise<void>((r) => app.server.listen(0, '127.0.0.1', r))
  base = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`
}, 90_000)

afterAll(async () => {
  await app?.close()
})

describe.skipIf(!FFMPEG)('a picture guide from a recording', () => {
  let zipFile = ''
  let demoBefore: Record<string, string> = {}

  it('says what it would hold before anything is made, and refuses a recording with no steps', async () => {
    const state = await api('GET', `/api/documents/guide/${REC}`)
    expect(state.status).toBe(200)
    expect(state.json).toMatchObject({ steps: 0, built: false, canBuild: true, ffmpeg: true, formmd: false, confluence: false })
    await library.prepare('no-steps')
    await library.save({ formrec: 1, id: 'no-steps', title: 'Nothing', summary: '', source: 'person', createdAt: '2026-11-01T10:00:00.000Z', mode: 'walkthrough', video: 'video.mp4', durationMs: 1000, chapters: [] } as Recording)
    const none = await api('POST', '/api/documents/guide/no-steps', { format: 'html' })
    expect(none.status).toBe(409)
    expect(none.json.error).toMatch(/no picture|no steps/)
    expect((await api('POST', '/api/documents/guide/missing', { format: 'html' })).status).toBe(404)
  })

  it('makes the HTML: three numbered steps, each picture inline with its hotspot, the words escaped, nothing fetched', async () => {
    const made = await api('POST', `/api/documents/guide/${REC}`, { format: 'html' })
    expect(made.status).toBe(200)
    expect(made.json).toMatchObject({ kind: 'file', format: 'html', steps: 3, hidden: 0 })
    const html = await readFile(made.json.file, 'utf8')
    expect((html.match(/<img src="data:image\/webp;base64,/g) ?? []).length).toBe(3)
    expect(html).not.toMatch(/(?:src|href)="https?:/)
    expect(html).toContain('Open the &lt;billing&gt; page')
    expect(html).not.toContain('<billing>')
    expect(html).toContain('A tour of the &lt;release&gt; notes page.')
    expect(html).toContain('Click the *Billing* tab.')
    const order = [...html.matchAll(/data-step="(\d)"/g)].map((m) => m[1])
    expect(order).toEqual(['1', '2', '3'])
    // The demo exists now, with its own pictures, which the guide must not have touched.
    const files = (await readdir(library.folder(REC))).filter((n) => /^interactive-\d\.webp$/.test(n)).sort()
    expect(files).toEqual(['interactive-1.webp', 'interactive-2.webp', 'interactive-3.webp'])
    demoBefore = Object.fromEntries(await Promise.all(files.map(async (n) => [n, sha(await readFile(path.join(library.folder(REC), n)))])))
  })

  it('loads in Chromium with every picture decoded, in order', async () => {
    if (!recorderBrowsers().headless) return
    const file = path.join(dataDir, 'documents', 'guides', REC, 'guide.html')
    const browser = await chromium.launch({ headless: true })
    try {
      const page = await browser.newPage()
      await page.goto(`file://${file}`)
      const got = await page.evaluate(`Array.from(document.images).map((i) => [i.complete, i.naturalWidth, i.naturalHeight, i.getAttribute('alt')])`) as [boolean, number, number, string][]
      expect(got).toEqual([
        [true, 640, 360, 'Step 1: Open the <billing> page'],
        [true, 640, 360, 'Step 2: Pick [a] plan'],
        [true, 640, 360, 'Step 3: Confirm'],
      ])
      const headings = await page.evaluate(`Array.from(document.querySelectorAll('h2')).map((h) => h.textContent)`) as string[]
      expect(headings).toEqual(['1Open the <billing> page', '2Pick [a] plan', '3Confirm'])
    } finally {
      await browser.close()
    }
  }, 60_000)

  it('draws the hotspot into the guide\'s copy, by pixel, and leaves the demo\'s own pictures as they were', async () => {
    const made = await api('POST', `/api/documents/guide/${REC}`, { format: 'markdown' })
    expect(made.status).toBe(200)
    zipFile = made.json.file
    const out = await tempDir('formrec-guide-unzip-')
    execFileSync('unzip', ['-q', zipFile, '-d', out])
    expect((await readdir(path.join(out, 'images'))).sort()).toEqual(['step-1.webp', 'step-2.webp', 'step-3.webp'])
    const one = path.join(out, 'images', 'step-1.webp')
    // Step 1's box is x 100..300, y 80..180: an outline on its edge, the faint fill inside, the picture's blue outside.
    expect(near(pixel(one, 101, 130, 640, 360), ORANGE)).toBe(true)
    expect(near(pixel(one, 200, 130, 640, 360), [BLUE[0]! * 0.82 + ORANGE[0]! * 0.18, BLUE[1]! * 0.82 + ORANGE[1]! * 0.18, BLUE[2]! * 0.82 + ORANGE[2]! * 0.18], 18)).toBe(true)
    expect(near(pixel(one, 50, 40, 640, 360), BLUE)).toBe(true)
    expect(near(pixel(one, 500, 300, 640, 360), BLUE)).toBe(true)
    // Step 3 has no box: its picture is the demo's, byte for byte.
    expect(sha(await readFile(path.join(out, 'images', 'step-3.webp')))).toBe(demoBefore['interactive-3.webp'])
    // The demo's step 1 picture has no drawing in it.
    expect(near(pixel(path.join(library.folder(REC), 'interactive-1.webp'), 101, 130, 640, 360), BLUE)).toBe(true)
    for (const [name, hash] of Object.entries(demoBefore)) expect(sha(await readFile(path.join(library.folder(REC), name))), name).toBe(hash)
  })

  it('writes Markdown with an images folder, in a valid zip, with the text escaped', async () => {
    execFileSync('unzip', ['-tq', zipFile])
    const md = execFileSync('unzip', ['-p', zipFile, 'guide.md']).toString('utf8')
    expect(md.startsWith('# Release notes tour\n')).toBe(true)
    expect([...md.matchAll(/!\[([^\]]*)\]\((images\/step-\d\.webp)\)/g)].map((m) => [m[1], m[2]])).toEqual([
      ['Step 1: Open the billing page', 'images/step-1.webp'],
      ['Step 2: Pick (a) plan', 'images/step-2.webp'],
      ['Step 3: Confirm', 'images/step-3.webp'],
    ])
    expect(md).toContain('## 1. Open the \\<billing\\> page')
    expect(md).toContain('Click the \\*Billing\\* tab.')
    expect(md).toContain('A tour of the \\<release\\> notes page.')
  })

  it('prints the PDF with Chromium: one page per step or fewer, the titles and all three pictures in it', async () => {
    if (!recorderBrowsers().headless) {
      const refused = await api('POST', `/api/documents/guide/${REC}`, { format: 'pdf' })
      expect(refused.status).toBe(501)
      expect(refused.json.error).toMatch(/recorder browser/)
      return
    }
    const made = await api('POST', `/api/documents/guide/${REC}`, { format: 'pdf' })
    expect(made.status).toBe(200)
    const head = (await readFile(made.json.file)).subarray(0, 5).toString('latin1')
    expect(head).toBe('%PDF-')
    const text = execFileSync('pdftotext', [made.json.file, '-']).toString('utf8')
    expect(text.indexOf('Open the <billing> page')).toBeGreaterThan(-1)
    expect(text.indexOf('Pick [a] plan')).toBeGreaterThan(text.indexOf('Open the <billing> page'))
    expect(text.indexOf('Confirm')).toBeGreaterThan(text.indexOf('Pick [a] plan'))
    const images = execFileSync('pdfimages', ['-list', made.json.file]).toString('utf8').split('\n').filter((l) => /^\s*\d+\s+\d+\s+image/.test(l))
    expect(images.length).toBe(3)
    const download = await fetch(`${base}/api/documents/guide/${REC}?format=pdf`, { headers: auth })
    expect(download.status).toBe(200)
    expect(download.headers.get('content-type')).toBe('application/pdf')
    expect(download.headers.get('content-disposition')).toContain('release-notes-tour-guide.pdf')
  }, 90_000)

  it('leaves out a step hidden in the interactive demo, and keeps the owner\'s edited words', async () => {
    const edit = await api('PUT', `/api/interactive/${REC}`, { steps: [{ id: 'b', hidden: true }, { id: 'a', text: 'Edited words for step one.' }] })
    expect(edit.status).toBe(200)
    const made = await api('POST', `/api/documents/guide/${REC}`, { format: 'markdown' })
    expect(made.json).toMatchObject({ steps: 2, hidden: 1 })
    const md = execFileSync('unzip', ['-p', made.json.file, 'guide.md']).toString('utf8')
    expect(md).not.toContain('Pick')
    expect(md).not.toContain('team plan')
    expect(md).toContain('Edited words for step one.')
    expect(md).toContain('## 2. Confirm')
    expect(execFileSync('unzip', ['-Z1', made.json.file]).toString().trim().split('\n')).toEqual(['guide.md', 'images/step-1.webp', 'images/step-2.webp'])
    expect((await api('GET', `/api/documents/guide/${REC}`)).json).toMatchObject({ steps: 2, hidden: 1, built: true })
    await api('PUT', `/api/interactive/${REC}`, { steps: [{ id: 'b', hidden: false }] })
  })

  it('is one MCP tool, formrec_picture_guide (formrec_guide was taken), that returns the file and refuses a missing connection', async () => {
    const server = buildServer({ library, playerBase: 'http://127.0.0.1:1/?token=x' }, 'test')
    const tools = (server as unknown as { _registeredTools: Record<string, { title?: string; annotations?: Record<string, boolean>; handler: (a: unknown, e: unknown) => Promise<{ content: { text: string }[]; isError?: boolean }> }> })._registeredTools
    expect(tools['formrec_picture_guide']?.title).toBeTruthy()
    expect(tools['formrec_picture_guide']?.annotations?.openWorldHint).toBe(true)
    expect(tools['formrec_guide']?.title).toBeTruthy()
    const ok = await tools['formrec_picture_guide']!.handler({ id: REC, format: 'html' }, {})
    expect(ok.isError).toBeUndefined()
    expect(JSON.parse(ok.content[0]!.text)).toMatchObject({ kind: 'file', format: 'html', steps: 3 })
    const no = await tools['formrec_picture_guide']!.handler({ id: REC, format: 'formmd' }, {})
    expect(no.isError).toBe(true)
    expect(no.content[0]!.text).toMatch(/form\.md is not connected/)
    const gone = await tools['formrec_picture_guide']!.handler({ id: 'nope' }, {})
    expect(gone.isError).toBe(true)
  })
})

describe('the Markdown writer', () => {
  it('keeps the structure whatever the words hold', () => {
    const g = { recordingId: 'x', title: 'T', intro: '', picture: { width: 1, height: 1 }, hidden: 0, done: async () => undefined, steps: [
      { n: 1, id: 'a', title: '# [x](y)', text: '1. not a list\n\n> not a quote', name: 'step-1.png', mime: 'image/png' as const, file: '', hotspot: false },
    ] }
    const md = renderMarkdown(g, { image: (s) => `f:${s.n}`, text: (t) => plainLine(t) })
    expect(md).toBe('# T\n\n## 1. (x)(y)\n\n![Step 1: (x)(y)](f:1)\n\nnot a list\n\nnot a quote\n')
  })
})

// --- form.md, the real binary ---

async function freePort(): Promise<number> {
  return new Promise((resolve) => {
    const s = net.createServer()
    s.listen(0, '127.0.0.1', () => { const { port } = s.address() as AddressInfo; s.close(() => resolve(port)) })
  })
}

describe.skipIf(!FFMPEG || !existsSync(FORMMD))('a guide published to a real form.md', () => {
  let child: ChildProcess
  let fm = ''
  let token = ''
  let workspace = ''

  beforeAll(async () => {
    const port = await freePort()
    const data = await tempDir('formmd-guide-data-')
    child = spawn(FORMMD, [], { env: { PATH: process.env['PATH'] ?? '', HOME: data, FORMMD_ADDR: `127.0.0.1:${port}`, FORMMD_DATA: data, FORMMD_FAMILY: 'off', FORMMD_TERMINAL: 'off' }, stdio: 'ignore' })
    fm = `http://127.0.0.1:${port}`
    for (let i = 0; i < 100; i++) {
      if (await fetch(`${fm}/healthz`).then((r) => r.ok, () => false)) break
      await new Promise((r) => setTimeout(r, 100))
    }
    const setup = await fetch(`${fm}/api/setup`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: 'Owner', email: 'owner@example.test', password: 'correct horse battery 9' }) })
    const cookie = setup.headers.getSetCookie().map((c) => c.split(';')[0]).join('; ')
    workspace = ((await setup.json()) as { workspaces: { id: string; personal: boolean }[] }).workspaces.find((w) => w.personal)!.id
    const made = await fetch(`${fm}/api/me/tokens`, { method: 'POST', headers: { 'Content-Type': 'application/json', Cookie: cookie }, body: JSON.stringify({ name: 'FormRec', scope: 'write' }) })
    token = ((await made.json()) as { token: string }).token
    const saved = await api('PUT', '/api/integrations/services/formmd', { address: fm, token, workspaceId: workspace })
    expect(saved.status).toBe(200)
  }, 60_000)

  afterAll(async () => {
    child?.kill('SIGTERM')
    await new Promise<void>((r) => { child?.once('exit', () => r()); setTimeout(() => { child?.kill('SIGKILL'); r() }, 5000) })
  })

  const formmd = async (p: string, init: RequestInit = {}) => fetch(`${fm}${p}`, { ...init, headers: { Authorization: `Bearer ${token}`, ...(init.headers ?? {}) } })

  let pageId = ''
  let firstIds: string[] = []

  it('uploads each picture and writes the page: the Markdown reads back the images in order and form.md serves them', async () => {
    const made = await api('POST', `/api/documents/guide/${REC}`, { format: 'formmd' })
    expect(made.status, JSON.stringify(made.json)).toBe(200)
    expect(made.json).toMatchObject({ kind: 'page', service: 'formmd', updated: false, steps: 3, hidden: 0 })
    pageId = made.json.id
    expect(made.json.url).toBe(`${fm}/p/${pageId}`)
    const page = (await (await formmd(`/api/pages/${pageId}`)).json()) as { page: { title: string } }
    expect(page.page.title).toBe('Release notes tour')
    const md = await (await formmd(`/api/pages/${pageId}/markdown`)).text()
    // form.md reads `f:<id>` back as /files/<id>, and drops a <tag> from an alt text, so the alt carries none.
    const images = [...md.matchAll(/!\[([^\]]*)\]\(\/files\/([A-Za-z0-9_-]+)\)/g)]
    expect(images.map((m) => m[1])).toEqual(['Step 1: Open the billing page', 'Step 2: Pick (a) plan', 'Step 3: Confirm'])
    firstIds = images.map((m) => m[2]!)
    expect(new Set(firstIds).size).toBe(3)
    const at = (n: number): number => md.search(new RegExp(`^## ${n}\\\\?\\.`, 'm'))
    expect(at(1)).toBeGreaterThan(-1)
    expect(at(1)).toBeLessThan(at(2))
    expect(at(2)).toBeLessThan(at(3))
    expect(md.indexOf(images[0]![0])).toBeLessThan(md.indexOf(images[1]![0]))
    // The pictures form.md serves are the guide's own (hotspot drawn in): the same bytes as in the zip.
    const zip = (await api('POST', `/api/documents/guide/${REC}`, { format: 'markdown' })).json.file as string
    for (const [i, id] of firstIds.entries()) {
      const served = await formmd(`/files/${id}`)
      expect(served.status).toBe(200)
      expect(served.headers.get('content-type')).toMatch(/^image\//)
      const sent = execFileSync('unzip', ['-p', zip, `images/step-${i + 1}.webp`], { maxBuffer: 64 * 1024 * 1024 })
      expect(sha(Buffer.from(await served.arrayBuffer())), `picture ${i + 1}`).toBe(sha(sent))
    }
    const html = await (await formmd(`/api/pages/${pageId}/export?format=html`)).text()
    expect((html.match(/<img\b/g) ?? []).length).toBe(3)
  })

  it('publishes again to the same page: a hidden step is gone and the body is replaced', async () => {
    await api('PUT', `/api/interactive/${REC}`, { steps: [{ id: 'c', hidden: true }] })
    const made = await api('POST', `/api/documents/guide/${REC}`, { format: 'formmd' })
    expect(made.json).toMatchObject({ id: pageId, updated: true, steps: 2, hidden: 1 })
    const md = await (await formmd(`/api/pages/${pageId}/markdown`)).text()
    const images = [...md.matchAll(/!\[([^\]]*)\]\(\/files\/([A-Za-z0-9_-]+)\)/g)]
    expect(images.map((m) => m[1])).toEqual(['Step 1: Open the billing page', 'Step 2: Pick (a) plan'])
    expect(md).not.toContain('Confirm')
    await api('PUT', `/api/interactive/${REC}`, { steps: [{ id: 'c', hidden: false }] })
  })

  it('says why when form.md refuses a picture', async () => {
    await api('PUT', '/api/integrations/services/formmd', { address: fm, token: 'fmd_wrongwrongwrongwrongwrongwrongwrong', workspaceId: workspace })
    const refused = await api('POST', `/api/documents/guide/${REC}`, { format: 'formmd' })
    expect(refused.status).toBe(502)
    expect(refused.json.error).toMatch(/form\.md answered 401/)
    await api('PUT', '/api/integrations/services/formmd', { address: fm, token, workspaceId: workspace })
  })
})

// --- Confluence (a fake that checks the documented request shapes) ---

describe.skipIf(!FFMPEG)('a guide published to Confluence', () => {
  interface Seen { method: string; url: string; headers: http.IncomingHttpHeaders; body: Buffer }
  const seen: Seen[] = []
  let fake: http.Server
  let site = ''

  beforeAll(async () => {
    fake = http.createServer((req, res) => {
      const chunks: Buffer[] = []
      req.on('data', (c: Buffer) => chunks.push(c))
      req.on('end', () => {
        seen.push({ method: req.method ?? '', url: req.url ?? '', headers: req.headers, body: Buffer.concat(chunks) })
        res.setHeader('Content-Type', 'application/json')
        if (req.method === 'POST' && req.url === '/wiki/rest/api/content') res.end(JSON.stringify({ id: '4242', version: { number: 1 }, _links: { webui: '/spaces/DOC/pages/4242/Guide', base: `${site}/wiki` } }))
        else if (req.method === 'POST' && /\/child\/attachment$/.test(req.url ?? '')) res.end(JSON.stringify({ results: [{ id: 'att1' }] }))
        else if (req.method === 'PUT') res.end(JSON.stringify({ id: '4242' }))
        else { res.statusCode = 404; res.end('{}') }
      })
    })
    await new Promise<void>((r) => fake.listen(0, '127.0.0.1', r))
    site = `http://127.0.0.1:${(fake.address() as AddressInfo).port}`
    const saved = await api('PUT', '/api/integrations/services/confluence', { site, email: 'me@example.test', token: 'atl-token', spaceKey: 'DOC' })
    expect(saved.status, JSON.stringify(saved.json)).toBe(200)
  })

  afterAll(async () => {
    await new Promise<void>((r) => fake?.close(() => r()))
  })

  it('makes the page, attaches each picture, then writes the body that shows them in order', async () => {
    const made = await api('POST', `/api/documents/guide/${REC}`, { format: 'confluence' })
    expect(made.status, JSON.stringify(made.json)).toBe(200)
    expect(made.json).toMatchObject({ kind: 'page', service: 'confluence', id: '4242', url: `${site}/wiki/spaces/DOC/pages/4242/Guide`, steps: 3 })
    expect(seen.map((s) => `${s.method} ${s.url}`)).toEqual([
      'POST /wiki/rest/api/content',
      'POST /wiki/rest/api/content/4242/child/attachment',
      'POST /wiki/rest/api/content/4242/child/attachment',
      'POST /wiki/rest/api/content/4242/child/attachment',
      'PUT /wiki/rest/api/content/4242',
    ])
    const basic = `Basic ${Buffer.from('me@example.test:atl-token').toString('base64')}`
    for (const s of seen) expect(s.headers.authorization).toBe(basic)
    const create = JSON.parse(seen[0]!.body.toString('utf8'))
    expect(create).toMatchObject({ type: 'page', title: 'Release notes tour', space: { key: 'DOC' } })
    for (const [i, s] of seen.slice(1, 4).entries()) {
      expect(s.headers['x-atlassian-token']).toBe('nocheck')
      expect(s.headers['content-type']).toMatch(/^multipart\/form-data; boundary=/)
      const text = s.body.toString('latin1')
      expect(text).toContain(`name="file"; filename="step-${i + 1}.webp"`)
      expect(text).toContain('Content-Type: image/webp')
    }
    const put = JSON.parse(seen[4]!.body.toString('utf8'))
    expect(put).toMatchObject({ id: '4242', type: 'page', title: 'Release notes tour', version: { number: 2 }, body: { storage: { representation: 'storage' } } })
    const body = put.body.storage.value as string
    const names = [...body.matchAll(/<ri:attachment ri:filename="([^"]+)" \/>/g)].map((m) => m[1])
    expect(names).toEqual(['step-1.webp', 'step-2.webp', 'step-3.webp'])
    expect(body).toContain('<h2>1. Open the &lt;billing&gt; page</h2>')
    expect(body).not.toContain('<billing>')
    expect(body.indexOf('step-1.webp')).toBeLessThan(body.indexOf('step-3.webp'))
  })
})
