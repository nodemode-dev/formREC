/**
 * FormPortal's apps folder and install records, read the way FormPortal reads them (CONTRACTS.md C1,
 * formportal/core/src/portal.rs apps_dir, app_dir and app_base). FormREC uses it to say whether FormCut, which it
 * hands recordings to, is installed through FormPortal, wherever the person moved FormPortal's apps folder.
 */
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const PREFS_FILE = 'preferences.json'
const STATE_FILE = 'installed.json'
export const CHANNELS = ['stable', 'beta', 'nightly'] as const

function home(env: NodeJS.ProcessEnv): string {
  return env.HOME || env.USERPROFILE || os.homedir()
}

function isDir(p: string): boolean {
  try { return statSync(p).isDirectory() } catch { return false }
}

export function portal_root(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): string {
  const own = env.FORMPORTAL_ROOT?.trim()
  if (own) return own
  if (platform === 'darwin') {
    const support = path.join(home(env), 'Library', 'Application Support')
    const now = path.join(support, 'studio.formai.portal')
    const old = path.join(support, 'dev.formai.portal')
    return isDir(old) && !existsSync(now) ? old : now
  }
  if (platform === 'win32') return path.join(env.LOCALAPPDATA || path.join(home(env), 'AppData', 'Local'), 'FormPortal')
  return path.join(env.XDG_DATA_HOME || path.join(home(env), '.local', 'share'), 'formportal')
}

function readRecord(file: string): Record<string, unknown> {
  try {
    const data: unknown = JSON.parse(readFileSync(file, 'utf8'))
    return data && typeof data === 'object' && !Array.isArray(data) ? (data as Record<string, unknown>) : {}
  } catch {
    return {}
  }
}

const chosen = (value: unknown): string | undefined => (typeof value === 'string' && value.trim() ? value : undefined)

export function apps_folder(product: string, root: string = portal_root()): string {
  const prefs = readRecord(path.join(root, PREFS_FILE))
  const folders = prefs.app_folders
  const own = folders && typeof folders === 'object' && !Array.isArray(folders) ? chosen((folders as Record<string, unknown>)[product]) : undefined
  return own ?? chosen(prefs.apps_folder) ?? path.join(root, 'apps')
}

export function install_path(product: string, channel: string = 'stable', root: string = portal_root()): string | undefined {
  const installs = readRecord(path.join(root, STATE_FILE)).installs
  if (!Array.isArray(installs)) return undefined
  for (const install of installs as unknown[]) {
    if (!install || typeof install !== 'object') continue
    const one = install as Record<string, unknown>
    if (one.product !== product || one.channel !== channel) continue
    const current = one.current
    const found = current && typeof current === 'object' ? (current as Record<string, unknown>).path : undefined
    return typeof found === 'string' && found ? found : undefined
  }
  return undefined
}

const real = (p: string): string => { try { return realpathSync(p) } catch { return path.resolve(p) } }

export function is_portal_install(product: string, file: string, root: string = portal_root()): boolean {
  const folder = real(path.join(apps_folder(product, root), product))
  const rel = path.relative(folder, real(file))
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))
}

/** The first channel's install that exists and sits in FormPortal's folder for the product, or undefined. */
export function installed(product: string, root: string = portal_root()): string | undefined {
  for (const channel of CHANNELS) {
    const found = install_path(product, channel, root)
    if (found && existsSync(found) && is_portal_install(product, found, root)) return found
  }
  return undefined
}
