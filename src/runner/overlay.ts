/**
 * The overlay drawn into the page while an agent records: a cursor, a ring
 * around the element being talked about, and a caption bar. It lives in a
 * closed shadow root with pointer-events off, so the page under it behaves
 * exactly as it would for a person.
 */
export const OVERLAY_SCRIPT = String.raw`(() => {
  if (window.__formrec) return
  let host, cursor, ring, caption, note, layer
  const mount = () => {
    if (host && host.isConnected) return true
    if (!document.documentElement) return false
    host = document.createElement('formrec-overlay')
    host.style.cssText = 'position:fixed;inset:0;pointer-events:none;z-index:2147483647'
    const root = host.attachShadow({ mode: 'closed' })
    const css =
      '.c{position:fixed;left:0;top:0;width:22px;height:22px;transform:translate(-100px,-100px);transition:transform var(--t,600ms) cubic-bezier(.2,.7,.2,1)}' +
      '.c svg{filter:drop-shadow(0 1px 2px rgba(0,0,0,.45))}' +
      '.c.press::after{content:"";position:absolute;left:-9px;top:-9px;width:18px;height:18px;border-radius:50%;border:2px solid #2f7bf5;animation:p .45s ease-out}' +
      '@keyframes p{from{transform:scale(.3);opacity:1}to{transform:scale(1.8);opacity:0}}' +
      '.r{position:fixed;border:2px solid #2f7bf5;border-radius:8px;box-shadow:0 0 0 4px rgba(47,123,245,.18);opacity:0;transition:all .25s ease}' +
      '.b{position:fixed;left:50%;bottom:28px;transform:translateX(-50%);max-width:min(860px,86vw);padding:10px 16px;border-radius:10px;background:rgba(14,16,20,.86);color:#eef0f4;font:500 16px/1.45 system-ui,-apple-system,sans-serif;opacity:0;transition:opacity .2s}' +
      '.n{position:fixed;left:50%;top:20px;transform:translateX(-50%);max-width:min(720px,86vw);padding:8px 14px;border-radius:8px;background:#fff;color:#14161a;border:1px solid #c9ced6;box-shadow:0 6px 24px rgba(0,0,0,.25);font:500 14px/1.4 system-ui,-apple-system,sans-serif;opacity:0;transition:opacity .2s}' +
      '.m{position:fixed;display:flex;align-items:center;overflow:hidden;padding:0 8px;box-sizing:border-box;letter-spacing:2px;font:700 14px/1 system-ui,sans-serif;border-radius:3px}'
    // A constructed sheet is not blocked by a page's CSP style-src; a style element is the fallback.
    let styled = false
    try {
      if (root.adoptedStyleSheets !== undefined && typeof CSSStyleSheet === 'function') {
        const sheet = new CSSStyleSheet(); sheet.replaceSync(css); root.adoptedStyleSheets = [sheet]; styled = true
      }
    } catch (e) {}
    if (!styled) { const s = document.createElement('style'); s.textContent = css; root.appendChild(s) }
    const make = (cls) => { const d = document.createElement('div'); d.className = cls; root.appendChild(d); return d }
    ring = make('r'); caption = make('b'); note = make('n'); layer = make('l')
    cursor = make('c')
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg')
    svg.setAttribute('width', '22'); svg.setAttribute('height', '22'); svg.setAttribute('viewBox', '0 0 22 22')
    const p = document.createElementNS('http://www.w3.org/2000/svg', 'path')
    p.setAttribute('d', 'M3 2l14 8-6 1.6L8 18z'); p.setAttribute('fill', '#fff'); p.setAttribute('stroke', '#0e1014')
    p.setAttribute('stroke-width', '1.4'); p.setAttribute('stroke-linejoin', 'round')
    svg.appendChild(p); cursor.appendChild(svg)
    document.documentElement.appendChild(host)
    return true
  }
  // Masks: a box of dots over each field a secret is typed into. It follows the field every frame and goes when the
  // field leaves the page, so the value never shows in the video, whatever type the field is.
  const masks = []
  let noteTimer
  const track = (loop) => {
    for (let i = masks.length - 1; i >= 0; i--) {
      const m = masks[i]
      if (!m.el.isConnected) { m.box.remove(); masks.splice(i, 1); continue }
      const r = m.el.getBoundingClientRect()
      Object.assign(m.box.style, { left: r.left + 'px', top: r.top + 'px', width: r.width + 'px', height: r.height + 'px' })
      const n = Math.min(String(m.el.value || '').length, 64)
      if (m.n !== n) { m.n = n; m.box.textContent = '•'.repeat(n) }
    }
    if (loop !== false && masks.length) requestAnimationFrame(track)
  }
  window.__formrec = {
    cursor(x, y, ms) { if (!mount()) return; cursor.style.setProperty('--t', ms + 'ms'); cursor.style.transform = 'translate(' + x + 'px,' + y + 'px)' },
    press() { if (!mount()) return; cursor.classList.remove('press'); void cursor.offsetWidth; cursor.classList.add('press') },
    ring(r) {
      if (!mount()) return
      if (!r) { ring.style.opacity = '0'; return }
      const pad = 6
      Object.assign(ring.style, { left: (r.x - pad) + 'px', top: (r.y - pad) + 'px', width: (r.width + pad * 2) + 'px', height: (r.height + pad * 2) + 'px', opacity: '1' })
    },
    caption(text) { if (!mount()) return; caption.textContent = text || ''; caption.style.opacity = text ? '1' : '0' },
    note(text, ms) {
      if (!mount()) return
      note.textContent = text || ''; note.style.opacity = text ? '1' : '0'
      clearTimeout(noteTimer); if (text) noteTimer = setTimeout(() => { note.style.opacity = '0' }, ms || 2500)
    },
    rects() {
      // Where the overlay is drawn now (the freshness check leaves these places out of its picture hash).
      if (!host || !host.isConnected) return []
      const out = []
      for (const el of [ring, caption, note, cursor, ...masks.map((m) => m.box)]) {
        if (!el || getComputedStyle(el).opacity === '0') continue
        const r = el.getBoundingClientRect()
        if (r.width > 0 && r.height > 0) out.push({ x: Math.round(r.left) - 8, y: Math.round(r.top) - 8, width: Math.round(r.width) + 16, height: Math.round(r.height) + 16 })
      }
      return out
    },
    pulse() {
      // Chromium sends screencast frames only when something paints; a 1px dot that changes four times a second
      // (invisible: opacity .01/.02) keeps frames coming on a still page, so a missed frame never sticks.
      if (!mount() || layer.pulsing) return
      layer.pulsing = true
      const dot = document.createElement('div')
      dot.style.cssText = 'position:fixed;left:0;top:0;width:1px;height:1px;background:#888;opacity:.01'
      layer.appendChild(dot)
      let on = false
      setInterval(() => { on = !on; dot.style.opacity = on ? '.02' : '.01' }, 250)
    },
    mask(el) {
      if (!mount() || !el || masks.some((m) => m.el === el)) return
      const cs = getComputedStyle(el)
      const bg = cs.backgroundColor && cs.backgroundColor !== 'rgba(0, 0, 0, 0)' ? cs.backgroundColor : '#ffffff'
      const box = document.createElement('div'); box.className = 'm'
      box.setAttribute('data-formrec-mask', '')
      box.style.background = bg; box.style.color = cs.color || '#14161a'
      layer.appendChild(box)
      masks.push({ el, box, n: -1 })
      // Placed now, before the first key; one frame loop serves all masks, started with the first.
      track(masks.length === 1 ? undefined : false)
    },
  }
})()`

/** Added after OVERLAY_SCRIPT for the high-quality capture: start the overlay's pulse once the page has a document. */
export const PULSE_SCRIPT = String.raw`(() => {
  const go = () => { try { window.__formrec && window.__formrec.pulse() } catch (e) {} }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', go, { once: true }); else go()
})()`
