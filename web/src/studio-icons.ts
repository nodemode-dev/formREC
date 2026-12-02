/** Icons the studio adds beyond view-kit's: inline currentColor SVG on a 24 px grid, built with createElementNS. */
const SVG = 'http://www.w3.org/2000/svg'

const SHAPES: Record<string, [string, Record<string, string>][]> = {
  restart: [['path', { d: 'M4 12a8 8 0 1 0 2.4-5.7L4 8.5M4 4v4.5h4.5' }]],
  cancel: [['circle', { cx: '12', cy: '12', r: '8.5' }], ['path', { d: 'M9 9l6 6M15 9l-6 6' }]],
  rewind: [['path', { d: 'M11 7l-6 5 6 5zM19 7l-6 5 6 5z' }]],
  shot: [['path', { d: 'M4 8h3l1.5-2h7L17 8h3v11H4z' }], ['circle', { cx: '12', cy: '13', r: '3.5' }]],
  notes: [['rect', { x: '5', y: '3.5', width: '14', height: '17', rx: '2' }], ['path', { d: 'M8.5 8h7M8.5 12h7M8.5 16h4' }]],
  meeting: [['rect', { x: '3', y: '5', width: '18', height: '12', rx: '2' }], ['circle', { cx: '9', cy: '11', r: '2' }], ['circle', { cx: '15', cy: '11', r: '2' }], ['path', { d: 'M8 20h8' }]],
  slides: [['rect', { x: '3', y: '4', width: '18', height: '12', rx: '1.5' }], ['path', { d: 'M12 16v4M8 20h8M7 8h6M7 11h4' }]],
  canvas: [['rect', { x: '3', y: '4', width: '18', height: '16', rx: '2' }], ['path', { d: 'M3 15l5-4 4 3 3-2 6 4' }], ['circle', { cx: '15.5', cy: '8.5', r: '1.5' }]],
  region: [['path', { d: 'M4 8V4h4M16 4h4v4M20 16v4h-4M8 20H4v-4' }], ['rect', { x: '8', y: '8', width: '8', height: '8', rx: '1' }]],
  camoff: [['rect', { x: '3', y: '6', width: '13', height: '12', rx: '2' }], ['path', { d: 'M16 10l5-3v10l-5-3zM3 3l18 18' }]],
  recover: [['path', { d: 'M12 4v9M8 9l4 4 4-4M5 15v3a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2v-3' }]],
  next: [['path', { d: 'M9 6l6 6-6 6' }]],
  prev: [['path', { d: 'M15 6l-6 6 6 6' }]],
  keyboard: [['rect', { x: '3', y: '6', width: '18', height: '12', rx: '2' }], ['path', { d: 'M7 10h.01M11 10h.01M15 10h.01M7 14h10' }]],
  displays: [['rect', { x: '6', y: '3.5', width: '15', height: '10', rx: '1.5' }], ['path', { d: 'M3 8.5v8a1.5 1.5 0 0 0 1.5 1.5H15M9 21h6M12 18v3' }]],
  phone: [['rect', { x: '7', y: '2.5', width: '10', height: '19', rx: '2' }], ['path', { d: 'M11 18.5h2' }]],
  broadcast: [['circle', { cx: '12', cy: '12', r: '2' }], ['path', { d: 'M8.2 15.8a5.4 5.4 0 0 1 0-7.6M15.8 8.2a5.4 5.4 0 0 1 0 7.6M5.4 18.6a9.3 9.3 0 0 1 0-13.2M18.6 5.4a9.3 9.3 0 0 1 0 13.2' }]],
  moon: [['path', { d: 'M20 14.5A8 8 0 0 1 9.5 4a8 8 0 1 0 10.5 10.5z' }]],
  layers: [['path', { d: 'M12 3l9 5-9 5-9-5z' }], ['path', { d: 'M3 12.5l9 5 9-5M3 16.5l9 5 9-5' }]],
  voice: [['path', { d: 'M4 10v4M8 7v10M12 4v16M16 8v8M20 11v2' }]],
  sliders: [['path', { d: 'M5 4v6M5 14v6M12 4v3M12 11v9M19 4v9M19 17v3' }], ['path', { d: 'M3 12h4M10 9h4M17 15h4' }]],
}

export type StudioIcon = keyof typeof SHAPES

export function sicon(name: StudioIcon, size = 16): SVGSVGElement {
  const svg = document.createElementNS(SVG, 'svg')
  const attrs = { viewBox: '0 0 24 24', width: String(size), height: String(size), fill: 'none', stroke: 'currentColor', 'stroke-width': '1.7', 'stroke-linecap': 'round', 'stroke-linejoin': 'round', 'aria-hidden': 'true', class: 'rv-icon' }
  for (const [k, v] of Object.entries(attrs)) svg.setAttribute(k, v)
  for (const [tag, shape] of SHAPES[name] ?? []) {
    const el = document.createElementNS(SVG, tag)
    for (const [k, v] of Object.entries(shape)) el.setAttribute(k, v)
    svg.append(el)
  }
  return svg
}
