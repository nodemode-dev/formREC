/**
 * Every action a person can take in the window, as a command in the one registry (./features/registry.ts), so agents
 * reach all of it through the bridge (./agent-bridge.ts, formrec_window_commands and formrec_window_command_run):
 * - nav.go: every page of the sidebar, Home, the Library tabs, the studio's modes and layouts, a recording, a demo
 *   (the tour), the editor, annotate, clips and the interactive demo;
 * - recording.action: every action of a library card's menu and the player's More menu (recordingActions);
 * - player.*: play, pause, seek and the side panels of the open player;
 * - settings.open, prefs.get and prefs.set: Preferences and the client's own settings (theme, default mode, the
 *   studio's countdown, limit, check-in, hidden controls and quality, the dock, menus in the window);
 * - studio.configure: the studio's layout, capture target and quality;
 * - window.state: which page is open;
 * - each menu bar row that is not a command yet (File, View, Help), under its menu id.
 * It also gives the commands other modules registered without a risk the risk the bridge asks the person about.
 * Nothing here draws anything; it loads after the features (app.ts) so every registry is filled.
 */
import { api } from './api.js'
import { DEMOS } from './demos.js'
import { MENUS } from './menus.js'
import { isCommand, isSub, type MenuItem } from './menu.js'
import { openSettings } from './settings.js'
import { setTheme, THEME_IDS, themeMode, type ThemeMode } from './theme.js'
import { defaultMode, setDefaultMode, type StudioMode } from './prefs.js'
import { loadSettings, saveSettings, TWO_HOURS } from './studio-settings.js'
import { canChooseTitlebar, setDesktopTitlebar, showDock, titlebarKind } from './preferences.js'
import { commands, playerLayers, recordingActions, settingsSections, type Command, type CommandRisk, type PlayerContext } from './features/registry.js'

const ID = /^[a-z0-9][a-z0-9-]{0,80}$/

/** The risk of the commands other modules registered (the bridge asks the person before destructive, external and privacy ones). */
const RISKS: Record<string, CommandRisk> = {
  'app.home': 'read', 'app.preferences': 'read', 'view.dock': 'read', 'view.menus-in-window': 'change',
  'studio.open': 'read', 'studio.start': 'privacy', 'studio.start-stop': 'privacy', 'studio.restart': 'privacy', 'studio.camera': 'privacy',
  'studio.screenshot': 'privacy', 'studio.resume': 'privacy', 'studio.toggle-pause': 'privacy', 'studio.cancel': 'destructive',
  'studio.stop': 'change', 'studio.pause': 'change', 'studio.rewind': 'destructive', 'studio.notes': 'change',
  'agents.rotate-player-links': 'destructive', 'documents-clear-recent': 'destructive', 'documents-reveal': 'read',
  'engage.insights': 'read', 'engage.notifications': 'read', 'engage.history': 'read', 'share.shared': 'read', 'ai.ask': 'read',
  'meetings.open': 'read', 'integrations.meetings': 'read', 'library-trash': 'read', 'library-history': 'read',
}

/** Recording actions that remove, publish or send. */
const ACTION_RISKS: Record<string, CommandRisk> = {
  'library-trash': 'destructive', share: 'external', 'ai-apply-jira': 'external', 'documents-reveal': 'read',
}

export function riskOf(c: Command, args: Record<string, unknown>): CommandRisk {
  if (typeof c.risk === 'function') return c.risk(args)
  return c.risk ?? RISKS[c.id] ?? (c.id.startsWith('desktop.') ? 'privacy' : 'change')
}

// ---------- pages ----------

