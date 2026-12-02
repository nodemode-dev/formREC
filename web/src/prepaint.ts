/*
 * Runs as a classic script in <head>, before the stylesheet and the first paint: it reads the stored theme
 * (Settings > Appearance: system, dark or light) and sets html[data-theme] so the first frame is already the
 * right one. No imports or exports, so tsc emits a plain script; theme.ts owns the same key afterwards.
 */
;(() => {
  const root = document.documentElement
  let mode = 'system'
  try {
    const stored = localStorage.getItem('formrec.theme')
    if (stored === 'dark' || stored === 'light' || stored === 'system') mode = stored
  } catch {
    // Storage refused: follow the system.
  }
  const light = mode === 'light' || (mode === 'system' && matchMedia('(prefers-color-scheme: light)').matches)
  root.setAttribute('data-theme', light ? 'light' : 'dark')
  root.setAttribute('data-theme-mode', mode)
  try {
    const accent = localStorage.getItem('formrec.accent')
    if (accent && /^#[0-9a-f]{6}$/.test(accent)) root.style.setProperty('--accent-color', accent)
  } catch {}
  if ('__TAURI_INTERNALS__' in window && /Mac/.test(navigator.platform)) root.classList.add('has-overlay-titlebar')
  try {
    if ('__TAURI_INTERNALS__' in window && /Mac/.test(navigator.platform) && localStorage.getItem('formrec.menusInWindow') !== '1') root.classList.add('has-native-menus')
  } catch {}
})()
