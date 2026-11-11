/**
 * Library profiles: FormRec's local answer to Loom's workspaces. A profile is a data folder with its own library,
 * token, policies and people. One folder is the home: it keeps the list of profiles in <home>/workspace/profiles.json
 * and remembers the active one. Every other profile folder carries a pointer back, <dir>/workspace/home.json, so the
 * list is found whichever folder FormRec was started in.
 *
 * Switching remembers the active profile, and under `formrec serve` (plain and desktop) the running app is closed and
 * the profile's folder opened on the same port at once (src/serve.ts); a process without that host opens it the next
 * time it starts (when FORMREC_DATA is not set). The CLI and MCP keep reading FORMREC_DATA, so an agent is pointed at a profile by starting
 * its MCP server with FORMREC_DATA=<that folder>; `mcpLine` builds the line.
 */
import { cp, mkdir, rename, rm, stat } from 'node:fs/promises'
import path from 'node:path'
import { z } from 'zod'
import { readFeatureJson, writeFeatureJson } from '../store.js'
import { FEATURE_ID } from './policy.js'

const PROFILE_ID = /^[a-z0-9][a-z0-9-]{0,40}$/
const REC_ID = /^[a-z0-9][a-z0-9-]{0,80}$/

export const ProfileSchema = z.object({
  id: z.string().regex(PROFILE_ID),
  name: z.string().trim().min(1).max(60),
  /** An absolute folder. */
  dir: z.string().min(1).refine((d) => path.isAbsolute(d), 'must be an absolute path'),
  createdAt: z.string(),
})
export type Profile = z.infer<typeof ProfileSchema>

export const ProfilesSchema = z.object({
  active: z.string().regex(PROFILE_ID),
  profiles: z.array(ProfileSchema).min(1).max(50),
})
export type Profiles = z.infer<typeof ProfilesSchema>

const HomeSchema = z.object({ home: z.string().refine((d) => path.isAbsolute(d)) })

export class ProfileError extends Error {
  constructor(readonly status: number, message: string) { super(message) }
}

/** The home folder for a data folder: the pointer's target, or the folder itself. */
export async function homeOf(dataDir: string): Promise<string> {
  const pointer = await readFeatureJson(dataDir, FEATURE_ID, 'home', HomeSchema).catch(() => undefined)
  return pointer ? path.resolve(pointer.home) : path.resolve(dataDir)
}

function slug(name: string): string {
  const s = name.toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 32)
  return s === '' ? 'profile' : s
}

/** The list (made on first read, with the home as "Personal"). */
export async function readProfiles(dataDir: string, now = new Date(), persist = true): Promise<{ home: string; list: Profiles }> {
  const home = await homeOf(dataDir)
  const saved = await readFeatureJson(home, FEATURE_ID, 'profiles', ProfilesSchema).catch(() => undefined)
  if (saved) return { home, list: saved }
  const list: Profiles = { active: 'personal', profiles: [{ id: 'personal', name: 'Personal', dir: home, createdAt: now.toISOString() }] }
  if (persist) await writeFeatureJson(home, FEATURE_ID, 'profiles', ProfilesSchema, list)
  return { home, list }
}

async function save(home: string, list: Profiles): Promise<Profiles> {
  return writeFeatureJson(home, FEATURE_ID, 'profiles', ProfilesSchema, list)
}

/** What a client is shown: each profile, which is active (opens next), and which this process reads now. */
export async function profilesView(dataDir: string, persist = true): Promise<{ home: string; current: string; active: string; profiles: (Profile & { current: boolean; active: boolean })[] }> {
  const { home, list } = await readProfiles(dataDir, new Date(), persist)
  const here = path.resolve(dataDir)
  const current = list.profiles.find((p) => path.resolve(p.dir) === here)?.id ?? ''
  return {
    home,
    current,
    active: list.active,
    profiles: list.profiles.map((p) => ({ ...p, current: p.id === current, active: p.id === list.active })),
  }
}

/** Add a profile: an existing or new folder (default <home>/profiles/<slug>). The folder is made private. */
export async function addProfile(dataDir: string, input: { name: string; dir?: string }, now = new Date()): Promise<Profile> {
  const { home, list } = await readProfiles(dataDir, now)
  const name = z.string().trim().min(1).max(60).parse(input.name)
  let id = slug(name)
  for (let n = 2; list.profiles.some((p) => p.id === id); n++) id = `${slug(name)}-${n}`
  if (input.dir !== undefined && !path.isAbsolute(input.dir)) throw new ProfileError(400, 'the folder must be an absolute path')
  const dir = path.resolve(input.dir ?? path.join(home, 'profiles', id))
  if (list.profiles.some((p) => path.resolve(p.dir) === dir)) throw new ProfileError(409, 'that folder is already a profile')
  const info = await stat(dir).catch(() => undefined)
  if (info && !info.isDirectory()) throw new ProfileError(400, 'that path is a file, not a folder')
  await mkdir(dir, { recursive: true, mode: 0o700 })
  if (dir !== home) await writeFeatureJson(dir, FEATURE_ID, 'home', HomeSchema, { home })
  const profile = ProfileSchema.parse({ id, name, dir, createdAt: now.toISOString() })
  await save(home, { ...list, profiles: [...list.profiles, profile] })
  return profile
}

