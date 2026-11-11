/**
 * Audit of picture guides: hostile titles and words in every output, the PDF's Chromium loads nothing from the
 * network, two exports of one guide at once, and a publish that stops half way says so.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { execFileSync } from 'node:child_process'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import path from 'node:path'
import { Library } from '../src/store/library.js'
import { exportGuide, mdEscape, printPdf, renderHtml, renderMarkdown, plainLine, type Guide } from '../src/features/documents/guide.js'
import { confluenceGuideBody, publishGuideToConfluence, publishGuideToFormmd } from '../src/features/documents/guide-publish.js'
import { ConnectionsSchema } from '../src/features/integrations/connections.js'
import { recorderBrowsers } from '../src/runner/browsers.js'
import type { Recording } from '../src/model/recording.js'
import { tempDir } from './helpers.js'

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64')

async function guideOf(texts: { title: string; text: string }[]): Promise<Guide> {
  const dir = await tempDir('formrec-audit2-guide-')
  const steps = await Promise.all(texts.map(async (t, i) => {
    const file = path.join(dir, `step-${i + 1}.png`)
    await writeFile(file, PNG)
    return { n: i + 1, id: `s${i}`, title: t.title, text: t.text, name: `step-${i + 1}.png`, mime: 'image/png' as const, file, hotspot: false }
  }))
  return { recordingId: 'rec-x', title: 'T', intro: 'intro', picture: { width: 1, height: 1 }, steps, hidden: 0, done: async () => undefined }
}

const HOSTILE = [
  { title: '</title><script>alert(1)</script>', text: '<img src=http://127.0.0.1:1/x onerror=alert(1)>\n\n"><svg onload=alert(1)>' },
  { title: 'x\\', text: '~~~\nsecret later steps\n~~~\r- a\r1. b\r| t |' },
  { title: 'a]]><ac:structured-macro ac:name="html"/>', text: 'x\u0001y' },
]

describe('hostile words', () => {
  it('HTML: no markup of the author survives and a policy forbids anything but data pictures', async () => {
    const html = await renderHtml(await guideOf(HOSTILE))
    expect(html).not.toMatch(/<script|<svg|<img src=http|<ac:/i)
    expect(html).toMatch(/Content-Security-Policy/i)
    expect((html.match(/<img /g) ?? []).length).toBe(3)
  })

  it('Markdown: no fence, list or row of the author starts a line, and a title cannot swallow its picture', async () => {
    const g = await guideOf(HOSTILE)
    const md = renderMarkdown(g, { image: (s) => `images/${s.name}`, text: (t) => mdEscape(t).replace(/\n/g, '  \n') })
    expect(md).not.toMatch(/\r/)
    expect(md).not.toMatch(/^(~~~|```|[-+=|]|\d+[.)]\s)/m)
    expect(md.match(/^!\[Step \d: [^\]\\]*\]\(images\/step-\d\.png\)$/gm)).toHaveLength(3)
    expect(md).not.toMatch(/(^|[^\\])<(script|svg|img)/i)
  })

  it('Confluence: the body holds no raw markup, CDATA end or control character', async () => {
    const body = confluenceGuideBody(await guideOf(HOSTILE))
    expect(body).not.toMatch(/<script|<svg|<img |\]\]>|<ac:structured-macro/)
    // eslint-disable-next-line no-control-regex
    expect(body).not.toMatch(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/)
  })

  it('plainLine keeps one line', () => {
    expect(plainLine('a\r\nb\n- c')).not.toMatch(/[\r\n]/)
  })
})

describe('the PDF', () => {
  it('the recorder browser check can read the installed Playwright (it said no on every machine)', async () => {
    const list = JSON.parse(await readFile(path.join(path.dirname(createRequire(import.meta.url).resolve('playwright-core/package.json')), 'browsers.json'), 'utf8')) as { browsers: { name: string; revision: string }[] }
    const rev = list.browsers.find((b) => b.name === 'chromium-headless-shell')!.revision
    const root = await tempDir('formrec-audit2-pwroot-')
    await mkdir(path.join(root, `chromium_headless_shell-${rev}`))
    expect(recorderBrowsers({ PLAYWRIGHT_BROWSERS_PATH: root }).headless).toBe(true)
  })

  it('loads nothing from the network', async () => {
    if (!recorderBrowsers().headless) throw new Error('the recorder browser is not installed here')
    const hits: string[] = []
    const server = http.createServer((req, res) => {
      hits.push(req.url ?? '')
      res.writeHead(200, { 'Content-Type': 'image/png' }).end(PNG)
    })
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
    const to = path.join(await tempDir('formrec-audit2-pdf-'), 'g.pdf')
    try {
      await printPdf(`<!doctype html><body><h1>x</h1><img src="${base}/a.png"><link rel=stylesheet href="${base}/s.css"></body>`, to)
    } finally {
      server.closeAllConnections()
      server.close()
    }
    expect(hits).toEqual([])
  }, 60_000)
})

describe('a publish that stops half way', () => {
  let server: http.Server
  let base = ''
  beforeAll(async () => {
    let uploads = 0
    server = http.createServer((req, res) => {
      req.resume()
      req.on('end', () => {
        res.setHeader('Content-Type', 'application/json')
        if (req.url === '/api/pages' && req.method === 'POST') res.end(JSON.stringify({ page: { id: 'p1' } }))
        else if (req.url === '/api/files') {
          uploads += 1
          if (uploads === 2) {
            res.statusCode = 500
            res.end('{}')
          } else res.end(JSON.stringify({ file: { id: `f${'0'.repeat(30)}${uploads}`.slice(0, 32) } }))
        } else if (req.url === '/wiki/rest/api/content' && req.method === 'POST') res.end(JSON.stringify({ id: '77', version: { number: 1 } }))
        else if (/\/child\/attachment$/.test(req.url ?? '')) {
          uploads += 1
          if (uploads >= 2) {
            res.statusCode = 500
            res.end('{}')
          } else res.end('{}')
        } else res.end('{}')
      })
    })
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
    reset = () => {
      uploads = 0
    }
  })
  let reset = (): void => undefined
  afterAll(() => {
    server.closeAllConnections()
    server.close()
  })

  it('form.md: the error says a page was left unfinished, and which', async () => {
    reset()
    const c = ConnectionsSchema.parse({ services: { formmd: { address: base, token: 'fmd_' + 'a'.repeat(34), workspaceId: 'w'.repeat(26) } } })
    const err = await publishGuideToFormmd(await tempDir('formrec-audit2-pub-'), c, await guideOf([{ title: 'a', text: '' }, { title: 'b', text: '' }])).catch((e: Error) => e)
    expect(err).toBeInstanceOf(Error)
    expect((err as Error).message).toMatch(/unfinished|left|incomplete/i)
    expect((err as Error).message).toContain('p1')
  })

  it('Confluence: the error says a page was left unfinished, and which', async () => {
    reset()
    const c = ConnectionsSchema.parse({ services: { confluence: { site: base, email: 'me@example.test', token: 'atl', spaceKey: 'DOC' } } })
    const err = await publishGuideToConfluence(await tempDir('formrec-audit2-pub-'), c, await guideOf([{ title: 'a', text: '' }, { title: 'b', text: '' }])).catch((e: Error) => e)
    expect(err).toBeInstanceOf(Error)
    expect((err as Error).message).toMatch(/unfinished|left|incomplete/i)
    expect((err as Error).message).toContain('77')
  })
})

describe('two exports at once', () => {
  it('both finish and the file is whole', async () => {
    try {
      execFileSync('ffmpeg', ['-version'], { stdio: 'ignore' })
    } catch {
      return
    }
    const dataDir = await tempDir('formrec-audit2-conc-')
    const library = new Library(dataDir)
    await library.prepare('conc')
    execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'color=c=0x2255aa:size=320x180:rate=10', '-t', '4', '-c:v', 'libx264', '-pix_fmt', 'yuv444p', path.join(library.folder('conc'), 'video.mp4')])
    const rec = await library.save({
      formrec: 1, id: 'conc', title: 'Conc', summary: '', source: 'person', createdAt: '2026-11-01T10:00:00.000Z', mode: 'walkthrough', video: 'video.mp4', durationMs: 4000, viewport: { width: 320, height: 180 },
      chapters: [
        { stepId: 'a', title: 'One', say: 'x', startMs: 0, endMs: 2000, code: [], action: 'click', actionMs: 500, box: { x: 10, y: 10, width: 50, height: 20 } },
        { stepId: 'b', title: 'Two', say: 'y', startMs: 2000, endMs: 4000, code: [] },
      ],
    } as Recording)
    const results = await Promise.allSettled([exportGuide(library, rec, 'html'), exportGuide(library, rec, 'html'), exportGuide(library, rec, 'markdown'), exportGuide(library, rec, 'markdown')])
    expect(results.map((r) => (r.status === 'rejected' ? String(r.reason) : 'ok'))).toEqual(['ok', 'ok', 'ok', 'ok'])
    const first = results[0]
    const file = first!.status === 'fulfilled' ? first!.value.file : ''
    expect((await readFile(file, 'utf8')).endsWith('</html>\n')).toBe(true)
  }, 120_000)
})
