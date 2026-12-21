/**
 * The Form family's shared key store (CONTRACTS.md C5, rules a to f), in TypeScript: the same behaviour as
 * /home/claude/sprint/shared/form_secrets.py, function for function. Order: the OS keychain (@napi-rs/keyring; on
 * Linux the Secret Service only, never the kernel's session keyring); only when no keychain answers, an AES-256-GCM
 * sealed file in the data folder whose key file lives in the user config folder. On Android, where this engine does not
 * run, the shell's Kotlin engine keeps the same file format sealed with the data key SecretKey.kt unwraps from the
 * Android Keystore (android/app/src/main/java/ai/nodemode/formrec/FormSecrets.kt), and no key file is written.
 * Values are never logged, never put in an environment and never returned in an error.
 */
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto'
import { chmodSync, closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, realpathSync, renameSync, rmSync, writeSync, constants } from 'node:fs'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'

const MAGIC = Buffer.from('FSS1')
const NONCE = 12
const TAG = 16
const KEY_BYTES = 32
export const FILE_NAME = 'secrets.sealed'
export const KEY_NAME = 'secrets.key'
export const KNOWN_NAME = 'keys.json'
const INDEX = '.names'
type Known = Record<string, { last4: string }>

export class SecretsError extends Error {}

export function configDir(appId: string, platform: NodeJS.Platform = process.platform, env: NodeJS.ProcessEnv = process.env): string {
  if (platform === 'win32') return path.join(env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming'), `${appId}-keys`)
  if (platform === 'darwin') return path.join(os.homedir(), 'Library', 'Application Support', `${appId}-keys`)
  return path.join(env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config'), appId)
}

function checkName(name: unknown): string {
  if (typeof name !== 'string' || !name || name.startsWith('.') || [...name].some((c) => c.charCodeAt(0) < 32)) {
    throw new SecretsError('a secret name must be a non-empty string without control characters, not starting with a dot')
  }
  return name
}

interface Keychain {
  get(service: string, name: string): string | null
  set(service: string, name: string, value: string): void
  remove(service: string, name: string): void
}

type EntryClass = new (service: string, name: string, options?: { linux?: { store?: 'secret-service' | 'keyutils' } }) => {
  getPassword(): string | null
  setPassword(value: string): void
  deletePassword(): boolean
}

function keychain(): Keychain | undefined {
  let Entry: EntryClass
  try {
    Entry = (createRequire(import.meta.url)('@napi-rs/keyring') as { Entry: EntryClass }).Entry
  } catch {
    return undefined
  }
  const options = { linux: { store: 'secret-service' as const } }
  return {
    get: (service, name) => new Entry(service, name, options).getPassword(),
    set: (service, name, value) => new Entry(service, name, options).setPassword(value),
    remove: (service, name) => { new Entry(service, name, options).deletePassword() },
  }
}

export function writePrivate(file: string, data: Buffer, exclusive = false): void {
  mkdirSync(path.dirname(file), { recursive: true })
  try { chmodSync(path.dirname(file), 0o700) } catch { /* a folder the person owns elsewhere keeps its mode */ }
  if (exclusive) {
    const fd = openSync(file, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600)
    try { writeSync(fd, data); fsyncSync(fd) } finally { closeSync(fd) }
    return
  }
  const tmp = path.join(path.dirname(file), `.${path.basename(file)}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`)
  try {
    const fd = openSync(tmp, constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC, 0o600)
    try { writeSync(fd, data); fsyncSync(fd) } finally { closeSync(fd) }
    renameSync(tmp, file)
  } catch (error) {
    rmSync(tmp, { force: true })
    throw error
  }
  try { chmodSync(file, 0o600) } catch { /* Windows has no POSIX modes */ }
}

const ends = (value: string): string => (value.length >= 8 ? value.slice(-4) : '')

const resolved = (p: string): string => { try { return realpathSync(p) } catch { return path.resolve(p) } }

export class Store {
  readonly file: string
  readonly keyFile: string | undefined
  private readonly aad: Buffer
  private chosen: 'keychain' | 'file' | 'android' | undefined
  private kr: Keychain | undefined
  private readonly android: Buffer | undefined
  private readonly held = new Map<string, string>()

  constructor(readonly appId: string, readonly dataDir: string, opts: { androidKey?: Uint8Array; keyDir?: string } = {}) {
    if (typeof appId !== 'string' || !appId || /[/\\:]/.test(appId)) throw new SecretsError('the app id must be a plain non-empty name')
    this.file = path.join(dataDir, FILE_NAME)
    this.aad = Buffer.from(`form-secrets:${appId}`, 'utf8')
    if (opts.androidKey !== undefined) {
      const raw = Buffer.from(opts.androidKey)
      if (raw.length !== KEY_BYTES) throw new SecretsError('the Android data key must be 32 bytes')
      this.android = raw
      this.chosen = 'android'
      this.keyFile = undefined
      return
    }
    this.keyFile = path.join(opts.keyDir ?? configDir(appId), KEY_NAME)
    if (resolved(path.dirname(this.keyFile)) === resolved(dataDir)) {
      throw new SecretsError('the key folder and the data folder are the same; the key must live apart from the sealed file')
    }
  }

  mode(): 'keychain' | 'file' | 'android' {
    if (this.chosen === undefined) {
      let kr = keychain()
      if (kr) {
        try { kr.get(this.appId, INDEX) } catch { kr = undefined }
      }
      this.kr = kr
      this.chosen = kr ? 'keychain' : 'file'
    }
    return this.chosen
  }

  where(): { store: 'system' | 'file'; backend: string } {
    const asksPerKey = process.platform === 'darwin' || process.platform === 'win32'
    const mode = this.chosen ?? (asksPerKey && keychain() ? 'keychain' : this.mode())
    if (mode === 'keychain') return { store: 'system', backend: process.platform === 'darwin' ? 'macOS Keychain' : process.platform === 'win32' ? 'Windows Credential Manager' : 'Secret Service' }
    if (mode === 'android') return { store: 'file', backend: 'encrypted file, its key in the Android Keystore' }
    return { store: 'file', backend: 'encrypted file readable only by you, its key in the user config folder' }
  }

  private key(create: boolean): Buffer | undefined {
    if (this.android) return this.android
    const keyFile = this.keyFile!
    let raw: Buffer
    try {
      raw = readFileSync(keyFile)
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code !== 'ENOENT') throw new SecretsError(`the key file ${keyFile} cannot be read (${code ?? 'error'})`)
      if (!create) return undefined
      if (existsSync(this.file)) throw new SecretsError(`the key file ${keyFile} is missing, so the sealed secrets in ${this.file} cannot be opened; restore the key file or remove the sealed file to start over`)
      try {
        writePrivate(keyFile, randomBytes(KEY_BYTES), true)
      } catch (made) {
        if ((made as NodeJS.ErrnoException).code !== 'EEXIST') throw made
      }
      return this.key(false)
    }
    if (raw.length !== KEY_BYTES) throw new SecretsError(`the key file ${keyFile} is not a 32-byte key; it was left as it is`)
    return raw
  }

  private readMap(): Record<string, string> {
    let blob: Buffer
    try {
      blob = readFileSync(this.file)
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code === 'ENOENT') return {}
      throw new SecretsError(`the sealed file ${this.file} cannot be read (${code ?? 'error'})`)
    }
    const key = this.key(false)
    if (!key) throw new SecretsError(`the key file ${this.keyFile} is missing, so the sealed secrets in ${this.file} cannot be opened`)
    if (blob.length < MAGIC.length + NONCE + TAG || !blob.subarray(0, MAGIC.length).equals(MAGIC)) throw new SecretsError(`the sealed file ${this.file} is damaged`)
    const body = blob.subarray(MAGIC.length)
    let plain: Buffer
    try {
      const decipher = createDecipheriv('aes-256-gcm', key, body.subarray(0, NONCE))
      decipher.setAAD(this.aad)
      decipher.setAuthTag(body.subarray(body.length - TAG))
      plain = Buffer.concat([decipher.update(body.subarray(NONCE, body.length - TAG)), decipher.final()])
    } catch {
      throw new SecretsError(`the sealed file ${this.file} does not open with its key; nothing was changed`)
    }
    let found: unknown
    try {
      found = JSON.parse(plain.toString('utf8'))
    } catch {
      throw new SecretsError(`the sealed file ${this.file} opened but holds no valid map`)
    }
    if (!found || typeof found !== 'object' || Array.isArray(found) || !Object.values(found).every((v) => typeof v === 'string')) {
      throw new SecretsError(`the sealed file ${this.file} opened but holds no valid map`)
    }
    return found as Record<string, string>
  }

  private writeMap(values: Record<string, string>): void {
    const key = this.key(true)!
    const nonce = randomBytes(NONCE)
    const sorted = Object.fromEntries(Object.entries(values).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
    const cipher = createCipheriv('aes-256-gcm', key, nonce)
    cipher.setAAD(this.aad)
    const sealed = Buffer.concat([cipher.update(JSON.stringify(sorted), 'utf8'), cipher.final(), cipher.getAuthTag()])
    writePrivate(this.file, Buffer.concat([MAGIC, nonce, sealed]))
  }

  private fileChange(name: string, value: string | undefined): void {
    const values = this.readMap()
    if (value === undefined) {
      if (!(name in values)) return
      delete values[name]
    } else {
      values[name] = value
    }
    this.writeMap(values)
  }

  private index(): string[] {
    let raw: string | null
    try {
      raw = this.kr!.get(this.appId, INDEX)
    } catch (error) {
      throw new SecretsError(`the system keychain did not answer (${(error as Error).name})`)
    }
    let found: unknown = []
    try { found = raw ? JSON.parse(raw) : [] } catch { found = [] }
    return Array.isArray(found) ? [...new Set(found.filter((n): n is string => typeof n === 'string'))].sort() : []
  }

  private indexPut(names: string[]): void {
    this.kr!.set(this.appId, INDEX, JSON.stringify([...new Set(names)].sort()))
  }

  private knownRead(): Known | undefined {
    try {
      const found: unknown = JSON.parse(readFileSync(path.join(this.dataDir, KNOWN_NAME), 'utf8'))
      return found && typeof found === 'object' && !Array.isArray(found) ? found as Known : undefined
    } catch {
      return undefined
    }
  }

  private knownWrite(found: Known): void {
    writePrivate(path.join(this.dataDir, KNOWN_NAME), Buffer.from(JSON.stringify(found)))
  }

  private adopt(): Known {
    return this.knownRead() ?? Object.fromEntries(this.names().map((n) => [n, { last4: '' }]))
  }

  private note(name: string, value: string): void {
    this.held.set(name, value)
    const last4 = ends(value)
    const found = this.knownRead()
    if (found?.[name]?.last4 === last4) return
    this.knownWrite({ ...(found ?? this.adopt()), [name]: { last4 } })
  }

  private forget(name: string): void {
    this.held.delete(name)
    const found = this.knownRead()
    if (!found || !(name in found)) return
    delete found[name]
    this.knownWrite(found)
  }

  /** Whether a key is saved, with its last four characters. Answers from keys.json, so the keychain is never asked. */
  known(name: string): { saved: boolean; last4: string } {
    checkName(name)
    let found = this.knownRead()
    if (!found) {
      found = this.adopt()
      this.knownWrite(found)
    }
    const entry = found[name]
    return { saved: entry !== undefined, last4: typeof entry?.last4 === 'string' ? entry.last4 : '' }
  }

  get(name: string): string | undefined {
    checkName(name)
    const had = this.held.get(name)
    if (had !== undefined && this.knownRead()?.[name]?.last4 === ends(had)) return had
    const value = this.read(name)
    if (value === undefined) this.forget(name)
    else this.note(name, value)
    return value
  }

  private read(name: string): string | undefined {
    if (this.mode() !== 'keychain') return this.readMap()[name]
    let value: string | null
    try {
      value = this.kr!.get(this.appId, name)
    } catch (error) {
      throw new SecretsError(`the system keychain did not answer for '${name}' (${(error as Error).name})`)
    }
    if (value !== null) return value
    if (!existsSync(this.file)) return undefined
    const kept = this.readMap()[name]
    if (kept !== undefined) {
      this.keychainSet(name, kept)
      this.fileChange(name, undefined)
    }
    return kept
  }

  private keychainSet(name: string, value: string): void {
    try {
      this.kr!.set(this.appId, name, value)
      if (this.kr!.get(this.appId, name) !== value) throw new SecretsError(`the system keychain did not keep '${name}'`)
      const known = this.index()
      if (!known.includes(name)) this.indexPut([...known, name])
    } catch (error) {
      if (error instanceof SecretsError) throw error
      throw new SecretsError(`the system keychain refused '${name}' (${(error as Error).name})`)
    }
  }

  set(name: string, value: string): void {
    checkName(name)
    if (typeof value !== 'string') throw new SecretsError('a secret value must be a string')
    if (this.mode() === 'keychain') {
      this.keychainSet(name, value)
      if (existsSync(this.file)) this.fileChange(name, undefined)
    } else {
      this.fileChange(name, value)
    }
    this.note(name, value)
  }

  delete(name: string): void {
    checkName(name)
    this.drop(name)
    this.forget(name)
  }

  private drop(name: string): void {
    if (this.mode() === 'keychain') {
      try {
        this.kr!.remove(this.appId, name)
        const known = this.index()
        if (known.includes(name)) this.indexPut(known.filter((n) => n !== name))
      } catch (error) {
        if (error instanceof SecretsError) throw error
        throw new SecretsError(`the system keychain refused to delete '${name}' (${(error as Error).name})`)
      }
      if (!existsSync(this.file)) return
    }
    this.fileChange(name, undefined)
  }

  names(): string[] {
    if (this.mode() !== 'keychain') return Object.keys(this.readMap()).sort()
    const found = new Set(this.index())
    if (existsSync(this.file)) for (const n of Object.keys(this.readMap())) found.add(n)
    return [...found].sort()
  }

  /** Seal a legacy plain value. Returns the stored value; the caller removes its plain copy only after this returns. */
  migratePlain(name: string, value: unknown): string | undefined {
    checkName(name)
    if (typeof value !== 'string' || !value) return undefined
    const kept = this.get(name)
    if (kept !== undefined) return kept
    this.set(name, value)
    if (this.read(name) !== value) throw new SecretsError(`'${name}' could not be sealed; keep the plain copy`)
    return value
  }
}

const current: { store: Store | undefined } = { store: undefined }

export function configure(appId: string, dataDir: string, opts: { androidKey?: Uint8Array; keyDir?: string } = {}): Store {
  current.store = new Store(appId, dataDir, opts)
  return current.store
}

export function store(): Store {
  if (!current.store) throw new SecretsError('form-secrets configure() was not called')
  return current.store
}

export const get = (name: string): string | undefined => store().get(name)
export const set = (name: string, value: string): void => store().set(name, value)
export const remove = (name: string): void => store().delete(name)
export const names = (): string[] => store().names()
export const migratePlain = (name: string, value: unknown): string | undefined => store().migratePlain(name, value)
export const where = (): { store: 'system' | 'file'; backend: string } => store().where()
