/** The marks panel: fill in a step, press Mark (or M), and it lands at that moment of the take. */
import type { MarkInput } from './api.js'
import { clock, h } from './dom.js'

export interface MarksPanel {
  el: HTMLElement
  marks(): MarkInput[]
  mark(): void
}

export function marksPanel(now: () => number | undefined, signal: AbortSignal): MarksPanel {
  let marks: MarkInput[] = []
  const title = h('input', { placeholder: 'Step or topic' }) as HTMLInputElement
  const say = h('input', { placeholder: 'Note (optional)' }) as HTMLInputElement
  const route = h('input', { placeholder: 'Screen or route, like /settings (optional)' }) as HTMLInputElement
  const code = h('textarea', { placeholder: 'Code, one per line: src/app.ts:42, src/app.ts:10-30, src/app.ts#handler -- note' }) as HTMLTextAreaElement
  const list = h('ol', { class: 'marks' })
  const mark = (): void => {
    const atMs = now()
    if (atMs === undefined) return
    const entry: MarkInput = {
      title: title.value.trim() || `Mark ${marks.length + 1}`,
      say: say.value.trim(),
      atMs: Math.round(atMs),
      ui: route.value.trim() ? { route: route.value.trim() } : undefined,
      code: code.value.split('\n').map((l) => l.trim()).filter(Boolean),
    }
    marks = [...marks, entry]
    list.append(h('li', {}, `${clock(entry.atMs)} ${entry.title}${entry.code.length ? ` (${entry.code.length} code)` : ''}`))
    for (const input of [title, say, route, code]) input.value = ''
  }
  document.addEventListener('keydown', (e) => {
    const typing = e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement || e.target instanceof HTMLSelectElement
    if (!typing && e.key.toLowerCase() === 'm' && !e.metaKey && !e.ctrlKey) mark()
  }, { signal })
  const el = h('details', { class: 'panel gap-top' },
    h('summary', {}, 'Marks and chapters'),
    h('p', { class: 'muted' }, 'Fill these in, then press Mark (or M) at that moment. Marks become chapters; code lines link the chapter to the codebase.'),
    h('label', {}, 'Mark'), title, h('label', {}, 'Note'), say, h('label', {}, 'Screen'), route, h('label', {}, 'Code'), code,
    h('div', { class: 'row gap-top' }, h('button', { onclick: mark }, 'Mark (M)')),
    list,
  )
  return { el, marks: () => marks, mark }
}
