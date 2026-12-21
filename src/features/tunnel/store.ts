/**
 * The tunnel's files, all in <data>/tunnel/ (0700, files 0600):
 *   settings.json  provider, host name, custom command, whether it was on
 *   token          the named tunnel's connector token: a secret, written through the API, never read back out
 *   state.json     { url, provider, pid, startedAt } while a tunnel child runs; the MCP process and the share links read it
 */
import { chmod, mkdir, readFile, rm } from 'node:fs/promises'
import { rmSync } from 'node:fs'
import path from 'node:path'
import { atomicWrite } from '../../store/library.js'
import { readText } from '../../store/sealed.js'
import { readFeatureJson, writeFeatureJson } from '../store.js'
import { SettingsSchema, StateSchema, TOKEN, type Settings, type State } from './model.js'

export function tunnelDir(dataDir: string): string {
  return path.join(dataDir, 'tunnel')
}

export const stateFile = (dataDir: string): string => path.join(tunnelDir(dataDir), 'state.json')
const tokenFile = (dataDir: string): string => path.join(tunnelDir(dataDir), 'token')

export async function readSettings(dataDir: string): Promise<Settings> {
  return (await readFeatureJson(dataDir, 'tunnel', 'settings', SettingsSchema).catch(() => undefined)) ?? SettingsSchema.parse({})
}

export async function writeSettings(dataDir: string, settings: Settings): Promise<Settings> {
  return writeFeatureJson(dataDir, 'tunnel', 'settings', SettingsSchema, settings)
}

async function ensureDir(dataDir: string): Promise<void> {
  await mkdir(tunnelDir(dataDir), { recursive: true, mode: 0o700 })
  await chmod(tunnelDir(dataDir), 0o700)
}

export async function saveToken(dataDir: string, token: string): Promise<void> {
  const t = token.trim()
  if (!TOKEN.test(t)) throw new Error('that does not look like a Cloudflare tunnel token')
  await ensureDir(dataDir)
  await atomicWrite(tokenFile(dataDir), `${t}\n`)
}

export async function clearToken(dataDir: string): Promise<void> {
  await rm(tokenFile(dataDir), { force: true })
}

/** For the supervisor only: the token goes to cloudflared's environment and nowhere else. */
export async function readToken(dataDir: string): Promise<string | undefined> {
  try {
    const t = (await readText(tokenFile(dataDir))).trim()
    return TOKEN.test(t) ? t : undefined
  } catch {
    return undefined
  }
}

export async function hasToken(dataDir: string): Promise<boolean> {
  return Boolean(await readToken(dataDir))
}

export async function readState(dataDir: string): Promise<State | undefined> {
  try {
    return StateSchema.parse(JSON.parse(await readFile(stateFile(dataDir), 'utf8')))
  } catch {
    return undefined
  }
}

export async function writeState(dataDir: string, state: State): Promise<void> {
  await writeFeatureJson(dataDir, 'tunnel', 'state', StateSchema, state)
}

export async function removeState(dataDir: string): Promise<void> {
  await rm(stateFile(dataDir), { force: true })
}

/** Synchronous, for process exit handlers. */
export function removeStateSync(dataDir: string): void {
  rmSync(stateFile(dataDir), { force: true })
}

/** Whether a process id is alive (signal 0 checks without sending). */
export function alive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM'
  }
}

/** The state while its process lives; a leftover file of a dead process counts for nothing. */
export async function liveState(dataDir: string): Promise<State | undefined> {
  const state = await readState(dataDir)
  return state && alive(state.pid) ? state : undefined
}
