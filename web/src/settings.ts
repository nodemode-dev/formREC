/**
 * Settings (the family's Preferences dialog): a rail of sections beside one scrolling page, static in index.html so it
 * exists before the first paint. Opened by any [data-settings-open] control (the gear in the title bar, the FormRec,
 * File and Help menus, the Home settings menu, the sidebar), at the section the control names. This fills values in
 * place (text only, in rows of fixed height) and never rebuilds the dialog.
 */
import { api } from './api.js'
import { defaultMode, setDefaultMode, type StudioMode } from './prefs.js'
import { h } from './dom.js'
import { settingsSections } from './features/registry.js'
import { refreshAgents, wireAgents } from './features/agents.js'

/** The built-in sections, then each feature's (web/src/features/registry.ts settingsSections), before About. */
export type Section = string

const SECTIONS: Section[] = ['appearance', 'recording', 'guests', 'library', 'agents', 'about']

/** Feature sections join the rail and the page before About. The dialog is closed while this runs, so nothing moves. */
function addFeatureSections(dialog: HTMLDialogElement, titles: Record<string, string>): void {
  const nav = dialog.querySelector<HTMLElement>('.settings-nav')
  const aboutTab = nav?.querySelector<HTMLElement>('[data-settings-tab="about"]')
  const aboutPage = dialog.querySelector<HTMLElement>('[data-settings-page="about"]')
  if (!nav || !aboutTab || !aboutPage) return
  for (const s of settingsSections.all()) {
    if (SECTIONS.includes(s.id)) continue
    const title = titles[s.id] ?? s.title
    const tab = h('button', { class: 'settings-tab', type: 'button', role: 'tab', 'aria-selected': 'false', 'data-settings-tab': s.id },
      s.icon ? s.icon() : '', h('span', {}, title))
    nav.insertBefore(tab, aboutTab)
    const heading = `set-${s.id}`
    const page = h('section', { class: 'settings-page', 'data-settings-page': s.id, 'aria-labelledby': heading },
      h('h3', { class: 'settings-sechead', id: heading }, title), s.render())
    aboutPage.before(page)
    SECTIONS.splice(SECTIONS.indexOf('about'), 0, s.id)
  }
}

let dialog: HTMLDialogElement | null = null
let pages: HTMLElement | null = null
let current: Section = 'appearance'
let spyMuted = false

function setText(selector: string, text: string): void {
  for (const node of document.querySelectorAll<HTMLElement>(selector)) {
    if (node.textContent !== text) node.textContent = text
    if (node.dataset.titled !== undefined) node.title = text
  }
}

function mark(name: Section): void {
  current = name
  for (const tab of document.querySelectorAll<HTMLElement>('[data-settings-tab]')) {
    const on = tab.dataset.settingsTab === name
    if (tab.classList.contains('is-active') !== on) tab.classList.toggle('is-active', on)
    tab.setAttribute('aria-selected', String(on))
  }
}

function go(name: Section): void {
  const page = pages?.querySelector<HTMLElement>(`[data-settings-page="${name}"]`)
  if (!pages || !page) return
  spyMuted = true
  pages.scrollTop = page.offsetTop - parseFloat(getComputedStyle(pages).paddingTop)
  mark(name)
  requestAnimationFrame(() => { spyMuted = false })
}

function spy(): void {
  if (!pages || spyMuted) return
  const top = pages.scrollTop + 48
  let seen: Section = 'appearance'
  for (const name of SECTIONS) {
    const page = pages.querySelector<HTMLElement>(`[data-settings-page="${name}"]`)
    if (page && page.offsetTop <= top) seen = name
  }
  if (seen !== current) mark(seen)
}

async function refreshGuests(): Promise<void> {
  try {
    const state = await api.guests()
    setText('[data-settings-value="guests-state"]', state.enabled ? 'On' : 'Off')
    setText('[data-settings-value="guests-port"]', String(state.port ?? 8771))
    setText('[data-settings-value="guests-devices"]', String(state.devices.length))
  } catch {
    setText('[data-settings-value="guests-state"]', 'Not available')
  }
}

export function openSettings(section: Section = 'appearance'): void {
  if (!dialog) return
  if (!dialog.open) dialog.showModal()
  go(section)
  void refreshGuests()
  void refreshAgents()
}

/** The values that come from the server: read once at start, so the dialog is filled before anyone opens it. */
function fillInfo(): void {
  void api.info().then((info) => {
    if (info.dataDir) setText('[data-settings-value="data-dir"]', info.dataDir)
    setText('[data-settings-value="version"]', info.version)
  }, () => undefined)
  void api.list().then((all) => setText('[data-settings-value="recordings"]', String(all.length)), () => undefined)
}

export function wireSettings(titles: Record<string, string> = {}): void {
  dialog = document.querySelector<HTMLDialogElement>('[data-settings]')
  pages = dialog?.querySelector<HTMLElement>('[data-settings-pages]') ?? null
  if (!dialog || !pages) return
  addFeatureSections(dialog, titles)
  document.addEventListener('click', (e) => {
    const opener = (e.target as HTMLElement).closest<HTMLElement>('[data-settings-open]')
    if (!opener) return
    e.preventDefault()
    const want = opener.dataset.settingsOpen as Section | ''
    openSettings(want && SECTIONS.includes(want) ? want : 'appearance')
  })
  dialog.addEventListener('click', (e) => {
    const target = e.target as HTMLElement
    if (target === dialog || target.closest('[data-settings-close]')) { dialog?.close(); return }
    const tab = target.closest<HTMLElement>('[data-settings-tab]')?.dataset.settingsTab as Section | undefined
    if (tab) { go(tab); return }
    const copy = target.closest<HTMLButtonElement>('[data-copy]')
    if (copy) {
      const source = dialog?.querySelector<HTMLElement>(`[data-settings-value="${copy.dataset.copy}"]`)
      void navigator.clipboard?.writeText(source?.textContent ?? '').then(() => {
        copy.dataset.copied = 'true'
        setTimeout(() => { delete copy.dataset.copied }, 1400)
      }, () => undefined)
    }
    // A link in the dialog leaves it.
    if (target.closest('a[href^="#"]')) dialog?.close()
  })
  pages.addEventListener('scroll', spy, { passive: true })
  wireAgents()
  const mode = dialog.querySelector<HTMLSelectElement>('[data-pref="defaultMode"]')
  if (mode) {
    mode.value = defaultMode()
    mode.addEventListener('change', () => setDefaultMode(mode.value as StudioMode))
  }
  fillInfo()
  wireNotices(dialog)
}

/** About, Third-party notices: the text is fetched the first time the section opens, into the space it already holds. */
function wireNotices(root: HTMLElement): void {
  const section = root.querySelector<HTMLDetailsElement>('[data-notices]')
  const text = section?.querySelector<HTMLElement>('[data-notices-text]')
  if (!section || !text) return
  let asked = false
  section.addEventListener('toggle', () => {
    if (!section.open || asked) return
    asked = true
    api.notices().then(
      (body) => { text.textContent = body },
      () => {
        asked = false
        text.textContent = 'The notices could not be loaded. THIRD-PARTY-NOTICES.txt in the app folder holds the same text.'
      },
    )
  })
}
