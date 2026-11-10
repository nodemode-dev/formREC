/**
 * The demo as a zip that works anywhere, offline: demo.html (the page of the share route with the stylesheet and the
 * player inlined, so it opens from file://) and img/<n>.webp|png for the steps that are shown. Hidden steps' pictures
 * and words are not in it. Written to <data>/interactive/exports/<recording>.zip.
 */
import { createWriteStream } from 'node:fs'
import { chmod, mkdir, readFile, rename, rm } from 'node:fs/promises'
import path from 'node:path'
import { pipeline } from 'node:stream/promises'
import { PassThrough } from 'node:stream'
import type { Library } from '../../store/library.js'
import { writeZip, type ZipEntry } from '../library/zip.js'
import { featureDir } from '../store.js'
import { InteractiveError, visibleSteps } from './model.js'
import { publicName, renderPage } from './public.js'
import { readDemo } from './store.js'

export interface DemoExport { zip: string; bytes: number; files: string[] }

async function clientFile(webDir: string, name: string): Promise<string> {
  try {
    return await readFile(path.join(webDir, name), 'utf8')
  } catch {
    throw new InteractiveError(503, `the client file ${name} is missing from ${webDir}; build the app (npm run build) first`)
  }
}

export async function exportDemo(library: Library, dataDir: string, webDir: string, id: string): Promise<DemoExport> {
  const demo = await readDemo(library, id)
  if (!demo) throw new InteractiveError(404, 'this recording has no interactive demo yet; build it first')
  const css = `${await clientFile(webDir, 'app.css')}\n${await clientFile(webDir, 'styles/interactive.css')}`
  const js = await clientFile(webDir, 'interactive-view.js')
  const html = renderPage(demo, { images: 'img/', inline: { css, js } })
  const dir = library.folder(id)
  const entries: ZipEntry[] = [
    { name: 'demo.html', data: Buffer.from(html, 'utf8') },
    ...visibleSteps(demo).map((s): ZipEntry => ({ name: `img/${publicName(s.image)}`, file: path.join(dir, s.image) })),
  ]
  const folder = path.join(await featureDir(dataDir, 'interactive'), 'exports')
  await mkdir(folder, { recursive: true, mode: 0o700 })
  const zip = path.join(folder, `${id}.zip`)
  const tmp = `${zip}.tmp`
  try {
    const sink = new PassThrough()
    const out = createWriteStream(tmp, { mode: 0o600 })
    const piped = pipeline(sink, out)
    const bytes = await writeZip(sink, entries)
    sink.end()
    await piped
    await chmod(tmp, 0o600)
    await rename(tmp, zip)
    return { zip, bytes, files: entries.map((e) => e.name) }
  } catch (error) {
    await rm(tmp, { force: true })
    throw error
  }
}
