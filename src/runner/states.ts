/**
 * Signed-in states: Playwright storage state files (cookies and local storage) a person makes with
 * `formrec login <url> --name NAME`. They live in <data>/runner/states/<name>.json, 0600 in a 0700 folder. A
 * walkthrough names one ("auth": { "state": "shop" }); the file itself is never copied into a recording, echoed in a
 * tool result or read from anywhere else.
 */
import { constants } from 'node:fs'
import { chmod, mkdir, open, readdir, rm, stat } from 'node:fs/promises'
import path from 'node:path'
import { z } from 'zod'

export const STATE_NAME = /^[a-z0-9][a-z0-9-]{0,63}$/
export const STATE_MAX_BYTES = 8 * 1024 * 1024

const StorageStateSchema = z.object({
  cookies: z
    .array(
      z.object({
        name: z.string(),
        value: z.string(),
        domain: z.string(),
        path: z.string(),
        expires: z.number(),
        httpOnly: z.boolean(),
        secure: z.boolean(),
        sameSite: z.enum(['Strict', 'Lax', 'None']),
      }),
    )
    .max(5000),
  origins: z
    .array(z.object({ origin: z.string(), localStorage: z.array(z.object({ name: z.string(), value: z.string() })) }))
    .max(500),
})
export type StorageState = z.infer<typeof StorageStateSchema>

export function statesDir(dataDir: string): string {
  return path.join(dataDir, 'runner', 'states')
}

/** The file for a state name; the name is checked, so the path never leaves the states folder. */
export function stateFile(dataDir: string, name: string): string {
  if (!STATE_NAME.test(name)) throw new Error('state names are lower case letters, digits and dashes')
  return path.join(statesDir(dataDir), `${name}.json`)
}

export async function ensureStatesDir(dataDir: string): Promise<string> {
  const dir = statesDir(dataDir)
  await mkdir(dir, { recursive: true, mode: 0o700 })
  await chmod(path.dirname(dir), 0o700)
  await chmod(dir, 0o700)
  return dir
}

/** Read a saved state: a regular file (never a symlink), parsed and checked. */
export async function readState(dataDir: string, name: string): Promise<StorageState> {
  const file = stateFile(dataDir, name)
  const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0)
  const handle = await open(file, flags).catch((error: NodeJS.ErrnoException) => {
    throw new Error(
      error.code === 'ENOENT'
        ? `no signed-in state "${name}": the person makes it with formrec login <url> --name ${name}`
        : `cannot read the signed-in state "${name}": ${error.code ?? 'error'}`,
    )
  })
  try {
    const info = await handle.stat()
    if (!info.isFile()) throw new Error(`the signed-in state "${name}" is not a regular file`)
    if (info.size > STATE_MAX_BYTES) throw new Error(`the signed-in state "${name}" is larger than ${STATE_MAX_BYTES} bytes`)
    let raw: unknown
    try {
      raw = JSON.parse(await handle.readFile('utf8'))
    } catch {
      throw new Error(`the signed-in state "${name}" is not JSON`)
    }
    const parsed = StorageStateSchema.safeParse(raw)
    if (!parsed.success) throw new Error(`the signed-in state "${name}" is not a Playwright storage state`)
    return parsed.data
  } finally {
    await handle.close()
  }
}

/** The saved state names with their age, for agents and the CLI; never the contents. */
export async function listStates(dataDir: string): Promise<{ name: string; savedAt: string }[]> {
  const names = await readdir(statesDir(dataDir)).catch(() => [] as string[])
  const out: { name: string; savedAt: string }[] = []
  for (const file of names.sort()) {
    const name = file.replace(/\.json$/, '')
    if (!file.endsWith('.json') || !STATE_NAME.test(name)) continue
    const info = await stat(path.join(statesDir(dataDir), file)).catch(() => undefined)
    if (info?.isFile()) out.push({ name, savedAt: info.mtime.toISOString() })
  }
  return out
}

export async function removeState(dataDir: string, name: string): Promise<void> {
  await rm(stateFile(dataDir, name), { force: true })
}
