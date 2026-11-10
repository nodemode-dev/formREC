/**
 * The workspace feature: library profiles, the people this library knows, policies, branding, the activity log,
 * insights, retention and the privacy statement. Loom's workspace administration made local; see
 * docs/parity/workspace.md.
 *
 * Routes (all behind the run's token, JSON unless noted):
 *   GET    /api/workspace/profiles                 the profiles, which is active (opens next) and which is read now
 *   POST   /api/workspace/profiles                 { name, dir? } add one (a new or existing folder)
 *   PATCH  /api/workspace/profiles/:id             { name }
 *   DELETE /api/workspace/profiles/:id             take it off the list (its folder stays)
 *   POST   /api/workspace/profiles/:id/switch      remember it as active; { restart } says the app must reopen
 *   POST   /api/workspace/transfer                 { ids, to } move recordings to another profile
 *   GET    /api/workspace/people                   people and groups
 *   POST   /api/workspace/people                   { name, email, groups? }
 *   POST   /api/workspace/people/import            { format: csv|vcard, text }
 *   PATCH  /api/workspace/people/:id               { name?, groups?, active? }
 *   DELETE /api/workspace/people/:id?confirm=EMAIL  deactivated people only
 *   POST   /api/workspace/groups                   { name };  DELETE /api/workspace/groups/:id
 *   GET|PATCH /api/workspace/account               display name and email;  PUT|GET|DELETE /api/workspace/account/avatar
 *   GET|PATCH /api/workspace/policy                the policy (src/features/workspace/policy.ts)
 *   GET|PATCH /api/workspace/recordings/:id/settings  one recording's video settings (video-settings.ts)
 *   GET|PATCH /api/workspace/branding              PUT|GET|DELETE /api/workspace/branding/logo (PNG or JPEG body)
 *   GET    /api/workspace/activity?action=&actor=&since=&until=&limit=   newest first;  GET /api/workspace/activity.csv
 *   GET    /api/workspace/insights                 counts, storage per profile, largest, per month; and usage
 *   GET    /api/workspace/retention?dry=1          what a sweep would do;  POST /api/workspace/retention/sweep
 *   GET    /api/workspace/trash                    POST /api/workspace/trash/:id/restore
 *   POST   /api/workspace/archive/:id              { archived }
 *   GET    /api/workspace/privacy                  the data folder's mode and any loose file
 */
import { readFile } from 'node:fs/promises'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { z } from 'zod'
import { sendJson } from '../../server/http.js'
import { readJsonBody } from '../../server/files.js'
import { BadId, Library } from '../../store/library.js'
import type { Feature, FeatureContext, FeatureRoutes } from '../types.js'
import { BrandingPatchSchema, branding, policy, PolicyPatchSchema, setBranding, setPolicy } from './policy.js'
import { addProfile, forgetProfile, moveRecordings, ProfileError, profilesView, renameProfile, switchProfile } from './profiles.js'
import {
  AccountPatchSchema, addGroup, addPeople, deletePerson, imagePath, NewPersonSchema, parseContacts, PeopleError, PersonPatchSchema,
  readAccount, readPeople, removeGroup, removeImage, saveImage, setAccount, setAvatar, updatePerson,
} from './people.js'
import { activityCsv, logActivity, readActivity } from './activity.js'
import { insights, privacyCheck, usage } from './insights.js'
import { DAY_MS, listTrash, planSweep, restoreRecording, setArchived, sweep } from './retention.js'
import { registerTools } from './mcp.js'
import { applyDefaults, setVideoSettings, videoSettings } from './video-settings.js'
import { LibraryError } from '../library/store.js'

export { policy, branding, PolicySchema, BrandingSchema, mayCreateLink, clampExpiry, passcodeAllowed, gatedEmailAllowed } from './policy.js'
export { logActivity } from './activity.js'
export { recordingDefault, recordingDefaults, recordingNoiseFilter, setVideoSettings, stitchAllowed, videoSettings, VIDEO_KEYS, VIDEO_LABELS } from './video-settings.js'
export { knownEmail, groupsOf, readAccount, imagePath } from './people.js'
export { activeDataDir } from './profiles.js'

