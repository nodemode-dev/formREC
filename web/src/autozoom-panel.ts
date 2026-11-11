/**
 * The player's Zoom panel (src/features/autozoom): the places the recording's action is, listed as the editor lists
 * fillers, each with Preview (plays that moment in the player, zoomed as it would be) and Apply, and Apply all. An
 * applied zoom is an item on the annotate track, which the player layer and the exports draw. Registered by
 * web/src/features/autozoom.ts.
 *
 * Zero layout shift: the hint, the status line, the buttons and the list (a box of a fixed height that scrolls) exist
 * in the first frame; suggestions arrive as rows inside the list and every later change is an attribute or text in a
 * row that is already there.
 */
import { clock, h } from './dom.js'
import { setExtra, setRemoved } from './annotate-preview.js'
import type { Item } from './annotate-math.js'
import { autozoomApi, zoomItem, type ZoomSuggestion, type ZoomSuggestions } from './autozoom-api.js'
import type { PlayerContext } from './features/registry.js'
import { button } from './view-kit.js'

const setText = (el: Element | null, text: string): void => {
  if (el && el.textContent !== text) el.textContent = text
}

const FROM_WORDS: Record<ZoomSuggestions['from'], string> = {
  chapters: 'from the walkthrough\'s clicks and typing',
  'clicks.jsonl': 'from the clicks recorded with this take',
  desktop: 'from the desktop app\'s click log',
  annotate: 'from the click highlights on this recording',
  none: '',
}

