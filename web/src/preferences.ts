import { setDockTourSeen } from './dock-tour.js'
import { closeSettings, toggleSettings, wireSettings } from './settings.js'
import { readScale, setScale, syncScale, UI_SCALE_EVENT } from './ui-scale.js'
import { canChooseTitlebar, setDesktopTitlebar, titlebarKind, wireTitlebar } from './titlebar.js'

export { canChooseTitlebar, setDesktopTitlebar, titlebarKind }

export interface DockHandle { toggle(): void; open(): void; close(): void; tour(): void }

const TITLES: Record<string, string> = { studio: 'Studio', ai: 'AI', 'ai-avatar': 'Avatar' }

function press(selector: string, attr: string, value: string): void {
  for (const control of document.querySelectorAll<HTMLElement>(selector)) {
    const on = String(control.getAttribute(attr) === value)
    if (control.getAttribute('aria-pressed') !== on) control.setAttribute('aria-pressed', on)
  }
}

function setText(node: Element | null, text: string): void {
  if (node && node.textContent !== text) node.textContent = text
}

let dock: DockHandle | null = null

const dockOpen = (): boolean => document.documentElement.getAttribute('data-ft-dock') === 'open'

function markDock(): void {
  press('[data-dock-set]', 'data-dock-set', dockOpen() ? 'show' : 'hide')
  const on = String(dockOpen())
  for (const button of document.querySelectorAll<HTMLElement>('[data-dock-toggle]')) {
    if (button.getAttribute('aria-pressed') !== on) button.setAttribute('aria-pressed', on)
  }
}

export function showDock(on: boolean): void {
  if (!dock || dockOpen() === on) return
  if (on) dock.open()
  else dock.close()
}

export function toggleDock(): void {
  dock?.toggle()
}

export function attachDock(handle: DockHandle): void {
  dock = handle
  markDock()
  new MutationObserver(markDock).observe(document.documentElement, { attributes: true, attributeFilter: ['data-ft-dock'] })
}

export const togglePreferences = toggleSettings

function tourAgain(): void {
  setDockTourSeen(false)
  if (!dock || !dockOpen()) {
    setText(document.querySelector('[data-dock-tour-note]'), 'The tour starts the next time you open the agent dock.')
    return
  }
  closeSettings()
  setDockTourSeen(true)
  dock.tour()
}

export function wirePreferences(): void {
  wireSettings(TITLES)
  wireTitlebar()
  document.addEventListener('click', (e) => {
    const target = e.target as HTMLElement
    const shown = target.closest<HTMLElement>('[data-dock-set]')?.dataset.dockSet
    if (shown) showDock(shown === 'show')
    if (target.closest('[data-dock-tour]')) tourAgain()
    if (target.closest('[data-dock-toggle]')) window.dispatchEvent(new CustomEvent('formrec:command', { detail: 'view.dock' }))
  })
  markDock()
  wireScale()
}

/** Settings, Interface size: the presets and the custom percent follow the saved size, from here, the menu or the keys. */
function markScale(scale: number): void {
  press('[data-ui-scale]', 'data-ui-scale', String(scale))
  const custom = document.querySelector<HTMLInputElement>('[data-ui-scale-custom]')
  const percent = String(Math.round(scale * 100))
  if (custom && document.activeElement !== custom && custom.value !== percent) custom.value = percent
}

function wireScale(): void {
  markScale(readScale())
  void syncScale().then(markScale)
  document.addEventListener(UI_SCALE_EVENT, (e) => markScale((e as CustomEvent<{ scale: number }>).detail.scale))
  document.addEventListener('click', (e) => {
    const set = (e.target as HTMLElement).closest<HTMLElement>('[data-ui-scale]')?.dataset.uiScale
    if (set) void setScale(Number(set))
  })
  document.querySelector<HTMLInputElement>('[data-ui-scale-custom]')?.addEventListener('change', (e) => {
    const input = e.target as HTMLInputElement
    const percent = Number(input.value)
    if (Number.isFinite(percent) && input.value !== '') void setScale(percent / 100).then(markScale)
    else markScale(readScale())
  })
}
