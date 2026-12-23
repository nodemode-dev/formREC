import { api, claimWindow, installWindowFetch, token, watchGestures } from './api.js'
import { DEMOS } from './demos.js'
import { h } from './dom.js'
import { homeView } from './home.js'
import { libraryView } from './library.js'
import { markRoute, mountMenus, wireChrome } from './menus.js'
import { demoView, linkView, playerView } from './player.js'
import { playerKeyFor, takePlayerKey } from './player-link.js'
import { defaultMode } from './prefs.js'
import { attachDock, canChooseTitlebar, setDesktopTitlebar, titlebarKind, toggleDock, togglePreferences, wirePreferences } from './preferences.js'
import { wireSelectMenus } from './select-menu.js'
import { wireSidebar } from './sidebar.js'
import { mountDock } from './dock-adapter.js'
import { studioView, type Mode } from './studio.js'
import { wireTheme } from './theme.js'
import { bootScale, scaleChord, syncScale } from './ui-scale.js'
import { hideBrowserMenu } from './browser-menu.js'
import { holdPageWhile } from './reload-guard.js'
import { unsavedRecording } from './studio-control.js'
import { wireDesktopEntry } from './desktop-entry.js'
// Every feature registers its slots before the first view is drawn.
import './features/index.js'
import { commands, viewRoutes } from './features/registry.js'
// After the features: every page, menu row, recording action and preference as a command agents can run.
import { holdPlayerTime } from './agent-commands.js'
import { AGENT_CHANGE, startAgentBridge } from './agent-bridge.js'
import { wireAndroid } from './android.js'

/** 'mod+shift+l' and the like: mod is Cmd on a Mac and Ctrl elsewhere. */
export function shortcutMatches(shortcut: string, e: KeyboardEvent): boolean {
  const keys = shortcut.toLowerCase().split('+')
  const key = keys[keys.length - 1]
  const mac = /Mac|iPhone|iPad/.test(navigator.platform)
  const want = new Set(keys.slice(0, -1))
  const mod = mac ? e.metaKey : e.ctrlKey
  // On a Mac, Option changes e.key (Option+Shift+P gives a symbol), so a letter or digit is matched by its key code too.
  const physical = /^Key([A-Z])$/.exec(e.code)?.[1] ?? /^Digit(\d)$/.exec(e.code)?.[1]
  const pressed = e.key.toLowerCase() === key || physical?.toLowerCase() === key
  return pressed && want.has('mod') === mod && want.has('shift') === e.shiftKey && want.has('alt') === e.altKey
}

function wireCommands(): void {
  document.addEventListener('keydown', (e) => { if (!e.defaultPrevented && scaleChord(e)) e.preventDefault() })
  document.addEventListener('keydown', (e) => {
    const target = e.target as HTMLElement | null
    if (target && (target.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName))) return
    const hit = commands.all().find((c) => c.shortcut && shortcutMatches(c.shortcut, e))
    if (!hit) return
    e.preventDefault()
    void hit.run()
  })
  // The desktop app's native menu and the browser extension run commands by id with a 'formrec:command' event.
  window.addEventListener('formrec:command', (e) => {
    const id = (e as CustomEvent<string>).detail
    void commands.all().find((c) => c.id === id)?.run()
  })
}

/** Fired on window before a view is replaced; views release what they hold. */
export const LEAVE = 'formrec:leave'

let generation = 0

