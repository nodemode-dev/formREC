/**
 * Small building blocks the working views share (studio, library, player,
 * guest page): inline currentColor icons, panels with a family group head,
 * labelled fields, a switch and a segmented control. Styles in views.css.
 */
import { h } from './dom.js'

const SVG = 'http://www.w3.org/2000/svg'

/** Icon shapes on a 24 px grid, stroked with currentColor. */
const ICONS: Record<string, [string, Record<string, string>][]> = {
  screen: [['rect', { x: '3', y: '4', width: '18', height: '12', rx: '2' }], ['path', { d: 'M8 20h8M12 16v4' }]],
  camera: [['rect', { x: '3', y: '6', width: '13', height: '12', rx: '2' }], ['path', { d: 'M16 10l5-3v10l-5-3z' }]],
  mic: [['rect', { x: '9', y: '3', width: '6', height: '11', rx: '3' }], ['path', { d: 'M5 11a7 7 0 0 0 14 0M12 18v3' }]],
  record: [['circle', { cx: '12', cy: '12', r: '6', fill: 'currentColor', stroke: 'none' }]],
  pause: [['path', { d: 'M9 6v12M15 6v12' }]],
  play: [['path', { d: 'M8 5.5v13l10-6.5z', fill: 'currentColor' }]],
  stop: [['rect', { x: '6.5', y: '6.5', width: '11', height: '11', rx: '1.5', fill: 'currentColor', stroke: 'none' }]],
  save: [['path', { d: 'M5 12.5l4.5 4.5L19 7.5' }]],
  ready: [['circle', { cx: '12', cy: '12', r: '8' }], ['circle', { cx: '12', cy: '12', r: '3' }]],
  flag: [['path', { d: 'M6 21V4M6 4h11l-2 4 2 4H6' }]],
  users: [['circle', { cx: '9', cy: '8', r: '3.2' }], ['path', { d: 'M3 19a6 6 0 0 1 12 0M16 4.5a3 3 0 0 1 0 6M18 19a6 6 0 0 0-2.5-4.9' }]],
  link: [['path', { d: 'M10 14a4 4 0 0 0 5.7 0l3-3a4 4 0 0 0-5.7-5.7l-1 1M14 10a4 4 0 0 0-5.7 0l-3 3a4 4 0 0 0 5.7 5.7l1-1' }]],
  refresh: [['path', { d: 'M20 11a8 8 0 0 0-14.5-4.5L4 8M4 4v4h4M4 13a8 8 0 0 0 14.5 4.5L20 16M20 20v-4h-4' }]],
  film: [['rect', { x: '3', y: '4', width: '18', height: '16', rx: '2' }], ['path', { d: 'M7 4v16M17 4v16M3 9h4M3 15h4M17 9h4M17 15h4' }]],
  agent: [['rect', { x: '5', y: '8', width: '14', height: '11', rx: '3' }], ['path', { d: 'M12 4v4M9 13h.01M15 13h.01M9 16h6' }]],
  person: [['circle', { cx: '12', cy: '8', r: '3.5' }], ['path', { d: 'M5 20a7 7 0 0 1 14 0' }]],
  chapters: [['path', { d: 'M9 6h11M9 12h11M9 18h11' }], ['circle', { cx: '4.5', cy: '6', r: '1' }], ['circle', { cx: '4.5', cy: '12', r: '1' }], ['circle', { cx: '4.5', cy: '18', r: '1' }]],
  clock: [['circle', { cx: '12', cy: '12', r: '8.5' }], ['path', { d: 'M12 7.5V12l3 2' }]],
  code: [['path', { d: 'M9 7l-5 5 5 5M15 7l5 5-5 5' }]],
  external: [['path', { d: 'M14 4h6v6M20 4l-9 9M18 14v5a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h5' }]],
  editor: [['path', { d: 'M4 20h4L19 9l-4-4L4 16z' }]],
  trash: [['path', { d: 'M4 7h16M10 11v6M14 11v6M6 7l1 13h10l1-13M9 7V4h6v3' }]],
  scissors: [['circle', { cx: '6', cy: '6', r: '2.5' }], ['circle', { cx: '6', cy: '18', r: '2.5' }], ['path', { d: 'M8 7.5L20 18M8 16.5L20 6' }]],
  download: [['path', { d: 'M12 4v11M7 10l5 5 5-5M5 20h14' }]],
  check: [['path', { d: 'M5 12.5l4.5 4.5L19 7.5' }]],
  warn: [['path', { d: 'M12 4l9 16H3z' }], ['path', { d: 'M12 10v4M12 17h.01' }]],
  route: [['circle', { cx: '6', cy: '18', r: '2' }], ['circle', { cx: '18', cy: '6', r: '2' }], ['path', { d: 'M8 18h6a3 3 0 0 0 0-6h-4a3 3 0 0 1 0-6h6' }]],
  wave: [['path', { d: 'M3 12h2M7 8v8M11 5v14M15 9v6M19 7v10M21 12h0' }]],
  sort: [['path', { d: 'M7 4v16M4 17l3 3 3-3M17 20V4M14 7l3-3 3 3' }]],
  back: [['path', { d: 'M15 6l-6 6 6 6' }]],
  chevron: [['path', { d: 'M6 9l6 6 6-6' }]],
  shield: [['path', { d: 'M12 3l7 3v6c0 4.5-3 7.5-7 9-4-1.5-7-4.5-7-9V6z' }]],
  more: [['circle', { cx: '6', cy: '12', r: '1.3', fill: 'currentColor', stroke: 'none' }], ['circle', { cx: '12', cy: '12', r: '1.3', fill: 'currentColor', stroke: 'none' }], ['circle', { cx: '18', cy: '12', r: '1.3', fill: 'currentColor', stroke: 'none' }]],
  // The player's control bar (player-controls.ts).
  volume: [['path', { d: 'M4 9.5h3.5L12 5.5v13l-4.5-4H4z', fill: 'currentColor' }], ['path', { d: 'M15.5 9a4 4 0 0 1 0 6M18 6.5a7.5 7.5 0 0 1 0 11' }]],
  muted: [['path', { d: 'M4 9.5h3.5L12 5.5v13l-4.5-4H4z', fill: 'currentColor' }], ['path', { d: 'M16 9.5l5 5M21 9.5l-5 5' }]],
  pip: [['rect', { x: '3', y: '5', width: '18', height: '14', rx: '2' }], ['rect', { x: '12', y: '11.5', width: '7', height: '5.5', rx: '1', fill: 'currentColor', stroke: 'none' }]],
  fullscreen: [['path', { d: 'M4 9V4h5M15 4h5v5M20 15v5h-5M9 20H4v-5' }]],
  unfullscreen: [['path', { d: 'M9 4v5H4M20 9h-5V4M15 20v-5h5M4 15h5v5' }]],
  theatre: [['rect', { x: '3', y: '6', width: '18', height: '12', rx: '1.5' }]],
}

