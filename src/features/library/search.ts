/**
 * Library search: every word of the query must appear somewhere in a recording, looked for in its title, tags,
 * folder and space names, chapters, summary, transcript and comments. The transcript and the comments are read from
 * the transcripts and engage features' sidecars when they exist (any text in them counts), so search works whatever
 * shape those features chose; the client also asks /api/transcripts/search when that route exists and merges both.
 */
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import type { Recording } from '../../model/recording.js'
import type { Org } from './model.js'
import type { LibraryStore } from './store.js'

export type Field = 'title' | 'tag' | 'folder' | 'space' | 'chapters' | 'summary' | 'transcript' | 'comments'
const WEIGHT: Record<Field, number> = { title: 10, tag: 8, folder: 5, space: 5, chapters: 4, summary: 3, transcript: 2, comments: 2 }
/** Other features' sidecars that hold words worth finding. */
const SIDECARS: [string, Field][] = [['transcripts.json', 'transcript'], ['engage.json', 'comments']]

export interface Hit { id: string; score: number; where: Field[]; snippet?: string; inTrash?: boolean }

export function words(query: string): string[] {
  return query.toLowerCase().normalize('NFKD').replace(/[̀-ͯ]/g, '').split(/[^a-z0-9#_-]+/).map((w) => w.replace(/^#+/, '')).filter((w) => w.length > 0).slice(0, 12)
}

const fold = (s: string): string => s.toLowerCase().normalize('NFKD').replace(/[̀-ͯ]/g, '')

/** Every string in a JSON value, up to a budget, so a large transcript costs a bounded amount. */
function strings(value: unknown, out: string[] = [], budget = { left: 400_000 }): string[] {
  if (budget.left <= 0) return out
  if (typeof value === 'string') {
    out.push(value)
    budget.left -= value.length
  } else if (Array.isArray(value)) for (const v of value) strings(v, out, budget)
  else if (value && typeof value === 'object') for (const v of Object.values(value)) strings(v, out, budget)
  return out
}

async function sidecarText(dir: string, file: string): Promise<string> {
  try {
    const text = await readFile(path.join(dir, file), 'utf8')
    if (text.length > 20_000_000) return ''
    return strings(JSON.parse(text)).join('\n')
  } catch {
    return ''
  }
}

function snippetOf(text: string, word: string): string | undefined {
  const at = fold(text).indexOf(word)
  if (at < 0) return undefined
  const start = Math.max(0, at - 40)
  return `${start > 0 ? '...' : ''}${text.slice(start, at + word.length + 60).replace(/\s+/g, ' ').trim()}`
}

/** The text of each field of one recording. */
export async function fieldsOf(rec: Recording, org: Org, dir: string): Promise<Record<Field, string>> {
  const p = org.placements[rec.id]
  const folder = org.folders.find((f) => f.id === p?.folderId)
  const sideTexts = await Promise.all(SIDECARS.map(([file]) => sidecarText(dir, file)))
  return {
    title: rec.title,
    tag: (p?.tags ?? []).join(' '),
    folder: folder?.name ?? '',
    space: (p?.spaces ?? []).map((s) => org.spaces.find((x) => x.id === s)?.name ?? (s === 'all' ? 'All of this computer' : s)).join(' '),
    chapters: rec.chapters.map((c) => `${c.title}\n${c.say}`).join('\n'),
    summary: rec.summary,
    transcript: sideTexts[0] ?? '',
    comments: sideTexts[1] ?? '',
  }
}

export function score(fields: Record<Field, string>, query: string[]): Omit<Hit, 'id'> | undefined {
  if (query.length === 0) return undefined
  const where = new Set<Field>()
  let total = 0
  let snippet: string | undefined
  for (const word of query) {
    let found = false
    for (const field of Object.keys(WEIGHT) as Field[]) {
      const text = fields[field]
      if (!text || !fold(text).includes(word)) continue
      found = true
      where.add(field)
      total += WEIGHT[field]
      if (!snippet && (field === 'transcript' || field === 'chapters' || field === 'comments' || field === 'summary')) snippet = snippetOf(text, word)
    }
    if (!found) return undefined
  }
  return { score: total, where: [...where], snippet }
}

/** Search the library (and the Trash when asked), best match first. */
export async function search(store: LibraryStore, query: string, opts: { trash?: boolean; limit?: number } = {}): Promise<Hit[]> {
  const q = words(query)
  if (q.length === 0) return []
  const org = await store.org()
  const hits: Hit[] = []
  for (const rec of await store.library.list()) {
    const s = score(await fieldsOf(rec, org, store.library.folder(rec.id)), q)
    if (s) hits.push({ id: rec.id, ...s })
  }
  if (opts.trash) {
    for (const t of await store.trashList()) {
      const s = score(await fieldsOf(t.recording, org, path.join(store.trashRoot, t.recording.id)), q)
      if (s) hits.push({ id: t.recording.id, ...s, inTrash: true })
    }
  }
  return hits.sort((a, b) => b.score - a.score).slice(0, opts.limit ?? 500)
}
