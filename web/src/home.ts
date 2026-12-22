import { api, authHeaders, type Recording } from './api.js'
import { thumb } from './library-poster.js'
import { recentOrder } from './library-model.js'
import { DEMOS, demoFile } from './demos.js'
import { h } from './dom.js'
import { when } from './view-kit.js'
import { themeMode, type ThemeMode } from './theme.js'
import { phoneCard } from './features/phone.js'

const SVG = 'http://www.w3.org/2000/svg'

/** An inline currentColor icon from a list of SVG shapes. */
function glyph(shapes: [string, Record<string, string>][]): SVGSVGElement {
  const svg = document.createElementNS(SVG, 'svg')
  for (const [k, v] of Object.entries({ viewBox: '0 0 24 24', width: '22', height: '22', fill: 'none', stroke: 'currentColor', 'stroke-width': '1.6', 'stroke-linecap': 'round', 'stroke-linejoin': 'round', 'aria-hidden': 'true' })) svg.setAttribute(k, v)
  for (const [tag, attrs] of shapes) {
    const el = document.createElementNS(SVG, tag)
    for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v)
    svg.append(el)
  }
  return svg
}

interface HomeAction { id: string; title: string; line: string; icon: SVGSVGElement; href?: string; settings?: string }

const ACTIONS: HomeAction[] = [
  { id: 'new-recording', href: '#/record', title: 'New recording', line: 'Screen, camera and microphone, each on its own track.', icon: glyph([['circle', { cx: '12', cy: '12', r: '8' }], ['circle', { cx: '12', cy: '12', r: '3.5', fill: 'currentColor' }]]) },
  { id: 'new-walkthrough', settings: 'agents', title: 'New walkthrough', line: 'Connect an agent over MCP; it records the steps and links them to code.', icon: glyph([['rect', { x: '3', y: '4', width: '18', height: '16', rx: '2' }], ['path', { d: 'M7 9l3 3-3 3M13 15h4' }]]) },
  { id: 'go-live', href: '#/record', title: 'Go live', line: 'Stream from the Studio\'s Live panel to RTMP or a live link.', icon: glyph([['circle', { cx: '12', cy: '12', r: '2' }], ['path', { d: 'M8.5 8.5a5 5 0 0 0 0 7M15.5 8.5a5 5 0 0 1 0 7M5.6 5.6a9 9 0 0 0 0 12.8M18.4 5.6a9 9 0 0 1 0 12.8' }]]) },
  { id: 'open-library', href: '#/library', title: 'Open library', line: 'Every take, walkthrough and import on this computer.', icon: glyph([['rect', { x: '3', y: '4', width: '7', height: '7', rx: '1.5' }], ['rect', { x: '14', y: '4', width: '7', height: '7', rx: '1.5' }], ['rect', { x: '3', y: '14', width: '7', height: '7', rx: '1.5' }], ['rect', { x: '14', y: '14', width: '7', height: '7', rx: '1.5' }]]) },
]

function action(a: HomeAction, primary: boolean): HTMLElement {
  const cls = `home-action${primary ? ' is-primary' : ''}`
  const body = [a.icon, h('span', { class: 'home-action-text' }, h('strong', {}, a.title), h('span', {}, a.line))]
  return a.settings
    ? h('button', { class: cls, type: 'button', 'data-home-action': a.id, 'data-settings-open': a.settings }, ...body)
    : h('a', { class: cls, href: a.href ?? '#/', 'data-home-action': a.id }, ...body)
}

const GEAR: [string, Record<string, string>][] = [['path', { fill: 'currentColor', stroke: 'none', d: 'M19.14 12.94c.04-.31.06-.63.06-.94 0-.31-.02-.63-.06-.94l2.03-1.58c.18-.14.23-.41.12-.61l-1.92-3.32c-.12-.22-.37-.29-.59-.22l-2.39.96c-.5-.38-1.03-.7-1.62-.94l-.36-2.54c-.04-.24-.24-.41-.48-.41h-3.84c-.24 0-.43.17-.47.41l-.36 2.54c-.59.24-1.13.57-1.62.94l-2.39-.96c-.22-.08-.47 0-.59.22L2.74 8.87c-.12.21-.08.47.12.61l2.03 1.58c-.04.31-.06.63-.06.94s.02.63.06.94l-2.03 1.58c-.18.14-.23.41-.12.61l1.92 3.32c.12.22.37.29.59.22l2.39-.96c.5.38 1.03.7 1.62.94l.36 2.54c.05.24.24.41.48.41h3.84c.24 0 .44-.17.47-.41l.36-2.54c.59-.24 1.13-.56 1.62-.94l2.39.96c.22.08.47 0 .59-.22l1.92-3.32c.12-.22.07-.47-.12-.61l-2.01-1.58zM12 15.6c-1.98 0-3.6-1.62-3.6-3.6s1.62-3.6 3.6-3.6 3.6 1.62 3.6 3.6-1.62 3.6-3.6 3.6z' }]]

function greeting(): string {
  const hour = new Date().getHours()
  return hour < 12 ? 'Good morning' : hour < 18 ? 'Good afternoon' : 'Good evening'
}

