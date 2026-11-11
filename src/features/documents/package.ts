/**
 * The FormRec package (.frec): one recording as one file, after FormCut's .fc package.
 *
 * A zip holding manifest.json first ({ format: "formrec-recording", version: 1, app, id, title, createdAt, exportedAt,
 * files: [{ name, bytes }] }), then recording.json, then every file of the recording's folder whose name a fixed rule
 * allows: the core media and captions, each feature's sidecar (<feature-id>.json) and each feature's own media (the
 * names features declare for the media route). Media are stored, text is deflated.
 *
 * Import never trusts the zip: names are checked against the same rule, sizes are capped, zip-slip, absolute paths and
 * symlinks are refused (zip.ts), the manifest must list exactly the files present, recording.json is parsed with the
 * recording schema, and the recording gets a new id, so an import never replaces a saved recording. The codebase root
 * (an absolute path on someone else's computer) is dropped; the commit, the forge link and the anchors' snippets stay.
 */
import { lstat, mkdir, readdir, rename, rm, stat } from 'node:fs/promises'
import path from 'node:path'
import { randomBytes } from 'node:crypto'
import { z } from 'zod'
import { RecordingSchema, type Recording } from '../../model/recording.js'
import { newId, type Library } from '../../store/library.js'
import { featureFile } from '../index.js'
import { version } from '../../version.js'
import { readZip, writeZip, ZipError, type ZipSource } from './zip.js'

export const PACKAGE_FORMAT = 'formrec-recording'
export const PACKAGE_VERSION = 1
export const PACKAGE_EXTENSION = '.frec'
export const PACKAGE_MIME = 'application/x-formrec'

/** The recording's own files every package may carry. */
const CORE = /^(recording\.json|video\.webm|captions\.vtt|chapters\.vtt|walkthrough\.json|track-[a-z0-9][a-z0-9-]{0,40}\.(webm|mp4))$/
/** A feature's sidecar: <feature id>.json (src/features/store.ts). */
const SIDECAR = /^[a-z][a-z0-9-]{0,30}\.json$/
/** Never packaged: the manifest is written fresh, a studio session is not part of a saved recording. */
const NEVER = new Set(['manifest.json', 'session.json'])
/** Exports are derived files and can be remade; they are left out of packages. */
const DERIVED = /^documents-export-/

export const LIMITS = {
  maxEntries: 256,
  /** Per file: just under 4 GiB (no zip64). */
  maxEntryBytes: 0xfffffffe,
  /** Every file together: FormRec's upload limit. */
  maxTotalBytes: 4 * 1024 * 1024 * 1024,
  /** JSON files are read into memory. */
  maxJsonBytes: 16 * 1024 * 1024,
}

/** Whether a file name may travel in a package. */
export function packageName(name: string): boolean {
  if (NEVER.has(name) || DERIVED.test(name)) return false
  return CORE.test(name) || SIDECAR.test(name) || featureFile(name)
}

export const ManifestSchema = z.object({
  format: z.literal(PACKAGE_FORMAT),
  version: z.number().int().min(1),
  app: z.string().max(80),
  id: z.string().max(81),
  title: z.string().max(400),
  createdAt: z.string().max(40),
  exportedAt: z.string().max(40),
  files: z.array(z.object({ name: z.string().max(120), bytes: z.number().int().min(0) })).max(LIMITS.maxEntries),
})
export type Manifest = z.infer<typeof ManifestSchema>

export class PackageError extends Error {}

