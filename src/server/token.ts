import { readFile, writeFile, mkdir, chmod } from 'node:fs/promises'
import path from 'node:path'
import { randomBytes, timingSafeEqual } from 'node:crypto'

const TOKEN = /^[A-Za-z0-9_-]{32,128}$/

/**
 * The API's session token: FORMREC_TOKEN, else <data>/token (made once, 0600).
 * Loopback is shared by every program on the computer, so nothing that
 * serves recordings answers without it.
 */
export async function loadToken(dataDir: string, env: NodeJS.ProcessEnv = process.env): Promise<string> {
  if (env.FORMREC_TOKEN) {
    if (!TOKEN.test(env.FORMREC_TOKEN)) throw new Error('FORMREC_TOKEN must be 32 to 128 url-safe characters')
    return env.FORMREC_TOKEN
  }
  const file = path.join(dataDir, 'token')
  try {
    const existing = (await readFile(file, 'utf8')).trim()
    if (TOKEN.test(existing)) return existing
  } catch {
    // no token yet: make one below
  }
  await mkdir(dataDir, { recursive: true, mode: 0o700 })
  const token = randomBytes(32).toString('base64url')
  await writeFile(file, `${token}\n`, { mode: 0o600 })
  await chmod(file, 0o600)
  return token
}

export function tokenMatches(expected: string, given: string | undefined | null): boolean {
  if (!given) return false
  const a = Buffer.from(expected)
  const b = Buffer.from(given)
  return a.length === b.length && timingSafeEqual(a, b)
}
