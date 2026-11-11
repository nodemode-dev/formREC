/**
 * Audit of wider redaction: after a comment is cleaned, engage's activity log and notification bodies no longer keep
 * its first characters, and no file in the data folder holds the value.
 */
import { describe, expect, it } from 'vitest'
import { readdir, readFile } from 'node:fs/promises'
import path from 'node:path'
import { Library } from '../src/store/library.js'
import { EngageStore, viewerIdFor, type Viewer } from '../src/features/engage/store.js'
import { addComment } from '../src/features/engage/handlers.js'
import { applyTranscript } from '../src/features/redact/transcript.js'
import { tempDir } from './helpers.js'

const KEY = 'sk-test-Q7vK2mXw9LpR4tZbN8cYd3HsJ1uE5gAf'

async function walk(dir: string): Promise<string[]> {
  const out: string[] = []
  for (const e of await readdir(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name)
    if (e.isDirectory()) out.push(...(await walk(p)))
    else out.push(p)
  }
  return out
}

describe('a redacted comment', () => {
  it('leaves nothing of the value in the activity log, the notifications or any file', async () => {
    const dataDir = await tempDir('formrec-audit2-redact-')
    const library = new Library(dataDir)
    await library.save({ formrec: 1, id: 'rec-one', title: 'Demo', summary: '', source: 'agent', createdAt: '2026-11-09T10:00:00Z', video: 'video.webm', durationMs: 60_000, chapters: [] })
    const store = new EngageStore(library, dataDir)
    const ann: Viewer = { id: viewerIdFor({ email: 'ann@example.com' }), name: 'Ann', email: 'ann@example.com', owner: false }
    await addComment(store, ann, 'rec-one', { text: `the token ${KEY} is in the box`, atMs: 1000 })
    const before = await Promise.all((await walk(dataDir)).map((f) => readFile(f, 'utf8').catch(() => '')))
    expect(before.join('\n')).toContain('the token sk-test-Q7vK')
    await applyTranscript(library, 'rec-one', undefined, new Date('2026-11-10T00:00:00Z'))
    const files = await walk(dataDir)
    const text = (await Promise.all(files.map((f) => readFile(f, 'utf8').catch(() => '')))).join('\n')
    expect(text).not.toContain('sk-test')
    expect(text).not.toContain('Q7vK2')
    const { items } = await store.notifications()
    expect(items.find((n) => n.commentId)?.body).toContain('[redacted key]')
    expect((await store.activity()).find((a) => a.kind === 'comment')?.detail).toContain('[redacted key]')
  })
})
