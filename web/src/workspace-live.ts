/**
 * The live workspace switch's client half (R4-22). POST /api/workspace/profiles/:id/switch answers with the address
 * of the other workspace's app, which `formrec serve` opens on the same port once it has closed the running one.
 * This waits for that address to answer /api/info with its own token and then moves this window there with
 * location.replace: the same window, no new one, and the page that loads is the other workspace's Home. Nothing on
 * the page is rebuilt while it waits.
 */

export interface SwitchAnswer {
  profile: { id: string; name: string; dir?: string }
  restart: boolean
  live?: boolean
  url?: string
}

const POLL_MS = 150
const GIVE_UP_MS = 20_000

/** The token an address carries (?token=). */
export function tokenOf(url: string): string {
  return new URL(url, location.href).searchParams.get('token') ?? ''
}

const sameFolder = (a: string, b: string): boolean => a.replace(/[\\/]+$/, '') === b.replace(/[\\/]+$/, '')

/**
 * Whether the app at `url` answers /api/info with the token the address carries and, when the folder is known, is the
 * app of that folder: two workspaces can share a token (FORMREC_TOKEN, or a folder copied with its token file), and the
 * app being closed would still answer for the other one.
 */
export async function answers(url: string, dir?: string): Promise<boolean> {
  try {
    const res = await fetch('/api/info', { headers: { Authorization: `Bearer ${tokenOf(url)}` }, cache: 'no-store' })
    if (!res.ok) return false
    if (!dir) return true
    const info = (await res.json()) as { dataDir?: unknown }
    return typeof info.dataDir === 'string' && sameFolder(info.dataDir, dir)
  } catch {
    return false
  }
}

/** Waits for the new app (of folder `dir`, when given), then moves this window to it. Rejects when it never answers. */
export async function moveToWorkspace(url: string, wait: (ms: number) => Promise<void> = (ms) => new Promise((r) => setTimeout(r, ms)), dir?: string): Promise<void> {
  const started = Date.now()
  while (Date.now() - started < GIVE_UP_MS) {
    if (await answers(url, dir)) {
      location.replace(url)
      return
    }
    await wait(POLL_MS)
  }
  throw new Error('The other workspace did not open. Reload this window to see where FormRec is.')
}
