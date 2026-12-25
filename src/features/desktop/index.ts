/**
 * The desktop feature: what the FormRec app's Tauri shell (src-tauri) needs from the server, behind the run's token.
 *   GET  /api/desktop/settings                 the desktop app's settings (defaults until saved)
 *   PUT  /api/desktop/settings                 save them (validated; the page then hands them to the shell)
 *   PUT  /api/desktop/recordings/:id/clicks    the take's system-wide click log (desktop-clicks.json), then imported
 *                                              as the annotate feature's click ripples (importClicks), with zoom
 *                                              keyframes on the click areas when the settings' zoomOnClicks is on
 *   GET  /api/desktop/recordings/:id/clicks    read it back
 *   GET  /api/desktop/distractions             what FormRec can hide and quiet on this computer, and what is changed now
 *   POST /api/desktop/distractions/apply       { hide?, quiet? } tidy the desktop for a take (undo commands saved first)
 *   POST /api/desktop/distractions/restore     put everything back (also what a take that never ended left)
 *   POST /api/desktop/distractions/setup       open the one-time set up for Do not disturb (Shortcuts, Settings)
 *   GET  /api/desktop/displays                 the displays the picker lists, with the picked one (settings.display)
 *   PUT  /api/desktop/displays                 { source, displays } the list the shell or the browser read
 *   PUT  /api/desktop/display                  { id | null } pick the display to capture (also where the overlay goes)
 *   GET  /api/desktop/native-feed              the native display feed on Linux X11: { available, reason, monitors, enabled, monitor, active }
 *   PUT  /api/desktop/native-feed              { enabled?, monitor? } the choice (a monitor id from the list, or null for the primary)
 *   POST /api/desktop/native-feed/start        { sessionId, monitor? } FFmpeg x11grab over the monitor into the take's screen track
 *   POST /api/desktop/native-feed/pause        { sessionId } | /resume | /stop (stop ends the track: { durationMs, bytes, trackId })
 * formrec:// links are read by the documents feature (GET /api/documents/deeplink?url=), not here.
 * MCP: formrec_desktop_clicks (read only) gives an agent the click log of a recording; formrec_desktop_distractions
 * reads, applies or restores the distraction controls; formrec_desktop_displays lists the displays and picks one.
 */
import type { IncomingMessage, ServerResponse } from 'node:http'
import { z } from 'zod'
import { readJsonBody } from '../../server/files.js'
import { sendJson } from '../../server/http.js'
import { readFeatureJson, readSidecar, writeFeatureJson, writeSidecar } from '../store.js'
import type { Feature, FeatureContext } from '../types.js'
import { importClicks } from '../annotate/track.js'
import { CLICKS_SIDECAR, ClickLogSchema, DesktopSettingsSchema, DisplayListSchema, NativeFeedChoiceSchema, defaultSettings } from './schema.js'
import { distractionsFor } from './distractions.js'
import { FeedError, NativeFeed } from './native-feed.js'
import { chooseMonitor, listMonitors, x11Support, type X11Monitor, type X11Support } from './x11.js'

const ID = 'desktop'
const WantSchema = z.object({ hide: z.boolean().optional(), quiet: z.boolean().optional() })
const PickSchema = z.object({ id: z.string().min(1).max(80).nullable() })

async function readSettings(dataDir: string) {
  return (await readFeatureJson(dataDir, ID, 'settings', DesktopSettingsSchema)) ?? defaultSettings()
}

async function readDisplays(dataDir: string) {
  const list = (await readFeatureJson(dataDir, ID, 'displays', DisplayListSchema)) ?? DisplayListSchema.parse({})
  const picked = (await readSettings(dataDir)).display
  // Settings saved before the picker hold a display's name; the id is what the picker stores.
  return { ...list, picked: list.displays.find((d) => d.id === picked || d.name === picked)?.id ?? null }
}
const RECORDING_ID = /^[a-z0-9][a-z0-9-]{0,80}$/
const FeedPutSchema = z.object({ enabled: z.boolean().optional(), monitor: z.string().min(1).max(80).nullable().optional() })
const FeedTakeSchema = z.object({ sessionId: z.string().regex(RECORDING_ID), monitor: z.string().min(1).max(80).nullable().optional() })