const IMAGE_MAX = 2 * 1024 * 1024

async function readRaw(req: IncomingMessage, limit: number): Promise<Buffer> {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of req) {
    size += (chunk as Buffer).length
    if (size > limit) throw new PeopleError(413, 'the image is larger than 2 MB')
    chunks.push(chunk as Buffer)
  }
  return Buffer.concat(chunks)
}

function statusOf(error: unknown): number {
  if (error instanceof ProfileError || error instanceof PeopleError || error instanceof LibraryError) return error.status
  if (error instanceof z.ZodError || error instanceof SyntaxError || error instanceof BadId) return 400
  if (/^no (trashed )?recording/.test((error as Error).message)) return 404
  if (/already has/.test((error as Error).message)) return 409
  return 500
}

async function sendImage(res: ServerResponse, file: string | undefined): Promise<void> {
  if (!file) { res.writeHead(404, { 'Cache-Control': 'no-store' }).end(); return }
  const bytes = await readFile(file)
  res.writeHead(200, { 'Content-Type': file.endsWith('.png') ? 'image/png' : 'image/jpeg', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' }).end(bytes)
}

function routes(ctx: FeatureContext): FeatureRoutes {
  const data = ctx.dataDir
  const log = (action: string, target?: string, detail?: string): Promise<unknown> => logActivity(data, { actor: 'owner', action, target, detail }, ctx.now())
  return async (req, res, parts, url) => {
    if (parts[1] !== 'workspace') return false
    const [, , kind, id, sub] = parts
    const method = req.method ?? 'GET'
    const body = async (): Promise<unknown> => readJsonBody(req, 4 * 1024 * 1024)
    try {
      if (kind === 'profiles') {
        if (!id && method === 'GET') return done(res, await profilesView(data))
        if (!id && method === 'POST') {
          const input = z.object({ name: z.string(), dir: z.string().optional() }).strict().parse(await body())
          const p = await addProfile(data, input, ctx.now())
          await log('profile-added', p.id, p.dir)
          return done(res, p, 201)
        }
        if (id && !sub && method === 'PATCH') {
          const p = await renameProfile(data, id, z.object({ name: z.string() }).strict().parse(await body()).name)
          await log('profile-renamed', p.id, p.name)
          return done(res, p)
        }
        if (id && !sub && method === 'DELETE') { await forgetProfile(data, id); await log('profile-removed', id); return done(res, { ok: true }) }
        if (id && sub === 'switch' && method === 'POST') {
          const result = await switchProfile(data, id)
          await log('profile-switched', id, result.profile.dir)
          return done(res, result)
        }
      }
      if (kind === 'transfer' && !id && method === 'POST') {
        const input = z.object({ ids: z.array(z.string()).min(1).max(500), to: z.string() }).strict().parse(await body())
        const result = await moveRecordings(data, input.ids, input.to)
        for (const moved of result.moved) {
          try { ctx.events.emit('removed', moved) } catch { /* ignored */ }
          await log('moved', moved, `to profile ${result.to.id}`)
          await logActivity(result.to.dir, { actor: 'owner', action: 'imported', target: moved, detail: 'moved from another profile' }, ctx.now())
        }
        return done(res, result)
      }
      if (kind === 'people') {
        if (!id && method === 'GET') return done(res, await readPeople(data))
        if (!id && method === 'POST') {
          const result = await addPeople(data, [NewPersonSchema.parse(await body())], ctx.now())
          if (result.added.length === 0) throw new PeopleError(409, 'someone with that email is already here')
          await log('person-added', result.added[0]!.email)
          return done(res, result.added[0], 201)
        }
        if (id === 'import' && method === 'POST') {
          const input = z.object({ format: z.enum(['csv', 'vcard']), text: z.string().max(4 * 1024 * 1024) }).strict().parse(await body())
          const parsed = parseContacts(input.text, input.format)
          const result = await addPeople(data, parsed.contacts, ctx.now())
          await log('people-imported', undefined, `${result.added.length} added, ${result.skipped.length} already known, ${parsed.rejected} without an email`)
          return done(res, { added: result.added.length, skipped: result.skipped.length, rejected: parsed.rejected })
        }
        if (id && method === 'PATCH') {
          const p = await updatePerson(data, id, PersonPatchSchema.parse(await body()))
          await log(p.active ? 'person-changed' : 'person-deactivated', p.email)
          return done(res, p)
        }
        if (id && method === 'DELETE') {
          const p = await deletePerson(data, id, url.searchParams.get('confirm') ?? '')
          await log('person-deleted', p.email)
          return done(res, { ok: true })
        }
      }
      if (kind === 'groups') {
        if (!id && method === 'POST') {
          const g = await addGroup(data, z.object({ name: z.string() }).strict().parse(await body()).name)
          await log('group-added', g.id)
          return done(res, g, 201)
        }
        if (id && method === 'DELETE') { await removeGroup(data, id); await log('group-removed', id); return done(res, { ok: true }) }
      }
      if (kind === 'account') {
        if (!id && method === 'GET') return done(res, await readAccount(data))
        if (!id && method === 'PATCH') {
          const a = await setAccount(data, AccountPatchSchema.parse(await body()))
          await log('account-changed')
          return done(res, a)
        }
        if (id === 'avatar') return await image(req, res, 'avatar', method)
      }
      if (kind === 'policy' && !id) {
        if (method === 'GET') return done(res, await policy(data))
        if (method === 'PATCH') {
          const result = await setPolicy(data, PolicyPatchSchema.parse(await body()))
          if (result.changed.length) await log('policy-changed', 'policy', result.changed.join(', '))
          return done(res, result.policy)
        }
      }
      if (kind === 'recordings' && id && sub === 'settings') {
        ctx.library.folder(id)
        if (!(await ctx.library.exists(id))) throw new PeopleError(404, `no recording ${id}`)
        if (method === 'GET') return done(res, await videoSettings(ctx.library, id))
        if (method === 'PATCH') {
          const patch = PolicyPatchSchema.shape.recordingDefaults.unwrap().parse(await body())
          const value = await setVideoSettings(ctx.library, id, patch)
          await log('video-settings-changed', id, Object.keys(patch).join(', '))
          return done(res, value)
        }
      }
      if (kind === 'branding') {
        if (!id && method === 'GET') return done(res, await branding(data))
        if (!id && method === 'PATCH') {
          const b = await setBranding(data, BrandingPatchSchema.parse(await body()))
          await log('branding-changed')
          return done(res, b)
        }
        if (id === 'logo') return await image(req, res, 'logo', method)
      }
      if (kind === 'activity' && !id && method === 'GET') {
        return done(res, await readActivity(data, query(url)))
      }
      if (kind === 'activity.csv' && !id && method === 'GET') {
        const { entries } = await readActivity(data, { ...query(url), limit: 10_000 })
        await log('exported', 'activity log', `${entries.length} entries as CSV`)
        res.writeHead(200, { 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': 'attachment; filename="formrec-activity.csv"', 'Cache-Control': 'no-store' }).end(activityCsv(entries))
        return true
      }
      if (kind === 'insights' && !id && method === 'GET') {
        return done(res, { ...(await insights(ctx.library, data, ctx.now())), usage: await usage(ctx.library, data) })
      }
      if (kind === 'retention') {
        if (!id && method === 'GET') return done(res, { plan: await planSweep(ctx.library, data, ctx.now()) })
        if (id === 'sweep' && method === 'POST') return done(res, { done: await sweep(ctx.library, data, ctx.now()) })
      }
      if (kind === 'trash') {
        // The library's one Trash; the library store logs the restore.
        if (!id && method === 'GET') return done(res, { items: await listTrash(ctx.library, data) })
        if (id && sub === 'restore' && method === 'POST') {
          const rec = await restoreRecording(ctx.library, data, id)
          return done(res, { id: rec.id })
        }
      }
      if (kind === 'archive' && id && method === 'POST') {
        const archived = z.object({ archived: z.boolean() }).strict().parse(await body()).archived
        return done(res, await setArchived(ctx.library, id, archived, ctx.now()))
      }
      if (kind === 'privacy' && !id && method === 'GET') return done(res, await privacyCheck(data))
      sendJson(res, 404, { error: 'not found' })
      return true
    } catch (error) {
      sendJson(res, statusOf(error), { error: (error as Error).message })
      return true
    }
  }

  async function image(req: IncomingMessage, res: ServerResponse, name: 'avatar' | 'logo', method: string): Promise<boolean> {
    const kindOf = async (): Promise<'png' | 'jpg' | null> => (name === 'logo' ? (await branding(data)).logo : (await readAccount(data)).avatar)
    if (method === 'GET') { await sendImage(res, await imagePath(data, name, await kindOf())); return true }
    if (method === 'PUT') {
      const kind = await saveImage(data, name, await readRaw(req, IMAGE_MAX))
      if (name === 'logo') await setBranding(data, { logo: kind })
      else await setAvatar(data, kind)
      await log(name === 'logo' ? 'branding-changed' : 'account-changed', name)
      return done(res, { kind })
    }
    if (method === 'DELETE') {
      await removeImage(data, name)
      if (name === 'logo') await setBranding(data, { logo: null })
      else await setAvatar(data, null)
      await log(name === 'logo' ? 'branding-changed' : 'account-changed', name, 'removed')
      return done(res, { ok: true })
    }
    sendJson(res, 405, { error: 'method not allowed' })
    return true
  }
}

function query(url: URL): { action?: string; actor?: string; since?: string; until?: string; limit?: number } {
  const get = (k: string): string | undefined => url.searchParams.get(k) || undefined
  const limit = Number(get('limit') ?? 500)
  return { action: get('action'), actor: get('actor'), since: get('since'), until: get('until'), limit: Number.isFinite(limit) ? limit : 500 }
}

function done(res: ServerResponse, value: unknown, status = 200): true {
  sendJson(res, status, value)
  return true
}

let timer: NodeJS.Timeout | undefined
let first: NodeJS.Timeout | undefined

/** The daily retention sweep: once shortly after start, then every day, on the app's clock. */
export function scheduleSweeps(library: Library, dataDir: string, now: () => Date, timers = { setTimeout, setInterval }): { first: NodeJS.Timeout; daily: NodeJS.Timeout } {
  const run = (): void => { void sweep(library, dataDir, now()).catch(() => undefined) }
  const a = timers.setTimeout(run, 5_000)
  const b = timers.setInterval(run, DAY_MS)
  a.unref?.()
  b.unref?.()
  return { first: a, daily: b }
}

export const feature: Feature = {
  id: 'workspace',
  routes,
  async start(ctx) {
    ctx.events.on('saved', (rec) => {
      void applyDefaults(ctx.library, rec.id).catch(() => undefined)
      void logActivity(ctx.dataDir, { actor: rec.source === 'agent' ? 'agent' : 'owner', action: 'saved', target: rec.id, detail: rec.title.slice(0, 200) }, ctx.now())
    })
    ctx.events.on('removed', (id) => { void logActivity(ctx.dataDir, { actor: 'owner', action: 'removed', target: id }, ctx.now()) })
    const t = scheduleSweeps(ctx.library, ctx.dataDir, ctx.now)
    first = t.first
    timer = t.daily
  },
  async stop() {
    if (first) clearTimeout(first)
    if (timer) clearInterval(timer)
    first = undefined
    timer = undefined
  },
  mcp: registerTools,
}
