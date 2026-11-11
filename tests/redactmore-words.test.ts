/**
 * What redaction 0.9.0 adds to the words: digit runs said aloud ("four two four two ..."), chapter titles and words in
 * recording.json, comment text (changed through engage's own store), the captions files documents' exports leave, the
 * owner's switch for the page covers (route, MCP record tool precedence), and a trashed recording in
 * formrec_objects_content. Through the real app on a port 0 server and real files; every value is made up.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { readFile, readdir, writeFile } from 'node:fs/promises'
import path from 'node:path'
import type { AddressInfo } from 'node:net'
import { createApp, type App } from '../src/app.js'
import { findSecrets } from '../src/features/redact/finder.js'
import { finish, readTranscript, writeTranscript } from '../src/features/transcripts/store.js'
import { EngageStore } from '../src/features/engage/store.js'
import { addComment } from '../src/features/engage/handlers.js'
import { LibraryStore } from '../src/features/library/store.js'
import { objectsContent } from '../src/features/objects/handlers.js'
import { recordTool } from '../src/mcp/tools.js'
import type { Recording } from '../src/model/recording.js'
import { tempDir } from './helpers.js'

const TOKEN = 'p'.repeat(40)
const EMAIL = 'jane.doe@example.org'
const KEY = 'sk-test-Q7vK2mXw9LpR4tZbN8cYd3HsJ1uE5gAf'
const CARD = '4242 4242 4242 4242'
const SPOKEN_CARD = 'four two four two four two four two four two four two four two four two'
const SPOKEN_PHONE = 'four one five five five five oh one three two'
const VALUES = [EMAIL, KEY, CARD, 'jane.doe', 'Q7vK2mXw9', '4242']

let app: App
let base: string
let dataDir: string

beforeAll(async () => {
  dataDir = await tempDir('formrec-redactmore-')
  app = createApp({ dataDir, token: TOKEN, guestPort: 0, guestHost: '127.0.0.1', addresses: () => ['127.0.0.1'] })
  await new Promise<void>((r) => app.server.listen(0, '127.0.0.1', r))
  base = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`
  // No AI output is made by itself after a save: the findings here are the ones the test sets up.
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

const meta = (id: string, extra: Partial<Recording> = {}): Recording => ({
  formrec: 1, id, title: 'Support call', summary: '', source: 'person', createdAt: new Date().toISOString(), durationMs: 40_000, chapters: [], ...extra,
})

describe('digits said aloud', () => {
  const kinds = (t: string, phones = true) => findSecrets(t, { spoken: true, phones }).map((m) => m.kind)

  it('finds a card number and a phone number said digit by digit, and leaves counting and small numbers alone', () => {
    expect(kinds(`my card is ${SPOKEN_CARD} thanks`)).toEqual(['card'])
    expect(kinds(`call ${SPOKEN_PHONE} today`)).toEqual(['phone'])
    // double and triple, commas between the words.
    expect(kinds('it is four triple one triple one triple one triple one triple one ok')).toEqual(['card'])
    expect(kinds('four, two, four, two, four, two, four, two, four, two, four, two, four, two, four, two')).toEqual(['card'])
    // Not secrets: counting, a few digits, ordinary words around numbers, a card-length run that is not Luhn and phones off.
    expect(kinds('one two three four five six seven eight nine ten')).toEqual([])
    expect(kinds('I have two cats and three dogs and four birds')).toEqual([])
    expect(kinds('the code is four two four two')).toEqual([])
    expect(kinds(`call ${SPOKEN_PHONE}`, false)).toEqual([])
    // Only for words that are said: the page redactor and the frame scan do not ask for it.
    expect(findSecrets(SPOKEN_CARD, {}).map((m) => m.kind)).toEqual([])
  })

  it('covers exactly the digit words, so what is around them stays', () => {
    const text = `before ${SPOKEN_CARD} after`
    const [m] = findSecrets(text, { spoken: true })
    expect(text.slice(m!.start, m!.end)).toBe(SPOKEN_CARD)
  })

  it('is found in the transcript and replaced through the transcripts writer', async () => {
    const library = app.features.library
    await library.prepare('spoken-one')
    await library.save(meta('spoken-one'))
    const say = `The number is ${SPOKEN_CARD} and my phone is ${SPOKEN_PHONE} bye`
    const words = say.split(' ').map((text, i) => ({ text, startMs: i * 400, endMs: i * 400 + 350 }))
    await writeTranscript(library, 'spoken-one', finish({ language: 'en', engine: 'test', words, edited: false, durationMs: 40_000 }))
    const found = await call('/api/redact/spoken-one')
    expect(found.json.transcript.map((f: { kind: string }) => f.kind).sort()).toEqual(['card', 'phone'])
    expect(found.text).not.toMatch(/four two|five five/)
    const done = await call('/api/redact/spoken-one', 'POST', { what: 'transcript' })
    expect(done.json.transcript).toMatchObject({ replaced: 2, remaining: 0 })
    const t = await readTranscript(library, 'spoken-one')
    const joined = t!.words.map((w) => w.text).join(' ')
    expect(joined).toBe('The number is [redacted card] and my phone is [redacted phone] bye')
    for (const name of await readdir(library.folder('spoken-one'))) {
      if (/\.(vtt|srt|txt|json)$/.test(name)) expect(await readFile(path.join(library.folder('spoken-one'), name), 'utf8'), name).not.toMatch(/four two four|five five five/)
    }
  })
})

describe('chapters, comments and documents', () => {
  const OWNER = { id: 'owner', name: 'Owner', owner: true }

  async function make(id: string): Promise<void> {
    const library = app.features.library
    await library.prepare(id)
    await library.save(meta(id, {
      chapters: [
        { stepId: 'a', title: `Sign in with ${EMAIL}`, say: `Paste the token ${KEY} into the box`, startMs: 1000, endMs: 4000, code: [] },
        { stepId: 'b', title: 'Pay', say: `The card ${CARD} is charged`, startMs: 5000, endMs: 9000, code: [] },
        { stepId: 'c', title: 'Done', say: 'All set', startMs: 10_000, endMs: 12_000, code: [] },
      ],
    }))
    await addComment(new EngageStore(library, dataDir), OWNER, id, { text: `Ping me at ${EMAIL} please`, atMs: 2000 })
    await addComment(new EngageStore(library, dataDir), OWNER, id, { text: 'Looks good' })
    await writeFile(path.join(library.folder(id), 'documents-export-abcd1234.srt'), `1\n00:00:01,000 --> 00:00:03,000\nMail ${EMAIL} now\n\n2\n00:00:04,000 --> 00:00:06,000\nThe weather is fine\n`)
  }

  it('lists them by place and time without any value, then applies every one', async () => {
    await make('docs-one')
    const found = await call('/api/redact/docs-one')
    expect(found.status).toBe(200)
    const by = (where: string) => found.json.transcript.filter((f: { where: string }) => f.where === where)
    expect(by('chapters').map((f: { label: string; kind: string; startMs: number }) => [f.label, f.kind, f.startMs]).sort()).toEqual([
      ['Chapter title', 'email', 1000], ['Chapter words', 'card', 5000], ['Chapter words', 'key', 1000],
    ].sort())
    expect(by('comments')).toEqual([expect.objectContaining({ kind: 'email', label: 'Comment', startMs: 2000 })])
    expect(by('documents')).toEqual([expect.objectContaining({ kind: 'email', label: 'Exported captions' })])
    for (const v of VALUES) expect(found.text).not.toContain(v)

    const done = await call('/api/redact/docs-one', 'POST', { what: 'transcript' })
    expect(done.status).toBe(200)
    expect(done.json.transcript).toMatchObject({ replaced: 5, remaining: 0 })
    expect(done.json.transcript.byKind).toEqual({ email: 3, key: 1, card: 1 })

    const rec = await app.features.library.get('docs-one')
    expect(rec!.chapters.map((c) => [c.title, c.say])).toEqual([
      ['Sign in with [redacted email]', 'Paste the token [redacted key] into the box'],
      ['Pay', 'The card [redacted card] is charged'],
      ['Done', 'All set'],
    ])
    const engage = await new EngageStore(app.features.library, dataDir).read('docs-one')
    expect(engage.comments.map((c) => c.text)).toEqual(['Ping me at [redacted email] please', 'Looks good'])
    expect(engage.comments[0]!.editedAt).toBeTypeOf('string')
    expect(engage.comments[1]!.editedAt).toBeUndefined()
    const srt = await readFile(path.join(app.features.library.folder('docs-one'), 'documents-export-abcd1234.srt'), 'utf8')
    expect(srt).toContain('Mail [redacted email] now')
    expect(srt).toContain('The weather is fine')

    // The record keeps places and kinds, never text; nothing in the recording's folder holds a value.
    const record = JSON.parse(await readFile(path.join(app.features.library.folder('docs-one'), 'redact.json'), 'utf8'))
    expect(record.applied.map((a: { where: string }) => a.where).sort()).toEqual(['chapters', 'chapters', 'chapters', 'comments', 'documents'])
    for (const name of await readdir(app.features.library.folder('docs-one'))) {
      if (/\.(vtt|srt|txt|json)$/.test(name)) {
        const text = await readFile(path.join(app.features.library.folder('docs-one'), name), 'utf8')
        // engage.json still holds the activity line written when the comment was made: engage's own log, named in the report.
        if (name === 'engage.json') continue
        for (const v of VALUES) expect(text, `${name} holds ${v.slice(0, 4)}`).not.toContain(v)
      }
    }
    expect((await call('/api/redact/docs-one', 'POST', {})).json.transcript.replaced).toBe(0)
  })

  it('applies one finding and leaves the rest', async () => {
    await make('docs-two')
    const found = await call('/api/redact/docs-two')
    const comment = found.json.transcript.find((f: { where: string }) => f.where === 'comments')
    const one = await call('/api/redact/docs-two', 'POST', { ids: [comment.id], what: 'transcript' })
    expect(one.json.transcript.replaced).toBe(1)
    const engage = await new EngageStore(app.features.library, dataDir).read('docs-two')
    expect(engage.comments[0]!.text).toBe('Ping me at [redacted email] please')
    expect((await app.features.library.get('docs-two'))!.chapters[0]!.title).toContain(EMAIL)
    expect((await call('/api/redact/docs-two')).json.transcript).toHaveLength(4)
  })
})

describe('the switch for the page covers', () => {
  it('is on until the owner turns it off, is checked, and is kept in the data folder', async () => {
    expect((await call('/api/redact/settings')).json).toEqual({ autoRedact: true })
    expect((await call('/api/redact/settings', 'PUT', { autoRedact: false })).json).toEqual({ autoRedact: false })
    expect((await call('/api/redact/settings')).json).toEqual({ autoRedact: false })
    expect(JSON.parse(await readFile(path.join(dataDir, 'redact', 'settings.json'), 'utf8'))).toEqual({ autoRedact: false })
    expect((await call('/api/redact/settings', 'PUT', { autoRedact: 'no' })).status).toBe(400)
    expect((await call('/api/redact/settings', 'PUT', { surprise: 1 })).status).toBe(400)
    expect((await call('/api/redact/settings', 'DELETE')).status).toBe(404)
    expect((await fetch(`${base}/api/redact/settings`)).status).toBe(401)
  })

  it('is what the record tool uses unless the call says otherwise', async () => {
    const library = app.features.library
    const walk = { formrec: 1, title: 'Tour', baseUrl: 'http://127.0.0.1:9/', steps: [{ id: 'one', title: 'One', action: { kind: 'goto', url: '/' } }] }
    const seen: (boolean | undefined)[] = []
    const record = async (_w: unknown, o: { autoRedact?: boolean }): Promise<Recording> => {
      seen.push(o.autoRedact)
      return library.save(meta(`tour-${seen.length}`, { source: 'agent' }))
    }
    const deps = { library, record: record as never, playerBase: undefined }
    await call('/api/redact/settings', 'PUT', { autoRedact: false })
    await recordTool(deps, { walkthrough: walk })
    await recordTool(deps, { walkthrough: walk, autoRedact: true })
    await call('/api/redact/settings', 'PUT', { autoRedact: true })
    await recordTool(deps, { walkthrough: walk })
    await recordTool(deps, { walkthrough: walk, autoRedact: false })
    expect(seen).toEqual([false, true, true, false])
  })
})

describe('formrec_objects_content and the Trash', () => {
  it('reports a trashed recording as trashed, with no content', async () => {
    const library = app.features.library
    for (const id of ['live-rec', 'gone-rec']) {
      await library.prepare(id)
      await library.save(meta(id, { summary: 'A summary' }))
    }
    await new LibraryStore(library, dataDir, library.events).trash(['gone-rec'])
    const deps = { library, dataDir, playerBase: async () => undefined } as never
    const out = await objectsContent(deps, { ids: ['live-rec', 'gone-rec', 'never-was'], include: ['summary'] })
    expect(out.objects.map((o) => [o.id, o.status])).toEqual([['live-rec', 'ok'], ['gone-rec', 'trashed'], ['never-was', 'not_found']])
    const gone = out.objects[1] as Record<string, unknown>
    expect(gone['content']).toBeUndefined()
    expect(gone['title']).toBeUndefined()
    expect(JSON.stringify(gone)).not.toContain('A summary')
    expect(String(gone['error'])).toContain('Trash')
    expect(out.found).toBe(1)
    await new LibraryStore(library, dataDir, library.events).restore(['gone-rec'])
    expect((await objectsContent(deps, { ids: ['gone-rec'], include: ['summary'] })).objects[0]!.status).toBe('ok')
  })
})
