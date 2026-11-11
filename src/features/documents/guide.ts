/**
 * A recording with steps as a picture guide: numbered steps, each with its picture (the demo's step picture with the
 * hotspot drawn into a copy of it), title and words. The steps are the interactive demo's (interactive/build.ts builds
 * it when there is none; the owner's edits to words, hotspots and hidden steps are kept, and a hidden step is left out
 * of the guide). Pictures are copied into a staging folder, so the demo's own files are never changed.
 *
 * Outputs, written to <data>/documents/guides/<recording>/:
 *   guide.html  one self-contained page (pictures inline as data: URIs, its own stylesheet, prints cleanly)
 *   guide.zip   guide.md and images/step-<n>.webp|png, for any Markdown reader or wiki
 *   guide.pdf   the HTML printed by the recorder's Chromium (page.pdf); needs the recorder browser
 * Publishing to form.md and Confluence is guide-publish.ts; both use the same Guide.
 */
import { randomBytes } from 'node:crypto'
import { createWriteStream } from 'node:fs'
import { chmod, copyFile, mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { PassThrough } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { chromium } from 'playwright'
import type { Recording } from '../../model/recording.js'
import type { Library } from '../../store/library.js'
import { launchHelp, recorderBrowsers } from '../../runner/browsers.js'
import { ffmpegInfo } from '../edit/media.js'
import { buildDemo, drawHotspot } from '../interactive/build.js'
import { visibleSteps } from '../interactive/model.js'
import { buildability } from '../interactive/routes.js'
import { readDemo } from '../interactive/store.js'
import { writeZip, type ZipEntry } from '../library/zip.js'
import { featureDir } from '../store.js'
import { stagingDir } from './package.js'

export class GuideError extends Error {
  constructor(readonly status: number, message: string) {
    super(message)
  }
}

export type GuideFormat = 'html' | 'markdown' | 'pdf'

export interface GuideStep {
  /** The step's place in the guide, from 1 (hidden steps do not count). */
  n: number
  id: string
  title: string
  text: string
  /** The picture's name in the guide: step-<n>.webp or .png. */
  name: string
  mime: 'image/webp' | 'image/png'
  /** The picture with the hotspot drawn in, in the staging folder. */
  file: string
  hotspot: boolean
}

export interface Guide {
  recordingId: string
  title: string
  intro: string
  picture: { width: number; height: number }
  steps: GuideStep[]
  /** Steps the owner hid: not in the guide. */
  hidden: number
  end?: { title: string; text: string; cta?: { label: string; url: string } }
  /** Remove the staging folder. */
  done(): Promise<void>
}

export interface GuideState {
  steps: number
  hidden: number
  built: boolean
  canBuild: boolean
  reason?: string
}

/** What a guide of this recording would hold, without making any picture. */
export async function guideState(library: Library, rec: Recording): Promise<GuideState> {
  const demo = await readDemo(library, rec.id).catch(() => undefined)
  if (demo) {
    const shown = visibleSteps(demo).length
    return { steps: shown, hidden: demo.steps.length - shown, built: true, canBuild: true }
  }
  const can = await buildability(rec)
  return { steps: 0, hidden: 0, built: false, canBuild: can.ok, ...(can.reason ? { reason: can.reason } : {}) }
}

/** The guide's steps and pictures. Builds the demo first when there is none (or when asked to). */
export async function prepareGuide(library: Library, rec: Recording, opts: { rebuild?: boolean } = {}): Promise<Guide> {
  let demo = opts.rebuild ? undefined : await readDemo(library, rec.id).catch(() => undefined)
  if (!demo) {
    const can = await buildability(rec)
    if (!can.ok) throw new GuideError(409, can.reason ?? 'a guide cannot be made from this recording')
    demo = await buildDemo(library, rec)
  }
  const shown = visibleSteps(demo)
  if (shown.length === 0) throw new GuideError(409, 'every step is hidden; show at least one step in the interactive demo')
  const dir = await stagingDir(library.dataDir, 'guide')
  const done = (): Promise<void> => rm(dir, { recursive: true, force: true })
  try {
    const steps: GuideStep[] = []
    for (const [i, s] of shown.entries()) {
      const source = path.join(library.folder(rec.id), s.image)
      if (!(await stat(source).then((x) => x.isFile(), () => false))) throw new GuideError(409, `the picture ${s.image} is missing; build the interactive demo again`)
      const png = s.image.endsWith('.png')
      const name = `step-${i + 1}.${png ? 'png' : 'webp'}`
      const file = path.join(dir, name)
      const drawn = s.hotspot ? await drawHotspot(source, file, s.hotspot, png ? 'png' : 'webp') : false
      if (!drawn) await copyFile(source, file)
      steps.push({ n: i + 1, id: s.id, title: s.title, text: s.text, name, mime: png ? 'image/png' : 'image/webp', file, hotspot: drawn })
    }
    return {
      recordingId: rec.id,
      title: demo.title || rec.title,
      intro: rec.summary.trim(),
      picture: { width: demo.picture.width, height: demo.picture.height },
      steps,
      hidden: demo.steps.length - shown.length,
      ...(demo.end ? { end: { title: demo.end.title, text: demo.end.text, ...(demo.end.cta ? { cta: demo.end.cta } : {}) } } : {}),
      done,
    }
  } catch (error) {
    await done()
    throw error
  }
}

// --- text ---

// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g
export const esc = (t: string): string => t.replace(CONTROL, '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
const web = (url: string): boolean => /^https?:\/\//i.test(url)
const paragraphs = (t: string): string[] => t.split(/\n{2,}/).map((p) => p.trim()).filter(Boolean)

/** One line of ordinary text for a form.md page (see integrations/formmd.ts `plain` for why nothing is escaped there). */
export function plainLine(t: string): string {
  return t.replace(/\s+/g, ' ').trim().replace(/^(?:[#>+*-]+|\d+[.)])\s+/, '').replace(/[*`]/g, '').replace(/\[/g, '(').replace(/\]/g, ')')
}

/**
 * Markdown made safe for a reader: line breaks of every kind are one kind, characters that start markup are escaped,
 * and so is a line's first character when it would start a list, a rule, a fence or a table row.
 */
export const mdEscape = (t: string): string =>
  t.replace(CONTROL, '').replace(/\r\n?/g, '\n').replace(/([\\`*_[\]#<>~|])/g, '\\$1').replace(/^([-+=])/gm, '\\$1').replace(/^(\d+)([.)])/gm, '$1\\$2')

export interface MarkdownOptions {
  /** Where the step's picture is, as it goes in `![alt](...)`. */
  image(step: GuideStep): string
  /** How a block of words is made safe for the reader this Markdown is for. */
  text(t: string): string
}

/** The guide as Markdown: the title, the introduction, then each step as a heading, its picture and its words. */
export function renderMarkdown(g: Guide, o: MarkdownOptions): string {
  const lines = [`# ${o.text(g.title).replace(/\n/g, ' ')}`, '']
  for (const p of paragraphs(g.intro)) lines.push(o.text(p), '')
  for (const s of g.steps) {
    lines.push(`## ${s.n}. ${o.text(s.title || `Step ${s.n}`).replace(/\n/g, ' ')}`, '', `![Step ${s.n}: ${plainLine(s.title).replace(/[<>\\]/g, '')}](${o.image(s)})`, '')
    for (const p of paragraphs(s.text)) lines.push(o.text(p), '')
  }
  if (g.end) {
    lines.push(`## ${o.text(g.end.title).replace(/\n/g, ' ')}`, '')
    for (const p of paragraphs(g.end.text)) lines.push(o.text(p), '')
    if (g.end.cta && web(g.end.cta.url)) lines.push(`[${plainLine(g.end.cta.label)}](${g.end.cta.url})`, '')
  }
  return `${lines.join('\n').replace(/\n{3,}/g, '\n\n').trim()}\n`
}

const markdownFor = (g: Guide): string => renderMarkdown(g, {
  image: (s) => `images/${s.name}`,
  text: (t) => mdEscape(t).replace(/\n/g, '  \n'),
})

const STYLE = `
body{margin:0;padding:32px 20px;background:#fff;color:#1d1d1f;font:16px/1.55 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif}
main{max-width:860px;margin:0 auto}
h1{font-size:28px;line-height:1.2;margin:0 0 12px}
h2{font-size:20px;line-height:1.3;margin:0 0 12px;display:flex;gap:12px;align-items:baseline}
.n{flex:none;display:inline-grid;place-items:center;width:32px;height:32px;border-radius:50%;background:#f97316;color:#fff;font-size:16px;font-weight:600}
.intro{color:#555;margin:0 0 28px}
section{margin:0 0 36px;break-inside:avoid}
figure{margin:0 0 12px}
img{display:block;width:100%;height:auto;border:1px solid #d8d8dc;border-radius:8px}
p{margin:0 0 10px;white-space:pre-wrap;overflow-wrap:anywhere}
a.cta{display:inline-block;padding:8px 16px;border-radius:8px;background:#f97316;color:#fff;text-decoration:none;font-weight:600}
@page{margin:16mm}
@media print{body{padding:0}}
`

/** The guide as one self-contained page: pictures inline, its own stylesheet, nothing fetched. */
export async function renderHtml(g: Guide): Promise<string> {
  const { width, height } = g.picture
  const steps: string[] = []
  for (const s of g.steps) {
    const data = (await readFile(s.file)).toString('base64')
    steps.push([
      `<section data-step="${s.n}">`,
      `<h2><span class="n">${s.n}</span><span>${esc(s.title || `Step ${s.n}`)}</span></h2>`,
      `<figure><img src="data:${s.mime};base64,${data}" width="${width}" height="${height}" alt="${esc(`Step ${s.n}: ${s.title}`)}"></figure>`,
      ...paragraphs(s.text).map((p) => `<p>${esc(p)}</p>`),
      '</section>',
    ].join('\n'))
  }
  const end = g.end
    ? [`<section data-end>`, `<h2><span>${esc(g.end.title)}</span></h2>`, ...paragraphs(g.end.text).map((p) => `<p>${esc(p)}</p>`),
      ...(g.end.cta && web(g.end.cta.url) ? [`<p><a class="cta" href="${esc(g.end.cta.url)}">${esc(g.end.cta.label)}</a></p>`] : []), '</section>'].join('\n')
    : ''
  return `<!doctype html>\n<html lang="en"><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'unsafe-inline'"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(g.title)}</title><style>${STYLE}</style></head><body><main>\n<h1>${esc(g.title)}</h1>\n${paragraphs(g.intro).map((p) => `<p class="intro">${esc(p)}</p>`).join('\n')}\n${steps.join('\n')}\n${end}\n</main></body></html>\n`
}

// --- files ---

export interface GuideFile { file: string; bytes: number; format: GuideFormat; steps: number; hidden: number }

async function guideFolder(dataDir: string, id: string): Promise<string> {
  const dir = path.join(await featureDir(dataDir, 'documents'), 'guides', id)
  await mkdir(dir, { recursive: true, mode: 0o700 })
  return dir
}

/** A temporary name of its own, so two exports of one guide at once never share a file. */
const tmpFor = (to: string): string => `${to}.${randomBytes(6).toString('hex')}.tmp`

async function place(tmp: string, to: string): Promise<number> {
  await chmod(tmp, 0o600)
  await rename(tmp, to)
  return (await stat(to)).size
}

async function writeZipFile(g: Guide, to: string): Promise<number> {
  const entries: ZipEntry[] = [
    { name: 'guide.md', data: Buffer.from(markdownFor(g), 'utf8') },
    ...g.steps.map((s): ZipEntry => ({ name: `images/${s.name}`, file: s.file })),
  ]
  const tmp = tmpFor(to)
  try {
    const sink = new PassThrough()
    const out = createWriteStream(tmp, { mode: 0o600 })
    const piped = pipeline(sink, out)
    await writeZip(sink, entries)
    sink.end()
    await piped
    return await place(tmp, to)
  } catch (error) {
    await rm(tmp, { force: true })
    throw error
  }
}

/** Print the page with the recorder's Chromium. A clear error when the recorder browser is not installed. */
export async function printPdf(html: string, to: string): Promise<number> {
  if (!recorderBrowsers().headless) {
    throw new GuideError(501, 'PDF needs the recorder browser: in the desktop app choose Help > Install the Recorder Browser, or run npx playwright install chromium-headless-shell')
  }
  const browser = await chromium.launch({ headless: true }).catch((e: Error) => { throw launchHelp(e, false) })
  const tmp = tmpFor(to)
  try {
    const context = await browser.newContext()
    // Nothing is fetched: the page holds its pictures and styles itself, so anything else is refused.
    await context.route((u) => !/^(data|about|blob):/i.test(u.href), (r) => r.abort())
    const page = await context.newPage()
    await page.setContent(html, { waitUntil: 'load' })
    await page.evaluate('Promise.all(Array.from(document.images).map((i) => i.decode().catch(() => undefined)))')
    await page.emulateMedia({ media: 'print' })
    await writeFile(tmp, await page.pdf({ format: 'A4', printBackground: true, preferCSSPageSize: true }), { mode: 0o600 })
    return await place(tmp, to)
  } catch (error) {
    await rm(tmp, { force: true })
    throw error
  } finally {
    await browser.close().catch(() => undefined)
  }
}

/** Make the guide in one format and return the file. */
export async function exportGuide(library: Library, rec: Recording, format: GuideFormat, opts: { rebuild?: boolean } = {}): Promise<GuideFile> {
  if (format === 'pdf' && !recorderBrowsers().headless) {
    throw new GuideError(501, 'PDF needs the recorder browser: in the desktop app choose Help > Install the Recorder Browser, or run npx playwright install chromium-headless-shell')
  }
  const g = await prepareGuide(library, rec, opts)
  try {
    const dir = await guideFolder(library.dataDir, rec.id)
    const to = path.join(dir, format === 'markdown' ? 'guide.zip' : format === 'pdf' ? 'guide.pdf' : 'guide.html')
    let bytes: number
    if (format === 'markdown') bytes = await writeZipFile(g, to)
    else {
      const html = await renderHtml(g)
      if (format === 'pdf') bytes = await printPdf(html, to)
      else {
        const tmp = tmpFor(to)
        await writeFile(tmp, html, { mode: 0o600 })
        bytes = await place(tmp, to)
      }
    }
    return { file: to, bytes, format, steps: g.steps.length, hidden: g.hidden }
  } finally {
    await g.done()
  }
}

export const DOWNLOAD_TYPE: Record<GuideFormat, string> = { html: 'text/html; charset=utf-8', markdown: 'application/zip', pdf: 'application/pdf' }
export const DOWNLOAD_EXT: Record<GuideFormat, string> = { html: 'html', markdown: 'zip', pdf: 'pdf' }

/** Whether FFmpeg and the recorder browser are there, for the Guide dialog. */
export async function guideTools(): Promise<{ ffmpeg: boolean; pdf: boolean }> {
  return { ffmpeg: (await ffmpegInfo()).found, pdf: recorderBrowsers().headless }
}