export function zoomPanel(ctx: PlayerContext): HTMLElement {
  const id = ctx.rec.id
  const status = h('p', { class: 'az-status', 'data-autozoom-status': '', role: 'status' }, 'Looking for where the action is...')
  const applyAll = button('Apply all', 'check', { 'data-autozoom-apply-all': '', disabled: true })
  const clear = button('Remove automatic zooms', 'trash', { 'data-autozoom-clear': '', disabled: true })
  const empty = h('li', { class: 'az-empty', 'data-autozoom-empty': '' }, '')
  const list = h('ol', { class: 'az-list', 'data-autozoom-list': '', 'aria-label': 'Suggested zooms' }, empty)
  const root = h('div', { class: 'az-panel', 'data-autozoom-panel': '', 'data-state': 'loading' },
    h('p', { class: 'az-hint' }, 'Zooms in on the clicks and typing so a viewer sees what happens. Preview plays one as it would look; Apply adds it to the recording, and exports draw it.'),
    status,
    h('div', { class: 'az-actions' }, applyAll, clear),
    list)

  let data: ZoomSuggestions | undefined
  let busy = false
  let previewing: string | undefined
  const rows = new Map<string, HTMLElement>()

  const stopPreview = (): void => {
    if (!previewing) return
    previewing = undefined
    setExtra(id, 'preview', [])
    for (const row of rows.values()) row.dataset['previewing'] = 'false'
  }

  const watch = (end: number): void => {
    const tick = (): void => {
      if (!previewing || ctx.signal.aborted) return
      if (ctx.now() >= end || ctx.video?.paused) { if (ctx.now() >= end) ctx.pause(); stopPreview(); return }
      requestAnimationFrame(tick)
    }
    requestAnimationFrame(tick)
  }

  const preview = (s: ZoomSuggestion): void => {
    stopPreview()
    previewing = s.id
    rows.get(s.id)!.dataset['previewing'] = 'true'
    setExtra(id, 'preview', [zoomItem(s) as Item])
    ctx.seek(Math.max(0, s.startMs - 400))
    ctx.play()
    watch(s.endMs + 300)
  }

  const apply = (ids?: string[]): void => {
    if (busy) return
    busy = true
    stopPreview()
    sync()
    void autozoomApi.apply(id, ids).then((next) => {
      data = next
      setExtra(id, 'added', next.suggestions.filter((s) => s.applied).map((s) => zoomItem(s) as Item))
      setText(status, next.applied.length === 0 ? 'Nothing new to apply.' : `Applied ${next.applied.length} ${next.applied.length === 1 ? 'zoom' : 'zooms'}.`)
    }, (error: Error) => setText(status, `Could not apply: ${error.message}`)).finally(() => { busy = false; sync() })
  }

  const row = (s: ZoomSuggestion): HTMLElement => {
    const play = button('Preview', 'play', { 'data-autozoom-preview': s.id })
    const add = button('Apply', 'check', { 'data-autozoom-apply': s.id })
    play.addEventListener('click', () => preview(s))
    add.addEventListener('click', () => apply([s.id]))
    const li = h('li', { class: 'az-row', 'data-autozoom-row': s.id, 'data-applied': String(s.applied), 'data-previewing': 'false' },
      h('span', { class: 'az-time' }, clock(s.startMs)),
      h('span', { class: 'az-label' }, s.label),
      h('span', { class: 'az-scale', 'data-autozoom-scale': '' }, `${s.scale.toFixed(1)}x`),
      play, add)
    rows.set(s.id, li)
    return li
  }

  /** Bring every row and button to the data, without adding or removing anything that is already there. */
  function sync(): void {
    const list_ = data?.suggestions ?? []
    const open = list_.filter((s) => !s.applied)
    root.dataset['state'] = !data ? (busy ? 'busy' : 'loading') : list_.length === 0 ? 'empty' : 'ready'
    root.dataset['count'] = String(list_.length)
    applyAll.disabled = busy || open.length === 0
    clear.disabled = busy || list_.every((s) => !s.applied)
    for (const s of list_) {
      const li = rows.get(s.id)
      if (!li) continue
      li.dataset['applied'] = String(s.applied)
      const add = li.querySelector<HTMLButtonElement>('[data-autozoom-apply]')
      if (add) { add.disabled = busy || s.applied; setText(add.querySelector('.rv-label'), s.applied ? 'Applied' : 'Apply') }
    }
  }

  const show = (next: ZoomSuggestions): void => {
    data = next
    if (next.suggestions.length === 0) {
      setText(empty, next.from === 'none'
        ? 'No clicks or typing were recorded with this one, so there is nowhere to zoom to. Walkthroughs and takes with recorded clicks have them.'
        : 'Nothing here is worth a zoom: the places are large, or too close together or to the end.')
    } else {
      setText(empty, '')
      empty.hidden = true
      for (const s of next.suggestions) if (!rows.has(s.id)) list.append(row(s))
      setText(status, `${next.suggestions.length} ${next.suggestions.length === 1 ? 'zoom' : 'zooms'} ${FROM_WORDS[next.from]}${next.covered > 0 ? `; ${next.covered} left alone where you zoomed yourself` : ''}.`)
    }
    if (next.suggestions.length === 0) setText(status, '')
    setExtra(id, 'added', next.suggestions.filter((s) => s.applied).map((s) => zoomItem(s) as Item))
    sync()
  }

  applyAll.addEventListener('click', () => apply())
  clear.addEventListener('click', () => {
    if (busy) return
    busy = true
    stopPreview()
    sync()
    void autozoomApi.clear(id).then((r) => {
      for (const s of data?.suggestions ?? []) s.applied = false
      setExtra(id, 'added', [])
      setRemoved(id, r.ids)
      setText(status, r.removed === 0 ? 'There were none to remove.' : `Removed ${r.removed} automatic ${r.removed === 1 ? 'zoom' : 'zooms'}.`)
    }, (error: Error) => setText(status, `Could not remove: ${error.message}`)).finally(() => { busy = false; sync() })
  })
  ctx.signal.addEventListener('abort', () => { setExtra(id, 'preview', []); setExtra(id, 'added', []) }, { once: true })

  void autozoomApi.get(id).then(show, (error: Error) => { root.dataset['state'] = 'error'; setText(status, `Could not look for zooms: ${error.message}`) })
  return root
}