/** Every page, with the address it opens; `id` pages need a recording (or demo) id. */
const PAGES: Record<string, { hash: string; id?: 'recording' | 'demo' | 'playlist' }> = {
  home: { hash: '#/' },
  library: { hash: '#/library' },
  'library-videos': { hash: '#/library/videos' },
  'library-history': { hash: '#/library/history' },
  'library-archive': { hash: '#/library/archive' },
  'library-trash': { hash: '#/library/trash' },
  'library-team': { hash: '#/library/team' },
  studio: { hash: '#/record' },
  screen: { hash: '#/record?mode=screen' },
  camera: { hash: '#/record?mode=camera' },
  audio: { hash: '#/record?mode=audio' },
  'studio-screen-only': { hash: '#/record/screen-only' },
  'studio-meeting': { hash: '#/record/meeting' },
  'studio-presentation': { hash: '#/record/presentation' },
  'studio-canvas': { hash: '#/record/canvas' },
  effects: { hash: '#/effects' },
  shared: { hash: '#/shared' },
  notifications: { hash: '#/notifications' },
  insights: { hash: '#/insights' },
  'recently-watched': { hash: '#/history' },
  meetings: { hash: '#/meetings' },
  ask: { hash: '#/ask' },
  tour: { hash: '#/demo/self-tour' },
  demo: { hash: '#/demo/', id: 'demo' },
  recording: { hash: '#/f/', id: 'recording' },
  edit: { hash: '#/edit/', id: 'recording' },
  annotate: { hash: '#/annotate/', id: 'recording' },
  clips: { hash: '#/clips/', id: 'recording' },
  interactive: { hash: '#/interactive/', id: 'recording' },
  'team-recording': { hash: '#/team/', id: 'recording' },
  playlist: { hash: '#/playlist/', id: 'playlist' },
}

const str = (v: unknown): string => (typeof v === 'string' ? v : '')

/** Waits for the route to draw (the router replaces #view's children), at most two seconds. */
function drawn(): Promise<void> {
  const view = document.getElementById('view')
  if (!view) return Promise.resolve()
  return new Promise((resolve) => {
    const done = (): void => { observer.disconnect(); clearTimeout(timer); resolve() }
    const observer = new MutationObserver(done)
    observer.observe(view, { childList: true })
    const timer = setTimeout(done, 2000)
  })
}

async function go(hash: string): Promise<{ page: string }> {
  if (location.hash === hash || (hash === '#/' && location.hash === '')) return { page: hash.slice(1) || '/' }
  const wait = drawn()
  location.hash = hash
  await wait
  return { page: location.hash.slice(1) || '/' }
}

commands.add({
  id: 'nav.go',
  label: 'Go to a page (Home, Library, Studio, Shared, Notifications, Insights, Meetings, Ask, a recording, a demo...)',
  risk: 'read',
  params: {
    page: { type: 'string', enum: Object.keys(PAGES), description: 'the page; recording, edit, annotate, clips, interactive and team-recording need id, demo needs id, playlist needs id' },
    id: { type: 'string', optional: true, description: 'the recording id (formrec_list), demo id (formrec_demos) or playlist id' },
  },
  run: (args = {}) => {
    const page = PAGES[str(args['page'])]
    if (!page) throw new Error('unknown page')
    if (!page.id) return go(page.hash)
    const id = str(args['id'])
    if (!ID.test(id)) throw new Error(`page ${str(args['page'])} needs id`)
    if (page.id === 'demo' && !DEMOS.some((d) => d.id === id)) throw new Error(`no demo ${id}; the demos are ${DEMOS.map((d) => d.id).join(', ')}`)
    return go(`${page.hash}${encodeURIComponent(id)}`)
  },
})

commands.add({
  id: 'window.state',
  label: 'Which page the window shows',
  risk: 'read',
  run: () => ({
    page: location.hash.slice(1) || '/',
    title: document.querySelector('[data-title]')?.textContent ?? '',
    recording: /^#\/(?:f|edit|annotate|clips|interactive|team)\/([a-z0-9-]+)/.exec(location.hash)?.[1] ?? null,
    player: player ? { atMs: Math.round(player.now()), playing: playing(player) } : null,
    dock: document.documentElement.getAttribute('data-ft-dock') === 'open',
    settingsOpen: !!document.querySelector('dialog[open]'),
  }),
})

// ---------- recording actions (library card menus, the player's More menu) ----------

