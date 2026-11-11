/** The desktop windows' inline currentColor icons (the toolbar's glyphs view-kit does not have). */
const SVG = 'http://www.w3.org/2000/svg'

const SHAPES: Record<string, [string, Record<string, string>][]> = {
  pause: [['path', { d: 'M9 6v12M15 6v12' }]],
  resume: [['path', { d: 'M8 5.5v13l10-6.5z', fill: 'currentColor' }]],
  stop: [['rect', { x: '6.5', y: '6.5', width: '11', height: '11', rx: '1.5', fill: 'currentColor', stroke: 'none' }]],
  restart: [['path', { d: 'M4 12a8 8 0 1 0 2.4-5.7M4 4v4h4' }]],
  cancel: [['path', { d: 'M6 6l12 12M18 6L6 18' }]],
  draw: [['path', { d: 'M4 20h4L19 9l-4-4L4 16z' }]],
  confetti: [['path', { d: 'M4 20l5-13 8 8z' }], ['path', { d: 'M14 4v2M19 5l-1.5 1.5M20 10h-2' }]],
  grip: [['circle', { cx: '9', cy: '7', r: '1', fill: 'currentColor', stroke: 'none' }], ['circle', { cx: '15', cy: '7', r: '1', fill: 'currentColor', stroke: 'none' }], ['circle', { cx: '9', cy: '12', r: '1', fill: 'currentColor', stroke: 'none' }], ['circle', { cx: '15', cy: '12', r: '1', fill: 'currentColor', stroke: 'none' }], ['circle', { cx: '9', cy: '17', r: '1', fill: 'currentColor', stroke: 'none' }], ['circle', { cx: '15', cy: '17', r: '1', fill: 'currentColor', stroke: 'none' }]],
  desktop: [['rect', { x: '3', y: '4', width: '18', height: '12', rx: '2' }], ['path', { d: 'M8 20h8M12 16v4' }]],
}

export function glyph(name: keyof typeof SHAPES, size = 16): SVGSVGElement {
  const svg = document.createElementNS(SVG, 'svg')
  const attrs = { viewBox: '0 0 24 24', width: String(size), height: String(size), fill: 'none', stroke: 'currentColor', 'stroke-width': '1.8', 'stroke-linecap': 'round', 'stroke-linejoin': 'round', 'aria-hidden': 'true' }
  for (const [k, v] of Object.entries(attrs)) svg.setAttribute(k, v)
  for (const [tag, shape] of SHAPES[name] ?? []) {
    const el = document.createElementNS(SVG, tag)
    for (const [k, v] of Object.entries(shape)) el.setAttribute(k, v)
    svg.append(el)
  }
  return svg
}
