/**
 * Recordings are values: a re-record makes a new version of a recording and keeps the old one (wtdiff). Before the
 * new files are written, the current version is copied to <recording>/versions/v<n>/ (recording.json, the video, the
 * walkthrough, captions, its baseline pictures and sidecar), and the files that are tied to the old timeline (the
 * transcript, the annotations, the edit) are moved there too, because they would not fit the new one. The recording
 * keeps its id, so its share link and its place in the library stay.
 *
 * `prepareReuse` returns what the runner needs (headless.ts ReuseSpec): `before` makes the copy, `fail` puts the
 * old version back if the run fails.
 */
import { copyFile, mkdir, readdir, rename } from 'node:fs/promises'
import path from 'node:path'
import type { ReuseSpec } from '../runner/headless.js'
import type { Library } from '../store/library.js'
import { readWtdiff, writeWtdiff, type Version } from './store.js'

/** Copied into the archive and left in place (the new version overwrites them). */
const KEPT = ['recording.json', 'video.webm', 'walkthrough.json', 'captions.vtt', 'chapters.vtt', 'wtdiff.json']
/** Moved into the archive: they describe the old timeline. */
const TIMELINE = ['transcripts.json', 'annotate.json', 'edit.json']

async function exists(file: string): Promise<boolean> {
  return readdir(path.dirname(file)).then((names) => names.includes(path.basename(file)), () => false)
}

export async function prepareReuse(library: Library, id: string, steps: 'all' | string[], now: Date): Promise<ReuseSpec> {
  const rec = await library.get(id)
  if (!rec) throw new Error(`no recording ${id}`)
  const current = rec.version ?? 1
  const dirName = `v${current}`
  const folder = library.folder(id)
  const archive = path.join(folder, 'versions', dirName)
  const moved: string[] = []
  const copied: string[] = []
  let done = false
  return {
    id,
    createdAt: rec.createdAt,
    updatedAt: now.toISOString(),
    version: current + 1,
    async before() {
      await mkdir(archive, { recursive: true, mode: 0o700 })
      const names = await readdir(folder)
      const shots = names.filter((n) => /^wtdiff-[bc]-[a-z0-9-]+\.png$/.test(n))
      for (const name of [...KEPT, ...shots]) {
        if (!names.includes(name)) continue
        await copyFile(path.join(folder, name), path.join(archive, name))
        copied.push(name)
      }
      for (const name of TIMELINE) {
        if (!names.includes(name)) continue
        await rename(path.join(folder, name), path.join(archive, name))
        moved.push(name)
      }
      const wt = await readWtdiff(library, id).catch(() => undefined)
      if (wt) {
        const version: Version = { n: current, at: now.toISOString(), dir: `versions/${dirName}`, steps, durationMs: rec.durationMs, files: [...copied, ...moved] }
        await writeWtdiff(library, id, { ...wt, versions: [...wt.versions.filter((v) => v.n !== current), version] })
      }
      done = true
    },
    async fail() {
      if (!done) return
      for (const name of copied) if (await exists(path.join(archive, name))) await copyFile(path.join(archive, name), path.join(folder, name))
      for (const name of moved) await rename(path.join(archive, name), path.join(folder, name)).catch(() => undefined)
    },
  }
}