/** Home's settings menu (the family's Home settings, after FormVis): the theme at hand, and each Settings section. */
function settingsMenu(): HTMLElement {
  const mode = themeMode()
  const theme = (set: ThemeMode, label: string): HTMLElement =>
    h('button', { class: 'menu-item', role: 'menuitemradio', type: 'button', 'aria-checked': String(set === mode), 'data-theme-set': set }, label)
  const open = (section: string, label: string): HTMLElement =>
    h('button', { class: 'menu-item', role: 'menuitem', type: 'button', 'data-settings-open': section }, label)
  const icon = glyph(GEAR)
  icon.setAttribute('width', '16')
  icon.setAttribute('height', '16')
  return h('div', { class: 'menu home-menu', 'data-menu': 'home-settings' },
    h('button', { class: 'menu-button btn', type: 'button', 'aria-haspopup': 'menu', 'aria-expanded': 'false', 'data-home-settings': '' }, icon, h('span', {}, 'Preferences')),
    h('div', { class: 'menu-list menu-list-end', role: 'menu', hidden: true },
      h('div', { class: 'menu-label' }, 'Theme'),
      theme('system', 'Match the System'), theme('dark', 'Dark'), theme('light', 'Light'),
      h('div', { class: 'menu-sep', role: 'separator' }),
      open('appearance', 'Preferences...'),
      open('recording', 'General...'),
      open('guests', 'Guests...'),
      open('library', 'Library Folder...'),
      open('agents', 'Connect an Agent...'),
      h('div', { class: 'menu-sep', role: 'separator' }),
      open('about', 'About FormREC'),
    ),
  )
}

function mark(size: number, src: number): HTMLElement[] {
  return ['dark', 'light'].map((tone) => h('img', { class: `mark mark-${tone}`, src: `/brand/mark-${tone}-${src}.png`, width: String(size), height: String(size), alt: '' }))
}

async function getJson<T>(path: string, fallback: T): Promise<T> {
  try {
    const res = await fetch(path, { headers: authHeaders() })
    return res.ok ? ((await res.json()) as T) : fallback
  } catch {
    return fallback
  }
}

function recentCard(f: Recording, poster: number | undefined): HTMLElement {
  return h('a', { class: 'card recent-card', href: `#/f/${f.id}`, 'data-recent': f.id },
    thumb(f, poster),
    h('span', { class: 'recent-body' },
      h('strong', { class: 'recent-title' }, f.title),
      // The length is on the picture; the date, then who made it and the chapters, each on a line that fits.
      h('span', { class: 'muted recent-meta' }, when(f.createdAt)),
      h('span', { class: 'recent-foot' },
        h('span', { class: 'tag' }, f.source === 'agent' ? 'made by an agent' : 'recorded'),
        h('span', { class: 'muted recent-chapters' }, `${f.chapters.length} ${f.chapters.length === 1 ? 'chapter' : 'chapters'}`)),
    ),
  )
}

export function homeView(): HTMLElement {
  const recent = h('div', { class: 'recent', 'data-home-recent': '' })
  void Promise.all([api.list(), getJson<{ items: { id: string; exists?: boolean }[] }>('/api/documents/recent', { items: [] })]).then(async ([all, opened]) => {
    const shown = recentOrder(opened.items, all)
    const { posters } = shown.length > 0
      ? await getJson<{ posters: Record<string, number> }>(`/api/library/posters?ids=${encodeURIComponent(shown.map((r) => r.id).join(','))}`, { posters: {} })
      : { posters: {} as Record<string, number> }
    const cards = shown.map((f) => recentCard(f, posters[f.id]))
    recent.replaceChildren(...(cards.length > 0 ? cards : [h('p', { class: 'muted recent-empty' }, 'No recordings yet. Start one above, or open a demo.')]))
  }, (error: unknown) => recent.replaceChildren(h('p', { class: 'error' }, (error as Error).message)))
  return h('section', { class: 'home' },
    h('div', { class: 'home-head' },
      h('div', {},
        h('h1', { class: 'home-title' }, greeting()),
        h('p', { class: 'home-sub' }, 'Record a screen, a camera or a podcast with every source on its own track, or watch a demo first.'),
      ),
      settingsMenu(),
    ),
    h('div', { class: 'home-hero' },
      h('span', { class: 'hero-mark' }, ...mark(96, 192)),
      h('div', { class: 'hero-text' },
        h('h2', { class: 'hero-title' }, 'Start a recording'),
        h('p', { class: 'muted' }, 'Record any app, website or your whole screen, with camera and microphone on their own tracks. Guests on this network record themselves, and agents record walkthroughs of any website.'),
        h('div', { class: 'hero-tags' }, h('span', { class: 'hero-tag' }, 'Track per source'), h('span', { class: 'hero-tag' }, 'Local network guests'), h('span', { class: 'hero-tag' }, 'Agents over MCP')),
      ),
      h('div', { class: 'hero-actions' }, ...ACTIONS.map((a, i) => action(a, i === 0))),
    ),
    h('section', { class: 'home-section', 'data-home-section': 'phone' }, phoneCard('home')),
    h('section', { class: 'home-section', 'data-home-section': 'demos' },
      h('div', { class: 'home-section-head' }, h('h2', {}, 'Demos'), h('span', { class: 'muted small' }, 'Finished recordings that ship with FormREC. Nothing of yours is changed.')),
      h('div', { class: 'demo-grid' }, ...DEMOS.map((d) =>
        h('a', { class: 'demo-card', href: `#/demo/${d.id}`, 'data-demo-open': d.id },
          h('img', { src: demoFile(d.id, 'poster.png'), alt: '', width: '640', height: '360', loading: 'lazy' }),
          h('span', { class: 'demo-text' }, h('strong', {}, d.title), h('span', { class: 'muted' }, d.line)),
        ),
      )),
    ),
    h('section', { class: 'home-section', 'data-home-section': 'recent' },
      h('div', { class: 'home-section-head' }, h('h2', {}, 'Recent recordings'), h('a', { href: '#/library', class: 'btn btn-ghost', 'data-home-link': 'library' }, 'See all')),
      recent,
    ),
  )
}