commands.add({
  id: 'recording.action',
  label: 'Run a recording action of the library card and player menus (Share, Edit, Duplicate, Rename, Export, Move to Trash...)',
  params: {
    id: { type: 'string', description: 'the recording id' },
    action: { type: 'string', enum: () => recordingActions.all().map((a) => a.id), description: 'the action, as the menus list it' },
  },
  risk: (args) => ACTION_RISKS[str(args['action'])] ?? 'change',
  run: async (args = {}) => {
    const id = str(args['id'])
    if (!ID.test(id)) throw new Error('id is not a recording id')
    const action = recordingActions.all().find((a) => a.id === str(args['action']))
    if (!action) throw new Error('unknown action')
    const rec = await api.get(id).catch(() => { throw new Error(`no recording ${id}`) })
    if (action.when && !action.when(rec)) throw new Error(`${action.id} does not apply to this recording`)
    await action.run(rec)
    return { action: action.id, recording: id, page: location.hash.slice(1) || '/' }
  },
})

// ---------- the open player ----------

let player: PlayerContext | null = null
let resumeAt: { id: string; ms: number; playing: boolean } | null = null

const playing = (ctx: PlayerContext): boolean => (ctx.video ? !ctx.video.paused : ctx.media().some((m) => !m.paused))

/** Seek, then keep playing or paused as asked (the timeline's seek always plays, as a chapter click does). */
function seekTo(ctx: PlayerContext, ms: number, play: boolean): void {
  ctx.seek(ms)
  if (!play) ctx.pause()
}

/** Kept across an agent's change that redraws the player (app.ts): the new player starts where the old one was, playing or not. */
export function holdPlayerTime(): void {
  if (player && !player.demo) resumeAt = { id: player.rec.id, ms: player.now(), playing: playing(player) }
}

playerLayers.add({
  id: 'agent-player',
  order: 9999,
  demo: true,
  place: 'stage',
  render: (ctx) => {
    player = ctx
    if (resumeAt && resumeAt.id === ctx.rec.id) { const { ms, playing: was } = resumeAt; resumeAt = null; queueMicrotask(() => seekTo(ctx, ms, was)) }
    ctx.signal.addEventListener('abort', () => { if (player === ctx) player = null })
    return null
  },
})

const needPlayer = (): string | undefined => (player ? undefined : 'no recording or demo is open in the player (nav.go page recording)')
const open = (): PlayerContext => { if (!player) throw new Error('no player is open'); return player }

commands.add({ id: 'player.play', label: 'Player: play', risk: 'read', unavailable: needPlayer, run: () => { open().play(); return { atMs: Math.round(open().now()) } } })
commands.add({ id: 'player.pause', label: 'Player: pause', risk: 'read', unavailable: needPlayer, run: () => { open().pause(); return { atMs: Math.round(open().now()) } } })
commands.add({
  id: 'player.seek',
  label: 'Player: go to a moment',
  risk: 'read',
  unavailable: needPlayer,
  params: {
    ms: { type: 'number', min: 0, description: 'milliseconds from the start' },
    play: { type: 'boolean', optional: true, description: 'play from there (default: keep playing or paused as now)' },
  },
  run: (args = {}) => {
    const ctx = open()
    seekTo(ctx, Number(args['ms']), typeof args['play'] === 'boolean' ? args['play'] : playing(ctx))
    return { atMs: Math.round(ctx.now()), playing: playing(ctx) }
  },
})
commands.add({
  id: 'player.panel',
  label: 'Player: show a side panel (Chapters, Transcript, Comments, Tasks, Buttons, Insights, Zoom, Voice-over, Keys...)',
  risk: 'read',
  unavailable: needPlayer,
  params: { panel: { type: 'string', enum: () => [...document.querySelectorAll<HTMLElement>('[data-player-tab]')].map((b) => b.dataset['playerTab'] ?? ''), description: 'the panel id' } },
  run: (args = {}) => {
    const tab = [...document.querySelectorAll<HTMLElement>('[data-player-tab]')].find((b) => b.dataset['playerTab'] === str(args['panel']))
    if (!tab) throw new Error('no such panel in this player')
    tab.click()
    return { panel: str(args['panel']) }
  },
})

