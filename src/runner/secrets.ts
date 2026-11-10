/**
 * Secrets a walkthrough names but never holds. A walkthrough says `{ "secret": "SHOP_PASSWORD" }`; the value comes
 * from the environment variable FORMREC_SECRET_SHOP_PASSWORD, else from the person's secrets file
 * <data>/runner/secrets.json ({ "SHOP_PASSWORD": "..." }, which must not be readable by others). Every value is then
 * masked: typed into the page behind an overlay of dots, and replaced by dots wherever the runner writes text
 * (captions, chapter titles, page addresses, error messages).
 */
import { constants } from 'node:fs'
import { open } from 'node:fs/promises'
import path from 'node:path'
import { z } from 'zod'

export const SECRET_ENV_PREFIX = 'FORMREC_SECRET_'
export const SECRETS_FILE_MAX_BYTES = 64 * 1024
const SecretsFileSchema = z.record(z.string().regex(/^[A-Za-z][A-Za-z0-9_]{0,63}$/), z.string().max(10_000))

export class SecretMissing extends Error {}

export function secretsFile(dataDir: string): string {
  return path.join(dataDir, 'runner', 'secrets.json')
}

/** Read the secrets file: a regular file, not a symlink, not group or world readable. Absent is empty. */
export async function readSecretsFile(file: string): Promise<Record<string, string>> {
  const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0)
  const handle = await open(file, flags).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return undefined
    throw new Error(`cannot read the secrets file ${file}: ${error.code ?? 'error'}`)
  })
  if (!handle) return {}
  try {
    const info = await handle.stat()
    if (!info.isFile()) throw new Error(`the secrets file ${file} is not a regular file`)
    if (process.platform !== 'win32' && (info.mode & 0o077) !== 0) {
      throw new Error(`the secrets file ${file} can be read by others; run chmod 600 on it`)
    }
    if (info.size > SECRETS_FILE_MAX_BYTES) throw new Error(`the secrets file ${file} is larger than ${SECRETS_FILE_MAX_BYTES} bytes`)
    let raw: unknown
    try {
      raw = JSON.parse(await handle.readFile('utf8'))
    } catch {
      // Never echo the parser's message: it quotes the file.
      throw new Error(`the secrets file ${file} is not JSON`)
    }
    const parsed = SecretsFileSchema.safeParse(raw)
    if (!parsed.success) throw new Error(`the secrets file ${file} must be an object of NAME: "value" strings`)
    return parsed.data
  } finally {
    await handle.close()
  }
}

export interface SecretSource {
  env?: NodeJS.ProcessEnv
  /** The secrets file's contents (readSecretsFile). */
  file?: Record<string, string>
}

/** Resolve every name, or throw one error that lists the missing names (never values). */
export function resolveSecrets(names: readonly string[], source: SecretSource): Map<string, string> {
  const env = source.env ?? process.env
  const values = new Map<string, string>()
  const missing: string[] = []
  for (const name of names) {
    const value = env[`${SECRET_ENV_PREFIX}${name}`] ?? source.file?.[name]
    if (value === undefined || value === '') missing.push(name)
    else values.set(name, value)
  }
  if (missing.length > 0) {
    throw new SecretMissing(
      `missing secrets ${missing.join(', ')}: set ${missing.map((n) => SECRET_ENV_PREFIX + n).join(', ')} or add them to <data>/runner/secrets.json`,
    )
  }
  return values
}

export const MASK = '••••••'

/** Replaces every secret value in a text with dots. Values shorter than 3 characters are still masked. */
export class Masker {
  private readonly values: string[]
  constructor(values: Iterable<string>) {
    // Longest first, so a value that contains another is masked whole.
    this.values = [...new Set(values)].filter((v) => v.length > 0).sort((a, b) => b.length - a.length)
  }
  get empty(): boolean {
    return this.values.length === 0
  }
  text(s: string): string {
    let out = s
    for (const v of this.values) {
      out = out.split(v).join(MASK)
      // Addresses and messages may carry the value percent-encoded.
      const encoded = encodeURIComponent(v)
      if (encoded !== v) out = out.split(encoded).join(MASK)
    }
    return out
  }
  /** A deep copy of a JSON value with every string masked. */
  json<T>(value: T): T {
    if (this.empty) return value
    return JSON.parse(JSON.stringify(value), (_k, v: unknown) => (typeof v === 'string' ? this.text(v) : v)) as T
  }
}
