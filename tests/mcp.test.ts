import { describe, expect, it } from 'vitest'
import { writeFile } from 'node:fs/promises'
import path from 'node:path'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { buildServer } from '../src/mcp/server.js'
import { loadWalkthrough, validateTool, type ToolDeps } from '../src/mcp/tools.js'
import { Library } from '../src/store/library.js'
import type { Froom } from '../src/model/froom.js'
import { fixtureRepo, tempDir, walk } from './helpers.js'

async function connect(deps: ToolDeps): Promise<Client> {
  const [a, b] = InMemoryTransport.createLinkedPair()
  await buildServer(deps, '0.1.0').connect(a)
  const client = new Client({ name: 'test', version: '1' })
  await client.connect(b)
  return client
}

type Text = { content: { type: string; text: string }[]; isError?: boolean }
const text = (r: unknown): string => (r as Text).content[0]?.text ?? ''

describe('mcp server', () => {
  it('lists the tools', async () => {
    const client = await connect({ library: new Library(await tempDir()) })
    const { tools } = await client.listTools()
    expect(tools.map((t) => t.name).sort()).toEqual(['froom_get', 'froom_guide', 'froom_list', 'froom_record', 'froom_validate'])
    expect(text(await client.callTool({ name: 'froom_guide', arguments: {} }))).toContain('"froom": 1')
  })

  it('validates and reports anchor problems', async () => {
    const repo = await fixtureRepo()
    const client = await connect({ library: new Library(await tempDir()), allowedRoots: [repo.root] })
    const w = walk({ codebase: { root: repo.root }, steps: [{ id: 'a', title: 'A', code: [{ path: 'src/app.ts', symbol: 'handleSave' }, { path: 'nope.ts' }] }] })
    const result = JSON.parse(text(await client.callTool({ name: 'froom_validate', arguments: { walkthrough: w } })))
    expect(result).toMatchObject({ valid: true, steps: 1, commit: repo.commit, problems: ['a: nope.ts missing-file'] })
    const bad = (await client.callTool({ name: 'froom_validate', arguments: { walkthrough: { froom: 1 } } })) as Text
    expect(bad.isError).toBe(true)
    expect(text(bad)).toContain('the walkthrough is not valid')
  })

  it('records through the injected runner, then lists and gets', async () => {
    const library = new Library(await tempDir())
    const fake: Froom = {
      froom: 1, id: 'tour-1', title: 'Tour', summary: '', source: 'agent', createdAt: '2026-11-09T00:00:00.000Z', video: 'video.webm', durationMs: 2000,
      chapters: [{ stepId: 'one', title: 'One', say: 'Hi', startMs: 0, endMs: 2000, code: [{ path: 'a.ts', line: 3, status: 'ok' }], error: 'boom' }],
    }
    const deps: ToolDeps = { library, playerBase: 'http://127.0.0.1:8770/?token=x', record: async () => library.save(fake) }
    const client = await connect(deps)
    const recorded = JSON.parse(text(await client.callTool({ name: 'froom_record', arguments: { walkthrough: walk() } })))
    expect(recorded).toMatchObject({ id: 'tour-1', failedSteps: ['one'], player: 'http://127.0.0.1:8770/?token=x#/f/tour-1' })
    expect(recorded.chapters[0].code).toEqual(['a.ts:3 ok'])
    const list = JSON.parse(text(await client.callTool({ name: 'froom_list', arguments: {} })))
    expect(list).toEqual([expect.objectContaining({ id: 'tour-1', chapters: 1 })])
    const got = JSON.parse(text(await client.callTool({ name: 'froom_get', arguments: { id: 'tour-1' } })))
    expect(got.files.video).toBe(path.join(library.folder('tour-1'), 'video.webm'))
    const missing = (await client.callTool({ name: 'froom_get', arguments: { id: 'nope' } })) as Text
    expect(missing.isError).toBe(true)
  })

  it('loads a walkthrough from a file', async () => {
    const dir = await tempDir()
    const file = path.join(dir, 'w.json')
    await writeFile(file, JSON.stringify(walk({ title: 'From file' })))
    expect((await loadWalkthrough({ file })).title).toBe('From file')
    await expect(loadWalkthrough({ file: path.join(dir, 'missing.json') })).rejects.toThrow('cannot read')
    await expect(loadWalkthrough({})).rejects.toThrow('pass a walkthrough')
    expect((await validateTool({}, { walkthrough: walk() })).commit).toBeUndefined()
    await writeFile(file, '{"secret": "hunter2"')
    const error = await loadWalkthrough({ file }).catch((e: Error) => e.message)
    expect(error).toBe(`${file} is not JSON`)
  })
})

describe('record overrides', () => {
  it('passes a baseUrl override through to the runner', async () => {
    const library = new Library(await tempDir())
    let seen: string | undefined
    const deps: ToolDeps = {
      library,
      record: async (w) => {
        seen = w.baseUrl
        throw new Error('stop here')
      },
    }
    const client = await connect(deps)
    const r = (await client.callTool({ name: 'froom_record', arguments: { walkthrough: walk(), baseUrl: 'http://127.0.0.1:5173/' } })) as Text
    expect(seen).toBe('http://127.0.0.1:5173/')
    expect(r.isError).toBe(true)
    const bad = (await client.callTool({ name: 'froom_record', arguments: { walkthrough: walk(), baseUrl: 'not a url' } })) as Text
    expect(text(bad)).toContain('baseUrl')
  })
})
