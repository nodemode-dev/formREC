/**
 * A player link (`/?player=<key>#/f/<id>`, what agents hand out): the key opens that one recording's player through
 * /api/player/<id> and nothing else (src/server/player-link.ts). On load the key is moved out of the address into this
 * tab's storage, as the run's token is, and the player reads the recording and its media with it.
 */
import type { Recording } from './api.js'

const STORE = 'formrec.player-links'
const RECORDING = /^#\/f\/([a-z0-9][a-z0-9-]{0,80})$/
/** Keys kept here when the tab's storage refuses them. */
const memory = new Map<string, string>()

function saved(): Record<string, string> {
  try {
    const value = JSON.parse(sessionStorage.getItem(STORE) ?? '{}') as unknown
    return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, string>) : {}
  } catch {
    return {}
  }
}

/** Keep the key a player link carries for this tab, and take it out of the address bar. */
export function takePlayerKey(): void {
  const params = new URLSearchParams(location.search)
  const key = params.get('player')
  if (!key) return
  const id = RECORDING.exec(location.hash)?.[1]
  if (id && /^[A-Za-z0-9_-]{16,128}$/.test(key)) {
    try {
      sessionStorage.setItem(STORE, JSON.stringify({ ...saved(), [id]: key }))
    } catch {
      // storage refused: the key is still used for this view below
      memory.set(id, key)
    }
  }
  params.delete('player')
  const rest = params.toString()
  history.replaceState(null, '', `/${rest ? `?${rest}` : ''}${location.hash}`)
}

/** The player key this tab was given for a recording, if any. */
export function playerKeyFor(id: string): string | undefined {
  return saved()[id] ?? memory.get(id)
}

export const playerLinkApi = {
  get: async (id: string, key: string): Promise<Recording> => {
    const res = await fetch(`/api/player/${encodeURIComponent(id)}`, { headers: { Authorization: `Bearer ${key}` } })
    const body = (await res.json().catch(() => ({}))) as Recording & { error?: unknown }
    if (!res.ok) throw new Error(typeof body.error === 'string' ? body.error : `The recording could not be opened (${res.status}).`)
    return body
  },
  media: (id: string, file: string, key: string): string => `/api/player/${encodeURIComponent(id)}/${file}?key=${encodeURIComponent(key)}`,
}
