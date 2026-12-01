;(() => {
  const root = document.documentElement
  let open = false
  let h = 280
  let w = 440
  let side = 'bottom'
  try {
    const t = JSON.parse(localStorage.getItem('formrec.dock') || '{}') as { open?: unknown; h?: unknown; w?: unknown; side?: unknown }
    open = t.open === true
    if (typeof t.h === 'number' && t.h >= 120 && t.h <= 2000) h = Math.round(t.h)
    if (typeof t.w === 'number' && t.w >= 320 && t.w <= 4000) w = Math.round(t.w)
    if (t.side === 'right') side = 'right'
  } catch {
    open = false
  }
  h = Math.round(Math.max(120, Math.min(innerHeight * 0.7, h)))
  w = Math.round(Math.max(320, Math.min(innerWidth * 0.6, w)))
  root.setAttribute('data-ft-dock', open ? 'open' : 'closed')
  root.setAttribute('data-ft-dock-side', side)
  root.setAttribute('data-ft-dock-h', String(h))
  root.setAttribute('data-ft-dock-w', String(w))
  root.style.setProperty('--ft-dock-size', `${h}px`)
  root.style.setProperty('--ft-dock-wsize', `${w}px`)
})()
