/** The theme after first paint: prepaint.js set html[data-theme] already; this keeps it, stores the choice and marks every control. */
export type ThemeMode = string
export type OwnMode = 'system' | 'dark' | 'light'

const KEY = 'formrec.theme'
const ACCENT_KEY = 'formrec.accent'
const media = matchMedia('(prefers-color-scheme: light)')

/** FormREC's own three, then the Form family's themes (their colours in styles/themes.css): id, name, light. */
export const OWN_THEMES: ReadonlyArray<readonly [OwnMode, string]> = [['system', 'Match the System'], ['dark', 'Dark'], ['light', 'Light']]
export const FAMILY_THEMES: ReadonlyArray<readonly [string, string, boolean]> = [
  ['form-dark', 'FORM-DARK', false], ['studio', 'Studio Dark', false], ['amoled', 'AMOLED Black', false], ['nodemode-dark', 'NodeMode Dark', false], ['github-dark', 'GitHub Dark', false],
  ['midnight', 'Midnight Blue', false], ['forest', 'Forest', false], ['ember', 'Ember', false], ['violet', 'Violet Haze', false], ['slate', 'Slate', false],
  ['mono', 'Mono Ink', false], ['ocean', 'Deep Ocean', false], ['rose', 'Rose Noir', false], ['terminal', 'Terminal Green', false],
  ['contrast', 'High Contrast', false], ['graphite', 'Graphite', false], ['dusk', 'Dusk', false], ['fjord', 'Fjord', false], ['aurora', 'Aurora', false],
  ['cocoa', 'Cocoa', false], ['family-light', 'Light (family)', true], ['sand', 'Sand (light)', true], ['paper', 'Paper (light)', true], ['mist', 'Mist (light)', true], ['sage', 'Sage (light)', true], ['blossom', 'Blossom (light)', true],
]
export const THEME_IDS: readonly string[] = [...OWN_THEMES.map(([id]) => id), ...FAMILY_THEMES.map(([id]) => id)]
/** What a window with no saved theme starts with; a saved choice is never changed. */
export const DEFAULT_THEME = 'form-dark'
export const isTheme = (id: unknown): id is ThemeMode => typeof id === 'string' && THEME_IDS.includes(id)

export const DEFAULT_ACCENT = '#b06cf0'
export const ACCENTS: ReadonlyArray<readonly [string, string]> = [['#b06cf0', 'FormREC Violet'], ['#f97316', 'Orange'], ['#f59e0b', 'Amber'], ['#22c55e', 'Green'], ['#14b8a6', 'Teal'], ['#38bdf8', 'Sky'], ['#a78bfa', 'Violet'], ['#f472b6', 'Pink']]

export function accentColor(): string {
  const set = document.documentElement.style.getPropertyValue('--accent-color').trim().toLowerCase()
  return ACCENTS.some(([hex]) => hex === set) ? set : DEFAULT_ACCENT
}

/** Black or white, whichever reads better on the colour (WCAG contrast), for text drawn on the accent. */
export function accentInk(hex: string): '#000000' | '#ffffff' {
  const n = parseInt(hex.replace('#', '').slice(0, 6), 16)
  if (Number.isNaN(n)) return '#ffffff'
  const lin = (c: number): number => { const s = c / 255; return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4 }
  const lum = 0.2126 * lin((n >> 16) & 255) + 0.7152 * lin((n >> 8) & 255) + 0.0722 * lin(n & 255)
  return (lum + 0.05) / 0.05 >= 1.05 / (lum + 0.05) ? '#000000' : '#ffffff'
}

function paintAccent(hex: string): void {
  const root = document.documentElement
  if (hex === DEFAULT_ACCENT) { if (root.style.getPropertyValue('--accent-color')) root.style.removeProperty('--accent-color') }
  else if (root.style.getPropertyValue('--accent-color') !== hex) root.style.setProperty('--accent-color', hex)
  const ink = accentInk(hex)
  if (root.style.getPropertyValue('--accent-contrast') !== ink) root.style.setProperty('--accent-contrast', ink)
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
  return isTheme(mode) ? mode : DEFAULT_THEME
}

function paint(mode: ThemeMode): void {
  const root = document.documentElement
  const family = FAMILY_THEMES.find(([id]) => id === mode)
  const tone = family ? (family[2] ? 'light' : 'dark') : mode === 'light' || (mode === 'system' && media.matches) ? 'light' : 'dark'
  if (root.getAttribute('data-theme') !== tone) root.setAttribute('data-theme', tone)
  if (root.getAttribute('data-theme-mode') !== mode) root.setAttribute('data-theme-mode', mode)
  for (const control of document.querySelectorAll<HTMLElement>('[data-theme-set]')) {
    const on = String(control.dataset.themeSet === mode)
    const attr = control.getAttribute('role') === 'menuitemradio' ? 'aria-checked' : 'aria-pressed'
    if (control.getAttribute(attr) !== on) control.setAttribute(attr, on)
  }
  for (const select of document.querySelectorAll<HTMLSelectElement>('[data-theme-select]')) if (select.value !== mode) select.value = mode
}

export function setTheme(mode: ThemeMode): void {
  if (!isTheme(mode)) return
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
    if (isTheme(set)) setTheme(set)
    const accent = (e.target as HTMLElement).closest<HTMLElement>('[data-accent-set]')?.dataset.accentSet
    if (accent) setAccent(accent)
  })
  document.addEventListener('change', (e) => {
    const select = (e.target as HTMLElement).closest<HTMLSelectElement>('[data-theme-select]')
    if (select && isTheme(select.value)) setTheme(select.value)
  })
}
