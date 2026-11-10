/**
 * Spotting a meeting in progress, so FormRec can offer to record it:
 * - a calendar event that is on now (or starts within two minutes) with a meeting link;
 * - a meeting app or tab open on this computer: Zoom, Microsoft Teams, Google Meet (and Webex, Whereby, Jitsi) by process
 *   name or window title. The server runs on the same computer as the person, so it asks the system for open windows
 *   (Linux wmctrl, macOS System Events through osascript, Windows PowerShell). Where that is not available (no tool, no
 *   permission, a browser-only install elsewhere) the answer says so and the meeting link alone drives the offer.
 * The parsers are pure functions so they are tested without any window system.
 */
import { execFile } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import type { CalendarMeeting } from './calendars.js'

export type Product = 'zoom' | 'meet' | 'teams' | 'webex' | 'whereby' | 'jitsi'

export const PRODUCT_LABELS: Record<Product, string> = { zoom: 'Zoom', meet: 'Google Meet', teams: 'Microsoft Teams', webex: 'Webex', whereby: 'Whereby', jitsi: 'Jitsi Meet' }

export interface OsWindow { process: string; title: string }

/** Which product a meeting link belongs to. */
export function productOfUrl(url: string | undefined): Product | undefined {
  if (!url) return undefined
  let host: string
  try { host = new URL(url).hostname.toLowerCase() } catch { return undefined }
  const is = (d: string) => host === d || host.endsWith(`.${d}`)
  if (is('zoom.us') || is('zoom.com') || is('zoomgov.com')) return 'zoom'
  if (is('meet.google.com')) return 'meet'
  if (is('teams.microsoft.com') || is('teams.live.com') || is('teams.cloud.microsoft')) return 'teams'
  if (is('webex.com')) return 'webex'
  if (is('whereby.com')) return 'whereby'
  if (is('meet.jit.si')) return 'jitsi'
  return undefined
}

/** Which meeting product a window belongs to, by its process and title; undefined for any other window. */
export function productOfWindow(w: OsWindow): Product | undefined {
  const proc = w.process.toLowerCase()
  const title = w.title
  if (/^(zoom(\.us)?|zoom\.exe|cpthost)$/.test(proc) && /zoom (meeting|webinar)|^meeting$/i.test(title)) return 'zoom'
  if (/^(ms-teams|msteams|teams|microsoft teams)(\.exe)?$/.test(proc) && /meeting|call|\| microsoft teams/i.test(title)) return 'teams'
  if (/^(webex|ciscocollabhost|atmgr)(\.exe)?$/.test(proc) && /meeting|webex/i.test(title)) return 'webex'
  // A browser tab: the title is the page's.
  if (/^meet\s[-–]\s[a-z]{3}-[a-z]{4}-[a-z]{3}\b/i.test(title) || /^meet\.google\.com\b/i.test(title)) return 'meet'
  if (/^zoom meeting\b/i.test(title) && !/^zoom/.test(proc)) return 'zoom'
  if (/\|\s*microsoft teams$/i.test(title) && /meeting|call/i.test(title)) return 'teams'
  return undefined
}

export function detectedApps(windows: readonly OsWindow[]): (OsWindow & { product: Product })[] {
  const out: (OsWindow & { product: Product })[] = []
  for (const w of windows) {
    const product = productOfWindow(w)
    if (product) out.push({ ...w, product })
  }
  return out
}

/** `wmctrl -lp`: id desktop pid host title... */
export function parseWmctrl(text: string, procName: (pid: string) => string): OsWindow[] {
  const out: OsWindow[] = []
  for (const line of text.split('\n')) {
    const m = /^(\S+)\s+(-?\d+)\s+(\d+)\s+(\S+)\s+(.*)$/.exec(line)
    if (m && m[5]) out.push({ process: procName(m[3]!), title: m[5].trim() })
  }
  return out
}

