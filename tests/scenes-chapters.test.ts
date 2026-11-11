/**
 * Scene chapters (src/features/ai/scenes.ts): the merge as pure functions, then real FFmpeg on a synthetic recording (three
 * solid scenes with a small moving box and text drawn with drawtext: chapters at the two cuts, none for the box, titles read
 * by Tesseract when it is installed), the route and the MCP tool, and a real walkthrough recorded in headless Chromium whose
 * scene chapters must line up with its page changes.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import http from 'node:http'
import { execFileSync, spawnSync } from 'node:child_process'
import { stat, writeFile } from 'node:fs/promises'
import path from 'node:path'
import type { AddressInfo } from 'node:net'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { chromium, type Browser } from 'playwright'
import { createApp, type App } from '../src/app.js'
import { Library } from '../src/store/library.js'
import type { RecordingInput } from '../src/model/recording.js'
import { recordWalkthrough } from '../src/runner/headless.js'
import { parseWalkthrough } from '../src/model/walkthrough.js'
import { aiTools } from '../src/features/ai/index.js'
import { has } from '../src/features/ai/media.js'
import { detectCuts, headlineOf, looksPrivate, mergeScenes, thinCuts, ACTION_LAG_MS, SCENE_THRESHOLD, type BaseChapter, type Cut } from '../src/features/ai/scenes.js'
import { tempDir } from './helpers.js'
import { syntheticVideo } from './fixtures/scenes-video.js'

const TOKEN = 'c'.repeat(40)
const ffmpeg = await has('ffmpeg')
const tesseract = await has('tesseract')
const withFfmpeg = ffmpeg ? it : it.skip
const withOcr = ffmpeg && tesseract ? it : it.skip

const rec = (id: string, over: Partial<RecordingInput> = {}): RecordingInput => ({
  formrec: 1, id, title: id, summary: '', source: 'person', createdAt: '2026-11-10T10:00:00.000Z', mode: 'screen', durationMs: 18_000, chapters: [], ...over,
})

const near = (a: number, b: number, tol: number): boolean => Math.abs(a - b) <= tol

describe('merging cuts with chapters (pure)', () => {
  const cut = (atMs: number, score = 0.1): Cut => ({ atMs, score })

  it('drops cuts at the edges and cuts that follow another within the minimum gap', () => {
    expect(thinCuts([cut(200), cut(1000), cut(6000), cut(7500), cut(12_000), cut(17_000)], 18_000).map((c) => c.atMs)).toEqual([6000, 12_000])
  })

  it('makes every cut a scene when there is nothing else, the first starting at 0 and named Scene N', () => {
    const out = mergeScenes({ durationMs: 18_000, cuts: [cut(6000), cut(12_000)], base: [], segments: [] })
    expect(out.map((s) => [s.atMs, s.endMs, s.title, s.titleFrom])).toEqual([[0, 6000, 'Scene 1', 'number'], [6000, 12_000, 'Scene 2', 'number'], [12_000, 18_000, 'Scene 3', 'number']])
  })

  it('moves a transcript chapter to a cut near its start and keeps its title', () => {
    const base: BaseChapter[] = [{ atMs: 1000, title: 'Welcome', kind: 'transcript' }, { atMs: 7000, title: 'The settings', kind: 'transcript' }, { atMs: 13_000, title: 'The report', kind: 'transcript' }]
    const segments = [{ startMs: 1000, endMs: 4000 }, { startMs: 7000, endMs: 10_000 }, { startMs: 13_000, endMs: 16_000 }]
    const out = mergeScenes({ durationMs: 18_000, cuts: [cut(6000), cut(12_000)], base, segments })
    expect(out.map((s) => [s.atMs, s.title, s.source])).toEqual([[0, 'Welcome', 'transcript'], [6000, 'The settings', 'both'], [12_000, 'The report', 'both']])
  })

  it('does not turn a cut during speech into a chapter, but does in a long silent stretch', () => {
    const speaking = mergeScenes({ durationMs: 40_000, cuts: [cut(20_000)], base: [{ atMs: 0, title: 'Talk', kind: 'transcript' }], segments: [{ startMs: 0, endMs: 39_000 }] })
    expect(speaking.map((s) => s.title)).toEqual(['Talk'])
    const silent = mergeScenes({ durationMs: 40_000, cuts: [cut(20_000)], base: [{ atMs: 0, title: 'Talk', kind: 'transcript' }], segments: [{ startMs: 0, endMs: 3000 }] })
    expect(silent.map((s) => [s.atMs, s.title])).toEqual([[0, 'Talk'], [20_000, 'Scene 2']])
  })

  it('names a scene from the walkthrough step whose action it followed, and ignores a cut inside a step', () => {
    const base: BaseChapter[] = [{ atMs: 0, actionMs: 100, title: 'Home', kind: 'walkthrough' }, { atMs: 10_000, actionMs: 10_400, title: 'Library', kind: 'walkthrough' }]
    const narrated = [{ startMs: 0, endMs: 9500 }, { startMs: 10_000, endMs: 19_500 }]
    const out = mergeScenes({ durationMs: 20_000, cuts: [cut(10_900), cut(5000)], base, segments: narrated })
    expect(out.map((s) => [s.atMs, s.title, s.titleFrom])).toEqual([[0, 'Home', 'walkthrough'], [10_900, 'Library', 'walkthrough']])
    // The same cut in a step with nothing said for a long stretch is a scene of its own.
    const silent = mergeScenes({ durationMs: 20_000, cuts: [cut(10_900), cut(5000)], base, segments: [] })
    expect(silent.map((s) => s.atMs)).toEqual([0, 5000, 10_900])
  })

  it('uses a title read from the screen for a scene no chapter claimed, and refuses text that looks private', () => {
    const titles = new Map([[6000, 'Billing']])
    const out = mergeScenes({ durationMs: 18_000, cuts: [cut(6000)], base: [], segments: [], titles })
    expect(out.map((s) => [s.title, s.titleFrom])).toEqual([['Scene 1', 'number'], ['Billing', 'ocr']])
    expect(looksPrivate('ada@example.com')).toBe(true)
    expect(looksPrivate('4111 1111 1111 1111')).toBe(true)
    expect(looksPrivate('Your API key')).toBe(true)
    expect(looksPrivate('Billing settings')).toBe(false)
  })

  it('takes the tallest confident line of Tesseract TSV as the headline', () => {
    const row = (line: number, h: number, conf: number, text: string): string => ['5', '1', '1', '1', String(line), '1', '0', '0', '10', String(h), String(conf), text].join('\t')
    const tsv = ['level\tpage_num\tblock_num\tpar_num\tline_num\tword_num\tleft\ttop\twidth\theight\tconf\ttext', row(1, 20, 90, 'File'), row(2, 70, 95, 'Quarterly'), row(2, 70, 94, 'report'), row(3, 90, 20, 'noise')].join('\n')
    expect(headlineOf(tsv)).toBe('Quarterly report')
  })
})

describe('FFmpeg scene detection on a synthetic recording', () => {
  let lib: Library
  let app: App
  let base: string

  beforeAll(async () => {
    if (!ffmpeg) return
    lib = new Library(await tempDir('formrec-scenes-'))
    await lib.save(rec('synthetic', { video: 'video.webm' }))
    syntheticVideo(lib.file('synthetic', 'video.webm'))
    // A speaking version: the same picture, with talk at 1 s, 7 s and 13 s.
    await lib.save(rec('spoken', { video: 'video.webm' }))
    await writeFile(path.join(lib.folder('spoken'), 'video.webm'), await import('node:fs/promises').then((f) => f.readFile(lib.file('synthetic', 'video.webm'))))
    await writeFile(path.join(lib.folder('spoken'), 'transcripts.json'), JSON.stringify({ segments: [
      { startMs: 1000, endMs: 4000, text: 'Welcome to the dashboard.' }, { startMs: 7000, endMs: 10_000, text: 'Now the settings page.' }, { startMs: 13_000, endMs: 16_000, text: 'Finally the report.' },
    ] }))
    // One scene only, with the box moving and text typed in: nothing should be a chapter.
    await lib.save(rec('calm', { video: 'video.webm' }))
    execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'color=c=0xf4f4f4:s=640x360:r=25:d=18', '-vf',
      "drawtext=text='Search':fontsize=30:x=30:y=30:fontcolor=black,drawtext=text='hello world typed here':enable='gt(t,4)':fontsize=24:x=30:y=90:fontcolor=black,drawtext=text='more text appears':enable='gt(t,9)':fontsize=24:x=30:y=130:fontcolor=black,drawbox=x='20+t*30':y='200+t*4':w=14:h=20:color=black:t=fill",
      '-c:v', 'libvpx', '-b:v', '400k', '-deadline', 'realtime', '-cpu-used', '8', lib.file('calm', 'video.webm')])
    app = createApp({ dataDir: lib.dataDir, token: TOKEN, webDir: path.resolve(import.meta.dirname, '..', 'web'), guestPort: 0, guestHost: '127.0.0.1', addresses: () => ['127.0.0.1'] })
    await new Promise<void>((r) => app.server.listen(0, '127.0.0.1', r))
    base = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`
  }, 120_000)
  afterAll(async () => {
    await app?.close()
  })

  const get = async (p: string): Promise<{ status: number; body: Record<string, any> }> => {
    const res = await fetch(`${base}${p}`, { headers: { Authorization: `Bearer ${TOKEN}` } })
    return { status: res.status, body: (await res.json()) as Record<string, any> }
  }

  withFfmpeg('finds the two cuts and nothing for the moving box', async () => {
    const cuts = await detectCuts(lib.file('synthetic', 'video.webm'))
    expect(cuts.map((c) => Math.round(c.atMs / 1000))).toEqual([6, 12])
    for (const c of cuts) expect(c.score).toBeGreaterThan(SCENE_THRESHOLD)
  })

  withFfmpeg('finds no cut in a page where a cursor-sized box moves and text is typed', async () => {
    expect(await detectCuts(lib.file('calm', 'video.webm'))).toEqual([])
    const out = await get('/api/ai/calm/scenes')
    expect(out.status).toBe(200)
    expect(out.body['suggestions']).toHaveLength(0)
  })

  withFfmpeg('answers chapters at the two cuts through the route', async () => {
    const out = await get('/api/ai/synthetic/scenes')
    expect(out.status).toBe(200)
    const starts = (out.body['suggestions'] as { atMs: number }[]).map((s) => s.atMs)
    expect(starts).toHaveLength(3)
    expect(starts[0]).toBe(0)
    expect(near(starts[1]!, 6000, 400)).toBe(true)
    expect(near(starts[2]!, 12_000, 400)).toBe(true)
    expect(out.body['text']).toMatch(/^0:00 .+\n0:0[56] .+\n0:1[12] .+$/)
    expect(out.body['settings']).toMatchObject({ threshold: SCENE_THRESHOLD })
    // The route saves nothing: the person accepts in the chapters editor.
    expect((await get('/api/ai/recordings/synthetic')).body['outputs']).toEqual({})
  }, 60_000)

  withOcr('titles each scene from the text drawn at the top of the frame', async () => {
    const out = await get('/api/ai/synthetic/scenes')
    const titles = (out.body['suggestions'] as { title: string; titleFrom: string }[]).map((s) => s.title.toLowerCase())
    expect(titles).toEqual(['alpha dashboard', 'beta settings', 'gamma report'])
    expect((out.body['suggestions'] as { titleFrom: string }[]).every((s) => s.titleFrom === 'ocr')).toBe(true)
    expect(out.body['tools']).toMatchObject({ tesseract: true })
    // The reading is kept (0600) so a second look does not run Tesseract again.
    const cache = path.join(lib.folder('synthetic'), 'ai-scenes.json')
    expect((await stat(cache)).mode & 0o777).toBe(0o600)
  }, 60_000)

  withFfmpeg('merges the cuts with transcript chapters: each chapter starts at its cut', async () => {
    const out = await get('/api/ai/spoken/scenes')
    const s = out.body['suggestions'] as { atMs: number; title: string; source: string }[]
    expect(s).toHaveLength(3)
    expect(s.map((x) => x.source)).toEqual(['transcript', 'both', 'both'])
    expect(s.map((x) => x.title)).toEqual(['Welcome to the dashboard', 'Now the settings page', 'Finally the report'])
    expect(near(s[1]!.atMs, 6000, 400)).toBe(true)
    expect(near(s[2]!.atMs, 12_000, 400)).toBe(true)
  }, 60_000)

  withFfmpeg('answers 404 for an unknown recording and is offered as an MCP tool that saves nothing', async () => {
    expect((await get('/api/ai/nothing-here/scenes')).status).toBe(404)
    const server = new McpServer({ name: 't', version: '1' })
    aiTools(server, { library: lib, dataDir: lib.dataDir, playerBase: async () => undefined })
    const [a, b] = InMemoryTransport.createLinkedPair()
    await server.connect(a)
    const client = new Client({ name: 'test', version: '1' })
    await client.connect(b)
    const { tools } = await client.listTools()
    const tool = tools.find((t) => t.name === 'formrec_scene_chapters')!
    expect(tool.title).toBeTruthy()
    expect(tool.annotations?.destructiveHint).toBe(false)
    const reply = await client.callTool({ name: 'formrec_scene_chapters', arguments: { id: 'synthetic' } }) as { content: { text: string }[]; isError?: boolean }
    expect(reply.isError).toBeFalsy()
    const body = JSON.parse(reply.content[0]!.text) as { suggestions: unknown[]; text: string }
    expect(body.suggestions).toHaveLength(3)
    expect(body.text.split('\n')).toHaveLength(3)
    const got = await client.callTool({ name: 'formrec_ai_get', arguments: { id: 'synthetic' } }) as { content: { text: string }[] }
    expect(JSON.parse(got.content[0]!.text).outputs.chapters).toBeUndefined()
  }, 60_000)
})

describe('a real walkthrough recording', () => {
  let site: http.Server
  let baseUrl: string
  let browser: Browser

  const PAGES: Record<string, [string, string]> = {
    '/a': ['#1f4e79', 'Orders overview'], '/b': ['#b03030', 'Customer settings'], '/c': ['#2e7a3a', 'Monthly report'],
  }
  beforeAll(async () => {
    if (!ffmpeg) return
    site = http.createServer((req, res) => {
      const [bg, title] = PAGES[req.url ?? ''] ?? PAGES['/a']!
      res.writeHead(200, { 'Content-Type': 'text/html' }).end(`<!doctype html><title>${title}</title><body style="margin:0;background:${bg};color:#fff;font:700 54px system-ui"><h1 style="margin:28px 32px;font-size:54px">${title}</h1><input id="q" style="margin:32px;font-size:24px" value=""></body>`)
    })
    await new Promise<void>((r) => site.listen(0, '127.0.0.1', r))
    baseUrl = `http://127.0.0.1:${(site.address() as AddressInfo).port}`
    browser = await chromium.launch()
  })
  afterAll(async () => {
    await browser?.close()
    await new Promise<void>((r) => (site ? site.close(() => r()) : r()))
  })

  withFfmpeg('has scene chapters within 1.5 s after each page change, and the page changes only', async () => {
    const lib = new Library(await tempDir('formrec-scenes-walk-'))
    const parsed = parseWalkthrough({
      formrec: 1, title: 'Three pages', baseUrl, viewport: { width: 800, height: 450 },
      steps: [
        { id: 'a', title: 'Orders', say: 'The orders page.', action: { kind: 'goto', url: '/a' }, holdMs: 4200 },
        { id: 'type', title: 'Type a query', action: { kind: 'fill', target: { selector: '#q' }, value: 'hello there' }, holdMs: 1200 },
        { id: 'b', title: 'Customers', say: 'The customer settings.', action: { kind: 'goto', url: '/b' }, holdMs: 4200 },
        { id: 'c', title: 'Report', say: 'The monthly report.', action: { kind: 'goto', url: '/c' }, holdMs: 4200 },
      ],
    })
    if (!parsed.ok) throw new Error(parsed.errors.join('\n'))
    const saved = await recordWalkthrough(parsed.walkthrough, { library: lib, browser })
    const changes = saved.chapters.filter((c, i) => c.action === 'goto' && i > 0).map((c) => c.actionMs!)
    expect(changes).toHaveLength(2)

    const server = new McpServer({ name: 't', version: '1' })
    aiTools(server, { library: lib, dataDir: lib.dataDir, playerBase: async () => undefined })
    const [a, b] = InMemoryTransport.createLinkedPair()
    await server.connect(a)
    const client = new Client({ name: 'test', version: '1' })
    await client.connect(b)
    const reply = await client.callTool({ name: 'formrec_scene_chapters', arguments: { id: saved.id } }) as { content: { text: string }[] }
    const out = JSON.parse(reply.content[0]!.text) as { suggestions: { atMs: number; title: string; titleFrom: string; source: string }[] }
    // The typing and the cursor are not chapters: one chapter per step with a page change, and the first at 0.
    const moved = out.suggestions.filter((s) => s.source === 'both')
    expect(moved).toHaveLength(2)
    expect(out.suggestions[0]!.atMs).toBe(0)
    // The runner's clock is the video's clock: the screencast writes the frames that are due by Date.now(), so the video
    // is as long as the run (measured 3 ms apart at load average 29). What is not fixed is how long a goto takes: its
    // actionMs is when the navigation began and the new page shows when it has loaded, which under load can be seconds
    // (one run at load 22 saw 2.76 s). The honest bound is therefore scenes.ts's own window for a step with an action
    // (ACTION_LAG_MS), and a cut never lands before the action but for the 200 ms the 5 fps sampling adds.
    const probe = spawnSync('ffmpeg', ['-hide_banner', '-i', path.join(lib.folder(saved.id), 'video.webm')], { encoding: 'utf8' })
    const clock = /Duration: (\d+):(\d+):(\d+\.\d+)/.exec(probe.stderr)
    const videoMs = clock ? (Number(clock[1]) * 3600 + Number(clock[2]) * 60 + Number(clock[3])) * 1000 : NaN
    expect(Math.abs(videoMs - saved.durationMs), `video ${videoMs} ms, run ${saved.durationMs} ms`).toBeLessThanOrEqual(1000)
    for (const [i, change] of changes.entries()) {
      const lag = moved[i]!.atMs - change
      console.info(`scenes: page change ${i + 1}: action at ${change} ms, scene chapter at ${moved[i]!.atMs} ms (${lag} ms after)`)
      expect(lag, `page change ${i + 1} (action at ${change} ms, chapter at ${moved[i]!.atMs} ms)`).toBeGreaterThanOrEqual(-250)
      expect(lag, `page change ${i + 1} (action at ${change} ms, chapter at ${moved[i]!.atMs} ms)`).toBeLessThanOrEqual(ACTION_LAG_MS)
    }
    expect(moved.map((s) => s.title)).toEqual(['Customers', 'Report'])
    expect(moved.every((s) => s.titleFrom === 'walkthrough')).toBe(true)
  }, 120_000)
})
