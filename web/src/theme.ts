/** The theme after first paint: prepaint.js set html[data-theme] already; this keeps it, stores the choice and marks every control. */
export type ThemeMode = 'system' | 'dark' | 'light'

const KEY = 'formrec.theme'
const ACCENT_KEY = 'formrec.accent'
const media = matchMedia('(prefers-color-scheme: light)')

export const DEFAULT_ACCENT = '#f97316'
export const ACCENTS: ReadonlyArray<readonly [string, string]> = [['#f97316', 'Orange'], ['#f59e0b', 'Amber'], ['#22c55e', 'Green'], ['#14b8a6', 'Teal'], ['#38bdf8', 'Sky'], ['#a78bfa', 'Violet'], ['#f472b6', 'Pink']]

export function accentColor(): string {
  const set = document.documentElement.style.getPropertyValue('--accent-color').trim().toLowerCase()
  return ACCENTS.some(([hex]) => hex === set) ? set : DEFAULT_ACCENT
}

function paintAccent(hex: string): void {
  const root = document.documentElement
  if (hex === DEFAULT_ACCENT) { if (root.style.getPropertyValue('--accent-color')) root.style.removeProperty('--accent-color') }
  else if (root.style.getPropertyValue('--accent-color') !== hex) root.style.setProperty('--accent-color', hex)
  for (const control of document.querySelectorAll<HTMLElement>('[data-accent-set]')) {
    const on = String(control.dataset.accentSet === hex)
    if (control.getAttribute('aria-pressed') !== on) control.setAttribute('aria-pressed', on)
  }
}

export function setAccent(hex: string): void {
  if (!ACCENTS.some(([value]) => value === hex)) return
  try {
    if (hex === DEFAULT_ACCENT) localStorage.removeItem(ACCENT_KEY)
    else localStorage.setItem(ACCENT_KEY, hex)
  } catch {}
  paintAccent(hex)
}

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
  paintAccent(accentColor())
  media.addEventListener('change', () => paint(themeMode()))
  document.addEventListener('click', (e) => {
    const set = (e.target as HTMLElement).closest<HTMLElement>('[data-theme-set]')?.dataset.themeSet
    if (set === 'system' || set === 'dark' || set === 'light') setTheme(set)
    const accent = (e.target as HTMLElement).closest<HTMLElement>('[data-accent-set]')?.dataset.accentSet
    if (accent) setAccent(accent)
  })
}
