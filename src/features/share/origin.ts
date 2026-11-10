/**
 * Where a share's links point. The LAN listener's addresses come last (store.ts links); before them, any public origin
 * a feature registers: the relay, when the recording is published to one, and the tunnel while it runs. Sources keep
 * their state in files (a recording's relay.json, the tunnel's state file) so the MCP process, which runs apart from
 * the app, answers the same links. One function answers a share's links; nothing else builds /v/ links.
 */
import type { Library } from '../../store/library.js'
import type { Share } from './model.js'
import { links as lanLinks } from './store.js'

export interface OriginSource {
  id: string
  /** Lower comes first: the relay before the tunnel. */
  order: number
  /** Full share links (https://<origin>/v/<shareId>) this source answers for the share, or none. Must not throw. */
  links(library: Library, recordingId: string, share: Share): Promise<string[]>
  /** The bare public origin (no trailing slash) this source answers at now, for links that are not a share's (invitations). Must not throw. */
  base?(library: Library): Promise<string | undefined>
}

const sources: OriginSource[] = []

export function addOriginSource(source: OriginSource): void {
  if (sources.some((s) => s.id === source.id)) return
  sources.push(source)
  sources.sort((a, b) => a.order - b.order)
}

/**
 * The origins a link that is not a share's can use (an invitation, R4-23): the relay's, then the tunnel's, then one
 * per LAN address of the listener. Every one is a server whose share request handler answers /s-api/invite/<token>.
 */
export async function publicOrigins(library: Library, listener: { port?: number; addresses: string[] } | undefined): Promise<string[]> {
  const out: string[] = []
  for (const source of sources) {
    const base = await source.base?.(library).catch(() => undefined)
    if (base && !out.includes(base)) out.push(base)
  }
  if (listener?.port) for (const a of listener.addresses) out.push(`https://${a}:${listener.port}`)
  return out
}

/** Public links first, then one per LAN address; no duplicates. */
export async function shareLinks(library: Library, recordingId: string, share: Share, listener: { port?: number; addresses: string[] } | undefined): Promise<string[]> {
  const out: string[] = []
  for (const source of sources) {
    for (const link of await source.links(library, recordingId, share).catch(() => [] as string[])) if (!out.includes(link)) out.push(link)
  }
  for (const link of lanLinks(share, listener)) if (!out.includes(link)) out.push(link)
  return out
}
