/** The theme after first paint: prepaint.js set html[data-theme] already; this keeps it, stores the choice and marks every control. */
export type ThemeMode = 'system' | 'dark' | 'light'

const KEY = 'formrec.theme'
const media = matchMedia('(prefers-color-scheme: light)')

export function themeMode(): ThemeMode {
  const mode = document.documentElement.getAttribute('data-theme-mode')
  return mode === 'dark' || mode === 'light' ? mode : 'system'
}

function paint(mode: ThemeMode): void {
  const root = document.documentElement
  const tone = mode === 'light' || (mode === 'system' && media.matches) ? 'light' : 'dark'
  if (root.getAttribute('data-theme') !== tone) root.setAttribute('data-theme', tone)
  if (root.getAttribute('data-theme-mode') !== mode) root.setAttribute('data-theme-mode', mode)
  for (const control of document.querySelectorAll<HTMLElement>('[data-theme-set]')) {
    const on = String(control.dataset.themeSet === mode)
    const attr = control.getAttribute('role') === 'menuitemradio' ? 'aria-checked' : 'aria-pressed'
    if (control.getAttribute(attr) !== on) control.setAttribute(attr, on)
  }
}

export function setTheme(mode: ThemeMode): void {
  try {
    localStorage.setItem(KEY, mode)
  } catch {
    // Not saved on this computer; the window still changes.
  }
  paint(mode)
}

/** Any [data-theme-set] control anywhere (Settings, the Home settings menu, the View menu) sets the theme. */
export function wireTheme(): void {
  paint(themeMode())
  media.addEventListener('change', () => paint(themeMode()))
  document.addEventListener('click', (e) => {
    const set = (e.target as HTMLElement).closest<HTMLElement>('[data-theme-set]')?.dataset.themeSet
    if (set === 'system' || set === 'dark' || set === 'light') setTheme(set)
  })
}