/** Write a recording's package to out (created; an existing file is never replaced). */
export async function exportPackage(library: Library, id: string, out: string, now = new Date()): Promise<{ file: string; bytes: number; manifest: Manifest }> {
  const rec = await library.get(id)
  if (!rec) throw new PackageError(`no recording ${id}`)
  const dir = library.folder(id)
  const files: { name: string; bytes: number }[] = []
  for (const name of (await readdir(dir)).sort()) {
    if (name === 'recording.json' || !packageName(name)) continue
    const info = await lstat(path.join(dir, name))
    // A symlink or a folder in a recording's folder is not part of it.
    if (!info.isFile()) continue
    files.push({ name, bytes: info.size })
  }
  const recordingBytes = Buffer.from(`${JSON.stringify(rec, null, 2)}\n`, 'utf8')
  const manifest: Manifest = {
    format: PACKAGE_FORMAT,
    version: PACKAGE_VERSION,
    app: `formrec ${version()}`,
    id: rec.id,
    title: rec.title,
    createdAt: rec.createdAt,
    exportedAt: now.toISOString(),
    files: [{ name: 'recording.json', bytes: recordingBytes.length }, ...files],
  }
  const sources: ZipSource[] = [
    { name: 'manifest.json', data: Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`, 'utf8'), deflate: true },
    { name: 'recording.json', data: recordingBytes, deflate: true },
    ...files.map((f) => ({ name: f.name, file: path.join(dir, f.name), deflate: /\.(json|vtt|srt|txt)$/.test(f.name) })),
  ]
  const bytes = await writeZip(out, sources, now)
  return { file: out, bytes, manifest }
}

/** A staging folder inside the data folder (same file system as the library, so the final move is one rename). */
export async function stagingDir(dataDir: string, prefix: string): Promise<string> {
  const base = path.join(dataDir, 'documents', 'tmp')
  await mkdir(base, { recursive: true, mode: 0o700 })
  const dir = path.join(base, `${prefix}-${randomBytes(6).toString('hex')}`)
  await mkdir(dir, { mode: 0o700 })
  return dir
}

/** An id no recording has and no folder uses. */
export async function freshId(library: Library, title: string, now = new Date()): Promise<string> {
  for (let i = 0; i < 20; i++) {
    const id = newId(title, now)
    const taken = await stat(library.folder(id)).then(() => true, () => false)
    if (!taken) return id
  }
  throw new PackageError('could not find a free recording id')
}

/** Move a filled staging folder into the library under id, then save its recording (which announces it). */
export async function adopt(library: Library, staging: string, rec: Recording): Promise<Recording> {
  const target = library.folder(rec.id)
  await mkdir(library.root, { recursive: true, mode: 0o700 })
  if (await stat(target).then(() => true, () => false)) throw new PackageError(`recording ${rec.id} already exists`)
  await rename(staging, target)
  try {
    return await library.save(rec)
  } catch (error) {
    await rm(target, { recursive: true, force: true })
    throw error
  }
}

/** Import a package file as a new recording. The original id is kept only as `importedFrom` in the result. */
export async function importPackage(library: Library, file: string, now = new Date()): Promise<{ recording: Recording; importedFrom: string }> {
  let zip
  try {
    zip = await readZip(file, LIMITS)
  } catch (error) {
    throw new PackageError(`not a FormRec package: ${(error as Error).message}`)
  }
  let staging: string | undefined
  try {
    const byName = new Map(zip.entries.map((e) => [e.name, e]))
    const manifestEntry = byName.get('manifest.json')
    const recordingEntry = byName.get('recording.json')
    if (!manifestEntry || !recordingEntry) throw new PackageError('not a FormRec package: manifest.json or recording.json is missing')
    for (const entry of zip.entries) {
      if (entry.name !== 'manifest.json' && !packageName(entry.name)) throw new PackageError(`the package holds a file FormRec does not import: ${JSON.stringify(entry.name)}`)
    }
    const manifest = ManifestSchema.safeParse(parseJson(await zip.read(manifestEntry, LIMITS.maxJsonBytes), 'manifest.json'))
    if (!manifest.success) throw new PackageError(`manifest.json is not a FormRec manifest: ${manifest.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')}`)
    if (manifest.data.version > PACKAGE_VERSION) throw new PackageError(`the package is format version ${manifest.data.version}; this FormRec reads version ${PACKAGE_VERSION}. Update FormRec to open it.`)
    const listed = new Set(manifest.data.files.map((f) => f.name))
    const present = zip.entries.filter((e) => e.name !== 'manifest.json')
    if (listed.size !== manifest.data.files.length || listed.size !== present.length || present.some((e) => !listed.has(e.name))) {
      throw new PackageError('the manifest does not list exactly the files in the package')
    }
    for (const f of manifest.data.files) {
      if (byName.get(f.name)?.usize !== f.bytes) throw new PackageError(`${f.name} is not the size the manifest says`)
    }
    for (const entry of present) {
      if (entry.name.endsWith('.json') && entry.usize > LIMITS.maxJsonBytes) throw new PackageError(`${entry.name} is larger than ${LIMITS.maxJsonBytes} bytes`)
    }
    const parsed = RecordingSchema.safeParse(parseJson(await zip.read(recordingEntry, LIMITS.maxJsonBytes), 'recording.json'))
    if (!parsed.success) throw new PackageError(`recording.json is not a FormRec recording: ${parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')}`)
    const original = parsed.data
    const needed = [original.video, ...original.tracks.map((t) => t.file)].filter((n): n is string => typeof n === 'string')
    for (const name of needed) {
      if (!byName.has(name)) throw new PackageError(`the recording names ${name}, which is not in the package`)
    }
    staging = await stagingDir(library.dataDir, 'import')
    for (const entry of present) {
      // recording.json is written by the library with the new id; the VTT files are rewritten from the chapters too.
      if (entry.name === 'recording.json') continue
      await zip.extract(entry, path.join(staging, entry.name))
    }
    const id = await freshId(library, original.title, now)
    const codebase = original.codebase ? { commit: original.codebase.commit, repoUrl: original.codebase.repoUrl } : undefined
    const recording = await adopt(library, staging, { ...original, id, codebase })
    staging = undefined
    return { recording, importedFrom: original.id }
  } catch (error) {
    if (error instanceof ZipError) throw new PackageError(`the package is refused: ${error.message}`)
    throw error
  } finally {
    await zip.close()
    if (staging) await rm(staging, { recursive: true, force: true })
  }
}

function parseJson(bytes: Buffer, name: string): unknown {
  try {
    return JSON.parse(bytes.toString('utf8'))
  } catch {
    // Never echo the parser's message: it quotes the file's contents.
    throw new PackageError(`${name} is not JSON`)
  }
}