// ---------- Preferences ----------

const BUILT_IN = ['appearance', 'recording', 'guests', 'library', 'agents', 'about']

commands.add({
  id: 'settings.open',
  label: 'Open Preferences at a section',
  risk: 'read',
  params: { section: { type: 'string', optional: true, enum: () => [...BUILT_IN, ...settingsSections.all().map((s) => s.id)], description: 'the section (default appearance)' } },
  run: (args = {}) => { openSettings(str(args['section']) || 'appearance'); return { section: str(args['section']) || 'appearance' } },
})

/**
 * Any control of a Preferences page, by its data attribute: `name` or `name=value` without the `data-` prefix, as
 * settings.controls lists them (for example `studio-setting=check-in` or `theme-set=dark`). The agent's own consent
 * (Outside agents) is the person's to choose and is never offered. A button that is not a pressed-or-not choice may
 * remove or send something, so pressing one asks the person.
 */
const NEVER = /^(outside-|consent|agents?-|dock-|relay-|profiles?-|privacy|polic|roles?-|people-|sso-|tunnel-|guests?-)/
/**
 * Preferences sections an agent can neither read nor set: who may act, credentials, and what reaches outside this
 * computer are the person's to change, in the window (a section may also be shown inside the open page).
 */
const SEALED = new Set(['agents', 'relay', 'profiles', 'people', 'roles', 'policies', 'privacy-security', 'sso', 'viewer-signin', 'public-link', 'guests', 'phone', 'extension', 'integrations', 'mail'])
const SEALED_SAYS = 'That part of Preferences decides who may act, holds credentials or reaches outside this computer; it is the person\'s to change, in the window'
const sealed = (el: Element): boolean => SEALED.has(el.closest<HTMLElement>('[data-settings-page]')?.dataset['settingsPage'] ?? '')
const CONTROLS = 'input, select, textarea, button'

function settingsPage(section: string): HTMLElement {
  if (SEALED.has(section)) throw new Error(SEALED_SAYS)
  const page = [...document.querySelectorAll<HTMLElement>('[data-settings-page]')].find((p) => p.dataset['settingsPage'] === section)
  if (!page) throw new Error(`no Preferences section ${section}`)
  return page
}

function keyOf(el: Element): string | undefined {
  const attr = [...el.attributes].find((a) => a.name.startsWith('data-'))
  if (!attr) return undefined
  const name = attr.name.slice(5)
  return attr.value ? `${name}=${attr.value}` : name
}

/** The one control under root that key names (settings.controls and view.controls list them). */
function controlIn(root: HTMLElement, where: string, key: string, lister: string): HTMLElement {
  if (NEVER.test(key)) throw new Error('Outside agents is the person\'s own choice; ask them to change it in Preferences, Agents')
  const all = [...root.querySelectorAll<HTMLElement>(CONTROLS)].filter((el) => keyOf(el) === key)
  if (all.some(sealed)) throw new Error(SEALED_SAYS)
  if (all.length !== 1) throw new Error(all.length ? `${key} names ${all.length} controls in ${where}` : `no control ${key} in ${where}; ${lister} lists them`)
  return all[0]!
}

const control = (section: string, key: string): HTMLElement => controlIn(settingsPage(section), section, key, 'settings.controls')

