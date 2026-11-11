/**
 * Redaction reaches what formrec_objects_content reads: a summary a person (or the AI panel's "use as summary") saved as
 * the recording's own is part of what a scan finds and an apply replaces, so an agent never gets the secret back through
 * the objects tools. The title and summary are the recording's own fields (recording.json), not only ai.json.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { Library } from '../src/store/library.js'
import { buildServer } from '../src/mcp/server.js'
import { applyAll, overview } from '../src/features/redact/service.js'
import { tempDir } from './helpers.js'

const EMAIL = 'jane.doe@example.org'
let library: Library
let client: Client

beforeAll(async () => {
  const dataDir = await tempDir('formrec-objects-redact-')
  library = new Library(dataDir)
  await library.save({ formrec: 1, id: 'sum-secret', title: `Call with ${EMAIL}`, summary: `Billing questions, reply to ${EMAIL} soon.`, createdAt: '2026-10-20T10:00:00.000Z', source: 'person', mode: 'screen', video: 'video.webm', durationMs: 60_000, chapters: [] } as never)
  const server = buildServer({ library, playerBase: async () => 'http://127.0.0.1:1/' }, '0.0.0-test')
  const [a, b] = InMemoryTransport.createLinkedPair()
  await server.connect(a)
  client = new Client({ name: 'test', version: '1' })
  await client.connect(b)
}, 60_000)
afterAll(async () => client?.close())

describe('objects content after redaction', () => {
  it('finds the secret in the recording\'s own summary and title, and an apply removes it from what the tools read', async () => {
    const found = await overview(library, 'sum-secret')
    expect(found.transcript.length).toBe(2)
    expect(JSON.stringify(found)).not.toContain(EMAIL)
    await applyAll(library, 'sum-secret', {}, new Date())
    const got = await client.callTool({ name: 'formrec_objects_content', arguments: { ids: ['sum-secret'], include: ['summary'] } }) as { content: { text: string }[] }
    expect(got.content[0]!.text).not.toContain(EMAIL)
    expect(got.content[0]!.text).toContain('[redacted email]')
    expect((await library.get('sum-secret'))!.title).not.toContain(EMAIL)
    expect((await overview(library, 'sum-secret')).transcript).toEqual([])
  })
})
