/*
 * Runs as a classic script in <head>, before the stylesheet and the first paint: it reads the stored theme
 * (Settings > Appearance: system, dark, light or one of the family's themes, FORM-DARK when none was chosen) and sets
 * html[data-theme] (the tone) and html[data-theme-mode] (the theme) so the first frame is already the right one, and
 * the readable ink for text on the stored accent. No imports or exports, so tsc emits a plain script; theme.ts owns
 * the same keys afterwards. It also decides the titlebar before the first paint, from what the desktop shell set
 * (src-tauri/src/titlebar.rs): macOS has the menus in the system menu bar only, Linux and Windows the page's own
 * titlebar (or, on Linux by choice, the desktop's with the menu row under it); and the Android shell's form factor.
 */
;(() => {
  const root = document.documentElement
  let mode = 'form-dark'
  try {
    const stored = localStorage.getItem('formrec.theme')
    if (stored && /^[a-z][a-z-]{0,23}$/.test(stored)) mode = stored
  } catch {}
  const lightThemes = ['light', 'family-light', 'sand', 'paper', 'mist', 'sage', 'blossom']
  const light = lightThemes.includes(mode) || (mode === 'system' && matchMedia('(prefers-color-scheme: light)').matches)
  root.setAttribute('data-theme', light ? 'light' : 'dark')
  root.setAttribute('data-theme-mode', mode)
  try {
    const accent = localStorage.getItem('formrec.accent')
    if (accent && /^#[0-9a-f]{6}$/.test(accent)) {
      root.style.setProperty('--accent-color', accent)
      const n = parseInt(accent.slice(1), 16)
      const lin = (c: number): number => { const s = c / 255; return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4 }
      const lum = 0.2126 * lin((n >> 16) & 255) + 0.7152 * lin((n >> 8) & 255) + 0.0722 * lin(n & 255)
      root.style.setProperty('--accent-contrast', (lum + 0.05) / 0.05 >= 1.05 / (lum + 0.05) ? '#000000' : '#ffffff')
    }
  } catch {}
  try {
    const scale = Number(localStorage.getItem('formai.uiScale'))
    if (!('__TAURI_INTERNALS__' in window) && Number.isFinite(scale) && scale >= 0.5 && scale <= 2 && scale !== 1) root.style.setProperty('zoom', String(Math.round(scale * 100) / 100))
  } catch {}
  try {
    const side = Number.parseFloat(localStorage.getItem('formrec.sidebar') ?? '')
    if (side >= 180 && side <= 420) root.style.setProperty('--sidebar-w', `${side}px`)
    if (localStorage.getItem('formrec.sidebarHidden') === '1') root.setAttribute('data-sidebar', 'hidden')
  } catch {}
  const bar = (window as { __FORMREC_TITLEBAR__?: string }).__FORMREC_TITLEBAR__
  const mac = '__TAURI_INTERNALS__' in window && (bar === 'mac' || (bar === undefined && /Mac/.test(navigator.platform)))
  if (mac) root.classList.add('has-overlay-titlebar', 'has-native-menus')
  else if ('__TAURI_INTERNALS__' in window) root.classList.add(bar === 'desktop' ? 'has-desktop-titlebar' : 'has-own-titlebar')
  const platform = (window as { __FORM_PLATFORM__?: { os?: string; form?: string } }).__FORM_PLATFORM__
  if (platform?.os === 'android') {
    root.classList.add('is-android')
    root.setAttribute('data-form', platform.form === 'desktop' || platform.form === 'tablet' ? platform.form : 'phone')
  }
})()
