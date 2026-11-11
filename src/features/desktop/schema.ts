/**
 * The desktop feature's formats: the desktop app's settings (shortcuts, the floating windows, clicks, the display, the
 * desktop tidy and quiet) and the click log the shell's system-wide click hook writes per take.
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
  // Not Alt+Shift+C: that is the studio's Cancel (web/src/studio-logic.ts SHORTCUTS), and a global shortcut wins.
  confetti: 'Alt+Shift+E',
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
  /** With the click log: also zoom keyframes on the click areas (the annotate feature's auto-zoom). */
  zoomOnClicks: z.boolean().default(false),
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

/**
 * A display as the picker lists it: the desktop shell's monitor list (Tauri: name, position, size in physical pixels,
 * scale) or the browser's Window Management API (`getScreenDetails`). `id` is the position and size, `x,y,WxH`, which
 * a name is not (identical monitors can share a name).
 */
export const DisplaySchema = z.object({
  id: z.string().min(1).max(80),
  index: z.number().int().min(0).max(63),
  name: z.string().min(1).max(120),
  x: z.number().int().min(-100_000).max(100_000),
  y: z.number().int().min(-100_000).max(100_000),
  width: z.number().int().positive().max(32_768),
  height: z.number().int().positive().max(32_768),
  scale: z.number().positive().max(16).default(1),
  primary: z.boolean().default(false),
})
export type Display = z.infer<typeof DisplaySchema>

export const DisplayListSchema = z.object({
  formrec: z.literal(1).default(1),
  /** Where the list came from: the desktop shell, the browser, or nothing yet. */
  source: z.enum(['shell', 'browser', 'none']).default('none'),
  displays: z.array(DisplaySchema).max(16).default([]),
})
export type DisplayList = z.infer<typeof DisplayListSchema>

/**
 * The choice of the native display feed (Linux X11, R1-10): whether the take's screen track is recorded by the server
 * with FFmpeg's x11grab instead of the browser's screen picker, and which monitor (its `x,y,WxH` id; null: the primary).
 */
export const NativeFeedChoiceSchema = z.object({
  formrec: z.literal(1).default(1),
  enabled: z.boolean().default(false),
  monitor: z.string().min(1).max(80).nullable().default(null),
})
export type NativeFeedChoice = z.infer<typeof NativeFeedChoiceSchema>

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

// formrec:// links are read by one parser, the documents feature's (src/features/documents/deeplink.ts, served at
// GET /api/documents/deeplink?url=); the desktop app has none of its own.
