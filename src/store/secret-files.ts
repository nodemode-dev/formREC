/**
 * The files under a data folder that hold passwords, tokens or private keys beside other settings. They are written
 * sealed (sealed.ts, AES-256-GCM) with a key that lives in the user's config folder, never in the data folder.
 */
import { randomBytes } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { configDir, writePrivate } from './form-secrets.js'
import { isSmallSealed, setSecretKey, writeAtomic } from './sealed.js'

const FILES = [
  'mail/settings.json', 'zoom/secrets.json', 'integrations/connections.json', 'analytics/secrets.json',
  'live/destinations.json', 'meetings/accounts.json', 'share/auth.json', 'relay/key.json', 'sso/saml-keys.json',
  'tunnel/token',
]
const KEY_NAME = 'files.key'
const KEY_BYTES = 32

const holdsSecrets = (file: string): boolean => FILES.includes(file.split(path.sep).slice(-2).join('/'))

function readKey(keyFile: string): Buffer | undefined {
  let raw: Buffer
  try {
    raw = readFileSync(keyFile)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw new Error(`the key file ${keyFile} cannot be read`)
  }
  if (raw.length !== KEY_BYTES) throw new Error(`the key file ${keyFile} is not a 32-byte key; it was left as it is`)
  return raw
}

let inUse = false

/** For FormREC on a person's computer. A relay keeps to its own seal key (relay/server.ts). */
export function useSecretFiles(keyDir: string = configDir('formrec')): void {
  const keyFile = path.join(keyDir, KEY_NAME)
  let held: Buffer | undefined
  inUse = true
  setSecretKey((file, create) => {
    if (!holdsSecrets(file)) return undefined
    held ??= readKey(keyFile)
    if (held) return held
    if (!create) throw new Error(`the key file ${keyFile} is missing, so ${file} cannot be opened; restore it, or remove that file to start over`)
    try {
      writePrivate(keyFile, randomBytes(KEY_BYTES), true)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
    }
    held = readKey(keyFile)
    if (!held) throw new Error(`the key file ${keyFile} could not be made, so nothing was saved`)
    return held
  })
}

/** Seal the ones an earlier version left plain, before the app that reads them opens. */
export async function sealSecretFiles(dataDir: string): Promise<void> {
  if (!inUse) return
  for (const name of FILES) {
    const file = path.join(dataDir, ...name.split('/'))
    const raw = await readFile(file).catch(() => undefined)
    if (!raw || isSmallSealed(raw)) continue
    await writeAtomic(file, raw).catch((error: Error) => process.stderr.write(`formrec: ${file} could not be sealed: ${error.message}\n`))
  }
}