/** Every control under root that has a data attribute: its key, kind, label and current value (never a password). */
function listControls(root: HTMLElement): Record<string, unknown>[] {
  return [...root.querySelectorAll<HTMLElement>(CONTROLS)].flatMap((el) => {
    const key = keyOf(el)
    if (!key || NEVER.test(key) || sealed(el)) return []
    const row = el.closest('.settings-row')?.querySelector('.settings-label strong')?.textContent ?? el.getAttribute('aria-label') ?? el.getAttribute('title') ?? (el.tagName === 'BUTTON' ? el.textContent : '') ?? ''
    const input = el as HTMLInputElement
    const kind = el.tagName === 'INPUT' ? input.type : el.tagName.toLowerCase()
    const value = kind === 'checkbox' || kind === 'radio' ? { checked: input.checked }
      : kind === 'password' ? { set: input.value !== '' }
      : kind === 'file' ? {}
      : el.tagName === 'BUTTON' ? (el.hasAttribute('aria-pressed') ? { pressed: el.getAttribute('aria-pressed') === 'true' } : {})
      : el.tagName === 'SELECT' ? { value: input.value, options: [...(el as HTMLSelectElement).options].filter((o) => !o.disabled).map((o) => o.value).slice(0, 40) }
      : { value: String(input.value).slice(0, 200) }
    return [{ control: key, kind, label: row.trim().replace(/\s+/g, ' ').slice(0, 80), ...value, ...((el as HTMLButtonElement).disabled ? { disabled: true } : {}) }]
  })
}

/** Sets a field or select, ticks a checkbox or presses a button, as a person's edit does. */
function setControl(el: HTMLElement, key: string, args: Record<string, unknown>): void {
  if ((el as HTMLButtonElement).disabled) throw new Error(`${key} is turned off now`)
  const input = el as HTMLInputElement
  if (el.tagName === 'BUTTON') el.click()
  else if (input.type === 'file') throw new Error('a file picker needs the person; use formrec_import or formrec_library_import')
  else if (input.type === 'checkbox' || input.type === 'radio') {
    if (typeof args['checked'] !== 'boolean') throw new Error('give checked for a checkbox')
    if (input.checked !== args['checked']) input.click()
  } else {
    if (typeof args['value'] !== 'string') throw new Error('give value for this control')
    input.value = args['value']
    if (input.value !== args['value']) throw new Error(`${args['value']} is not a value this control takes`)
    el.dispatchEvent(new Event('input', { bubbles: true }))
    el.dispatchEvent(new Event('change', { bubbles: true }))
  }
}

/** Fields, pressed-or-not choices, tabs and Save buttons change settings; any other button may remove or send. */
const isChoice = (el: HTMLElement): boolean =>
  el.tagName !== 'BUTTON' || el.hasAttribute('aria-pressed') || el.getAttribute('role') === 'tab' || /(^|-)save(-|=|$)/.test(keyOf(el)?.split('=')[0] ?? '')

const sectionIds = (): string[] => [...document.querySelectorAll<HTMLElement>('[data-settings-page]')].map((p) => p.dataset['settingsPage'] ?? '').filter((id) => !SEALED.has(id))

commands.add({
  id: 'settings.controls',
  label: 'Preferences: the controls of a section, with their current values',
  risk: 'read',
  params: { section: { type: 'string', enum: sectionIds, description: 'the section' } },
  run: (args = {}) => ({ section: str(args['section']), controls: listControls(settingsPage(str(args['section']))) }),
})

commands.add({
  id: 'settings.set',
  label: 'Preferences: set or press one control of a section (settings.controls lists them)',
  params: {
    section: { type: 'string', enum: sectionIds, description: 'the section' },
    control: { type: 'string', description: 'the control, as settings.controls names it' },
    value: { type: 'string', optional: true, description: 'for a text, number or select control' },
    checked: { type: 'boolean', optional: true, description: 'for a checkbox' },
  },
  risk: (args) => {
    // Refused before anyone is asked (the bridge describes a command, with its risk, before it asks).
    if (NEVER.test(str(args['control']))) throw new Error('Outside agents is the person\'s own choice; ask them to change it in Preferences, Agents')
    if (SEALED.has(str(args['section']))) throw new Error(SEALED_SAYS)
    try { return isChoice(control(str(args['section']), str(args['control']))) ? 'change' : 'destructive' } catch { return 'destructive' }
  },
  run: (args = {}) => {
    openSettings(str(args['section']))
    setControl(control(str(args['section']), str(args['control'])), str(args['control']), args)
    return { section: str(args['section']), control: str(args['control']) }
  },
})

