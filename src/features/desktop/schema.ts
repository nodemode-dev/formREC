/**
 * The desktop feature's formats: the desktop app's settings (shortcuts, the floating windows, clicks, the display, the
 * desktop tidy and quiet), the click log the shell's system-wide click hook writes per take, and formrec:// links.
 */
import { z } from 'zod'

/** What a shortcut may do (src-tauri/src/desktop.rs ACTIONS has the same names). */
export const SHORTCUT_ACTIONS = ['start-stop', 'toggle-pause', 'cancel', 'restart', 'draw', 'confetti'] as const
export type ShortcutAction = (typeof SHORTCUT_ACTIONS)[number]

/** An accelerator the global-shortcut plugin parses: one to three modifiers and a letter, digit, F-key or Space. */
export const AcceleratorSchema = z.string().regex(
  /^$|^(?:(?:CmdOrCtrl|CommandOrControl|Cmd|Command|Super|Ctrl|Control|Alt|Option|Shift)\+){1,3}(?:[A-Z0-9]|F(?:[1-9]|1[0-2])|Space)$/,
  'a shortcut is modifiers and a key, for example Alt+Shift+L',
)

/** Loom's desktop shortcuts are Cmd/Ctrl+Shift+letter; Alt+Shift keeps clear of browsers' and editors' own. */
export const DEFAULT_SHORTCUTS: Record<ShortcutAction, string> = {
  'start-stop': 'Alt+Shift+L',
  'toggle-pause': 'Alt+Shift+P',
  cancel: 'Alt+Shift+X',
  restart: 'Alt+Shift+R',
  draw: 'Alt+Shift+D',
  confetti: 'Alt+Shift+C',
}

export const DesktopSettingsSchema = z.object({
  formrec: z.literal(1).default(1),
  shortcuts: z.object({
    'start-stop': AcceleratorSchema.default(DEFAULT_SHORTCUTS['start-stop']),
    'toggle-pause': AcceleratorSchema.default(DEFAULT_SHORTCUTS['toggle-pause']),
    cancel: AcceleratorSchema.default(DEFAULT_SHORTCUTS.cancel),
    restart: AcceleratorSchema.default(DEFAULT_SHORTCUTS.restart),
    draw: AcceleratorSchema.default(DEFAULT_SHORTCUTS.draw),
    confetti: AcceleratorSchema.default(DEFAULT_SHORTCUTS.confetti),
  }).default(DEFAULT_SHORTCUTS),
  /** The camera bubble over every app during screen takes. */
  bubble: z.boolean().default(true),
  /** The floating toolbar (timer, pause, stop, restart, cancel, draw). */
  controls: z.boolean().default(true),
  /** Ripples where clicks land, drawn live on the overlay. */
  highlightClicks: z.boolean().default(true),
  /** Keep a click log with the recording, for the editor to show or hide the clicks later. */
  logClicks: z.boolean().default(true),
  /** The display the overlay and toolbar go on (a name from the shell's display list); null: the main display. */
  display: z.string().max(120).nullable().default(null),
  hideSystemUi: z.boolean().default(false),
  quiet: z.boolean().default(false),
}).refine((s) => {
  const keys = Object.values(s.shortcuts).filter(Boolean)
  return new Set(keys).size === keys.length
}, { message: 'two actions have the same shortcut' })

export type DesktopSettings = z.infer<typeof DesktopSettingsSchema>

export function defaultSettings(): DesktopSettings {
  return DesktopSettingsSchema.parse({})
}

const ms = z.number().int().min(0).max(10 * 60 * 60 * 1000)

/**
 * The click log (the annotate feature's ClickLogSchema, src/features/annotate/schema.ts, imports the same shape as
 * click items): physical pixels of the recorded display, `t` ms since the take started without the paused time.
 */
export const ClickLogSchema = z.object({
  formrec: z.literal(1),
  kind: z.literal('clicks'),
  screen: z.object({ width: z.number().int().positive().max(32_768), height: z.number().int().positive().max(32_768) }),
  origin: z.object({ x: z.number().int(), y: z.number().int() }).default({ x: 0, y: 0 }),
  clicks: z.array(z.object({
    t: ms,
    x: z.number().finite(),
    y: z.number().finite(),
    button: z.enum(['left', 'right', 'middle']).default('left'),
  })).max(5000),
})
export type ClickLog = z.infer<typeof ClickLogSchema>

/** The per-recording file the click log is kept in: <data>/recordings/<id>/desktop-clicks.json. */
export const CLICKS_SIDECAR = 'desktop-clicks'

const RECORDING_ID = /^[a-z0-9][a-z0-9-]{0,80}$/
const MODES = new Set(['screen', 'camera', 'audio'])

export type LinkResult = { hash: string } | { open: string } | { error: string }

/**
 * FormRec's own reading of a formrec:// link, used when the documents feature's parser (/api/documents/deeplink) is
 * not there: home, library, record?mode=, f/<id>, demo/<id>, settings, and open?path= (handed back as a path to open;
 * importing a package is the documents feature's). Anything else is refused, never guessed.
 */
export function resolveLink(text: string, demos: ReadonlySet<string>): LinkResult {
  let url: URL
  try {
    url = new URL(text)
  } catch {
    return { error: 'not a link' }
  }
  if (url.protocol !== 'formrec:' || text.length > 4096) return { error: 'not a formrec:// link' }
  // formrec://record?mode=screen: the first part is the URL's host, the rest its path.
  const parts = [url.hostname, ...url.pathname.split('/')].filter(Boolean).map((p) => decodeURIComponent(p))
  const [first, second] = parts
  if (!first || first === 'home') return { hash: '#/' }
  if (first === 'library' && !second) return { hash: '#/library' }
  if (first === 'record' && !second) {
    const mode = url.searchParams.get('mode')
    if (mode === null) return { hash: '#/record' }
    return MODES.has(mode) ? { hash: `#/record?mode=${mode}` } : { error: `no recording mode ${mode}` }
  }
  if ((first === 'f' || first === 'recording') && second && RECORDING_ID.test(second) && parts.length === 2) return { hash: `#/f/${second}` }
  if (first === 'demo' && second && demos.has(second) && parts.length === 2) return { hash: `#/demo/${second}` }
  if (first === 'open' && !second) {
    const p = url.searchParams.get('path')
    if (p && (p.startsWith('/') || /^[A-Za-z]:[\\/]/.test(p)) && !p.includes('\0')) return { open: p }
    return { error: 'open needs an absolute path' }
  }
  return { error: `FormRec has no page for ${first}` }
}