/** One feed per app; stop() ends it. */
let feed: NativeFeed | undefined

function feedFor(ctx: FeatureContext): NativeFeed {
  feed ??= new NativeFeed({ port: () => ctx.port(), token: ctx.token, pageKey: ctx.pageKey })
  return feed
}

async function readChoice(dataDir: string) {
  return (await readFeatureJson(dataDir, ID, 'native-feed', NativeFeedChoiceSchema)) ?? NativeFeedChoiceSchema.parse({})
}

/** What the X server offers is asked of xrandr and FFmpeg at most once in two seconds (each answer starts programs). */
let probed: { key: string; at: number; value: Promise<{ support: X11Support; monitors: X11Monitor[] }> } | undefined

function probe(): Promise<{ support: X11Support; monitors: X11Monitor[] }> {
  const key = `${process.env.DISPLAY}|${process.env.WAYLAND_DISPLAY}|${process.env.FORMREC_XRANDR}|${process.env.FORMREC_FFMPEG}`
  if (!probed || probed.key !== key || Date.now() - probed.at > 2000) {
    probed = { key, at: Date.now(), value: x11Support().then(async (support) => ({ support, monitors: support.available ? await listMonitors() : [] })) }
  }
  return probed.value
}

async function feedView(ctx: FeatureContext) {
  const { support, monitors } = await probe()
  const choice = await readChoice(ctx.dataDir)
  const picked = monitors.find((m) => m.id === choice.monitor)?.id ?? null
  const available = support.available && monitors.length > 0
  return {
    available,
    reason: available ? '' : support.reason || 'RandR lists no monitor on this display; the system picker applies.',
    monitors,
    enabled: available && choice.enabled,
    monitor: picked,
    active: feedFor(ctx).active(),
  }
}

