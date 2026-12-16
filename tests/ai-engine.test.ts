/**
 * The ai feature on the server: the local heuristics, the Anthropic provider against a mocked fetch (no network), the
 * routes on a real loopback app with a temporary data folder, auto outputs after a save, and the MCP tools in memory.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { stat, writeFile } from 'node:fs/promises'
import path from 'node:path'
import type { AddressInfo } from 'node:net'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { createApp, type App } from '../src/app.js'
import { Library } from '../src/store/library.js'
import type { RecordingInput } from '../src/model/recording.js'
import { AiEngine, parseItems, words } from '../src/features/ai/engine.js'
import { makeLocal, findTasks, findCuts, steps } from '../src/features/ai/heuristic.js'
import { gather, materialText, parseClock } from '../src/features/ai/material.js'
import { ANTHROPIC_URL, ANTHROPIC_VERSION, anthropicProvider, instruction } from '../src/features/ai/provider.js'
import { aiTools } from '../src/features/ai/index.js'
import { AI_FILES, KINDS } from '../src/features/ai/schema.js'
import { has } from '../src/features/ai/media.js'
import { execFileSync } from 'node:child_process'
import { tempDir } from './helpers.js'

const TOKEN = 'a'.repeat(40)

function rec(id: string, over: Partial<RecordingInput> = {}): RecordingInput {
  return {
    formrec: 1, id, title: 'Untitled', summary: '', source: 'person', createdAt: '2026-11-10T10:00:00.000Z', mode: 'screen',
    durationMs: 90_000, chapters: [], ...over,
  }
}

const TRANSCRIPT = {
  segments: [
    { startMs: 4000, endMs: 9000, text: 'Today I will show the new billing page. It lives at https://example.com/billing for now.' },
    { startMs: 9500, endMs: 15000, text: 'Um, uh, so you know, um this is the plan list.' },
    { startMs: 22000, endMs: 30000, text: 'We need to fix the rounding on the total. Please review the tax rules before Friday.' },
    { start: 40, end: 48, text: 'Send the invoice preview to the finance team. Today I will show the new billing page.' },
  ],
}

async function library(): Promise<Library> {
  const lib = new Library(await tempDir('formrec-ai-'))
  await lib.save(rec('billing'))
  await writeFile(path.join(lib.folder('billing'), 'transcripts.json'), JSON.stringify(TRANSCRIPT))
  await lib.save(rec('tour', {
    title: 'Tour', source: 'agent', mode: 'walkthrough', durationMs: 20_000,
    chapters: [
      { stepId: 'a', title: 'Open settings', say: 'Open the settings dialog from the gear.', startMs: 0, endMs: 8000, pageUrl: 'https://app.example.com/settings', code: [{ path: 'src/settings.ts', line: 12, status: 'ok' }] },
      { stepId: 'b', title: 'Save a key', say: 'Add your key and press save.', startMs: 8000, endMs: 20_000, code: [], error: 'The save button did not respond' },
    ],
  }))
  return lib
}

describe('ai heuristics (local provider)', () => {
  it('reads transcripts.json in either segment shape and finds links, tasks, cuts and steps', async () => {
    const lib = await library()
    const m = await gather(lib, (await lib.get('billing'))!, [])
    expect(m.transcript).toBe('transcripts')
    expect(m.segments[3]).toMatchObject({ startMs: 40_000, endMs: 48_000 })
    expect(m.links).toEqual([{ url: 'https://example.com/billing', atMs: 4000 }])
    const tasks = findTasks(m).map((t) => t.text)
    expect(tasks).toEqual(expect.arrayContaining(['We need to fix the rounding on the total.', 'Please review the tax rules before Friday.', 'Send the invoice preview to the finance team.']))
    expect(tasks.some((t) => t.startsWith('Today'))).toBe(false)
    const cuts = findCuts(m)
    expect(cuts.map((c) => c.kind)).toEqual(expect.arrayContaining(['silence', 'filler', 'repeat']))
    expect(steps(m).length).toBeGreaterThanOrEqual(2)
    expect(makeLocal('title', m).text).toBe('Today I will show the new billing page')
    expect(makeLocal('ctas', m).items?.[0]).toMatchObject({ url: 'https://example.com/billing', atMs: 4000 })
    expect(makeLocal('summary', m).text).toContain('action items were mentioned')
  })

  it('falls back to what chapters say, and writes every kind from templates', async () => {
    const lib = await library()
    const m = await gather(lib, (await lib.get('tour'))!, [{ atMs: 0, file: 'ai-frame-1.jpg', title: 'Open settings' }], 'http://127.0.0.1:1/#/f/tour')
    expect(m.transcript).toBe('chapters')
    for (const kind of KINDS) expect(makeLocal(kind, m).text.length, kind).toBeGreaterThan(0)
    expect(makeLocal('doc-guide', m).text).toContain('![Step 1](ai-frame-1.jpg)')
    expect(makeLocal('issue-jira', m).text).toContain('The save button did not respond')
    const prompt = makeLocal('agent-prompt', m, { target: 'cursor' }).text
    expect(prompt).toContain('# Task for Cursor: Tour')
    expect(prompt).toContain('1. [0:00] Open settings')
    expect(prompt).toContain('Code: src/settings.ts:12')
    expect(prompt).toContain('Frame: ai-frame-1.jpg')
    expect(makeLocal('msg-email', m, { tone: 'formal' }).text).toMatch(/^Subject: Tour\n\nHello,/)
    expect(materialText(m)).toContain('[0:08] Save a key')
    expect(/—/.test(Object.values(KINDS).map((k) => makeLocal(k, m).text).join(''))).toBe(false)
  })

  it('parses timed lines into items', () => {
    expect(parseClock('1:02')).toBe(62_000)
    expect(parseClock('1:00:05')).toBe(3_605_000)
    expect(parseItems('chapters', '0:00 Intro\n- 1:30 Pricing\nno time here')).toEqual([{ atMs: 0, text: 'Intro' }, { atMs: 90_000, text: 'Pricing' }])
    expect(parseItems('cuts', '0:10-0:14 long pause')).toEqual([{ atMs: 10_000, endMs: 14_000, text: 'long pause' }])
    expect(parseItems('tasks', '- Ship it')).toEqual([{ text: 'Ship it', done: false }])
    expect(parseItems('ctas', '0:04 Billing https://example.com/b')[0]).toMatchObject({ text: 'Billing', url: 'https://example.com/b' })
    expect(parseItems('overlays', '0:00 [intro] Hello')[0]).toMatchObject({ kind: 'intro', text: 'Hello' })
    expect(words('Pricing pages')).toEqual(['pric', 'page'])
  })

  it('serves only its own files', () => {
    expect(AI_FILES.test('ai-frame-12.jpg')).toBe(true)
    expect(AI_FILES.test('ai-voice.wav')).toBe(true)
    expect(AI_FILES.test('ai.json')).toBe(false)
    expect(AI_FILES.test('../ai-voice.wav')).toBe(false)
  })
})

describe('anthropic provider (mocked fetch)', () => {
  it('sends the documented request and reads the text blocks', async () => {
    const calls: { url: string; init: RequestInit }[] = []
    const fake = (async (url: string, init: RequestInit) => {
      calls.push({ url, init })
      return new Response(JSON.stringify({ content: [{ type: 'text', text: '0:00 Intro\n0:30 Details' }] }), { status: 200 })
    }) as unknown as typeof fetch
    const p = anthropicProvider('sk-ant-test-key-123', 'claude-test', fake)
    expect(await p.complete([{ role: 'user', content: 'hi' }], { system: 'sys' })).toBe('0:00 Intro\n0:30 Details')
    expect(calls[0]!.url).toBe(ANTHROPIC_URL)
    const headers = calls[0]!.init.headers as Record<string, string>
    expect(headers['x-api-key']).toBe('sk-ant-test-key-123')
    expect(headers['anthropic-version']).toBe(ANTHROPIC_VERSION)
    expect(JSON.parse(String(calls[0]!.init.body))).toMatchObject({ model: 'claude-test', system: 'sys', messages: [{ role: 'user', content: 'hi' }] })
  })

  it('reports API errors with their status and message', async () => {
    const fake = (async () => new Response(JSON.stringify({ error: { message: 'invalid x-api-key' } }), { status: 401 })) as unknown as typeof fetch
    await expect(anthropicProvider('sk-ant-bad-key-000', 'm', fake).complete([{ role: 'user', content: 'x' }])).rejects.toMatchObject({ status: 401, message: expect.stringContaining('invalid x-api-key') })
  })

  it('translates text by text', async () => {
    const fake = (async () => new Response(JSON.stringify({ content: [{ type: 'text', text: '<text n="1">\nHola\n</text>\n<text n="2">\nAdios\n</text>' }] }))) as unknown as typeof fetch
    expect(await anthropicProvider('sk-ant-test-key-123', 'm', fake).translate(['Hello', 'Bye'], 'es')).toEqual(['Hola', 'Adios'])
  })

  it('generates with the key from settings and keeps structured items', async () => {
    const lib = await library()
    const bodies: string[] = []
    const fake = (async (_u: string, init: RequestInit) => {
      bodies.push(String(init.body))
      return new Response(JSON.stringify({ content: [{ type: 'text', text: '0:00 Billing tour\n0:22 Rounding' }] }))
    }) as unknown as typeof fetch
    const engine = new AiEngine({ library: lib, dataDir: lib.dataDir, fetcher: fake })
    await engine.setSettings({ provider: 'anthropic', model: 'claude-x', key: 'sk-ant-secret-0001' })
    const file = await engine.generate('billing', ['chapters', 'ctas'])
    expect(file.outputs.chapters).toMatchObject({ provider: 'anthropic', model: 'claude-x', items: [{ atMs: 0, text: 'Billing tour' }, { atMs: 22_000, text: 'Rounding' }] })
    expect(file.outputs.ctas?.provider).toBe('local')
    expect(bodies).toHaveLength(1)
    expect(bodies[0]).toContain('We need to fix the rounding')
    expect(bodies[0]).toContain(JSON.stringify(instruction('chapters')).slice(1, 40))
    const ask = await engine.ask('rounding total')
    expect(ask.provider).toBe('anthropic')
    expect(ask.citations[0]).toMatchObject({ n: 1, recordingId: 'billing', atMs: 22_000 })
  })
})

describe('ai routes', () => {
  let app: App
  let base: string
  const auth = { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' }
  const call = async (method: string, p: string, body?: unknown): Promise<{ status: number; json: any }> => {
    const res = await fetch(`${base}${p}`, { method, headers: auth, body: body === undefined ? undefined : JSON.stringify(body) })
    return { status: res.status, json: await res.json() }
  }

  beforeAll(async () => {
    const dataDir = await tempDir('formrec-ai-app-')
    app = createApp({ dataDir, token: TOKEN, guestPort: 0, guestHost: '127.0.0.1', addresses: () => ['127.0.0.1'] })
    await new Promise<void>((r) => app.server.listen(0, '127.0.0.1', r))
    base = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`
    // Nothing is made automatically in these tests unless one asks for it.
    expect((await call('PUT', '/api/ai/settings', { auto: [] })).status).toBe(200)
    await app.features.library.save(rec('billing'))
    await writeFile(path.join(app.features.library.folder('billing'), 'transcripts.json'), JSON.stringify(TRANSCRIPT))
  })
  afterAll(async () => { await app?.close() })

  it('needs the token', async () => {
    expect((await fetch(`${base}/api/ai/settings`)).status).toBe(401)
  })

  it('keeps the key private and never sends it back', async () => {
    const saved = await call('PUT', '/api/ai/settings', { provider: 'anthropic', key: 'sk-ant-private-42', model: 'claude-test' })
    expect(saved.json).toMatchObject({
      provider: 'anthropic', model: 'claude-test', auto: [], embeddings: { provider: 'builtin' }, hasKey: true,
      // The avatar and voice settings arrive with defaults and never carry a key.
      hasTtsKey: false, tts: { engine: 'local' }, avatar: { look: 'classic' },
      assistant: { enabled: false }, keys: { anthropic: true, openai: false }, providers: { active: 'anthropic' },
    })
    expect(JSON.stringify((await call('GET', '/api/ai/settings')).json)).not.toContain('sk-ant')
    // The key is in the key store (src/store/form-secrets.ts), never in a plain key.json.
    await expect(stat(path.join(app.features.dataDir, 'ai', 'key.json'))).rejects.toThrow()
    if (saved.json.keyStore.startsWith('encrypted file')) expect((await stat(path.join(app.features.dataDir, 'secrets.sealed'))).mode & 0o777).toBe(0o600)
    expect((await stat(path.join(app.features.dataDir, 'ai'))).mode & 0o777).toBe(0o700)
    expect((await call('PUT', '/api/ai/settings', { key: null, provider: 'local' })).json.hasKey).toBe(false)
    expect((await call('PUT', '/api/ai/settings', { model: 'bad model!' })).status).toBe(400)
  })

  it('generates, edits, checks off tasks and applies a title', async () => {
    expect((await call('GET', '/api/ai/recordings/billing')).json).toEqual({ ai: 1, outputs: {}, frames: [] })
    const made = await call('POST', '/api/ai/recordings/billing/generate', { kinds: ['title', 'tasks', 'msg-slack'], tone: 'friendly' })
    expect(made.status).toBe(200)
    expect(made.json.outputs.title.provider).toBe('local')
    expect(made.json.outputs['msg-slack'].text).toContain('Hi all!')
    const tasks = made.json.outputs.tasks.items as { text: string }[]
    expect(tasks.length).toBeGreaterThanOrEqual(3)
    const checked = await call('POST', '/api/ai/recordings/billing/tasks/0', { done: true })
    expect(checked.json.outputs.tasks.items[0].done).toBe(true)
    const again = await call('POST', '/api/ai/recordings/billing/generate', { kinds: ['tasks'] })
    expect(again.json.outputs.tasks.items[0].done).toBe(true)
    const edit = await call('PUT', '/api/ai/recordings/billing/outputs/title', { text: 'Billing page walkthrough' })
    expect(edit.json.outputs.title).toMatchObject({ text: 'Billing page walkthrough', provider: 'person' })
    const applied = await call('POST', '/api/ai/recordings/billing/apply', { kind: 'title' })
    expect(applied.json.title).toBe('Billing page walkthrough')
    expect((await app.features.library.get('billing'))!.title).toBe('Billing page walkthrough')
    expect((await call('POST', '/api/ai/recordings/billing/tasks/99', { done: true })).status).toBe(404)
    expect((await call('POST', '/api/ai/recordings/billing/generate', { kinds: ['nonsense'] })).status).toBe(400)
    expect((await call('GET', '/api/ai/recordings/nope')).status).toBe(404)
  })

  it('hands the agent provider back to the agent', async () => {
    await call('PUT', '/api/ai/settings', { provider: 'agent' })
    const res = await call('POST', '/api/ai/recordings/billing/generate', { kinds: ['summary'] })
    expect(res.status).toBe(409)
    expect(res.json.error).toContain('formrec_ai_material')
    const material = await call('GET', '/api/ai/material/billing?kind=doc-sop')
    expect(material.json.instruction).toContain('standard operating procedure')
    expect(material.json.material).toContain('[0:22] We need to fix the rounding')
    await call('PUT', '/api/ai/settings', { provider: 'local' })
  })

  it('searches and answers with citations', async () => {
    const hits = await call('GET', '/api/ai/search?q=invoice%20finance')
    expect(hits.json[0]).toMatchObject({ recordingId: 'billing', atMs: 40_000 })
    const answer = await call('POST', '/api/ai/ask', { question: 'what about the invoice?' })
    expect(answer.json.provider).toBe('local')
    expect(answer.json.answer).toContain('[1]')
    expect(answer.json.citations[0]).toMatchObject({ n: 1, recordingId: 'billing' })
    expect((await call('POST', '/api/ai/ask', { question: '' })).status).toBe(400)
  })

  it('says clearly when a tool is missing or there is nothing to work from', async () => {
    const res = await call('POST', '/api/ai/recordings/billing/frames', {})
    expect(res.status).toBe(400)
    expect(res.json.error).toContain('no picture')
    const voice = await call('POST', '/api/ai/recordings/billing/voice', {})
    expect([200, 424]).toContain(voice.status)
    if (voice.status === 424) expect(voice.json.error).toContain('built-in voice')
    const tr = await call('POST', '/api/ai/recordings/billing/translate', { kind: 'title', to: 'es' })
    expect(tr.status).toBe(400)
    expect(tr.json.error).toContain('Translation needs')
  })

  it('takes a frame at each step with ffmpeg and serves it through the media route', async () => {
    if (!(await has('ffmpeg'))) return
    const lib = app.features.library
    await lib.save(rec('framed', { mode: 'walkthrough', video: 'video.webm', durationMs: 2000, chapters: [
      { stepId: 'a', title: 'Red', say: 'First.', startMs: 0, endMs: 1000, code: [] },
      { stepId: 'b', title: 'Later', say: 'Second.', startMs: 1000, endMs: 2000, code: [] },
    ] }))
    execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc=size=320x180:rate=10:duration=2', '-c:v', 'libvpx', '-b:v', '200k', '-y', lib.file('framed', 'video.webm')])
    const res = await call('POST', '/api/ai/recordings/framed/frames', {})
    expect(res.status).toBe(200)
    expect(res.json.frames).toEqual([{ atMs: 0, file: 'ai-frame-1.jpg', title: 'Red' }, { atMs: 1000, file: 'ai-frame-2.jpg', title: 'Later' }])
    expect((await stat(path.join(lib.folder('framed'), 'ai-frame-1.jpg'))).mode & 0o777).toBe(0o600)
    const img = await fetch(`${base}/api/recordings/framed/ai-frame-2.jpg?token=${TOKEN}`)
    expect(img.status).toBe(200)
    expect((await img.arrayBuffer()).byteLength).toBeGreaterThan(500)
    const guide = await call('POST', '/api/ai/recordings/framed/generate', { kinds: ['doc-guide'] })
    expect(guide.json.outputs['doc-guide'].text).toContain('![Step 2](ai-frame-2.jpg)')
  })

  it('makes the outputs Settings asks for after a recording is saved, once', async () => {
    await call('PUT', '/api/ai/settings', { auto: ['title', 'summary'] })
    await app.features.library.save(rec('fresh', { chapters: [{ stepId: 'm', title: 'Kickoff', say: 'We should ship the beta next week.', startMs: 0, endMs: 5000, code: [] }] }))
    let file: any
    for (let i = 0; i < 50; i++) {
      file = (await call('GET', '/api/ai/recordings/fresh')).json
      if (file.outputs.summary) break
      await new Promise((r) => setTimeout(r, 20))
    }
    expect(Object.keys(file.outputs).sort()).toEqual(['summary', 'title'])
    await call('PUT', '/api/ai/settings', { auto: [] })
  })
})

describe('ai MCP tools', () => {
  it('lets an agent read the material, save its result and get the prompt for agents', async () => {
    const lib = await library()
    const server = new McpServer({ name: 't', version: '1' })
    aiTools(server, { library: lib, dataDir: lib.dataDir, playerBase: async () => 'http://127.0.0.1:9/' })
    const [a, b] = InMemoryTransport.createLinkedPair()
    await server.connect(a)
    const client = new Client({ name: 'test', version: '1' })
    await client.connect(b)
    const { tools } = await client.listTools()
    const names = tools.map((t) => t.name).sort()
    expect(names).toEqual(['formrec_agent_prompt', 'formrec_ai_generate', 'formrec_ai_get', 'formrec_ai_material', 'formrec_ai_set', 'formrec_ai_tasks', 'formrec_ask', 'formrec_scene_chapters', 'formrec_search'])
    for (const t of tools) {
      expect(t.title, t.name).toBeTruthy()
      expect(typeof t.annotations?.readOnlyHint, t.name).toBe('boolean')
      expect(typeof t.annotations?.openWorldHint, t.name).toBe('boolean')
    }
    const text = (r: unknown): string => (r as { content: { text: string }[] }).content[0]!.text
    const material = JSON.parse(text(await client.callTool({ name: 'formrec_ai_material', arguments: { id: 'tour', kind: 'summary' } })))
    expect(material.material).toContain('Player link: http://127.0.0.1:9/#/f/tour')
    expect(material.saveWith).toContain('formrec_ai_set')
    await client.callTool({ name: 'formrec_ai_set', arguments: { id: 'tour', kind: 'tasks', text: '0:08 Fix the save button\n- Add a test' } })
    const got = JSON.parse(text(await client.callTool({ name: 'formrec_ai_get', arguments: { id: 'tour' } })))
    expect(got.outputs.tasks).toMatchObject({ provider: 'agent', items: [{ atMs: 8000, text: 'Fix the save button', done: false }, { text: 'Add a test', done: false }] })
    const prompt = text(await client.callTool({ name: 'formrec_agent_prompt', arguments: { id: 'tour', target: 'codex' } }))
    expect(prompt).toContain('# Task for Codex: Tour')
    expect(prompt).toContain('[0:08] Save a key')
    const hits = JSON.parse(text(await client.callTool({ name: 'formrec_search', arguments: { query: 'settings gear' } })))
    expect(hits[0]).toMatchObject({ recordingId: 'tour' })
    const bad = await client.callTool({ name: 'formrec_ai_get', arguments: { id: 'missing' } }) as { isError?: boolean }
    expect(bad.isError).toBe(true)
  })
})
