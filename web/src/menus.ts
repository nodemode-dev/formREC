import { openSettings, toggleSettings } from './settings.js'
import { FAMILY_THEMES, OWN_THEMES, setTheme, themeMode, type ThemeMode } from './theme.js'
import { zoomIn, zoomOut, zoomReset } from './ui-scale.js'
import { DEMOS } from './demos.js'
import { inDesktop } from './desktop-logic.js'
import { commands } from './features/registry.js'
import { MenuBar, menuCap, setBarHost, type MenuDef, type MenuHost, type MenuItem } from './menu.js'
import { NativeMenus, wantsNativeMenus } from './native-menu.js'
import { closeWindow, fullScreen, minimizeWindow, ownTitlebar, toggleMaximize } from './titlebar.js'
import { onAndroid, saveOpenRecording } from './android.js'
import { unsavedRecording } from './studio-control.js'

/**
 * Every .menu left in the page (the workspace switcher in the title bar, the settings menu Home draws) opens, closes
 * and is marked here, by delegation, so a menu a view adds later works the same. The menu bar's own menus are the
 * MENUS list below, drawn by mountMenus. Menus open over the page in the menu layer and never move anything.
 */
export function wireChrome(): void {
  const menus = (): HTMLElement[] => [...document.querySelectorAll<HTMLElement>('.menu')]
  const isOpen = (menu: HTMLElement): boolean => menu.querySelector<HTMLElement>('.menu-list')?.hidden === false
  const close = (except?: HTMLElement): void => {
    for (const menu of menus()) {
      if (menu === except || !isOpen(menu)) continue
      menu.querySelector('.menu-button')?.setAttribute('aria-expanded', 'false')
      const list = menu.querySelector<HTMLElement>('.menu-list')
      if (list) list.hidden = true
    }
  }
  const toggle = (menu: HTMLElement, focus: boolean): void => {
    const button = menu.querySelector<HTMLElement>('.menu-button')
    const list = menu.querySelector<HTMLElement>('.menu-list')
    if (!button || !list) return
    const open = list.hidden
    close(menu)
    if (open) list.style.maxHeight = `${menuCap(button.getBoundingClientRect().bottom + 4)}px`
    list.hidden = !open
    button.setAttribute('aria-expanded', String(open))
    if (open && focus) list.querySelector<HTMLElement>('.menu-item')?.focus({ preventScroll: true })
  }
  document.addEventListener('click', (e) => {
    const target = e.target as HTMLElement
    const button = target.closest<HTMLElement>('.menu-button')
    const menu = button?.closest<HTMLElement>('.menu')
    if (button && menu) { toggle(menu, e.detail === 0); return }
    if (target.closest('.menu-item')) close()
  })
  document.addEventListener('pointerover', (e) => {
    const menu = (e.target as HTMLElement).closest<HTMLElement>('.menubar .menu')
    if (!menu || isOpen(menu)) return
    if (menus().some((m) => m !== menu && m.closest('.menubar') && isOpen(m))) toggle(menu, false)
  })
  document.addEventListener('pointerdown', (e) => { if (!(e.target as HTMLElement).closest('.menu')) close() })
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') close()
    if (e.key === ',' && (e.metaKey || e.ctrlKey)) { e.preventDefault(); close(); toggleSettings() }
  })
  window.addEventListener(LEAVE_EVENT, () => close())
  document.querySelector('[data-tool="theme"]')?.addEventListener('click', () => {
    setTheme(document.documentElement.getAttribute('data-theme') === 'light' ? 'dark' : 'light')
  })
  if (/Mac|iPhone|iPad/.test(navigator.platform)) {
    for (const key of document.querySelectorAll<HTMLElement>('[data-key="settings"]')) key.textContent = 'Cmd ,'
  }
}

import { viewRoutes } from './features/registry.js'

/** The same name as app.ts's LEAVE: a view being replaced closes any menu it drew. */
const LEAVE_EVENT = 'formrec:leave'

const TITLES: Record<string, string> = { home: 'Home', library: 'Library', record: 'Studio', player: 'Recording', demo: 'Demo' }

