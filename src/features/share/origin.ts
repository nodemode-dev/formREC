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
}

const sources: OriginSource[] = []

export function addOriginSource(source: OriginSource): void {
  if (sources.some((s) => s.id === source.id)) return
  sources.push(source)
  sources.sort((a, b) => a.order - b.order)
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
