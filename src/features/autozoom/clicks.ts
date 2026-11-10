/**
 * clicks.jsonl: where the person clicked during a take, one JSON object per line, kept beside recording.json (private,
 * 0600, never served). Each line says when (ms on the take's timeline) and where in the captured surface's pixels,
 * and how large that surface was, so it stays right when a tab was resized mid-take:
 *   {"t":1520,"x":812,"y":400,"w":1280,"h":720,"button":"left","source":"studio"}
 * Written by the studio (its click ripples' places), by the browser extension's injected script and, from the desktop
 * app's own log, read where that is all there is (sources.ts). A take's clicks are replaced as a whole when it saves.
 */
import { rm } from 'node:fs/promises'
import path from 'node:path'
import { z } from 'zod'
import { atomicWrite, type Library } from '../../store/library.js'
import { readText } from '../../store/sealed.js'

export const CLICKS_FILE = 'clicks.jsonl'
export const MAX_CLICKS = 5000
const MAX_MS = 10 * 60 * 60 * 1000

export const ClickLineSchema = z.object({
  t: z.number().min(0).max(MAX_MS),
  x: z.number().min(-1).max(32_768),
  y: z.number().min(-1).max(32_768),
  w: z.number().positive().max(32_768),
  h: z.number().positive().max(32_768),
  button: z.enum(['left', 'right', 'middle']).default('left'),
  source: z.enum(['studio', 'extension', 'desktop', 'other']).default('other'),
})
export type ClickLine = z.infer<typeof ClickLineSchema>

export const ClicksBodySchema = z.object({ clicks: z.array(z.unknown()).max(MAX_CLICKS) })

export class ClicksError extends Error {
  constructor(message: string, readonly status = 400) {
    super(message)
  }
}

/** Lines to clicks: a line that is not valid, or lies off its surface, is dropped and counted. */
export function parseClicks(raw: readonly unknown[]): { clicks: ClickLine[]; dropped: number } {
  const clicks: ClickLine[] = []
  let dropped = 0
  for (const value of raw) {
    const parsed = ClickLineSchema.safeParse(value)
    if (!parsed.success || parsed.data.x < 0 || parsed.data.y < 0 || parsed.data.x > parsed.data.w || parsed.data.y > parsed.data.h) { dropped++; continue }
    clicks.push(parsed.data)
  }
  clicks.sort((a, b) => a.t - b.t)
  return { clicks, dropped }
}

const fileOf = (library: Library, id: string): string => path.join(library.folder(id), CLICKS_FILE)

export async function readClicks(library: Library, id: string): Promise<ClickLine[] | undefined> {
  let text: string
  try {
    text = await readText(fileOf(library, id))
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
  }
  const raw: unknown[] = []
  for (const line of text.split('\n')) {
    if (!line.trim()) continue
    try { raw.push(JSON.parse(line)) } catch { /* a torn last line is dropped by parseClicks' count */ }
  }
  return parseClicks(raw).clicks
}

/** Replace the take's clicks (an empty list removes the file). */
export async function writeClicks(library: Library, id: string, raw: readonly unknown[]): Promise<{ saved: number; dropped: number }> {
  if (!(await library.exists(id))) throw new ClicksError(`no recording ${id}`, 404)
  const { clicks, dropped } = parseClicks(raw)
  if (clicks.length === 0) {
    await rm(fileOf(library, id), { force: true })
    return { saved: 0, dropped }
  }
  await atomicWrite(fileOf(library, id), `${clicks.map((c) => JSON.stringify(c)).join('\n')}\n`)
  return { saved: clicks.length, dropped }
}
