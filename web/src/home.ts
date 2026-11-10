import { api } from './api.js'
import { DEMOS, demoFile } from './demos.js'
import { clock, h } from './dom.js'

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

const START = [
  { mode: 'screen', title: 'Screen recording', line: 'Screen, camera and microphone, each on its own track.', icon: glyph([['rect', { x: '3', y: '4', width: '18', height: '12', rx: '2' }], ['path', { d: 'M8 20h8M12 16v4' }], ['circle', { cx: '12', cy: '10', r: '2.5' }]]) },
  { mode: 'camera', title: 'Camera and microphone', line: 'A talking head, a corporate message or an interview.', icon: glyph([['rect', { x: '3', y: '6', width: '13', height: '12', rx: '2' }], ['path', { d: 'M16 10l5-3v10l-5-3z' }]]) },
  { mode: 'audio', title: 'Audio only', line: 'A podcast: every microphone, and guests on this network.', icon: glyph([['rect', { x: '9', y: '3', width: '6', height: '11', rx: '3' }], ['path', { d: 'M5 11a7 7 0 0 0 14 0M12 18v3' }]]) },
]

export function homeView(): HTMLElement {
  const recent = h('div', { class: 'cards recent' })
  void api.list().then((all) => {
    const cards = all.slice(0, 6).map((f) =>
      h('a', { class: 'card', href: `#/f/${f.id}` },
        h('strong', {}, f.title),
        h('div', { class: 'muted' }, `${new Date(f.createdAt).toLocaleString()} . ${clock(f.durationMs)} . ${f.chapters.length} chapters`),
        h('span', { class: 'tag' }, f.source === 'agent' ? 'made by an agent' : 'recorded'),
      ),
    )
    recent.replaceChildren(...(cards.length > 0 ? cards : [h('p', { class: 'muted' }, 'No recordings yet. Start one above, or open a demo.')]))
  }, (error: unknown) => recent.replaceChildren(h('p', { class: 'error' }, (error as Error).message)))
  return h('section', { class: 'home' },
    h('div', {},
      h('h1', {}, 'Home'),
      h('h2', {}, 'Start'),
      h('div', { class: 'start' }, ...START.map((s) =>
        h('a', { class: 'start-card', href: `#/record?mode=${s.mode}`, 'data-start': s.mode }, s.icon, h('strong', {}, s.title), h('span', { class: 'muted' }, s.line)),
      )),
    ),
    h('div', {},
      h('h2', {}, 'Demos'),
      h('div', { class: 'demo-grid' }, ...DEMOS.map((d) =>
        h('a', { class: 'demo-card', href: `#/demo/${d.id}`, 'data-demo-open': d.id },
          h('img', { src: demoFile(d.id, 'poster.png'), alt: '', width: '640', height: '360', loading: 'lazy' }),
          h('span', { class: 'demo-text' }, h('strong', {}, d.title), h('span', { class: 'muted' }, d.line)),
        ),
      )),
    ),
    h('div', {},
      h('div', { class: 'row' }, h('h2', {}, 'Recent recordings'), h('a', { href: '#/library', class: 'push' }, 'Open the library')),
      recent,
    ),
  )
}
