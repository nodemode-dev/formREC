import { openSettings } from './settings.js'
import { setTheme } from './theme.js'

/**
 * Every .menu (the title bar's FormRec, File, View and Help menus in index.html, and the settings menu Home draws)
 * opens, closes and is marked here, by delegation, so a menu a view adds later works the same. Menus open over the
 * page in the menu layer and never move anything.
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
    if (e.key === ',' && (e.metaKey || e.ctrlKey)) { e.preventDefault(); close(); openSettings() }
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
