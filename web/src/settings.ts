import { api } from './api.js'
import { defaultMode, setDefaultMode, type StudioMode } from './prefs.js'
import { h } from './dom.js'
import { settingsSections } from './features/registry.js'
import { refreshAgents, wireAgents } from './features/agents.js'

/** The built-in sections, then each feature's (web/src/features/registry.ts settingsSections), before About. */
export type Section = string

const SECTIONS: Section[] = ['appearance', 'recording', 'guests', 'library', 'agents', 'about']

const RAIL_GROUP: Record<string, string> = {
  notifications: 'general', 'library-trash': 'general', desktop: 'general',
  studio: 'recording', effects: 'recording', transcripts: 'recording', edit: 'recording', voice: 'recording', phone: 'recording', redaction: 'recording',
  sharing: 'sharing', 'viewer-signin': 'sharing', 'public-link': 'sharing', relay: 'sharing', mail: 'sharing', extension: 'sharing',
  profiles: 'workspace', people: 'workspace', roles: 'workspace', policies: 'workspace', branding: 'workspace', activity: 'workspace', 'privacy-security': 'workspace', sso: 'workspace', 'team-library': 'workspace', meetings: 'workspace',
  'agents-dock': 'connections', integrations: 'connections', 'analytics-export': 'connections', ai: 'connections', 'ai-avatar': 'connections',
}

const RAIL_KEY = 'formrec.prefsRailCollapsed'
const SPOT_KEY = 'formrec.prefsSpot'

function addFeatureSections(dialog: HTMLDialogElement, titles: Record<string, string>): void {
  const nav = dialog.querySelector<HTMLElement>('[data-prefs-nav]')
  const aboutTab = nav?.querySelector<HTMLElement>('[data-settings-tab="about"]')
  const aboutPage = dialog.querySelector<HTMLElement>('[data-settings-page="about"]')
  if (!nav || !aboutTab || !aboutPage) return
  for (const s of settingsSections.all()) {
    if (SECTIONS.includes(s.id)) continue
    const title = titles[s.id] ?? s.title
    const tab = h('button', { class: 'cv-prefs-railtab', type: 'button', role: 'tab', 'aria-selected': 'false', 'data-settings-tab': s.id, title },
      h('span', { class: 'cv-prefs-tabicon' }, s.icon ? s.icon() : ''), h('span', { class: 'cv-prefs-tablabel' }, title))
    const group = nav.querySelector<HTMLElement>(`[data-prefs-railgroup="${RAIL_GROUP[s.id] ?? 'more'}"]`)
    if (group && group.contains(aboutTab)) group.insertBefore(tab, aboutTab)
    else if (group) group.append(tab)
    else nav.insertBefore(tab, aboutTab)
    const heading = `set-${s.id}`
    const page = h('section', { class: 'settings-page', role: 'tabpanel', 'data-settings-page': s.id, 'aria-labelledby': heading },
      h('h3', { class: 'settings-sechead', id: heading }, title), s.render())
    aboutPage.before(page)
    SECTIONS.splice(SECTIONS.indexOf('about'), 0, s.id)
  }
}

let dialog: HTMLDialogElement | null = null
let pages: HTMLElement | null = null
let current: Section = ''
let wireFrame = 0
let wireD = ''
let portY = Number.NaN
let reveal = false

function setText(selector: string, text: string): void {
  for (const node of document.querySelectorAll<HTMLElement>(selector)) {
    if (node.textContent !== text) node.textContent = text
    if (node.dataset.titled !== undefined) node.title = text
  }
}

function mark(name: Section): void {
  if (!dialog || current === name) return
  current = name
  for (const tab of dialog.querySelectorAll<HTMLElement>('[data-settings-tab]')) {
    const on = tab.dataset.settingsTab === name
    if (tab.classList.contains('is-active') !== on) tab.classList.toggle('is-active', on)
    if (tab.getAttribute('aria-selected') !== String(on)) tab.setAttribute('aria-selected', String(on))
    tab.tabIndex = on ? 0 : -1
  }
  for (const page of dialog.querySelectorAll<HTMLElement>('[data-settings-page]')) {
    const on = page.dataset.settingsPage === name
    if (page.classList.contains('is-current') !== on) page.classList.toggle('is-current', on)
  }
}

function go(name: Section): void {
  if (!pages || !pages.querySelector(`[data-settings-page="${name}"]`)) return
  const moved = current !== name
  mark(name)
  if (moved && pages.scrollTop !== 0) pages.scrollTop = 0
  reveal = true
  queueWire()
}