// ---------- any control of the open page (studio panels, devices, live, library filters, editors) ----------

const viewRoot = (): HTMLElement => {
  const view = document.getElementById('view')
  if (!view) throw new Error('no page is open')
  return view
}
const inStudio = (): boolean => /^#\/record/.test(location.hash)

commands.add({
  id: 'view.controls',
  label: 'The open page\'s controls (studio panels and devices, live, library filters, the editors...), with their values',
  risk: 'read',
  params: { query: { type: 'string', optional: true, description: 'words that must all be in the control or its label' } },
  run: (args = {}) => {
    const words = str(args['query']).toLowerCase().split(/\s+/).filter(Boolean)
    const all = listControls(viewRoot()).filter((c) => words.every((w) => `${String(c['control'])} ${String(c['label'])}`.toLowerCase().includes(w)))
    return { page: location.hash.slice(1) || '/', count: all.length, controls: all.slice(0, 150), ...(all.length > 150 ? { more: all.length - 150 } : {}) }
  },
})

commands.add({
  id: 'view.set',
  label: 'Set or press one control of the open page (view.controls lists them); prefer a named command when there is one',
  params: {
    control: { type: 'string', description: 'the control, as view.controls names it' },
    value: { type: 'string', optional: true, description: 'for a text, number or select control' },
    checked: { type: 'boolean', optional: true, description: 'for a checkbox' },
  },
  // In the studio any control may choose or turn on a camera, microphone or screen; elsewhere a button that is not a
  // choice or a Save may remove or send something. Both ask the person.
  risk: (args) => {
    if (NEVER.test(str(args['control']))) throw new Error('Outside agents is the person\'s own choice; ask them to change it in Preferences, Agents')
    if ([...viewRoot().querySelectorAll<HTMLElement>(CONTROLS)].some((el) => keyOf(el) === str(args['control']) && sealed(el))) throw new Error(SEALED_SAYS)
    if (inStudio()) return 'privacy'
    try { return isChoice(controlIn(viewRoot(), 'this page', str(args['control']), 'view.controls')) ? 'change' : 'destructive' } catch { return 'destructive' }
  },
  run: (args = {}) => {
    setControl(controlIn(viewRoot(), 'this page', str(args['control']), 'view.controls'), str(args['control']), args)
    return { page: location.hash.slice(1) || '/', control: str(args['control']) }
  },
})

const THEMES = THEME_IDS
const MODES = ['screen', 'camera', 'audio'] as const
const QUALITIES = ['720p', '1080p', '1440p', '2160p'] as const

function prefs(): Record<string, unknown> {
  const s = loadSettings()
  return {
    theme: themeMode(), defaultMode: defaultMode(), countdownS: s.countdownS, limitMin: s.limitMin, checkIn: s.checkInMs > 0,
    hideControls: s.hideControls, quality: s.quality, dock: document.documentElement.getAttribute('data-ft-dock') === 'open',
    ...(canChooseTitlebar() ? { desktopTitlebar: titlebarKind() === 'desktop' } : {}),
  }
}

