/**
 * The overlay drawn into the page while an agent records: a cursor, a ring
 * around the element being talked about, and a caption bar. It lives in a
 * closed shadow root with pointer-events off, so the page under it behaves
 * exactly as it would for a person.
 */
export const OVERLAY_SCRIPT = String.raw`(() => {
  if (window.__formrec) return
  let host, cursor, ring, caption
  const mount = () => {
    if (host && host.isConnected) return true
    if (!document.documentElement) return false
    host = document.createElement('formrec-overlay')
    host.style.cssText = 'position:fixed;inset:0;pointer-events:none;z-index:2147483647'
    const root = host.attachShadow({ mode: 'closed' })
    root.innerHTML = '<style>' +
      '.c{position:fixed;left:0;top:0;width:22px;height:22px;transform:translate(-100px,-100px);transition:transform var(--t,600ms) cubic-bezier(.2,.7,.2,1)}' +
      '.c svg{filter:drop-shadow(0 1px 2px rgba(0,0,0,.45))}' +
      '.c.press::after{content:"";position:absolute;left:-9px;top:-9px;width:18px;height:18px;border-radius:50%;border:2px solid #2f7bf5;animation:p .45s ease-out}' +
      '@keyframes p{from{transform:scale(.3);opacity:1}to{transform:scale(1.8);opacity:0}}' +
      '.r{position:fixed;border:2px solid #2f7bf5;border-radius:8px;box-shadow:0 0 0 4px rgba(47,123,245,.18);opacity:0;transition:all .25s ease}' +
      '.b{position:fixed;left:50%;bottom:28px;transform:translateX(-50%);max-width:min(860px,86vw);padding:10px 16px;border-radius:10px;background:rgba(14,16,20,.86);color:#eef0f4;font:500 16px/1.45 system-ui,-apple-system,sans-serif;opacity:0;transition:opacity .2s}' +
      '</style>' +
      '<div class="r"></div><div class="b"></div>' +
      '<div class="c"><svg width="22" height="22" viewBox="0 0 22 22"><path d="M3 2l14 8-6 1.6L8 18z" fill="#fff" stroke="#0e1014" stroke-width="1.4" stroke-linejoin="round"/></svg></div>'
    ring = root.querySelector('.r'); caption = root.querySelector('.b'); cursor = root.querySelector('.c')
    document.documentElement.appendChild(host)
    return true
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
  }
})()`
