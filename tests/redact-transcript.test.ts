/**
 * Redaction in what was said and written, through the real app: findings in a transcript (an email, a card number that
 * passes Luhn and one that does not, a phone number, a key, a spoken email), in its captions and translation and in the
 * AI outputs; applying some or all through the transcripts feature's writer; the files written again; the record of
 * what was replaced (positions and kinds, never values); and the MCP tools, whose replies never carry the text.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { readFile, readdir } from 'node:fs/promises'
import path from 'node:path'
import type { AddressInfo } from 'node:net'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { createApp, type App } from '../src/app.js'
import { redactTools } from '../src/features/redact/index.js'
import { findSecrets } from '../src/features/redact/finder.js'
import { finish, readTranscript, writeTranscript } from '../src/features/transcripts/store.js'
import { writeSidecar } from '../src/features/store.js'
import { AiFileSchema } from '../src/features/ai/schema.js'
import { tempDir } from './helpers.js'

const TOKEN = 'p'.repeat(40)
const EMAIL = 'jane.doe@example.org'
const CARD = '4242 4242 4242 4242'
const NOT_CARD = '1234 5678 9012 3456'
const PHONE = '+1 415 555 0132'
const KEY = 'sk-test-Q7vK2mXw9LpR4tZbN8cYd3HsJ1uE5gAf'
const SPOKEN = 'billing at acme dot com'
const VALUES = [EMAIL, CARD, PHONE, KEY, SPOKEN, 'jane.doe', 'example.org', '4242', '415 555', 'Q7vK2mXw9', 'billing at']

let app: App
let base: string
let dataDir: string

beforeAll(async () => {
  dataDir = await tempDir('formrec-redact-tr-')
  app = createApp({ dataDir, token: TOKEN, guestPort: 0, guestHost: '127.0.0.1', addresses: () => ['127.0.0.1'] })
  await new Promise<void>((r) => app.server.listen(0, '127.0.0.1', r))
  base = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`
  // No AI output is made by itself after a save: the test writes its own.
  await fetch(`${base}/api/ai/settings`, { method: 'PUT', headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ auto: [] }) })
})
afterAll(async () => app?.close())

async function call(p: string, method = 'GET', body?: unknown): Promise<{ status: number; json: any; text: string }> {
  const res = await fetch(`${base}${p}`, { method, headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) })
  const text = await res.text()
  let json: any
  try { json = JSON.parse(text) } catch { json = null }
  return { status: res.status, json, text }
}

const SAY = `Write to ${EMAIL} or call ${PHONE} about card ${CARD} and not ${NOT_CARD} on 2024-01-02, token ${KEY}, or mail ${SPOKEN} thanks`

async function recording(id: string, say = SAY): Promise<void> {
  const library = app.features.library
  await library.prepare(id)
  await library.save({ formrec: 1, id, title: 'Support call', summary: '', source: 'person', createdAt: new Date().toISOString(), durationMs: 40_000, chapters: [] })
  const words = say.split(' ').map((text, i) => ({ text, startMs: i * 500, endMs: i * 500 + 450 }))
  await writeTranscript(library, id, finish({
    language: 'en', engine: 'test', words, edited: false, durationMs: 40_000,
    translations: { fr: [{ startMs: 0, endMs: 9000, text: `Ecrivez a ${EMAIL} merci` }] },
  }))
}

const files = async (id: string): Promise<string> => {
  const dir = app.features.library.folder(id)
  return (await Promise.all((await readdir(dir)).filter((n) => /\.(json|vtt|srt|txt)$/.test(n)).map((n) => readFile(path.join(dir, n), 'utf8')))).join('\n')
}

describe('the finder', () => {
  it('finds each kind, checks card numbers with Luhn and leaves dates and ordinary words alone', () => {
    const kinds = (t: string) => findSecrets(t, { spoken: true }).map((m) => m.kind)
    expect(kinds(`mail ${EMAIL}`)).toEqual(['email'])
    expect(kinds(`card ${CARD}`)).toEqual(['card'])
    expect(kinds(`card ${NOT_CARD}`)).toEqual([])
    expect(kinds(`call ${PHONE}`)).toEqual(['phone'])
    expect(kinds('on 2024-01-02 at 10:30')).toEqual([])
    expect(kinds(`key ${KEY}`)).toEqual(['key'])
    expect(kinds('key ghp_Zk3Tn8Qw5Lr2Vb7Xc9Hd4Jf6Ms1Pa0Ye and AKIAIOSFODNN7EXAMPLE')).toEqual(['key', 'key'])
    expect(kinds('the internationalization of straightforward documentation')).toEqual([])
    expect(kinds('commit 9fceb02d0ae598e95dc970b74767f19372d61724')).toEqual([])
    expect(kinds(SPOKEN)).toEqual(['email'])
  })
})

describe('findings and apply on a transcript', () => {
  it('lists kinds, places and times without any value, then applies some and then all', async () => {
    await recording('call-one')
    const found = await call('/api/redact/call-one')
    expect(found.status).toBe(200)
    const kinds = found.json.transcript.map((f: { kind: string }) => f.kind).sort()
    // The translation's copy of the first email is part of that finding, not a finding of its own.
    expect(kinds).toEqual(['card', 'email', 'email', 'key', 'phone'])
    expect(found.json.transcript.every((f: { id: string }) => /^[a-f0-9]{10}$/.test(f.id))).toBe(true)
    const email = found.json.transcript.find((f: { kind: string; label: string }) => f.kind === 'email' && f.label === 'Transcript')
    expect(email).toMatchObject({ where: 'transcript', startMs: 1000, endMs: 1450 })
    for (const v of VALUES) expect(found.text).not.toContain(v)
    expect(found.json.frames.tesseract).toBeTypeOf('boolean')

    // One finding: the email in the words, and the caption translation that holds the same one.
    const one = await call('/api/redact/call-one', 'POST', { ids: [email.id], what: 'transcript' })
    expect(one.status).toBe(200)
    expect(one.json.transcript.replaced).toBe(1)
    const after = await readTranscript(app.features.library, 'call-one')
    expect(after!.words.map((w) => w.text).join(' ')).toContain('[redacted email]')
    expect(after!.words.map((w) => w.text).join(' ')).not.toContain(EMAIL)
    expect(after!.words.map((w) => w.text).join(' ')).toContain(CARD)
    expect(after!.translations!['fr']![0]!.text).not.toContain(EMAIL)
    expect(after!.edited).toBe(true)

    const all = await call('/api/redact/call-one', 'POST', {})
    expect(all.json.transcript.remaining).toBe(0)
    const t = await readTranscript(app.features.library, 'call-one')
    const joined = t!.words.map((w) => w.text).join(' ')
    for (const token of ['[redacted card]', '[redacted phone]', '[redacted key]', '[redacted email]']) expect(joined).toContain(token)
    expect(joined).toContain(NOT_CARD)
    expect(joined).toContain('2024-01-02')
    expect(joined).toContain('Write to')
    expect(t!.segments.map((s) => s.text).join(' ')).not.toContain('4242')
    // The words keep their timing: the replaced email still starts where the email started.
    expect(t!.words.find((w) => w.text.startsWith('[redacted email]'))).toBeDefined()

    // Every file made from the transcript is made again without the values, and the record holds positions only.
    const everything = await files('call-one')
    for (const v of VALUES) expect(everything).not.toContain(v)
    const record = JSON.parse(await readFile(path.join(app.features.library.folder('call-one'), 'redact.json'), 'utf8'))
    expect(record.applied.length).toBeGreaterThanOrEqual(5)
    for (const a of record.applied) {
      expect(Object.keys(a).sort()).toEqual(expect.arrayContaining(['at', 'kind', 'unit', 'where', 'from', 'to']))
      expect(JSON.stringify(a)).not.toMatch(/@|\d{4} \d{4}/)
    }
    expect((await call('/api/redact/call-one', 'POST', {})).json.transcript.replaced).toBe(0)
  })

  it('redacts the AI outputs that quote the transcript', async () => {
    await recording('call-two', 'Nothing here')
    const library = app.features.library
    await writeSidecar(library, 'call-two', 'ai', AiFileSchema, {
      ai: 1, frames: [],
      outputs: {
        summary: { text: `The caller gave ${EMAIL} and key ${KEY}.`, provider: 'local', at: '2026-11-10T00:00:00Z' },
        tasks: { text: `- mail ${EMAIL}`, items: [{ atMs: 3000, text: `Mail ${EMAIL}` }], provider: 'local', at: '2026-11-10T00:00:00Z', translations: { fr: `Ecrire a ${EMAIL}` } },
      },
    })
    const found = await call('/api/redact/call-two')
    const ai = found.json.transcript.filter((f: { where: string }) => f.where === 'ai')
    expect(ai.map((f: { label: string }) => f.label).sort()).toEqual(['AI summary', 'AI summary', 'AI tasks', 'AI tasks', 'AI tasks (fr)'].sort())
    expect(ai.find((f: { startMs?: number }) => f.startMs === 3000)).toBeDefined()
    expect(found.text).not.toContain('example.org')
    await call('/api/redact/call-two', 'POST', { what: 'transcript' })
    const raw = await readFile(path.join(library.folder('call-two'), 'ai.json'), 'utf8')
    expect(raw).not.toContain('example.org')
    expect(raw).not.toContain('Q7vK2mXw9')
    expect(raw).toContain('[redacted email]')
    expect((await call('/api/redact/call-two')).json.transcript).toEqual([])
  })

  it('cleans an imported file\'s captions cue by cue and rewrites the VTT', async () => {
    const library = app.features.library
    await library.prepare('call-four')
    await library.save({ formrec: 1, id: 'call-four', title: 'Imported', summary: '', source: 'person', createdAt: new Date().toISOString(), durationMs: 9000, chapters: [] })
    const vtt = `WEBVTT\n\n00:00:01.000 --> 00:00:03.000\nMail ${EMAIL} now\n\n00:00:04.000 --> 00:00:06.000\nThe key is ${KEY}\n`
    expect((await call('/api/transcripts/call-four/import', 'POST', { text: vtt })).status).toBe(200)
    const found = await call('/api/redact/call-four')
    expect(found.json.transcript.map((f: { kind: string }) => f.kind).sort()).toEqual(['email', 'key'])
    await call('/api/redact/call-four', 'POST', {})
    const t = await readTranscript(library, 'call-four')
    expect(t!.segments.map((s) => s.text)).toEqual(['Mail [redacted email] now', 'The key is [redacted key]'])
    const written = await readFile(path.join(library.folder('call-four'), 'transcript.vtt'), 'utf8')
    expect(written).toContain('[redacted email]')
    expect(written).not.toContain('example.org')
    expect(written).not.toContain('Q7vK2mXw9')
  })

  it('answers errors and refuses what it does not know', async () => {
    expect((await fetch(`${base}/api/redact/call-one`)).status).toBe(401)
    expect((await call('/api/redact/nope-nothing')).status).toBe(404)
    expect((await call('/api/redact/BAD..id')).status).toBe(400)
    expect((await call('/api/redact/call-one', 'POST', { ids: ['zz'] })).status).toBe(400)
    expect((await call('/api/redact/call-one', 'POST', { surprise: 1 })).status).toBe(400)
  })
})

describe('the MCP tools', () => {
  it('reply with kinds, places and counts, never the text', async () => {
    await recording('call-three')
    const server = new McpServer({ name: 'test', version: '1' })
    redactTools(server, { library: app.features.library, dataDir, playerBase: async () => undefined })
    const [a, b] = InMemoryTransport.createLinkedPair()
    await server.connect(a)
    const client = new Client({ name: 'test', version: '1' })
    await client.connect(b)
    const tools = (await client.listTools()).tools.map((t) => t.name)
    expect(tools).toEqual(expect.arrayContaining(['formrec_redact_scan', 'formrec_redact_apply']))
    const run = async (name: string, args: Record<string, unknown>) => {
      const r = (await client.callTool({ name, arguments: args })) as { content: { text: string }[]; isError?: boolean }
      return { text: r.content[0]!.text, isError: r.isError }
    }
    const scan = await run('formrec_redact_scan', { id: 'call-three', frames: false })
    expect(scan.isError).toBeFalsy()
    expect(JSON.parse(scan.text).transcript).toHaveLength(5)
    for (const v of VALUES) expect(scan.text).not.toContain(v)
    const apply = await run('formrec_redact_apply', { id: 'call-three', what: 'transcript' })
    expect(apply.isError).toBeFalsy()
    expect(JSON.parse(apply.text).transcript.byKind).toEqual({ email: 2, card: 1, phone: 1, key: 1 })
    for (const v of VALUES) expect(apply.text).not.toContain(v)
    const missing = await run('formrec_redact_scan', { id: 'no-such-one', frames: false })
    expect(missing.isError).toBe(true)
    expect(missing.text).not.toContain(EMAIL)
    await client.close()
  })
})
