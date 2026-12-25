/** The marks panel: fill in a step, press Mark (or M), and it lands at that moment of the take. */
import type { MarkInput } from './api.js'
import { parseAnchorText } from './anchor-text.js'
import { clock, h } from './dom.js'
import { button, field, icon } from './view-kit.js'

/** What Save takes (src/model/person.ts MarkSchema, PersonRecordingSchema). */
const MAX = { title: 120, note: 2000, code: 20, marks: 500 }

export interface MarksPanel {
  el: HTMLElement
  marks(): MarkInput[]
  mark(): void
  /** Add a titled mark without touching the fields (a slide change, R1-57, a script's paragraph); atMs defaults to now. No effect when not recording. */
  add(title: string, atMs?: number, say?: string): void
  /** Keep only the marks before atMs (Live Rewind trimmed the rest), or none (a restarted take). */
  keepBefore(atMs: number): void
}

export function marksPanel(now: () => number | undefined, signal: AbortSignal, tell: (text: string) => void): MarksPanel {
  let marks: MarkInput[] = []
  const title = h('input', { placeholder: 'Step or topic', maxlength: String(MAX.title) }) as HTMLInputElement
  const say = h('input', { placeholder: 'Note (optional)', maxlength: String(MAX.note) }) as HTMLInputElement
  const route = h('input', { placeholder: 'Screen or route, like /settings (optional)' }) as HTMLInputElement
  const code = h('textarea', { placeholder: 'Code, one per line: src/app.ts:42, src/app.ts:10-30, src/app.ts#handler -- note' }) as HTMLTextAreaElement
  const list = h('ol', { class: 'marks rv-marks', 'data-marks': '' })
  const empty = h('li', { class: 'rv-mark-empty' }, 'No marks yet. Marks you add while recording appear here.')
  list.append(empty)
  const push = (entry: MarkInput): boolean => {
    if (marks.length >= MAX.marks) {
      tell(`This take has ${MAX.marks} marks, the most a recording holds; this one was not added.`)
      return false
    }
    marks = [...marks, entry]
    empty.hidden = true
    list.append(h('li', { class: 'rv-mark', 'data-mark': String(marks.length) },
      h('span', { class: 'rv-time' }, clock(entry.atMs)),
      h('span', { class: 'rv-mark-title' }, entry.title),
      entry.code.length ? h('span', { class: 'rv-badge' }, icon('code', 12), `${entry.code.length}`) : null,
    ))
    return true
  }
  const mark = (): void => {
    const atMs = now()
    if (atMs === undefined) return
    const lines = code.value.split('\n').map((l) => l.trim()).filter(Boolean)
    const linked = lines.filter((l) => parseAnchorText(l)).slice(0, MAX.code)
    const added = push({
      title: (title.value.trim() || `Mark ${marks.length + 1}`).slice(0, MAX.title),
      say: say.value.trim().slice(0, MAX.note),
      atMs: Math.round(atMs),
      ui: route.value.trim() ? { route: route.value.trim() } : undefined,
      code: linked,
    })
    if (!added) return
    for (const input of [title, say, route]) input.value = ''
    const left = lines.filter((l) => !linked.includes(l))
    code.value = left.join('\n')
    const unread = left.find((l) => !parseAnchorText(l))
    if (unread) tell(`Marked. Still in the Code box, because it is not path:12, path:12-30 or path#name: ${unread}`)
    else if (left.length) tell(`Marked with ${MAX.code} code lines, the most one mark holds; the rest are still in the Code box.`)
  }
  const add = (name: string, atMs?: number, words = ''): void => {
    const at = now()
    if (at === undefined) return
    push({ title: name.slice(0, MAX.title), say: words.slice(0, MAX.note), atMs: Math.round(atMs ?? at), code: [] })
  }
  document.addEventListener('keydown', (e) => {
    const typing = e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement || e.target instanceof HTMLSelectElement
    if (!typing && e.key.toLowerCase() === 'm' && !e.metaKey && !e.ctrlKey) mark()
  }, { signal })
  const el = h('details', { class: 'rv-panel rv-disclose', 'data-marks-panel': '' },
    h('summary', { class: 'rv-panel-head' }, icon('flag', 14), h('span', { class: 'rv-panel-title' }, 'Marks and chapters'), h('span', { class: 'rv-chev', 'aria-hidden': 'true' }, icon('back', 14))),
    h('div', { class: 'rv-panel-body' },
      h('p', { class: 'rv-hint' }, 'Fill these in, then press Mark (or M) at that moment. Marks become chapters; code lines link the chapter to the codebase.'),
      h('div', { class: 'rv-field-pair' }, field('Mark', title), field('Screen', route)),
      field('Note', say),
      field('Code', code),
      h('div', { class: 'rv-row' }, button('Mark (M)', 'flag', { onclick: mark, 'data-marks-add': '' })),
      list,
    ),
  )
  const keepBefore = (atMs: number): void => {
    marks = marks.filter((m) => m.atMs < atMs)
    for (const li of list.querySelectorAll<HTMLElement>('[data-mark]')) {
      if (Number(li.dataset['mark']) > marks.length) li.remove()
    }
    empty.hidden = marks.length > 0
  }
  return { el, marks: () => marks, mark, add, keepBefore }
}