export async function renameProfile(dataDir: string, id: string, name: string): Promise<Profile> {
  const { home, list } = await readProfiles(dataDir)
  const found = list.profiles.find((p) => p.id === id)
  if (!found) throw new ProfileError(404, `no profile ${id}`)
  const next = { ...found, name: z.string().trim().min(1).max(60).parse(name) }
  await save(home, { ...list, profiles: list.profiles.map((p) => (p.id === id ? next : p)) })
  return next
}

/** Take a profile off the list. Its folder and recordings are left where they are; the home and the active one stay. */
export async function forgetProfile(dataDir: string, id: string): Promise<void> {
  const { home, list } = await readProfiles(dataDir)
  const found = list.profiles.find((p) => p.id === id)
  if (!found) throw new ProfileError(404, `no profile ${id}`)
  if (path.resolve(found.dir) === home) throw new ProfileError(409, 'the home profile keeps the list and cannot be removed')
  if (list.active === id) throw new ProfileError(409, 'switch to another profile first')
  if (path.resolve(found.dir) === path.resolve(dataDir)) throw new ProfileError(409, 'FormRec is reading this profile now')
  await save(home, { ...list, profiles: list.profiles.filter((p) => p.id !== id) })
}

/** One profile of the list. */
export async function findProfile(dataDir: string, id: string): Promise<Profile> {
  const { list } = await readProfiles(dataDir)
  const profile = list.profiles.find((p) => p.id === id)
  if (!profile) throw new ProfileError(404, `no profile ${id}`)
  return profile
}

/** Remember id as the active profile. Returns it and whether this process must restart to read it. */
export async function switchProfile(dataDir: string, id: string): Promise<{ profile: Profile; restart: boolean }> {
  const { home, list } = await readProfiles(dataDir)
  const profile = list.profiles.find((p) => p.id === id)
  if (!profile) throw new ProfileError(404, `no profile ${id}`)
  await save(home, { ...list, active: id })
  return { profile, restart: path.resolve(profile.dir) !== path.resolve(dataDir) }
}

/** The folder `formrec serve` opens when FORMREC_DATA is not set: the active profile's, else dataDir. */
export async function activeDataDir(dataDir: string): Promise<string> {
  try {
    const home = await homeOf(dataDir)
    const saved = await readFeatureJson(home, FEATURE_ID, 'profiles', ProfilesSchema)
    const active = saved?.profiles.find((p) => p.id === saved.active)
    if (!active) return dataDir
    const info = await stat(active.dir).catch(() => undefined)
    return info?.isDirectory() ? active.dir : dataDir
  } catch {
    return dataDir
  }
}

/** The command that starts an MCP server reading this profile. */
export function mcpLine(cli: string, dir: string): string {
  return `claude mcp add formrec-${path.basename(dir).replace(/[^a-z0-9-]/gi, '').toLowerCase() || 'profile'} --env FORMREC_DATA=${dir} -- node ${cli} mcp`
}

/**
 * Move recordings from this profile to another (Loom's "transfer content between workspaces": a move, not a copy).
 * A recording whose id already exists there is skipped, never overwritten. Each folder is renamed when both are on
 * one disk, else copied then removed.
 */
export async function moveRecordings(dataDir: string, ids: readonly string[], toId: string): Promise<{ moved: string[]; skipped: { id: string; reason: string }[]; to: Profile }> {
  const { list } = await readProfiles(dataDir)
  const to = list.profiles.find((p) => p.id === toId)
  if (!to) throw new ProfileError(404, `no profile ${toId}`)
  if (path.resolve(to.dir) === path.resolve(dataDir)) throw new ProfileError(400, 'the recordings are already in that profile')
  const moved: string[] = []
  const skipped: { id: string; reason: string }[] = []
  const destRoot = path.join(to.dir, 'recordings')
  await mkdir(destRoot, { recursive: true, mode: 0o700 })
  for (const id of ids) {
    if (!REC_ID.test(id)) { skipped.push({ id, reason: 'not a recording id' }); continue }
    const from = path.join(dataDir, 'recordings', id)
    const dest = path.join(destRoot, id)
    if (!(await stat(path.join(from, 'recording.json')).catch(() => undefined))) { skipped.push({ id, reason: 'no such recording' }); continue }
    if (await stat(dest).catch(() => undefined)) { skipped.push({ id, reason: 'that profile already has a recording with this id' }); continue }
    try {
      await rename(from, dest)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EXDEV') throw error
      await cp(from, dest, { recursive: true, errorOnExist: true, force: false })
      await rm(from, { recursive: true, force: true })
    }
    moved.push(id)
  }
  return { moved, skipped, to }
}