function queueWire(): void {
  if (wireFrame) return
  wireFrame = requestAnimationFrame(() => { wireFrame = 0; drawWire() })
}

function drawWire(): void {
  if (!dialog?.open) return
  const nav = dialog.querySelector<HTMLElement>('[data-prefs-nav]')
  const rail = dialog.querySelector<HTMLElement>('.cv-prefs-rail')
  const head = dialog.querySelector<HTMLElement>('.cv-prefs-head')
  const tab = nav?.querySelector<HTMLElement>('.cv-prefs-railtab.is-active')
  const shade = dialog.querySelector<SVGPathElement>('.cv-prefs-wire-shade')
  const line = dialog.querySelector<SVGPathElement>('.cv-prefs-wire-line')
  const port = dialog.querySelector<HTMLElement>('.cv-prefs-port')
  const F = dialog.getBoundingClientRect()
  if (!nav || !rail || !head || !tab || !shade || !line || !port || !F.width) return
  const N = nav.getBoundingClientRect()
  let T = tab.getBoundingClientRect()
  if (reveal && (T.top < N.top || T.bottom > N.bottom)) {
    nav.scrollTop += T.top < N.top ? T.top - N.top - 6 : T.bottom - N.bottom + 6
    T = tab.getBoundingClientRect()
  }
  reveal = false
  const R = rail.getBoundingClientRect()
  const H = head.getBoundingClientRect()
  const toY = Math.round(H.bottom - F.top)
  const fromX = Math.round(T.right - F.left)
  const fromY = Math.round(Math.min(Math.max(T.top + T.height / 2, N.top + 6), N.bottom - 6) - F.top)
  const edge = R.right - F.left
  const trunk = Math.round(edge - edge * 0.45)
  const dy = toY - fromY
  const r = 10
  const dir = dy > 0 ? 1 : -1
  const d = Math.abs(dy) < 2 * r
    ? `M ${fromX} ${fromY} H ${trunk} V ${toY} H -7`
    : `M ${fromX} ${fromY} H ${trunk - r} a ${r} ${r} 0 0 ${dir > 0 ? 1 : 0} ${r} ${dir * r} V ${toY - dir * r} a ${r} ${r} 0 0 ${dir > 0 ? 0 : 1} ${r} ${dir * r} H -7`
  if (d !== wireD) {
    wireD = d
    shade.setAttribute('d', d)
    line.setAttribute('d', d)
  }
  if (toY !== portY) {
    portY = toY
    port.style.transform = `translateY(${toY}px)`
  }
}

function pressOpeners(): void {
  const on = String(dialog?.open ?? false)
  for (const opener of document.querySelectorAll<HTMLElement>('[data-prefs-open]')) {
    if (opener.getAttribute('aria-expanded') !== on) opener.setAttribute('aria-expanded', on)
  }
}

function wireRail(root: HTMLDialogElement): void {
  const nav = root.querySelector<HTMLElement>('[data-prefs-nav]')
  const fold = root.querySelector<HTMLButtonElement>('[data-prefs-rail-fold]')
  if (!nav || !fold) return
  let collapsed = false
  try {
    collapsed = localStorage.getItem(RAIL_KEY) === '1'
  } catch {
    collapsed = false
  }
  const paint = (): void => {
    if (root.classList.contains('is-rail-collapsed') !== collapsed) root.classList.toggle('is-rail-collapsed', collapsed)
    const label = collapsed ? 'Expand tabs' : 'Collapse tabs'
    if (fold.title !== label) fold.title = label
    if (fold.getAttribute('aria-label') !== label) fold.setAttribute('aria-label', label)
    fold.setAttribute('aria-expanded', String(!collapsed))
  }
  paint()
  fold.addEventListener('click', () => {
    collapsed = !collapsed
    try {
      localStorage.setItem(RAIL_KEY, collapsed ? '1' : '0')
    } catch {
      collapsed = !collapsed
    }
    paint()
    reveal = true
    queueWire()
  })
  nav.addEventListener('keydown', (e) => {
    if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(e.key) || e.ctrlKey || e.metaKey || e.altKey) return
    const tabs = [...nav.querySelectorAll<HTMLElement>('[data-settings-tab]')]
    const at = tabs.findIndex((t) => t === document.activeElement)
    if (at < 0) return
    e.preventDefault()
    const to = e.key === 'Home' ? 0 : e.key === 'End' ? tabs.length - 1 : at + (e.key === 'ArrowDown' ? 1 : tabs.length - 1)
    const next = tabs[to % tabs.length]
    next?.focus({ preventScroll: true })
    if (next?.dataset.settingsTab) go(next.dataset.settingsTab)
  })
  nav.addEventListener('scroll', queueWire, { passive: true })
  new ResizeObserver(queueWire).observe(root)
  window.addEventListener('resize', queueWire)
  root.addEventListener('close', pressOpeners)
}

