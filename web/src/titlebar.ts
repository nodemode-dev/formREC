/**
 * The window's titlebar (CONTRACTS.md C4), as prepaint.ts decided it before the first paint: on Linux and Windows the
 * desktop app has no system frame and this row is its titlebar (the menu bar, the title, the window buttons, drag on
 * empty space, double-click to maximise, resize on every edge); on Linux the person can choose the desktop's titlebar
 * instead (src-tauri/src/titlebar.rs builds the window with it), and the row stays as the menu row under it. On macOS
 * the menus are only in the system menu bar. In a browser and on Android there is no titlebar to drive.
 */
import { invoke } from './desktop-logic.js'

export type TitlebarKind = 'mac' | 'desktop' | 'own' | 'none'

export function titlebarKind(): TitlebarKind {
  const c = document.documentElement.classList
  if (c.contains('has-native-menus')) return 'mac'
  if (c.contains('has-desktop-titlebar')) return 'desktop'
  return c.contains('has-own-titlebar') ? 'own' : 'none'
}

/** Only the Linux desktop app offers the desktop's titlebar. */
export const canChooseTitlebar = (): boolean => (titlebarKind() === 'own' || titlebarKind() === 'desktop') && /Linux/.test(navigator.platform)

/** Whether this window has its own titlebar with the window buttons. */
export const ownTitlebar = (): boolean => titlebarKind() === 'own'

const win = (cmd: string, extra: Record<string, unknown> = {}): Promise<unknown> => invoke(`plugin:window|${cmd}`, { label: 'main', ...extra })

export const minimizeWindow = (): void => { void win('minimize') }
export const toggleMaximize = (): void => { void win('toggle_maximize').then(markMaximized) }
export const closeWindow = (): void => { void win('close') }
export const fullScreen = (): void => {
  if (document.fullscreenElement) void document.exitFullscreen().catch(() => undefined)
  else void document.documentElement.requestFullscreen().catch(() => undefined)
}

function press(value: 'own' | 'desktop'): void {
  for (const button of document.querySelectorAll<HTMLElement>('[data-titlebar-set]')) {
    const on = String(button.dataset.titlebarSet === value)
    if (button.getAttribute('aria-pressed') !== on) button.setAttribute('aria-pressed', on)
  }
}

function note(text: string): void {
  const slot = document.querySelector('[data-titlebar-note]')
  if (slot && slot.textContent !== text) slot.textContent = text
}

/** Linux: the desktop's titlebar on or off; the shell keeps the choice and changes the open window's frame at once. */
export async function setDesktopTitlebar(on: boolean): Promise<void> {
  if (!canChooseTitlebar()) return
  const got = await invoke<{ kind: string }>('titlebar_set', { desktop: on })
  if (!got) { note('The titlebar could not be changed.'); return }
  const root = document.documentElement
  if (root.classList.contains('has-desktop-titlebar') !== (got.kind === 'desktop')) root.classList.toggle('has-desktop-titlebar')
  if (root.classList.contains('has-own-titlebar') !== (got.kind === 'own')) root.classList.toggle('has-own-titlebar')
  bindDrag()
  press(got.kind === 'desktop' ? 'desktop' : 'own')
}

function markMaximized(): void {
  void win('is_maximized').then((max) => {
    const on = max === true
    const root = document.documentElement
    if (root.classList.contains('is-maximized') !== on) root.classList.toggle('is-maximized')
    const button = document.querySelector<HTMLElement>('[data-window="maximize"]')
    const label = on ? 'Restore' : 'Maximise'
    if (button && button.getAttribute('aria-label') !== label) { button.setAttribute('aria-label', label); button.title = label }
  })
}

function bindDrag(): void {
  const bar = document.querySelector<HTMLElement>('.shell > .titlebar')
  if (!bar) return
  if (ownTitlebar() || titlebarKind() === 'mac') bar.setAttribute('data-tauri-drag-region', 'deep')
  else bar.removeAttribute('data-tauri-drag-region')
}

export function wireTitlebar(): void {
  const kind = titlebarKind()
  press(kind === 'desktop' ? 'desktop' : 'own')
  if (kind === 'mac') note('On macOS the menus are in the menu bar at the top of the screen, and the window keeps its own titlebar.')
  else if (kind === 'none') note('In a browser tab and on Android the menus are in this row; the desktop app on Linux can use the desktop\'s titlebar.')
  else if (!canChooseTitlebar()) note('On Windows FormREC draws its own titlebar with the menus in it.')
  if (!canChooseTitlebar()) for (const control of document.querySelectorAll<HTMLButtonElement>('[data-titlebar-set]')) control.disabled = true
  if (kind === 'none') return
  bindDrag()
  document.addEventListener('click', (e) => {
    const target = e.target as HTMLElement
    const choice = target.closest<HTMLElement>('[data-titlebar-set]')?.dataset.titlebarSet
    if (choice) void setDesktopTitlebar(choice === 'desktop')
    const action = target.closest<HTMLElement>('[data-window]')?.dataset.window
    if (action === 'minimize') minimizeWindow()
    else if (action === 'maximize') toggleMaximize()
    else if (action === 'close') closeWindow()
  })
  document.addEventListener('pointerdown', (e) => {
    const edge = (e.target as HTMLElement).closest<HTMLElement>('[data-resize]')?.dataset.resize
    if (edge && e.button === 0 && ownTitlebar()) { e.preventDefault(); void win('start_resize_dragging', { value: edge }) }
  })
  if (kind === 'own') {
    markMaximized()
    window.addEventListener('resize', markMaximized, { passive: true })
  }
}