export type IconName = keyof typeof ICONS

/** An inline currentColor icon, hidden from assistive technology. */
export function icon(name: IconName, size = 16): SVGSVGElement {
  const svg = document.createElementNS(SVG, 'svg')
  const attrs = { viewBox: '0 0 24 24', width: String(size), height: String(size), fill: 'none', stroke: 'currentColor', 'stroke-width': '1.7', 'stroke-linecap': 'round', 'stroke-linejoin': 'round', 'aria-hidden': 'true', class: 'rv-icon' }
  for (const [k, v] of Object.entries(attrs)) svg.setAttribute(k, v)
  for (const [tag, shape] of ICONS[name] ?? []) {
    const el = document.createElementNS(SVG, tag)
    for (const [k, v] of Object.entries(shape)) el.setAttribute(k, v)
    svg.append(el)
  }
  return svg
}

/** A button with an icon before its label; the label is the accessible name. */
export function button(label: string, name: IconName | undefined, attrs: Record<string, string | boolean | ((e: Event) => void) | undefined> = {}): HTMLButtonElement {
  const el = h('button', { type: 'button', ...attrs }) as HTMLButtonElement
  if (name) el.append(icon(name))
  el.append(h('span', { class: 'rv-label' }, label))
  return el
}

/** Set a button's label without touching its icon. */
export function relabel(el: HTMLButtonElement, label: string): void {
  const slot = el.querySelector('.rv-label')
  if (slot) slot.textContent = label
}

/** A panel with a family group head (icon, uppercase title, optional actions) and a body. */
export function panel(title: string, name: IconName, body: (Node | null)[], attrs: Record<string, string> = {}, actions: (Node | null)[] = []): HTMLElement {
  return h('section', { class: 'rv-panel', ...attrs },
    h('header', { class: 'rv-panel-head' }, icon(name, 14), h('span', { class: 'rv-panel-title' }, title), ...actions),
    h('div', { class: 'rv-panel-body' }, ...body),
  )
}

/** A label over its control. */
export function field(label: string, control: HTMLElement, hint?: string): HTMLElement {
  return h('div', { class: 'rv-field' }, h('label', {}, label), control, hint ? h('p', { class: 'rv-hint' }, hint) : null)
}

/** The family switch: a real checkbox drawn as a track and knob. */
export function toggle(input: HTMLInputElement): HTMLElement {
  input.type = 'checkbox'
  input.classList.add('rv-switch-input')
  return h('span', { class: 'rv-switch' }, input, h('span', { class: 'rv-switch-track', 'aria-hidden': 'true' }, h('span', { class: 'rv-switch-knob' })))
}

/** "1:05" for a short length, "1:02:05" for a long one. */
export function length(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000))
  const hh = Math.floor(s / 3600)
  const mm = Math.floor((s % 3600) / 60)
  const ss = String(s % 60).padStart(2, '0')
  return hh > 0 ? `${hh}:${String(mm).padStart(2, '0')}:${ss}` : `${mm}:${ss}`
}

/** A date as people read it: "10 Nov 2026, 14:05". */
export function when(iso: string): string {
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return ''
  return d.toLocaleString(undefined, { day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' })
}