async function body<T>(req: IncomingMessage, res: ServerResponse, schema: z.ZodType<T>, limit = 256 * 1024): Promise<T | undefined> {
  let raw: unknown
  try {
    raw = await readJsonBody(req, limit)
  } catch (error) {
    sendJson(res, 400, { error: (error as Error).message })
    return undefined
  }
  const parsed = schema.safeParse(raw)
  if (!parsed.success) {
    sendJson(res, 400, { error: parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ') })
    return undefined
  }
  return parsed.data
}

function routes(ctx: FeatureContext) {
  return async (req: IncomingMessage, res: ServerResponse, parts: string[]): Promise<boolean> => {
    if (parts[1] !== ID) return false
    const method = req.method ?? 'GET'
    const [, , kind, rid, what] = parts
    if (kind === 'settings' && parts.length === 3) {
      if (method === 'GET') {
        sendJson(res, 200, (await readFeatureJson(ctx.dataDir, ID, 'settings', DesktopSettingsSchema)) ?? defaultSettings())
        return true
      }
      if (method === 'PUT') {
        const value = await body(req, res, DesktopSettingsSchema)
        if (value) sendJson(res, 200, await writeFeatureJson(ctx.dataDir, ID, 'settings', DesktopSettingsSchema, value))
        return true
      }
    }
    if (kind === 'distractions') {
      const tidy = await distractionsFor(ctx.dataDir)
      if (parts.length === 3 && method === 'GET') {
        sendJson(res, 200, tidy.status())
        return true
      }
      if (parts.length === 4 && method === 'POST' && rid === 'apply') {
        const want = await body(req, res, WantSchema)
        if (want) sendJson(res, 200, await tidy.apply(want))
        return true
      }
      if (parts.length === 4 && method === 'POST' && rid === 'restore') {
        sendJson(res, 200, await tidy.restore())
        return true
      }
      if (parts.length === 4 && method === 'POST' && rid === 'setup') {
        const opened = await tidy.setupQuiet()
        sendJson(res, opened ? 200 : 404, opened ? { opened } : { error: 'this system has nothing to set up' })
        return true
      }
    }
    if (kind === 'displays' && parts.length === 3) {
      if (method === 'GET') {
        sendJson(res, 200, await readDisplays(ctx.dataDir))
        return true
      }
      if (method === 'PUT') {
        const list = await body(req, res, DisplayListSchema)
        if (!list) return true
        await writeFeatureJson(ctx.dataDir, ID, 'displays', DisplayListSchema, list)
        sendJson(res, 200, await readDisplays(ctx.dataDir))
        return true
      }
    }
    if (kind === 'display' && parts.length === 3 && method === 'PUT') {
      const pick = await body(req, res, PickSchema)
      if (!pick) return true
      const list = await readDisplays(ctx.dataDir)
      if (pick.id !== null && !list.displays.some((d) => d.id === pick.id)) {
        sendJson(res, 404, { error: `no display ${pick.id} in the list` })
        return true
      }
      const settings = await readSettings(ctx.dataDir)
      await writeFeatureJson(ctx.dataDir, ID, 'settings', DesktopSettingsSchema, { ...settings, display: pick.id })
      sendJson(res, 200, await readDisplays(ctx.dataDir))
      return true
    }
    if (kind === 'native-feed') {
      try {
        if (parts.length === 3 && method === 'GET') {
          sendJson(res, 200, await feedView(ctx))
          return true
        }
        if (parts.length === 3 && method === 'PUT') {
          const input = await body(req, res, FeedPutSchema)
          if (!input) return true
          const view = await feedView(ctx)
          if (input.enabled && !view.available) throw new FeedError(409, view.reason)
          if (input.monitor && !view.monitors.some((m) => m.id === input.monitor)) throw new FeedError(404, `no monitor ${input.monitor} on this display`)
          const before = await readChoice(ctx.dataDir)
          await writeFeatureJson(ctx.dataDir, ID, 'native-feed', NativeFeedChoiceSchema, {
            ...before, ...(input.enabled !== undefined ? { enabled: input.enabled } : {}), ...(input.monitor !== undefined ? { monitor: input.monitor } : {}),
          })
          sendJson(res, 200, await feedView(ctx))
          return true
        }
        if (parts.length === 4 && method === 'POST' && ['start', 'pause', 'resume', 'stop'].includes(rid!)) {
          const input = await body(req, res, FeedTakeSchema)
          if (!input) return true
          const running = feedFor(ctx)
          if (rid === 'start') {
            const view = await feedView(ctx)
            if (!view.available) throw new FeedError(409, view.reason)
            const choice = await readChoice(ctx.dataDir)
            // A monitor named in the request must be one RandR lists; only a saved choice that is gone falls back to the primary.
            if (typeof input.monitor === 'string' && !view.monitors.some((m) => m.id === input.monitor)) throw new FeedError(404, `no monitor ${input.monitor.slice(0, 40)} on this display`)
            const monitor = chooseMonitor(view.monitors, input.monitor === undefined ? choice.monitor : input.monitor)
            if (!monitor) throw new FeedError(404, 'no monitor to record')
            sendJson(res, 200, await running.start(input.sessionId, monitor))
          } else if (rid === 'pause') sendJson(res, 200, running.pause(input.sessionId))
          else if (rid === 'resume') sendJson(res, 200, running.resume(input.sessionId))
          else sendJson(res, 200, await running.stop(input.sessionId))
          return true
        }
      } catch (error) {
        if (!(error instanceof FeedError)) throw error
        sendJson(res, error.status >= 400 && error.status < 600 ? error.status : 502, { error: error.message })
        return true
      }
    }
    if (kind === 'recordings' && rid && what === 'clicks' && parts.length === 5) {
      if (!RECORDING_ID.test(rid) || !(await ctx.library.exists(rid))) {
        sendJson(res, 404, { error: `no recording ${rid}` })
        return true
      }
      if (method === 'GET') {
        const log = await readSidecar(ctx.library, rid, CLICKS_SIDECAR, ClickLogSchema)
        sendJson(res, log ? 200 : 404, log ?? { error: 'this recording has no click log' })
        return true
      }
      if (method === 'PUT') {
        const log = await body(req, res, ClickLogSchema, 2 * 1024 * 1024)
        if (!log) return true
        const saved = await writeSidecar(ctx.library, rid, CLICKS_SIDECAR, ClickLogSchema, log)
        // The clicks become ripples on the annotate track (the same import as POST /api/annotate/:id/clicks); the log
        // is kept either way, so a failed import never loses it.
        const prefs = (await readFeatureJson(ctx.dataDir, ID, 'settings', DesktopSettingsSchema)) ?? defaultSettings()
        let annotate: { clicks: number; zooms: number } | { error: string }
        try {
          const done = await importClicks(ctx.library, rid, saved, { zoom: prefs.zoomOnClicks }, ctx.now())
          annotate = { clicks: done.clicks, zooms: done.zooms }
        } catch (error) {
          annotate = { error: (error as Error).message }
        }
        sendJson(res, 200, { ...saved, annotate })
        return true
      }
    }
    sendJson(res, 404, { error: 'no such desktop route' })
    return true
  }
}

/** The data folder this app started with, so stop() (which takes no context) puts its desktop back. */
let tidyFolder: string | undefined

export const feature: Feature = {
  id: ID,
  routes,
  mcp(server, deps) {
    server.registerTool('formrec_desktop_clicks', {
      title: 'Clicks of a desktop recording',
      description: 'The clicks the FormREC desktop app saw in any app while a screen take recorded (macOS and Windows): each click\'s time in ms on the recording\'s timeline, its position in pixels of the recorded display, and the button. Use it to find the moments a person clicked, for chapters or zooms. Returns an empty list when the recording has none.',
      inputSchema: { id: z.string().regex(RECORDING_ID).describe('The recording id, from formrec_list') },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    }, async ({ id }) => {
      const log = (await deps.library.exists(id)) ? await readSidecar(deps.library, id, CLICKS_SIDECAR, ClickLogSchema) : undefined
      const value = log ?? { formrec: 1, kind: 'clicks', screen: null, clicks: [] }
      return { content: [{ type: 'text', text: JSON.stringify(value) }] }
    })
    server.registerTool('formrec_desktop_distractions', {
      title: 'Hide desktop clutter and silence notifications',
      description: 'Reads, applies or restores FormREC\'s distraction controls on the computer FormREC runs on: hide desktop icons (macOS Finder, Windows HideIcons, GNOME extension, XFCE) and Do not disturb (macOS Focus through a Shortcuts shortcut, Windows notification switch, GNOME banners, freedesktop Inhibit). action "status" says what each would change and what is changed now; "apply" changes what is not already as wanted (the commands that undo it are saved first); "restore" puts it all back, also after a crash. Always restore after a take.',
      inputSchema: {
        action: z.enum(['status', 'apply', 'restore']).describe('status reads, apply changes, restore undoes'),
        hide: z.boolean().optional().describe('With apply: hide desktop icons'),
        quiet: z.boolean().optional().describe('With apply: turn notifications off'),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    }, async ({ action, hide, quiet }) => {
      const tidy = await distractionsFor(deps.dataDir)
      const status = action === 'apply' ? await tidy.apply({ hide, quiet }) : action === 'restore' ? await tidy.restore() : tidy.status()
      return { content: [{ type: 'text', text: JSON.stringify(status) }] }
    })
    server.registerTool('formrec_desktop_displays', {
      title: 'Displays to capture',
      description: 'The displays FormREC\'s picker lists (name, position and size in pixels, scale, which is main) as the desktop app or the browser last reported them, and which one is picked for the next screen take. Pass pick (a display id from the list, or null for the main display) to choose one.',
      inputSchema: { pick: z.string().min(1).max(80).nullable().optional().describe('A display id from the list to capture next, or null for the main display') },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    }, async ({ pick }) => {
      let list = await readDisplays(deps.dataDir)
      if (pick !== undefined && (pick === null || list.displays.some((d) => d.id === pick))) {
        await writeFeatureJson(deps.dataDir, ID, 'settings', DesktopSettingsSchema, { ...(await readSettings(deps.dataDir)), display: pick })
        list = await readDisplays(deps.dataDir)
      }
      return { content: [{ type: 'text', text: JSON.stringify(list) }] }
    })
  },
  async start(ctx) {
    tidyFolder = ctx.dataDir
    // A take that never ended (a crash, a power cut) left the desktop changed: put it back at the next start.
    await (await distractionsFor(ctx.dataDir)).recover()
  },
  /** The app closes (or the workspace switches): the desktop is put back and the helpers that hold it are released. */
  async stop() {
    const running = feed
    feed = undefined
    await running?.stopAll()
    const dir = tidyFolder
    tidyFolder = undefined
    if (dir) await (await distractionsFor(dir)).restore()
  },
}
