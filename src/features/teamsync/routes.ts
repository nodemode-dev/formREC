/**
 * The team library's loopback routes (behind the run's token), for the Library's Team view and Settings:
 *   GET    /api/teamsync                       status: followed team spaces, last sync, device, conflicts waiting
 *   GET    /api/teamsync/team[?refresh=1]      the Team view: followed spaces and the recordings in them (pulled from the relay)
 *   GET    /api/teamsync/posters?ids=a,b       { posters } the team recordings' pictures as data URLs
 *   POST   /api/teamsync/sync                  sync now: the synced spaces with their folders, the space directory, the Team index
 *   PUT    /api/teamsync/follow                { spaceId, followed } follow or stop following a team space on this computer
 *   POST   /api/teamsync/publish               { recordingId, spaceId, mode: add | move | remove } publish into a team space
 *   POST   /api/teamsync/team/:id/copy         Save a copy of a team recording into this library
 *   GET    /api/teamsync/conflicts             the conflicted copies waiting for a pick
 *   POST   /api/teamsync/conflicts/:id/resolve { keep: mine | theirs }
 */
import { z } from 'zod'
import { BadId } from '../../store/library.js'
import { readJsonBody } from '../../server/files.js'
import { sendJson } from '../../server/http.js'
import { RelayHttpError } from '../relay/client.js'
import { clientFor } from '../relay/publish.js'
import { LibraryStore, LibraryError } from '../library/store.js'
import { listConflicts, resolveConflict } from '../library/sync-folder.js'
import type { FeatureContext, FeatureRoutes } from '../types.js'
import { readFollow, publishToSpace, refreshTeam, saveCopy, setFollowed, syncFolders, teamStatus, teamView, pushDirectory, retryHandOvers, type TeamEnv } from './service.js'
import { readFeatureJson } from '../store.js'

const Follow = z.object({ spaceId: z.string().regex(/^[a-z0-9][a-z0-9-]{0,40}$/), followed: z.boolean() })
const Publish = z.object({ recordingId: z.string().regex(/^[a-z0-9][a-z0-9-]{0,80}$/), spaceId: z.string().regex(/^[a-z0-9][a-z0-9-]{0,40}$/), mode: z.enum(['add', 'move', 'remove']).default('add') })
const Resolve = z.object({ keep: z.enum(['mine', 'theirs']) })
const REL_ID = /^[a-z0-9][a-z0-9-]{0,80}$/
const POSTER_CAP = 700 * 1024
const CacheItems = z.object({ items: z.array(z.object({ id: z.string(), poster: z.string().nullable() })) })

export function teamsyncRoutes(ctx: FeatureContext, envOf: () => TeamEnv): FeatureRoutes {
  const store = new LibraryStore(ctx.library, ctx.dataDir, ctx.events, () => ctx.now())
  return async (req, res, parts, url) => {
    if (parts[1] !== 'teamsync') return false
    const method = req.method ?? 'GET'
    const [, , kind, id, sub] = parts
    try {
      const env = envOf()
      if (!kind && method === 'GET') return sendJson(res, 200, await teamStatus(env, store)), true
      if (kind === 'team' && !id && method === 'GET') return sendJson(res, 200, await teamView(env, url.searchParams.get('refresh') === '1')), true
      if (kind === 'team' && id && sub === 'copy' && method === 'POST') {
        if (!REL_ID.test(id)) throw new LibraryError(400, `not an id: ${id}`)
        return sendJson(res, 200, await saveCopy(env, id)), true
      }
      if (kind === 'posters' && method === 'GET') return sendJson(res, 200, { posters: await posters(env, (url.searchParams.get('ids') ?? '').split(',').filter((i) => REL_ID.test(i)).slice(0, 60)) }), true
      if (kind === 'sync' && method === 'POST') {
        const folders = await syncFolders(store)
        let team = false
        let error: string | undefined
        try {
          await retryHandOvers(env)
          await pushDirectory(env)
          await refreshTeam(env)
          team = true
        } catch (e) {
          if (!(e instanceof RelayHttpError && e.status === 409)) error = (e as Error).message
        }
        return sendJson(res, 200, { folders, team, ...(error ? { error } : {}), status: await teamStatus(env, store) }), true
      }
      if (kind === 'follow' && method === 'PUT') {
        const b = Follow.parse(await readJsonBody(req, 4096))
        await setFollowed(ctx.dataDir, b.spaceId, b.followed)
        return sendJson(res, 200, await teamStatus(env, store)), true
      }
      if (kind === 'publish' && method === 'POST') {
        const b = Publish.parse(await readJsonBody(req, 4096))
        return sendJson(res, 200, await publishToSpace(env, b.recordingId, b.spaceId, b.mode)), true
      }
      if (kind === 'conflicts' && !id && method === 'GET') return sendJson(res, 200, { conflicts: await listConflicts(store) }), true
      if (kind === 'conflicts' && id && sub === 'resolve' && method === 'POST') {
        if (!REL_ID.test(id)) throw new LibraryError(400, `not an id: ${id}`)
        return sendJson(res, 200, await resolveConflict(store, id, Resolve.parse(await readJsonBody(req, 1024)).keep)), true
      }
      if (kind === 'follow' && method === 'GET') return sendJson(res, 200, await readFollow(ctx.dataDir)), true
      return sendJson(res, 404, { error: 'no such team route' }), true
    } catch (error) {
      const status = error instanceof RelayHttpError ? (error.status >= 500 ? 502 : error.status === 401 ? 422 : error.status)
        : error instanceof LibraryError ? error.status
        : error instanceof z.ZodError || error instanceof SyntaxError ? 400 : error instanceof BadId ? 404 : 500
      if (!res.headersSent) sendJson(res, status, { error: error instanceof z.ZodError ? error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ') : (error as Error).message })
      return true
    }
  }
}

/** The team recordings' pictures, from the relay with this computer's key, small ones only. */
async function posters(env: TeamEnv, ids: string[]): Promise<Record<string, string>> {
  const cache = await readFeatureJson(env.dataDir, 'teamsync', 'team', CacheItems).catch(() => undefined)
  const out: Record<string, string> = {}
  if (!cache || ids.length === 0) return out
  const { client } = await clientFor(env)
  for (const id of ids) {
    const name = cache.items.find((i) => i.id === id)?.poster
    if (!name) continue
    try {
      const bytes = await client.download(`/relay-api/team/recordings/${encodeURIComponent(id)}/files/${encodeURIComponent(name)}`)
      if (bytes.length <= POSTER_CAP) out[id] = `data:${name.endsWith('.jpg') ? 'image/jpeg' : 'image/png'};base64,${bytes.toString('base64')}`
    } catch { /* a picture that will not load leaves the card with its placeholder */ }
  }
  return out
}