async function route(): Promise<void> {
  const view = document.getElementById('view')
  if (!view) return
  window.dispatchEvent(new Event(LEAVE))
  const mine = ++generation
  const hash = location.hash.replace(/^#/, '') || '/'
  markRoute(hash)
  let next: HTMLElement
  try {
    const player = /^\/f\/([a-z0-9-]+)$/.exec(hash)
    const demo = /^\/demo\/([a-z0-9-]+)$/.exec(hash)
    const record = /^\/record(?:\?mode=(screen|camera|audio))?$/.exec(hash)
    const own = viewRoutes.all().map((r) => [r, r.pattern.exec(hash)] as const).find(([, m]) => m !== null)
    if (own?.[1]) next = await own[0].view(own[1])
    else if (player?.[1] && !token() && playerKeyFor(player[1])) next = await linkView(player[1], playerKeyFor(player[1])!)
    else if (player?.[1]) next = await playerView(player[1])
    else if (demo?.[1] && DEMOS.some((d) => d.id === demo[1])) next = await demoView(demo[1])
    else if (record) next = studioView((record[1] as Mode | undefined) ?? defaultMode())
    else if (hash === '/library') next = await libraryView()
    else next = homeView()
  } catch (error) {
    next = h('p', { class: 'error' }, (error as Error).message)
  }
  // A slower, older route must not replace the view a newer one drew.
  if (mine === generation) view.replaceChildren(next)
}

/** The library's size in the sidebar and the status bar: text in slots whose width is reserved, so nothing moves. */
export function countRecordings(): void {
  void api.list().then((all) => {
    const side = document.querySelector('[data-count="library"]')
    if (side) side.textContent = String(all.length)
    const status = document.querySelector('[data-status="recordings"]')
    if (status) status.textContent = `${all.length} ${all.length === 1 ? 'recording' : 'recordings'}`
  }, () => undefined)
}

hideBrowserMenu()
holdPageWhile(() => unsavedRecording() !== undefined)
// A player link's key leaves the address first (player-link.ts), then the run's token, when the address has one.
takePlayerKey()
token()
bootScale()
void syncScale()
installWindowFetch()
watchGestures()
// The window key: the address's one-use code is traded before the dock and the agent bridge open their streams.
const claimed = claimWindow()
wireTheme()
wireChrome()
wireSidebar()
wireSelectMenus()
wirePreferences()
wireDesktopEntry()
wireAndroid()
commands.add({ id: 'app.home', label: 'Home', shortcut: 'mod+shift+1', run: () => { location.hash = '#/' } })
commands.add({ id: 'app.preferences', label: 'Preferences...', run: () => togglePreferences() })
commands.add({ id: 'view.dock', label: 'Agent Dock', run: () => toggleDock() })
commands.add({ id: 'view.desktop-titlebar', label: "Use the Desktop's Titlebar", run: () => { if (canChooseTitlebar()) void setDesktopTitlebar(titlebarKind() !== 'desktop') } })
wireCommands()
const menubar = document.querySelector<HTMLElement>('[data-menubar]')
if (menubar) mountMenus(menubar, (id) => void commands.all().find((c) => c.id === id)?.run())
// The agent bridge rides on the dock's consent stream: asked for before the dock opens that stream, so it opens once.
const openStreams = (): void => {
  if (token() && document.getElementById('view') && !document.documentElement.classList.contains('is-android')) startAgentBridge()
  const shell = document.querySelector<HTMLElement>('.shell')
  if (shell) attachDock(mountDock(shell))
}
if (claimed) void claimed.then(openStreams)
else openStreams()
void api.info().then((info) => {
  const slot = document.querySelector('[data-status="version"]')
  if (slot) slot.textContent = `FormREC ${info.version}`
}, () => undefined)
countRecordings()
window.addEventListener('hashchange', countRecordings)
window.addEventListener('hashchange', () => void route())
void route()

/**
 * An agent changed something (agent-bridge.ts): the counts follow, and the view is drawn again when it shows what
 * changed (the library, Home, Shared, or the open recording, whose player keeps its place, playing or paused). The
 * studio and the editors (edit, annotate, clips, interactive), which can hold the person's unsaved work, are never
 * redrawn under them.
 */
const LISTS = /^\/(?:$|library|shared|notifications|insights|history|playlist\/)/
let changedIds = new Set<string>()
let changedTools = new Set<string>()
let changeTimer: ReturnType<typeof setTimeout> | undefined
const showChange = (): void => {
  const ids = changedIds
  const tools = changedTools
  changedIds = new Set()
  changedTools = new Set()
  changeTimer = undefined
  countRecordings()
  const hash = location.hash.replace(/^#/, '') || '/'
  const open = /^\/(?:f|edit|annotate|clips|interactive|team)\/([a-z0-9-]+)/.exec(hash)?.[1]
  if (open && ids.has(open) && /^\/(?:f|team)\//.test(hash)) {
    if (tools.has('formrec_delete')) { location.hash = '#/library'; return }
    holdPlayerTime()
    void route()
    return
  }
  if (!open && LISTS.test(hash)) void route()
}
// A burst of changes (an agent tagging ten recordings) is drawn once.
window.addEventListener(AGENT_CHANGE, (e) => {
  const { ids, tool } = (e as CustomEvent<{ ids: string[]; tool: string }>).detail
  for (const id of ids) changedIds.add(id)
  changedTools.add(tool)
  changeTimer ??= setTimeout(showChange, 150)
})