let offset = { x: 0, y: 0 }
let kept = { x: 0, y: 0 }

function move(x: number, y: number): void {
  const box = dialog?.getBoundingClientRect()
  if (!dialog || !box?.width) return
  const left = box.left - offset.x
  const top = box.top - offset.y
  offset = {
    x: Math.min(Math.max(x, 48 - box.width - left), window.innerWidth - 48 - left),
    y: Math.min(Math.max(y, -top), window.innerHeight - 44 - top),
  }
  dialog.style.translate = offset.x || offset.y ? `${offset.x}px ${offset.y}px` : ''
}

function wireMove(root: HTMLDialogElement): void {
  const head = root.querySelector<HTMLElement>('.cv-prefs-head')
  if (!head) return
  try {
    const was = JSON.parse(localStorage.getItem(SPOT_KEY) ?? '{}') as { x?: unknown; y?: unknown }
    if (typeof was.x === 'number' && typeof was.y === 'number') kept = { x: was.x, y: was.y }
  } catch {
    kept = { x: 0, y: 0 }
  }
  head.addEventListener('pointerdown', (e) => {
    if (e.button !== 0 || (e.target as Element).closest('button')) return
    const at = { ...offset }
    const drag = (ev: PointerEvent): void => move(at.x + ev.clientX - e.clientX, at.y + ev.clientY - e.clientY)
    const drop = (): void => {
      head.removeEventListener('pointermove', drag)
      head.removeEventListener('pointerup', drop)
      head.removeEventListener('pointercancel', drop)
      kept = { ...offset }
      try {
        localStorage.setItem(SPOT_KEY, JSON.stringify(kept))
      } catch {
        return
      }
    }
    head.setPointerCapture(e.pointerId)
    head.addEventListener('pointermove', drag)
    head.addEventListener('pointerup', drop)
    head.addEventListener('pointercancel', drop)
  })
  window.addEventListener('resize', () => move(offset.x, offset.y))
}

export function toggleSettings(): void {
  if (dialog?.open) dialog.close()
  else openSettings()
}

export function closeSettings(): void {
  dialog?.close()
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
  if (!dialog.open) {
    dialog.showModal()
    move(kept.x, kept.y)
  }
  pressOpeners()
  go(SECTIONS.includes(section) ? section : 'appearance')
  dialog.querySelector<HTMLElement>('.cv-prefs-railtab.is-active')?.focus({ preventScroll: true })
  void refreshGuests()
  void refreshAgents()
}

/** The values that come from the server: read once at start, so the dialog is filled before anyone opens it. */
function fillInfo(): void {
  void api.info().then((info) => {
    if (info.dataDir) setText('[data-settings-value="data-dir"]', info.dataDir)
    setText('[data-settings-value="version"]', info.version)
    setText('[data-side-version]', `v${info.version}`)
  }, () => undefined)
  void api.list().then((all) => setText('[data-settings-value="recordings"]', String(all.length)), () => undefined)
}

export function wireSettings(titles: Record<string, string> = {}): void {
  dialog = document.querySelector<HTMLDialogElement>('[data-settings]')
  pages = dialog?.querySelector<HTMLElement>('[data-settings-pages]') ?? null
  if (!dialog || !pages) return
  addFeatureSections(dialog, titles)
  mark('appearance')
  wireRail(dialog)
  wireMove(dialog)
  document.addEventListener('click', (e) => {
    const opener = (e.target as HTMLElement).closest<HTMLElement>('[data-settings-open]')
    if (!opener) return
    e.preventDefault()
    const want = opener.dataset.settingsOpen as Section | ''
    openSettings(want && SECTIONS.includes(want) ? want : 'appearance')
  })
  dialog.addEventListener('click', (e) => {
    const target = e.target as HTMLElement
    if (target === dialog || target.closest('[data-settings-close], [data-prefs-done]')) { dialog?.close(); return }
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
