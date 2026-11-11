/**
 * What a relay adds to the pushed visibility (workspace/visibility.ts): the closed team spaces and the recordings
 * creators placed in them on the relay (src/relay/team.ts keeps both in <data>/teamsync/). The owner's push describes
 * the owner's own recordings; a creator's recording placed in a closed space only exists on the relay, so the share
 * page there must read the placements too, or a closed space would show its recordings to the whole workspace.
 */
import { z } from 'zod'
import { readFeatureJson } from '../store.js'
import { FEATURE_ID } from './model.js'

const SpacesFile = z.object({ spaces: z.array(z.object({ id: z.string(), visibility: z.enum(['open', 'closed']), members: z.array(z.string()), admins: z.array(z.string()) })) })
const PlacementsFile = z.object({ placements: z.record(z.string(), z.array(z.string())) })

export interface TeamOverlay {
  closed: Record<string, string[]>
  placed: Record<string, string[]>
}

/** The closed team spaces (members and admins as lower case emails) and the recordings in them; empty off a relay. */
export async function readTeamOverlay(dataDir: string): Promise<TeamOverlay> {
  const spaces = (await readFeatureJson(dataDir, FEATURE_ID, 'spaces', SpacesFile).catch(() => undefined))?.spaces ?? []
  const placements = (await readFeatureJson(dataDir, FEATURE_ID, 'placements', PlacementsFile).catch(() => undefined))?.placements ?? {}
  const closed: Record<string, string[]> = {}
  for (const s of spaces) if (s.visibility === 'closed') closed[s.id] = [...new Set([...s.members, ...s.admins].map((m) => m.toLowerCase()))]
  const placed: Record<string, string[]> = {}
  for (const [id, list] of Object.entries(placements)) {
    const inClosed = list.filter((s) => closed[s])
    if (inClosed.length > 0) placed[id] = inClosed
  }
  return { closed, placed }
}
