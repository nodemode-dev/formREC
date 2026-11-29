/**
 * Player links: what a link handed out of the app (an MCP answer, `formrec record`) carries instead of the run's token.
 * Each recording's player key is an HMAC of its id under one secret, <data>/player-links/key (0600 in a 0700 folder),
 * so a key opens that one recording's player and nothing else. `rotatePlayerLinks` replaces the secret, which makes every
 * player link given so far stop working at once.
 *
 * The key is checked by `playerLinkGate`, which answers two routes before the main token check, and nothing else:
 *   GET /api/player/:id?key=          the recording (what the player draws)
 *   GET /api/player/:id/:file?key=    its video, tracks, captions and chapters (the core media names, server/http.ts MEDIA)
 * A player key never reaches any other route: the main server still asks for the run's token there.
 */
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import { constants } from 'node:fs'
import { chmod, copyFile, link, mkdir, readFile, unlink, writeFile } from 'node:fs/promises'
import path from 'node:path'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { atomicWrite, type Library } from '../store/library.js'
import { sendFile, TYPES } from './files.js'
import { MEDIA, sendJson as send } from './http.js'

const SECRET = /^[A-Za-z0-9_-]{43,128}$/
const ID = /^[a-z0-9][a-z0-9-]{0,80}$/

export function playerSecretFile(dataDir: string): string {
  return path.join(dataDir, 'player-links', 'key')
}

async function secretDir(dataDir: string): Promise<void> {
  const dir = path.dirname(playerSecretFile(dataDir))
  await mkdir(dir, { recursive: true, mode: 0o700 })
  await chmod(dir, 0o700)
}

const fresh = (): string => randomBytes(32).toString('base64url')

/** A new secret in place of the old one (a rename, so a reader sees the old or the new, never part of one). */
async function writeSecret(dataDir: string): Promise<string> {
  await secretDir(dataDir)
  const secret = fresh()
  await atomicWrite(playerSecretFile(dataDir), `${secret}\n`)
  return secret
}

/**
 * The first secret. Several links are keyed at once (an answer's text and its structured value, another process on
 * the same folder), so only one secret may win: the file is linked into place, which fails when one is already there,
 * and then that one is read.
 */
async function createSecret(dataDir: string): Promise<string> {
  await secretDir(dataDir)
  const file = playerSecretFile(dataDir)
  const temp = `${file}.${randomBytes(4).toString('hex')}.tmp`
  const secret = fresh()
  await writeFile(temp, `${secret}\n`, { mode: 0o600 })
  try {
    await placeNew(temp, file)
    return secret
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
    // A file that is there but holds no secret (cut short, edited) opens no link; a new one takes its place.
    return (await readSecret(dataDir)) ?? (await writeSecret(dataDir))
  } finally {
    await unlink(temp).catch(() => undefined)
  }
}

/** Codes for a file system with no hard links (exFAT, FAT32, some network shares). */
const NO_LINKS = new Set(['ENOTSUP', 'EOPNOTSUPP', 'ENOSYS', 'EPERM', 'EXDEV'])

/** Put temp at file only when nothing is there (EEXIST otherwise): a hard link, else an exclusive copy. */
async function placeNew(temp: string, file: string): Promise<void> {
  try {
    await link(temp, file)
  } catch (error) {
    if (!NO_LINKS.has((error as NodeJS.ErrnoException).code ?? '')) throw error
    await copyFile(temp, file, constants.COPYFILE_EXCL)
  }
}

const creating = new Map<string, Promise<string>>()

async function secretFor(dataDir: string): Promise<string> {
  const found = await readSecret(dataDir)
  if (found) return found
  let pending = creating.get(dataDir)
  if (!pending) {
    pending = createSecret(dataDir).finally(() => creating.delete(dataDir))
    creating.set(dataDir, pending)
  }
  return pending
}

async function readSecret(dataDir: string): Promise<string | undefined> {
  try {
    const text = (await readFile(playerSecretFile(dataDir), 'utf8')).trim()
    return SECRET.test(text) ? text : undefined
  } catch {
    return undefined
  }
}

function keyOf(secret: string, id: string): string {
  return createHmac('sha256', secret).update(`formrec-player\0${id}`).digest('base64url')
}

/** The player key for one recording, making the secret on first use. */
export async function playerKey(dataDir: string, id: string): Promise<string> {
  if (!ID.test(id)) throw new Error(`not a recording id: ${id}`)
  return keyOf(await secretFor(dataDir), id)
}

/** Whether a key opens this recording's player. With no secret yet, nothing does. */
export async function playerKeyMatches(dataDir: string, id: string, given: string | null | undefined): Promise<boolean> {
  if (!given || !ID.test(id)) return false
  const secret = await readSecret(dataDir)
  if (!secret) return false
  const a = Buffer.from(keyOf(secret, id))
  const b = Buffer.from(given)
  return a.length === b.length && timingSafeEqual(a, b)
}

/** A new secret: every player link given so far stops working on its next request. */
export async function rotatePlayerLinks(dataDir: string): Promise<void> {
  await writeSecret(dataDir)
}

/** The link that opens one recording's player at `origin` (http://127.0.0.1:<port>), with its key and no run token. */
export async function playerLinkFor(dataDir: string, origin: string, id: string): Promise<string> {
  return `${origin.replace(/\/+$/, '')}/?player=${await playerKey(dataDir, id)}#/f/${id}`
}

/** The player link's door (a gate in server/http.ts): /api/player/ only, answered here whatever the outcome. */
export function playerLinkGate(library: Library) {
  return async (req: IncomingMessage, res: ServerResponse, parts: string[], url: URL): Promise<boolean> => {
    if (parts[1] !== 'player') return false
    const [, , id, file] = parts
    if (req.method !== 'GET' || !id || parts.length > 4 || (file !== undefined && !MEDIA.test(file))) {
      send(res, 404, { error: 'no such route' })
      return true
    }
    const bearer = /^Bearer (.+)$/.exec(req.headers.authorization ?? '')?.[1]
    if (!(await playerKeyMatches(library.dataDir, id, bearer ?? url.searchParams.get('key')))) {
      send(res, 401, { error: 'this player link is not valid (it may have been replaced in Settings)' })
      return true
    }
    let rec
    try {
      rec = await library.get(id)
    } catch {
      rec = undefined
    }
    if (!rec) {
      send(res, 404, { error: `no recording ${id}` })
      return true
    }
    res.setHeader('Referrer-Policy', 'no-referrer')
    if (file === undefined) send(res, 200, rec)
    else await sendFile(req, res, path.join(library.folder(id), file), TYPES[path.extname(file)] ?? 'application/octet-stream')
    return true
  }
}
