/**
 * "Apply" for two ai outputs that were review-only text (Loom R4-86 AI overlays, R4-66 AI Jira work updates):
 *
 * - overlays: the suggested overlay items become annotate text items on the recording's annotate track, through
 *   annotate's own addItems (the function behind POST /api/annotate/:id/items). Ids are stable (ai-overlay-<n>), so
 *   applying again replaces the earlier ones instead of adding copies; the person moves or removes them in the editor.
 * - jira-updates: each suggested update becomes a Jira work item through the integrations feature's sendTo (the function
 *   behind POST /api/integrations/send/:recording, to: jira), titled with the update, its body the update, when it was
 *   said, the recording's link and, when the extension kept one, the bug report's environment, errors and requests.
 */
import type { Library } from '../../store/library.js'
import type { Recording } from '../../model/recording.js'
import type { AiFile, Item } from './schema.js'
import { clock, parseClock } from './material.js'
import { issueSections, type BugCode, type BugReport } from './bugreport.js'

export interface JiraUpdate { title: string; atMs?: number; line: string }

/** The update lines of a jira-updates output (the local template's "- Create or update an item: ..." or a model's bullets). */
export function jiraUpdates(file: AiFile): JiraUpdate[] {
  const text = file.outputs['jira-updates']?.text ?? ''
  const out: JiraUpdate[] = []
  for (const raw of text.split('\n')) {
    const m = /^\s*(?:[-*•]|\d+[.)])\s+(.+)$/.exec(raw)
    if (!m) continue
    let rest = m[1]!.trim().replace(/^(?:create or update (?:an|a work) item|create|update)\s*:\s*/i, '')
    let atMs: number | undefined
    const said = /\s*\(said at (\d{1,2}(?::\d{2}){1,2})[^)]*\)\s*$/i.exec(rest)
    if (said) {
      atMs = parseClock(said[1]!)
      rest = rest.slice(0, said.index).trim()
    } else {
      const lead = /^\[?(\d{1,2}(?::\d{2}){1,2})\]?\s+(.*)$/.exec(rest)
      if (lead) {
        atMs = parseClock(lead[1]!)
        rest = lead[2]!.trim()
      }
    }
    if (rest.length < 3) continue
    out.push({ title: rest.slice(0, 250), atMs, line: m[1]!.trim() })
  }
  return out.slice(0, 50)
}

/** The body of the work item one update becomes (Markdown; integrations turns it into Jira's ADF). */
export function jiraBody(rec: Recording, u: JiraUpdate, link: string, bug?: BugReport, code?: BugCode): string {
  return [
    u.title, '',
    `From the recording "${rec.title}"${u.atMs !== undefined ? `, said at ${clock(u.atMs)}` : ''}.`, '',
    ...issueSections(bug, (t) => `**${t}**`, code),
    `Video: ${link}${u.atMs !== undefined ? ` (at ${clock(u.atMs)})` : ''}`,
  ].join('\n')
}

const PLACE: Record<string, { x: number; y: number; size: number }> = {
  intro: { x: 0.06, y: 0.08, size: 0.06 },
  point: { x: 0.06, y: 0.82, size: 0.045 },
  outro: { x: 0.06, y: 0.08, size: 0.055 },
}

/** The overlays output's items as annotate text items (white on the dark plate, placed by kind). */
export function overlayItems(file: AiFile, durationMs: number): Record<string, unknown>[] {
  const items: Item[] = file.outputs.overlays?.items ?? []
  return items.flatMap((it, n) => {
    if (it.atMs === undefined || !it.text.trim()) return []
    const start = Math.max(0, Math.min(it.atMs, Math.max(0, durationMs - 500)))
    const end = Math.max(start + 500, Math.min(it.endMs ?? start + 3000, durationMs > 0 ? durationMs : start + 3000))
    const place = PLACE[it.kind ?? 'point'] ?? PLACE.point!
    return [{ id: `ai-overlay-${n}`, kind: 'text', startMs: start, endMs: end, fadeMs: 300, x: place.x, y: place.y, size: place.size, text: it.text.trim().slice(0, 280), color: '#ffffff', plate: true }]
  })
}

/** Annotate's addItems, loaded when used, so the ai feature works without annotate on its branch. */
export async function addOverlayItems(library: Library, id: string, items: Record<string, unknown>[], now: Date): Promise<{ added: number; ids: string[] }> {
  const { addItems } = await import('../annotate/track.js')
  const { added } = await addItems(library, id, items, now)
  return { added: added.length, ids: added.map((i) => i.id) }
}
