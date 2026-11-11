/**
 * The player's Keys panel: whether the keys pressed during the recording are drawn over the picture, where, how big, how
 * long each shows, and whether share pages show them too. Choices are saved at once (PUT /api/keycast/:id) and the
 * picture's layer redraws in place (keycast-layer.ts). Built once with every control in the first frame; the recording's
 * state only sets their values and the one line of text, in boxes of reserved height.
 */
import { h } from './dom.js'
import type { PlayerContext } from './features/registry.js'
import { CHANGED, changeKeycast, loadKeycast, type KeycastState } from './keycast-layer.js'
import { POSITIONS } from './keycast-math.js'
import { toggle } from './view-kit.js'

const POSITION_NAMES: Record<string, string> = {
  'bottom-left': 'Bottom left', 'bottom-center': 'Bottom center', 'bottom-right': 'Bottom right',
  'top-left': 'Top left', 'top-center': 'Top center', 'top-right': 'Top right',
}
const SIZE_NAMES = ['Smallest', 'Small', 'Medium', 'Large', 'Largest']
const SHOW_MS = [600, 1000, 1500, 2500, 4000, 6000]

const SOURCES: Record<KeycastState['source'], string> = {
  runner: 'Recorded by the walkthrough: shortcuts and named keys, and a count of the characters typed. Typed text itself is never kept, and a secret leaves nothing.',
  extension: 'Recorded by the browser extension: shortcuts and named keys in this tab. Letters, digits and symbols typed, and anything in password fields, are never kept.',
  none: 'No keys were recorded. A walkthrough records the keys it presses; in the browser extension, turn on Keystrokes before recording a tab.',
}

function select(attr: string, options: [string, string][]): HTMLSelectElement {
  const el = h('select', { class: 'kc-select', [attr]: '' }, ...options.map(([value, label]) => h('option', { value }, label))) as HTMLSelectElement
  return el
}

export function keycastPanel(ctx: PlayerContext): HTMLElement {
  const on = h('input', { 'data-kc-pref': 'on', 'aria-label': 'Show keystrokes over the picture' }) as HTMLInputElement
  const share = h('input', { 'data-kc-pref': 'share', 'aria-label': 'Show keystrokes on share pages' }) as HTMLInputElement
  const position = select('data-kc-pref-position', POSITIONS.map((p) => [p, POSITION_NAMES[p] ?? p]))
  const size = select('data-kc-pref-size', SIZE_NAMES.map((n, i) => [String(i + 1), n]))
  const showMs = select('data-kc-pref-showms', SHOW_MS.map((ms) => [String(ms), `${ms / 1000} s`]))
  const line = h('p', { class: 'kc-line', 'data-kc-line': '' }, 'Loading...')
  const error = h('p', { class: 'kc-line', 'data-kc-error': '', role: 'status' }, '')
  const controls = [on, share, position, size, showMs]
  for (const c of controls) c.disabled = true

  const set = (state: KeycastState): void => {
    on.checked = state.prefs.on
    share.checked = state.share
    position.value = state.prefs.position
    size.value = String(state.prefs.size)
    showMs.value = SHOW_MS.includes(state.prefs.showMs) ? String(state.prefs.showMs) : '1500'
    const text = state.keys.length > 0 ? `${state.keys.length} keys shown. ${SOURCES[state.source]}` : SOURCES.none
    if (line.textContent !== text) line.textContent = text
    for (const c of controls) c.disabled = false
  }
  const save = (patch: Parameters<typeof changeKeycast>[1]): void => {
    error.textContent = ''
    changeKeycast(ctx.rec.id, patch).catch((e: Error) => { error.textContent = e.message })
  }
  on.addEventListener('change', () => save({ on: on.checked }))
  share.addEventListener('change', () => save({ share: share.checked }))
  position.addEventListener('change', () => save({ position: position.value as (typeof POSITIONS)[number] }))
  size.addEventListener('change', () => save({ size: Number(size.value) as 1 | 2 | 3 | 4 | 5 }))
  showMs.addEventListener('change', () => save({ showMs: Number(showMs.value) }))
  window.addEventListener(CHANGED, (e) => {
    const state = (e as CustomEvent<KeycastState>).detail
    if (state.id === ctx.rec.id) set(state)
  }, { signal: ctx.signal })
  void loadKeycast(ctx.rec.id, ctx.signal).then(set, (e: Error) => { line.textContent = e.message })

  return h('div', { class: 'rv-pad', 'data-keycast-panel': '' },
    line,
    h('div', { class: 'kc-row' }, h('span', {}, 'Show keys over the picture'), toggle(on)),
    h('div', { class: 'kc-row' }, h('span', {}, 'Position'), position),
    h('div', { class: 'kc-row' }, h('span', {}, 'Size'), size),
    h('div', { class: 'kc-row' }, h('span', {}, 'Each key shows for'), showMs),
    h('div', { class: 'kc-row' }, h('span', {}, 'Viewers see them on share pages'), toggle(share)),
    error,
  )
}