export function markRoute(hash: string): void {
  const name = hash.startsWith('/library') ? 'library' : hash.startsWith('/record') ? 'record' : hash.startsWith('/demo/') ? 'demo' : hash.startsWith('/f/') ? 'player' : hash === '/' || hash === '' ? 'home' : 'other'
  const mode = /[?&]mode=([a-z]+)/.exec(hash)?.[1]
  const demo = /^\/demo\/([a-z0-9-]+)/.exec(hash)?.[1]
  const current = (el: HTMLElement, on: boolean): void => {
    if (on && el.getAttribute('aria-current') !== 'page') el.setAttribute('aria-current', 'page')
    else if (!on && el.hasAttribute('aria-current')) el.removeAttribute('aria-current')
  }
  for (const tab of document.querySelectorAll<HTMLElement>('.tabs [data-route]')) current(tab, tab.dataset.route === name && !(name === 'record' && mode))
  for (const item of document.querySelectorAll<HTMLElement>('[data-side-start]')) current(item, name === 'record' && item.dataset.sideStart === mode)
  for (const item of document.querySelectorAll<HTMLElement>('[data-side-demo]')) current(item, item.dataset.sideDemo === demo)
  for (const item of document.querySelectorAll<HTMLElement>('[data-side-view]')) current(item, hash === `/${item.dataset.sideView}` || hash.startsWith(`/${item.dataset.sideView}/`))
  const own = viewRoutes.all().find((r) => r.pattern.test(hash))
  const title = own?.title ?? TITLES[name] ?? 'Home'
  for (const slot of document.querySelectorAll<HTMLElement>('[data-title], [data-status="view"]')) if (slot.textContent !== title) slot.textContent = title
}

const go = (hash: string) => (): void => { location.hash = hash }
const dockShown = (): boolean => document.documentElement.getAttribute('data-ft-dock') === 'open'
const command = (id: string) => (): void => { void commands.all().find((c) => c.id === id)?.run() }
const settings = (section: string) => ({ data: { 'settings-open': section }, act: () => openSettings(section) })
/** Edit rows act on the field the menu gave focus back to, once the menu has closed. */
const edit = (what: string) => (): void => { setTimeout(() => document.execCommand(what), 0) }
const paste = (): void => {
  setTimeout(() => { void navigator.clipboard?.readText().then((text) => { if (text) document.execCommand('insertText', false, text) }, () => undefined) }, 0)
}
const theme = (mode: ThemeMode, label: string): MenuItem => ({ id: `view.theme-${mode}`, label, radio: true, data: { 'theme-set': mode }, act: () => setTheme(mode), checked: () => themeMode() === mode })
const DEMO_LABELS: Record<string, string> = { 'self-tour': 'Demo: A Tour of FormREC', 'studio-guest': 'Demo: A Studio Take with a Guest', 'podcast-episode': 'Demo: A Podcast Episode with Two Speakers', 'formvis-walkthrough': 'Demo: A FormVis Walkthrough', 'formportal-walkthrough': 'Demo: A FormPortal Walkthrough' }

