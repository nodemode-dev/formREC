import { openSettings, wireSettings, type Section } from './settings.js'

export interface DockHandle { toggle(): void; open(): void; close(): void }

const TITLES: Record<string, string> = { studio: 'Studio', ai: 'AI', 'ai-avatar': 'Avatar' }

export const MENUS_IN_WINDOW_KEY = 'formrec.menusInWindow'

export function canChooseMenus(): boolean {
  return '__TAURI_INTERNALS__' in window && /Mac/.test(navigator.platform)
}

export function menusInWindow(): boolean {
  try {
    return localStorage.getItem(MENUS_IN_WINDOW_KEY) === '1'
  } catch {
    return false
  }
}

function press(selector: string, attr: string, value: string): void {
  for (const control of document.querySelectorAll<HTMLElement>(selector)) {
    const on = String(control.getAttribute(attr) === value)
    if (control.getAttribute('aria-pressed') !== on) control.setAttribute('aria-pressed', on)
  }
}

function setText(node: Element | null, text: string): void {
  if (node && node.textContent !== text) node.textContent = text
}

export function setMenusInWindow(on: boolean): void {
  try {
    if (on) localStorage.setItem(MENUS_IN_WINDOW_KEY, '1')
    else localStorage.removeItem(MENUS_IN_WINDOW_KEY)
  } catch {}
  press('[data-menus-set]', 'data-menus-set', on ? 'window' : 'bar')
  if (canChooseMenus()) setText(document.querySelector('[data-menus-note]'), on ? 'The menus stay in this window from the next start.' : 'The menus go to the macOS menu bar from the next start.')
}

let dock: DockHandle | null = null
let dockShown = false

function markDock(): void {
  press('[data-dock-set]', 'data-dock-set', dockShown ? 'show' : 'hide')
}

export function showDock(on: boolean): void {
  if (!dock) return
  if (on) dock.open()
  else dock.close()
  dockShown = on
  markDock()
}

export function toggleDock(): void {
  showDock(!dockShown)
}

export function attachDock(handle: DockHandle, shown: boolean): void {
  dock = handle
  dockShown = shown
  markDock()
}

export function openPreferences(section?: Section): void {
  openSettings(section)
}

export function wirePreferences(): void {
  wireSettings(TITLES)
  press('[data-menus-set]', 'data-menus-set', menusInWindow() ? 'window' : 'bar')
  if (!canChooseMenus()) {
    for (const control of document.querySelectorAll<HTMLButtonElement>('[data-menus-set]')) control.disabled = true
    setText(document.querySelector('[data-menus-note]'), 'Only the macOS desktop app has a system menu bar; here the menus are always in the window.')
  }
  document.addEventListener('click', (e) => {
    const target = e.target as HTMLElement
    const menus = target.closest<HTMLElement>('[data-menus-set]')?.dataset.menusSet
    if (menus && canChooseMenus()) setMenusInWindow(menus === 'window')
    const shown = target.closest<HTMLElement>('[data-dock-set]')?.dataset.dockSet
    if (shown) showDock(shown === 'show')
  })
}
