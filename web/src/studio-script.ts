/**
 * Script mode: a script (Markdown or plain text, loaded from a file or pasted) shown on the stage one paragraph at a
 * time. While the take records, Space (or Done) marks the shown paragraph done and drops a chapter mark at that moment
 * into the take's marks, which become chapters.vtt, so the audio lines up with the text for training and editing. The
 * decisions are script-logic.ts; this is the panel, the stage overlay and the key.
 */
import { h } from './dom.js'
import { button, field, icon, toggle } from './view-kit.js'
import { advance, beginReading, parseScript, progressText, startScript, type ScriptMark, type ScriptState } from './script-logic.js'

const SCRIPT_LIMIT = 1024 * 1024

export interface ScriptHooks {
  signal: AbortSignal
  /** True while the take records (Space does nothing before or after). */
  recording(): boolean
  takeMs(): number | undefined
  /** The Slides layout keeps Space for its own next slide. */
  spaceTaken(): boolean
  mark(mark: ScriptMark): void
}

export interface StudioScript {
  panel: HTMLElement
  stage: HTMLElement
  /** The take began reading at atMs (Record, or the end of room tone); true when the script placed its first chapter. */
  begin(atMs: number): boolean
  /** A new take: back to the first paragraph. */
  reset(): void
}

/**
 * A field or a widget that uses Space keeps it. A button does not: while a script is read, Space must never press the
 * focused Pause or Stop, so the key is taken from buttons (keydown and keyup both, since a button acts on keyup).
 */
function keyBelongsToPage(e: KeyboardEvent): boolean {
  const t = e.target instanceof HTMLElement ? e.target : undefined
  if (!t) return false
  if (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT|SUMMARY|DIALOG)$/.test(t.tagName)) return true
  return Boolean(t.closest('dialog[open], [role="dialog"], [role="menu"], [role="slider"], [role="tab"], [role="radio"], [role="listbox"], [role="textbox"], [role="combobox"]'))
}

export function studioScript(hooks: ScriptHooks): StudioScript {
  let paragraphs: string[] = []
  let state: ScriptState = startScript([])
  const file = h('input', { type: 'file', accept: '.md,.markdown,.txt,text/plain,text/markdown', 'data-script-file': '' }) as HTMLInputElement
  const text = h('textarea', { rows: '4', placeholder: 'Or paste the script here; a blank line starts a new paragraph.', 'data-script-text': '', maxlength: String(SCRIPT_LIMIT) }) as HTMLTextAreaElement
  const on = h('input', { 'data-script-on': '' }) as HTMLInputElement
  const count = h('span', { class: 'studio-mono', 'data-script-count': '' }, 'No script')
  const done = button('Done (Space)', 'check', { class: 'rv-ghost', disabled: true, 'data-script-done': '' })
  const progress = h('span', { class: 'studio-script-progress', 'data-script-progress': '' }, '')
  const words = h('p', { class: 'studio-script-text', 'data-script-paragraph': '' }, '')
  const stage = h('div', { class: 'studio-script', 'data-studio-script': '', 'data-shown': 'false', 'aria-live': 'polite' },
    h('div', { class: 'studio-script-head' }, progress, h('span', { class: 'studio-script-key' }, 'Space: done, next paragraph')), words)

  const draw = (): void => {
    const shown = on.checked && paragraphs.length > 0
    stage.dataset['shown'] = String(shown)
    const line = state.at < paragraphs.length ? paragraphs[state.at]! : 'End of the script.'
    if (words.textContent !== line) words.textContent = line
    progress.textContent = progressText(state)
    count.textContent = paragraphs.length ? `${paragraphs.length} paragraphs` : 'No script'
    done.disabled = !shown || !hooks.recording() || !state.started || state.at >= paragraphs.length
  }
  const load = (raw: string): void => {
    paragraphs = parseScript(raw.slice(0, SCRIPT_LIMIT))
    state = startScript(paragraphs)
    on.checked = paragraphs.length > 0
    draw()
  }
  file.addEventListener('change', () => void (async () => {
    const f = file.files?.[0]
    if (!f) return
    const raw = f.size > SCRIPT_LIMIT ? (await f.slice(0, SCRIPT_LIMIT).text()) : await f.text()
    text.value = raw
    load(raw)
  })())
  text.addEventListener('input', () => load(text.value))
  on.addEventListener('change', draw)

  const next = (): void => {
    const at = hooks.takeMs()
    if (at === undefined || !hooks.recording() || !on.checked) return
    const step = advance(state, at)
    state = step.state
    if (step.mark) hooks.mark(step.mark)
    draw()
  }
  done.addEventListener('click', next)
  let took = false
  document.addEventListener('keydown', (e) => {
    if (e.key !== ' ' || e.defaultPrevented || e.repeat || e.metaKey || e.ctrlKey || e.altKey || e.shiftKey) return
    if (!on.checked || paragraphs.length === 0 || !hooks.recording() || hooks.spaceTaken() || keyBelongsToPage(e)) return
    e.preventDefault()
    took = true
    next()
  }, { signal: hooks.signal })
  document.addEventListener('keyup', (e) => {
    if (e.key === ' ' && took) { e.preventDefault(); took = false }
  }, { signal: hooks.signal })
  // The take's state changes elsewhere; Done follows it.
  const watch = setInterval(draw, 500)
  hooks.signal.addEventListener('abort', () => clearInterval(watch))

  const panel = h('details', { class: 'rv-panel rv-disclose', 'data-studio-script-panel': '' },
    h('summary', { class: 'rv-panel-head' }, icon('chapters', 14), h('span', { class: 'rv-panel-title' }, 'Script'), h('span', { class: 'rv-chev', 'aria-hidden': 'true' }, icon('back', 14))),
    h('div', { class: 'rv-panel-body' },
      h('p', { class: 'rv-hint' }, 'One paragraph at a time on the stage. While recording, Space marks it done and starts the next paragraph\'s chapter.'),
      field('Script file (Markdown or text)', file),
      text,
      h('div', { class: 'rv-row studio-row' }, h('label', { class: 'studio-inline' }, toggle(on), h('span', {}, 'Show on the stage')), count, done),
    ),
  )
  draw()
  return {
    panel,
    stage,
    begin(atMs) {
      if (!on.checked) return false
      const step = beginReading(state, atMs)
      state = step.state
      if (step.mark) hooks.mark(step.mark)
      draw()
      return Boolean(step.mark)
    },
    reset() {
      state = startScript(paragraphs)
      draw()
    },
  }
}