/** The menu bar: the window's in-window bar and the macOS system menu are both drawn from this one list. */
export const MENUS: MenuDef[] = [
  { key: 'app', label: 'FormREC', mark: true, items: [
    { id: 'app.about', label: 'About FormREC', ...settings('about') },
    '-',
    { id: 'app.preferences', label: 'Preferences...', keys: 'Mod+,' },
    { id: 'app.agents', label: 'Connect an Agent...', ...settings('agents') },
  ] },
  { key: 'file', label: 'File', items: [
    { id: 'file.new', label: 'New Recording', accel: 'Mod+N', act: go('#/record') },
    { id: 'file.new-screen', label: 'New Screen Recording', accel: 'Mod+Shift+N', act: go('#/record?mode=screen') },
    { id: 'file.new-camera', label: 'New Camera Recording', act: go('#/record?mode=camera') },
    { id: 'file.new-audio', label: 'New Audio Recording', act: go('#/record?mode=audio') },
    '-',
    { id: 'file.open', label: 'Open...', keys: 'Mod+O', data: { 'documents-cmd': 'documents-open' }, act: command('documents-open') },
    { heading: 'Open Recent' },
    { slot: 'documents-recent', label: 'Open Recent' },
    { id: 'file.library', label: 'Open the Library', act: go('#/library') },
    '-',
    { id: 'file.export-package', label: 'Export as FormREC Package...', data: { 'documents-cmd': 'documents-export-package', 'documents-needs-recording': '' }, act: command('documents-export-package'), enabled: () => /^#\/f\/[a-z0-9][a-z0-9-]{0,80}$/.test(location.hash), when: () => !onAndroid() },
    { id: 'file.save-device', label: 'Save to This Device...', act: () => void saveOpenRecording(), enabled: () => /^#\/f\/[a-z0-9][a-z0-9-]{0,80}$/.test(location.hash), when: onAndroid },
    '-',
    { id: 'app.preferences', label: 'Preferences...' },
  ] },
  { key: 'edit', label: 'Edit', items: [
    { id: 'edit.undo', label: 'Undo', keys: 'Mod+Z', act: edit('undo') },
    { id: 'edit.redo', label: 'Redo', keys: 'Mod+Shift+Z', act: edit('redo') },
    '-',
    { id: 'edit.cut', label: 'Cut', keys: 'Mod+X', act: edit('cut') },
    { id: 'edit.copy', label: 'Copy', keys: 'Mod+C', act: edit('copy') },
    { id: 'edit.paste', label: 'Paste', keys: 'Mod+V', act: paste },
    { id: 'edit.select-all', label: 'Select All', keys: 'Mod+A', act: edit('selectAll') },
  ] },
  { key: 'view', label: 'View', items: [
    { id: 'app.home', label: 'Home', keys: 'Mod+Shift+1' },
    { id: 'view.library', label: 'Library', accel: 'Mod+L', act: go('#/library') },
    { id: 'view.studio', label: 'Studio', act: go('#/record') },
    '-',
    { id: 'view.zoom-in', label: 'Zoom In', keys: 'Mod+=', act: () => void zoomIn() },
    { id: 'view.zoom-out', label: 'Zoom Out', keys: 'Mod+-', act: () => void zoomOut() },
    { id: 'view.actual-size', label: 'Actual Size', keys: 'Mod+0', act: () => void zoomReset() },
    '-',
    { label: 'Theme', items: [...OWN_THEMES.map(([id, label]) => theme(id, label)), '-', ...FAMILY_THEMES.map(([id, label]) => theme(id, label))] },
    '-',
    { id: 'view.dock', label: 'Agent Dock', keys: 'Mod+J', checked: dockShown },
    { id: 'view.reload', label: 'Reload', accel: 'Mod+R', act: () => { if (!unsavedRecording()) location.reload() }, enabled: () => !unsavedRecording(), when: inDesktop },
  ] },
  { key: 'window', label: 'Window', items: [
    { id: 'window.minimize', label: 'Minimise', act: minimizeWindow, when: ownTitlebar },
    { id: 'window.maximize', label: 'Maximise or Restore', act: toggleMaximize, when: ownTitlebar },
    { id: 'window.fullscreen', label: 'Full Screen', keys: 'F11', act: fullScreen },
    '-',
    { id: 'window.dock', label: 'Agent Dock', keys: 'Mod+J', checked: dockShown, act: command('view.dock') },
    { id: 'window.home', label: 'Home', act: go('#/') },
    { id: 'window.close', label: 'Close Window', act: closeWindow, when: ownTitlebar },
  ] },
  { key: 'help', label: 'Help', items: [
    { heading: 'Demos' },
    ...DEMOS.map((d): MenuItem => ({ id: `help.demo-${d.id}`, label: DEMO_LABELS[d.id] ?? `Demo: ${d.title}`, act: go(`#/demo/${d.id}`) })),
    '-',
    { id: 'help.agents', label: 'Connect an Agent over MCP', ...settings('agents') },
    { id: 'help.readme', label: 'FormREC on GitHub', act: () => void window.open('https://github.com/nodemode-dev/formrec#readme', '_blank', 'noopener,noreferrer') },
    { id: 'help.browser', label: 'Install the Recorder Browser...', act: () => undefined, when: wantsNativeMenus },
    '-',
    { id: 'help.about', label: 'About FormREC', ...settings('about') },
  ] },
]

/**
 * Mounts the menu bar in `host` (the title bar's nav), or hands the same list to the macOS system menu when the desktop
 * app runs there (which adds its own Edit and Window menus), never both. A row with `data` was already acted on by the
 * page's own delegation when it was clicked in the window; from the system menu its `act` runs instead. A row with no
 * `act` goes to `run`.
 */
export function mountMenus(host: HTMLElement, run: (id: string) => void, isEnabled?: (id: string) => boolean): void {
  const menuHost: MenuHost = {
    perform: (item, clicked) => {
      if (clicked && item.data) return
      if (item.act) item.act()
      else run(item.id)
    },
    enabled: (item) => (item.enabled?.() ?? true) && (isEnabled?.(item.id) ?? true),
  }
  setBarHost(host)
  if (wantsNativeMenus()) {
    void new NativeMenus(menuHost, () => MENUS.filter((m) => m.key !== 'edit' && m.key !== 'window')).build()
    return
  }
  new MenuBar(host, menuHost, MENUS)
}
