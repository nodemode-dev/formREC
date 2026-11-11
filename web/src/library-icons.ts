/** The library's own icons (view-kit has the shared ones): inline currentColor SVG on a 24 px grid. */
const SVG = 'http://www.w3.org/2000/svg'

const SHAPES: Record<string, [string, Record<string, string>][]> = {
  folder: [['path', { d: 'M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z' }]],
  tag: [['path', { d: 'M3 12V4h8l10 10-8 8z' }], ['circle', { cx: '7.5', cy: '8.5', r: '1.2' }]],
  archive: [['rect', { x: '3', y: '4', width: '18', height: '5', rx: '1' }], ['path', { d: 'M5 9v10h14V9M10 13h4' }]],
  upload: [['path', { d: 'M12 16V5M7 10l5-5 5 5M5 20h14' }]],
  search: [['circle', { cx: '11', cy: '11', r: '6.5' }], ['path', { d: 'M16 16l4.5 4.5' }]],
  space: [['circle', { cx: '12', cy: '12', r: '8.5' }], ['path', { d: 'M3.5 12h17M12 3.5c2.5 2.5 2.5 14.5 0 17M12 3.5c-2.5 2.5-2.5 14.5 0 17' }]],
  playlist: [['path', { d: 'M4 6h11M4 11h11M4 16h7' }], ['path', { d: 'M16 14v6l5-3z', fill: 'currentColor' }]],
  history: [['path', { d: 'M4 12a8 8 0 1 0 2.5-5.8L4 8.5M4 4v4.5h4.5M12 8v4l3 2' }]],
  videos: [['rect', { x: '3', y: '5', width: '18', height: '14', rx: '2' }], ['path', { d: 'M10 9.5v5l4.5-2.5z', fill: 'currentColor' }]],
  inbox: [['path', { d: 'M3 13l3-8h12l3 8v6H3zM3 13h5l1 2h6l1-2h5' }]],
  bell: [['path', { d: 'M6 16V11a6 6 0 0 1 12 0v5l2 2H4zM10 20h4' }]],
  plus: [['path', { d: 'M12 5v14M5 12h14' }]],
  keys: [['rect', { x: '3', y: '6', width: '18', height: '12', rx: '2' }], ['path', { d: 'M7 10h.01M11 10h.01M15 10h.01M7 14h10' }]],
  select: [['rect', { x: '4', y: '4', width: '16', height: '16', rx: '3' }], ['path', { d: 'M8 12l3 3 5-6' }]],
  close: [['path', { d: 'M6 6l12 12M18 6L6 18' }]],
  restore: [['path', { d: 'M4 12a8 8 0 1 0 2.5-5.8L4 8.5M4 4v4.5h4.5' }]],
  export: [['path', { d: 'M12 4v11M7 9l5-5 5 5M5 14v5h14v-5' }]],
}

export type LibIcon = keyof typeof SHAPES

export function libIcon(name: LibIcon, size = 16): SVGSVGElement {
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