/** "process<TAB>title" lines, as the macOS and Windows scripts print them. */
export function parseTabLines(text: string): OsWindow[] {
  const out: OsWindow[] = []
  for (const line of text.split(/\r?\n/)) {
    const i = line.indexOf('\t')
    if (i > 0 && line.slice(i + 1).trim()) out.push({ process: line.slice(0, i).trim(), title: line.slice(i + 1).trim() })
  }
  return out
}

const MAC_SCRIPT = `set out to ""
tell application "System Events"
  repeat with p in (every process whose background only is false)
    try
      repeat with w in (every window of p)
        set out to out & (name of p) & tab & (name of w) & linefeed
      end repeat
    end try
  end repeat
end tell
return out`

const WIN_SCRIPT = `Get-Process | Where-Object { $_.MainWindowTitle } | ForEach-Object { "$($_.ProcessName)\`t$($_.MainWindowTitle)" }`

function run(file: string, args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(file, args, { timeout: 4000, maxBuffer: 1024 * 1024 }, (error, stdout) => (error ? reject(error) : resolve(stdout)))
  })
}

export interface WindowList { available: boolean; windows: OsWindow[]; reason?: string }

/** Open windows on this computer, or why they could not be listed. Never throws. */
export async function listWindows(platform: NodeJS.Platform = process.platform): Promise<WindowList> {
  try {
    if (platform === 'linux') {
      const names = new Map<string, string>()
      const text = await run('wmctrl', ['-lp'])
      for (const m of text.matchAll(/^\S+\s+-?\d+\s+(\d+)\s/gm)) {
        const pid = m[1]!
        if (!names.has(pid)) names.set(pid, (await readFile(`/proc/${pid}/comm`, 'utf8').catch(() => '')).trim())
      }
      return { available: true, windows: parseWmctrl(text, (pid) => names.get(pid) ?? '') }
    }
    if (platform === 'darwin') return { available: true, windows: parseTabLines(await run('osascript', ['-e', MAC_SCRIPT])) }
    if (platform === 'win32') return { available: true, windows: parseTabLines(await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', WIN_SCRIPT])) }
    return { available: false, windows: [], reason: `listing windows is not supported on ${platform}` }
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    return { available: false, windows: [], reason: code === 'ENOENT' ? 'the system tool that lists windows is not installed' : `windows could not be listed: ${(error as Error).message.split('\n')[0]}` }
  }
}

export interface NowAnswer {
  /** The calendar event on now, if any. */
  meeting?: CalendarMeeting
  /** The meeting app found among the open windows that matches it (or any, with no event). */
  app?: { product: Product; process: string; title: string }
  /** Whether the windows could be listed (otherwise only the meeting link decides). */
  windows: boolean
  /** Offer to record: a meeting is on and either its app is open or windows could not be checked. */
  offer: boolean
  product?: Product
}

/** The calendar event in progress: started within the last day-part and not over, or about to start (2 minutes). */
export function meetingNow(meetings: readonly CalendarMeeting[], now: Date): CalendarMeeting | undefined {
  const t = now.getTime()
  return meetings
    .filter((m) => !m.allDay && m.joinUrl && new Date(m.start).getTime() - 120_000 <= t && new Date(m.end).getTime() > t)
    .sort((a, b) => b.start.localeCompare(a.start))[0]
}

export function answerNow(meetings: readonly CalendarMeeting[], list: WindowList, now: Date): NowAnswer {
  const meeting = meetingNow(meetings, now)
  const apps = detectedApps(list.windows)
  const product = productOfUrl(meeting?.joinUrl)
  const app = apps.find((a) => a.product === product) ?? (meeting ? undefined : apps[0])
  const offer = Boolean(meeting && (app || !list.available)) || Boolean(!meeting && app)
  return { meeting, app: app && { product: app.product, process: app.process, title: app.title }, windows: list.available, offer, product: app?.product ?? product }
}