commands.add({ id: 'prefs.get', label: 'Read the window\'s own settings (theme, default mode, studio countdown and limits, dock)', risk: 'read', run: () => prefs() })
commands.add({
  id: 'prefs.set',
  label: 'Change the window\'s own settings; give only what changes',
  params: {
    theme: { type: 'string', optional: true, enum: THEMES },
    defaultMode: { type: 'string', optional: true, enum: MODES, description: 'what New recording opens' },
    countdownS: { type: 'number', optional: true, min: 0, max: 10, description: 'seconds counted before a take' },
    limitMin: { type: 'number', optional: true, min: 0, max: 1440, description: 'stop a take after this many minutes, 0 for none' },
    checkIn: { type: 'boolean', optional: true, description: 'pause every two hours and ask' },
    hideControls: { type: 'boolean', optional: true, description: 'hide the record bar while recording' },
    quality: { type: 'string', optional: true, enum: QUALITIES },
    dock: { type: 'boolean', optional: true, description: 'show the agent dock' },
    desktopTitlebar: { type: 'boolean', optional: true, description: "Linux app only: the desktop's titlebar, with the menus in a row under it" },
  },
  run: (args = {}) => {
    if (args['theme'] !== undefined) setTheme(str(args['theme']) as ThemeMode)
    if (args['defaultMode'] !== undefined) setDefaultMode(str(args['defaultMode']) as StudioMode)
    const studio: Parameters<typeof saveSettings>[0] = {}
    if (args['countdownS'] !== undefined) studio.countdownS = Number(args['countdownS'])
    if (args['limitMin'] !== undefined) studio.limitMin = Number(args['limitMin'])
    if (args['checkIn'] !== undefined) studio.checkInMs = args['checkIn'] === true ? TWO_HOURS : 0
    if (args['hideControls'] !== undefined) studio.hideControls = args['hideControls'] === true
    if (args['quality'] !== undefined) studio.quality = str(args['quality']) as (typeof QUALITIES)[number]
    if (Object.keys(studio).length) saveSettings(studio)
    if (args['dock'] !== undefined) showDock(args['dock'] === true)
    if (args['desktopTitlebar'] !== undefined && canChooseTitlebar()) void setDesktopTitlebar(args['desktopTitlebar'] === true)
    return prefs()
  },
})

// ---------- the studio's choices ----------

commands.add({
  id: 'studio.configure',
  label: 'Studio: choose the layout, what to capture and the quality (before a take)',
  unavailable: () => (document.querySelector('[data-studio-mode]') ? undefined : 'the studio is not open (nav.go page studio)'),
  params: {
    layout: { type: 'string', optional: true, enum: ['screen', 'screen-only', 'camera', 'audio', 'meeting', 'presentation', 'canvas'], description: 'screen is screen and camera' },
    target: { type: 'string', optional: true, enum: ['monitor', 'window', 'browser', 'current-tab', 'region'] },
    quality: { type: 'string', optional: true, enum: QUALITIES },
  },
  run: (args = {}) => {
    const done: Record<string, string> = {}
    if (args['layout'] !== undefined) {
      const b = document.querySelector<HTMLButtonElement>(`[data-studio-mode] [data-mode="${str(args['layout'])}"]`)
      if (!b || b.disabled) throw new Error('that layout cannot be chosen now (a take may be running)')
      b.click()
      done['layout'] = str(args['layout'])
    }
    for (const [key, attr] of [['target', 'data-studio-target'], ['quality', 'data-studio-quality']] as const) {
      if (args[key] === undefined) continue
      const s = document.querySelector<HTMLSelectElement>(`select[${attr}]`)
      const want = str(args[key])
      const option = s ? [...s.options].find((o) => o.value === want) : undefined
      if (!s || !option || option.disabled || s.disabled) throw new Error(`${key} ${want} cannot be chosen now`)
      s.value = want
      s.dispatchEvent(new Event('change', { bubbles: true }))
      done[key] = want
    }
    return done
  },
})

// ---------- the menu bar's own rows ----------

function rows(items: readonly MenuItem[]): MenuItem[] {
  return items.flatMap((i) => (isSub(i) ? rows(i.items) : [i]))
}

for (const menu of MENUS) {
  const items = typeof menu.items === 'function' ? menu.items() : menu.items
  for (const item of rows(items)) {
    if (!isCommand(item) || !item.act || commands.all().some((c) => c.id === item.id)) continue
    const act = item.act
    commands.add({
      id: item.id,
      label: `${menu.label}: ${item.label.replace(/\.\.\.$/, '')}`,
      risk: item.id === 'view.reload' || item.id.startsWith('view.theme-') ? 'change' : 'read',
      unavailable: () => (item.when && !item.when() ? 'not in this window' : item.enabled && !item.enabled() ? 'not available on this page' : undefined),
      run: () => { act(); return { page: location.hash.slice(1) || '/' } },
    })
  }
}
