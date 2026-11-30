/**
 * The core MCP tools as an agent sees them: a title and truthful annotations on every tool, structured output that
 * matches the text and the declared schema, progress per step and cancellation for formrec_record, a limit the
 * agent sets, and rename, delete and Open in FormCut. Also the shared reply helper features use.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import http from 'node:http'
import { existsSync } from 'node:fs'
import { readdir } from 'node:fs/promises'
import type { AddressInfo } from 'node:net'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { z } from 'zod'
import { chromium, type Browser } from 'playwright'
import { buildServer, CORE_TOOLS } from '../src/mcp/server.js'
import { DESTRUCTIVE, READ_ONLY, failure, reply, result } from '../src/mcp/reply.js'
import { RECORD_MAX_MINUTES, type ToolDeps } from '../src/mcp/tools.js'
import { GUIDE } from '../src/mcp/guide.js'
import { parseWalkthrough } from '../src/model/walkthrough.js'
import { recordWalkthrough, withAbort } from '../src/runner/headless.js'
import { Library } from '../src/store/library.js'
import { playerKey } from '../src/server/player-link.js'
import type { Recording } from '../src/model/recording.js'
import { tempDir, walk } from './helpers.js'

async function connect(deps: ToolDeps): Promise<Client> {
  const [a, b] = InMemoryTransport.createLinkedPair()
  await buildServer(deps, '0.4.0').connect(a)
  const client = new Client({ name: 'test', version: '1' })
  await client.connect(b)
  return client
}

type Reply = { content: { type: string; text: string }[]; structuredContent?: Record<string, unknown>; isError?: boolean }

const rec = (over: Partial<Recording> = {}): Recording => ({
  formrec: 1, id: 'tour-1', title: 'Tour', summary: 'First', source: 'agent', createdAt: '2026-11-09T00:00:00.000Z', mode: 'walkthrough',
  video: 'video.webm', tracks: [], pauses: [], durationMs: 2000,
  chapters: [{ stepId: 'one', title: 'One', say: 'Hi', startMs: 0, endMs: 2000, code: [] }],
  ...over,
})

describe('core tool metadata', () => {
  it('gives every core tool a title, full annotations, and output schemas where results are structured', async () => {
    const client = await connect({ library: new Library(await tempDir()) })
    const { tools } = await client.listTools()
    const byName = new Map(tools.map((t) => [t.name, t]))
    for (const name of CORE_TOOLS) {
      const t = byName.get(name)
      expect(t, name).toBeDefined()
      expect(t?.title, name).toMatch(/\w/)
      for (const hint of ['readOnlyHint', 'destructiveHint', 'idempotentHint', 'openWorldHint'] as const) expect(typeof t?.annotations?.[hint], `${name} ${hint}`).toBe('boolean')
    }
    for (const name of ['formrec_guide', 'formrec_validate', 'formrec_list', 'formrec_get', 'formrec_demos']) expect(byName.get(name)?.annotations?.readOnlyHint, name).toBe(true)
    expect(byName.get('formrec_delete')?.annotations).toMatchObject({ destructiveHint: true, readOnlyHint: false })
    expect(byName.get('formrec_record')?.annotations).toMatchObject({ openWorldHint: true, destructiveHint: false, readOnlyHint: false })
    expect(byName.get('formrec_open_in_formcut')?.annotations?.openWorldHint).toBe(true)
    for (const name of ['formrec_validate', 'formrec_record', 'formrec_list', 'formrec_get', 'formrec_demos', 'formrec_rename', 'formrec_delete', 'formrec_open_in_formcut']) {
      expect(byName.get(name)?.outputSchema?.type, name).toBe('object')
    }
    expect(Object.keys(byName.get('formrec_list')?.outputSchema?.properties ?? {})).toEqual(['recordings', 'count', 'total'])
    expect(byName.get('formrec_record')?.inputSchema.properties).toHaveProperty('maxMinutes')
  })

  it('leads the guide with any website and keeps code anchors optional, and its website example is valid', () => {
    expect(GUIDE).toMatch(/any app, website or desktop/)
    expect(GUIDE).toContain('Code anchors are optional')
    const example = /A website, no code:\n(\{[\s\S]*?\n\})/.exec(GUIDE)?.[1]
    expect(example).toBeDefined()
    const parsed = parseWalkthrough(JSON.parse(example!))
    expect(parsed.ok).toBe(true)
  })
})

describe('structured output', () => {
  it('sends structuredContent equal to the text for list, get, validate and demos', async () => {
    const library = new Library(await tempDir())
    await library.save(rec())
    await library.save(rec({ id: 'take-1', title: 'Podcast take', summary: 'with a guest', source: 'person', mode: 'audio', video: undefined, createdAt: '2026-11-10T00:00:00.000Z' }))
    const client = await connect({ library, playerBase: 'http://127.0.0.1:1/?token=t' })
    for (const [name, args] of [['formrec_list', {}], ['formrec_get', { id: 'tour-1' }], ['formrec_validate', { walkthrough: walk() }], ['formrec_demos', {}]] as const) {
      const r = (await client.callTool({ name, arguments: args })) as Reply
      expect(r.isError, name).toBeFalsy()
      expect(r.structuredContent, name).toEqual(JSON.parse(r.content[0]!.text))
    }
    const list = (await client.callTool({ name: 'formrec_list', arguments: {} })) as Reply
    expect(list.structuredContent).toMatchObject({ count: 2, total: 2, recordings: [{ id: 'take-1', source: 'person', mode: 'audio' }, { id: 'tour-1' }] })
    const found = (await client.callTool({ name: 'formrec_list', arguments: { query: 'guest', limit: 5 } })) as Reply
    expect(found.structuredContent).toMatchObject({ count: 1, total: 2, recordings: [{ id: 'take-1' }] })
    const agents = (await client.callTool({ name: 'formrec_list', arguments: { source: 'agent', limit: 1 } })) as Reply
    expect((agents.structuredContent?.recordings as { id: string }[]).map((r) => r.id)).toEqual(['tour-1'])
    const got = (await client.callTool({ name: 'formrec_get', arguments: { id: 'tour-1' } })) as Reply
    expect(got.structuredContent).toMatchObject({ id: 'tour-1', player: `http://127.0.0.1:1/?player=${await playerKey(library.dataDir, 'tour-1')}#/f/tour-1`, files: { video: library.file('tour-1', 'video.webm') } })
    const missing = (await client.callTool({ name: 'formrec_get', arguments: { id: 'nope' } })) as Reply
    expect(missing).toMatchObject({ isError: true })
    expect(missing.structuredContent).toBeUndefined()
    const bad = (await client.callTool({ name: 'formrec_get', arguments: { id: '../etc' } })) as Reply
    expect(bad.isError).toBe(true)
    expect(bad.content[0]!.text).toContain('not a recording id')
  })
})

describe('formrec_record progress, cancel and limit', () => {
  it('sends a progress notification per step and a last one when saved, and passes maxMinutes as the deadline', async () => {
    const library = new Library(await tempDir())
    let deadline: number | undefined
    const deps: ToolDeps = {
      library,
      record: async (w, o) => {
        deadline = o.deadlineMs
        w.steps.forEach((s, i) => o.onStep?.(i, w.steps.length, s))
        return library.save(rec({ chapters: w.steps.map((s) => ({ stepId: s.id, title: s.title, say: s.say, startMs: 0, endMs: 1, code: [] })) }))
      },
    }
    const client = await connect(deps)
    const seen: { progress: number; total?: number; message?: string }[] = []
    const two = walk({ steps: [{ id: 'a', title: 'First', say: 'one' }, { id: 'b', title: 'Second', say: 'two' }] })
    const r = (await client.callTool({ name: 'formrec_record', arguments: { walkthrough: two, maxMinutes: 2 } }, undefined, { onprogress: (p) => seen.push(p) })) as Reply
    expect(r.isError).toBeFalsy()
    expect(r.structuredContent).toMatchObject({ id: 'tour-1', failedSteps: [] })
    expect(deadline).toBe(120_000)
    expect(seen).toEqual([
      { progress: 0, total: 2, message: 'step 1 of 2: First' },
      { progress: 1, total: 2, message: 'step 2 of 2: Second' },
      { progress: 2, total: 2, message: 'saved' },
    ])
    await client.callTool({ name: 'formrec_record', arguments: { walkthrough: two } })
    expect(deadline).toBe(RECORD_MAX_MINUTES * 60_000)
    const over = (await client.callTool({ name: 'formrec_record', arguments: { walkthrough: two, maxMinutes: 99 } })) as Reply
    expect(over.isError).toBe(true)
  })

  it('aborts the runner when the request is cancelled', async () => {
    const library = new Library(await tempDir())
    let aborted = false
    const deps: ToolDeps = {
      library,
      record: (_w, o) =>
        new Promise((_, reject) => {
          o.signal?.addEventListener('abort', () => {
            aborted = true
            reject(new Error('it was cancelled'))
          })
        }),
    }
    const client = await connect(deps)
    const controller = new AbortController()
    const call = client.callTool({ name: 'formrec_record', arguments: { walkthrough: walk() } }, undefined, { signal: controller.signal })
    setTimeout(() => controller.abort('the person changed their mind'), 50)
    await expect(call).rejects.toThrow()
    await expect.poll(() => aborted).toBe(true)
  })

  it('withAbort fails at once when aborted and passes results through otherwise', async () => {
    expect(await withAbort(Promise.resolve(3), new AbortController().signal)).toBe(3)
    const c = new AbortController()
    const hang = new Promise<number>(() => undefined)
    const raced = withAbort(hang, c.signal)
    c.abort()
    await expect(raced).rejects.toThrow('cancelled')
  })
})

describe('the real runner', () => {
  let site: http.Server
  let baseUrl: string
  let browser: Browser
  beforeAll(async () => {
    site = http.createServer((_req, res) => res.writeHead(200, { 'Content-Type': 'text/html' }).end('<!doctype html><title>t</title><h1>Hello</h1><button>Go</button>'))
    await new Promise<void>((r) => site.listen(0, '127.0.0.1', r))
    baseUrl = `http://127.0.0.1:${(site.address() as AddressInfo).port}/`
    browser = await chromium.launch()
  })
  afterAll(async () => {
    await browser.close()
    await new Promise<void>((r) => site.close(() => r()))
  })

  it('reports each step and stops on abort, leaving no folder', async () => {
    const library = new Library(await tempDir())
    const parsed = parseWalkthrough(walk({ baseUrl, steps: [{ id: 'a', title: 'A', say: 'one' }, { id: 'b', title: 'B', say: 'two' }, { id: 'c', title: 'C', say: 'three' }] }))
    if (!parsed.ok) throw new Error(parsed.errors.join())
    const c = new AbortController()
    const steps: string[] = []
    const run = recordWalkthrough(parsed.walkthrough, {
      library, browser, signal: c.signal,
      onStep: (i, n, s) => {
        steps.push(`${i + 1}/${n} ${s.id}`)
        if (i === 1) c.abort()
      },
    })
    await expect(run).rejects.toThrow('cancelled')
    expect(steps).toEqual(['1/3 a', '2/3 b'])
    expect(await library.list()).toEqual([])
    const left = existsSync(library.root) ? await readdir(library.root) : []
    expect(left).toEqual([])
  })
})

describe('rename, delete and Open in FormCut', () => {
  it('renames as a new value and reports whether anything changed', async () => {
    const library = new Library(await tempDir())
    await library.save(rec())
    const client = await connect({ library })
    const r = (await client.callTool({ name: 'formrec_rename', arguments: { id: 'tour-1', title: '  Onboarding tour ', summary: '' } })) as Reply
    expect(r.structuredContent).toEqual({ id: 'tour-1', title: 'Onboarding tour', summary: '', changed: true })
    expect((await library.get('tour-1'))?.title).toBe('Onboarding tour')
    const again = (await client.callTool({ name: 'formrec_rename', arguments: { id: 'tour-1', title: 'Onboarding tour' } })) as Reply
    expect(again.structuredContent?.changed).toBe(false)
    expect(((await client.callTool({ name: 'formrec_rename', arguments: { id: 'tour-1' } })) as Reply).isError).toBe(true)
    expect(((await client.callTool({ name: 'formrec_rename', arguments: { id: 'tour-1', title: ' ' } })) as Reply).isError).toBe(true)
  })

  it('deletes only with confirm repeating the id', async () => {
    const library = new Library(await tempDir())
    await library.save(rec())
    const client = await connect({ library })
    const refused = (await client.callTool({ name: 'formrec_delete', arguments: { id: 'tour-1', confirm: 'yes' } })) as Reply
    expect(refused.isError).toBe(true)
    expect(refused.content[0]!.text).toContain('confirm must repeat the id')
    expect(await library.exists('tour-1')).toBe(true)
    const done = (await client.callTool({ name: 'formrec_delete', arguments: { id: 'tour-1', confirm: 'tour-1' } })) as Reply
    expect(done.structuredContent).toEqual({ deleted: 'tour-1' })
    expect(existsSync(library.folder('tour-1'))).toBe(false)
    expect(((await client.callTool({ name: 'formrec_delete', arguments: { id: 'tour-1', confirm: 'tour-1' } })) as Reply).isError).toBe(true)
  })

  it('opens in FormCut through the hand-off, and says so when FormCut is not there', async () => {
    const library = new Library(await tempDir())
    await library.save(rec())
    const opened: string[] = []
    const client = await connect({ library, formcut: async (r) => (opened.push(r.id), { projectId: 'p1', clips: 1 }) })
    const r = (await client.callTool({ name: 'formrec_open_in_formcut', arguments: { id: 'tour-1' } })) as Reply
    expect(r.structuredContent).toEqual({ id: 'tour-1', projectId: 'p1', clips: 1 })
    expect(opened).toEqual(['tour-1'])
    const none = await connect({ library, formcut: async () => { throw new Error('FormCut is not running') } })
    const failed = (await none.callTool({ name: 'formrec_open_in_formcut', arguments: { id: 'tour-1' } })) as Reply
    expect(failed).toMatchObject({ isError: true, content: [{ text: 'FormCut is not running' }] })
  })
})

describe('the reply helper features share', () => {
  it('makes text, structured and error replies the same way for any tool', async () => {
    expect(result('hi')).toEqual({ content: [{ type: 'text', text: 'hi' }] })
    expect(result({ a: 1, b: undefined }, { structured: true })).toEqual({ content: [{ type: 'text', text: '{\n  "a": 1\n}' }], structuredContent: { a: 1 } })
    expect(() => result([1], { structured: true })).toThrow('object')
    expect(failure(new Error('nope'))).toEqual({ content: [{ type: 'text', text: 'nope' }], isError: true })
    expect(await reply(() => { throw new Error('bad id') })).toMatchObject({ isError: true })
    const server = new McpServer({ name: 'f', version: '1' })
    server.registerTool('formrec_feature_x', { title: 'X', description: 'x', inputSchema: { n: z.number() }, outputSchema: { twice: z.number() }, annotations: READ_ONLY }, ({ n }) => reply(() => ({ twice: n * 2 }), { structured: true }))
    server.registerTool('formrec_feature_plain', { description: 'plain', inputSchema: {}, annotations: DESTRUCTIVE }, () => reply(() => 'done'))
    const [a, b] = InMemoryTransport.createLinkedPair()
    await server.connect(a)
    const client = new Client({ name: 't', version: '1' })
    await client.connect(b)
    expect(((await client.callTool({ name: 'formrec_feature_x', arguments: { n: 2 } })) as Reply).structuredContent).toEqual({ twice: 4 })
    expect(((await client.callTool({ name: 'formrec_feature_plain', arguments: {} })) as Reply).content[0]!.text).toBe('done')
  })
})
