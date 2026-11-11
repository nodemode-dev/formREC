/**
 * The documents feature's client side: File > Open (a .frec package or a video), Open Recent, Export as FormRec
 * Package, drag and drop onto the window, Export (MP4, WebM, M4A, WAV), Show in Finder/Explorer/Files, Rename, and the
 * formrec:// links the desktop shell hands over with a 'formrec:open-link' event.
 *
 * What it draws: the File menu items are static in index.html ([data-documents-cmd], [data-documents-recent]); the
 * recent list is filled while the menu is closed. The drop sheet and the dialogs are top-layer or fixed overlays that
 * are hidden until used, so nothing in a view moves. Styles in web/styles/documents.css.
 */
import { authHeaders, token, type Recording } from '../api.js'
import { h } from '../dom.js'
import { icon } from '../view-kit.js'
import { commands, playerActions, recordingActions } from './registry.js'
import { IMPORT_ACCEPT, IMPORT_EXT, uploadVideo } from '../library-model.js'
import { exportControl } from '../export-control.js'

// Packages are documents' own; videos go to the library's importer (the one importer, which also converts WMV and AVI).
const PACKAGE = /\.frec$/i
const OPENABLE = new RegExp(`${PACKAGE.source}|${IMPORT_EXT.source}`, 'i')
const ACCEPT = `.frec,${IMPORT_ACCEPT}`

interface RecentEntry { id: string; title?: string; openedAt: string; path?: string; name?: string; exists: boolean; fileExists?: boolean }
interface Job { job: string; state: 'running' | 'done' | 'failed'; progress: number; file?: string; captionsFile?: string; error?: string }
type DeepLink = { action: 'route'; hash: string } | { action: 'open'; file: string } | { action: 'none'; error: string }

async function call<T>(path: string, init: RequestInit = {}): Promise<T> {
  const res = await fetch(path, { ...init, headers: { ...(init.headers ?? {}), ...authHeaders() } })
  const body = (await res.json().catch(() => ({}))) as T & { error?: unknown }
  if (!res.ok) throw new Error(typeof body.error === 'string' ? body.error : res.statusText)
  return body
}
const post = <T>(path: string, body?: unknown, method = 'POST'): Promise<T> =>
  call<T>(path, { method, ...(body === undefined ? {} : { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }) })

/** The recording the player shows, from the route. */
export function currentRecording(hash = location.hash): string | undefined {
  return /^#\/f\/([a-z0-9][a-z0-9-]{0,80})$/.exec(hash)?.[1]
}

/** The file manager's name on this platform, for "Show in ...". */
export function revealLabel(platform = navigator.platform): string {
  return /Mac|iPhone|iPad/.test(platform) ? 'Show in Finder' : /Win/.test(platform) ? 'Show in Explorer' : 'Show in Files'
}

/** Whether a dropped or picked file is one FormRec opens. */
export function openable(name: string): boolean {
  return OPENABLE.test(name)
}

function mediaUrl(id: string, file: string): string {
  return `/api/recordings/${encodeURIComponent(id)}/${file}?token=${encodeURIComponent(token())}`
}

// The drop sheet: a fixed overlay, hidden until a file is dragged over the window or an open is under way.

const sheetText = h('span', { class: 'documents-sheet-text', 'data-documents-sheet-text': '' }, 'Drop a FormRec package or a video to open it')
const sheet = h('div', { class: 'documents-sheet', 'data-documents-sheet': '', hidden: true, role: 'status', 'aria-live': 'polite' },
  h('div', { class: 'documents-sheet-card' }, icon('download', 28), sheetText))
let sheetTimer: number | undefined

/** Progress text in place, without changing whether the sheet shows. */
function setText(text: string): void {
  if (sheetText.textContent !== text) sheetText.textContent = text
}

function say(text: string, holdMs = 0): void {
  window.clearTimeout(sheetTimer)
  if (sheetText.textContent !== text) sheetText.textContent = text
  sheet.hidden = false
  if (holdMs > 0) sheetTimer = window.setTimeout(() => { sheet.hidden = true }, holdMs)
}

/**
 * Send a file to the server; it becomes a new recording, which opens. A .frec package goes to documents' import; a
 * video to the library's (POST /api/library/import, the one importer), and is then put first in Open Recent.
 */
export async function openUpload(file: File): Promise<void> {
  if (!openable(file.name)) { say('FormRec opens .frec packages and MP4, MOV, WebM, M4V, WMV or AVI videos.', 3500); return }
  say(`Opening ${file.name}...`)
  sheet.dataset['state'] = 'busy'
  try {
    let recording: Recording
    if (PACKAGE.test(file.name)) {
      recording = (await call<{ recording: Recording }>(`/api/documents/import?name=${encodeURIComponent(file.name)}`, { method: 'POST', body: file })).recording
    } else {
      recording = await uploadVideo(file, (f) => setText(f < 1 ? `Opening ${file.name}... ${Math.round(f * 100)}%` : `Converting ${file.name}...`))
      await post('/api/documents/recent', { id: recording.id }).catch(() => undefined)
    }
    sheet.hidden = true
    void refreshRecent()
    location.hash = `#/f/${recording.id}`
  } catch (error) {
    say(`Could not open ${file.name}: ${(error as Error).message}`, 6000)
  } finally {
    delete sheet.dataset['state']
  }
}

const picker = h('input', { type: 'file', accept: ACCEPT, hidden: true, 'data-documents-picker': '' }) as HTMLInputElement
picker.addEventListener('change', () => {
  const file = picker.files?.[0]
  picker.value = ''
  if (file) void openUpload(file)
})

// Open Recent: filled while the File menu is closed, so an open menu never grows.

let recentCache: RecentEntry[] = []
let refreshing: Promise<void> | undefined

function recentItems(items: RecentEntry[]): HTMLElement[] {
  const live = items.filter((i) => i.exists).slice(0, 10)
  if (live.length === 0) return [h('span', { class: 'menu-item documents-recent-empty', 'aria-disabled': 'true', 'data-documents-recent-empty': '' }, 'Nothing opened yet')]
  return [
    ...live.map((i) => h('a', {
      class: 'menu-item documents-recent-item', role: 'menuitem', href: `#/f/${i.id}`, 'data-documents-recent-item': i.id,
      title: i.path ? `${i.title ?? i.id} (${i.path}${i.fileExists === false ? ', moved or deleted' : ''})` : (i.title ?? i.id),
    }, h('span', { class: 'documents-recent-title' }, i.title ?? i.id))),
    h('button', { class: 'menu-item', role: 'menuitem', type: 'button', 'data-documents-cmd': 'documents-clear-recent' }, 'Clear Recent'),
  ]
}

function drawRecent(): void {
  const slot = document.querySelector<HTMLElement>('[data-documents-recent]')
  if (!slot) return
  const list = slot.closest<HTMLElement>('.menu-list')
  // Never change an open menu; it is drawn again once closed.
  if (list && !list.hidden) return
  const key = JSON.stringify(recentCache.map((i) => [i.id, i.title, i.exists]))
  if (slot.dataset['drawn'] === key) return
  slot.dataset['drawn'] = key
  slot.replaceChildren(...recentItems(recentCache))
}

export function refreshRecent(): Promise<void> {
  refreshing ??= call<{ items: RecentEntry[] }>('/api/documents/recent')
    .then((r) => { recentCache = r.items; drawRecent() }, () => undefined)
    .finally(() => { refreshing = undefined })
  return refreshing
}

function markExportItem(): void {
  const on = currentRecording() !== undefined
  for (const el of document.querySelectorAll<HTMLButtonElement>('[data-documents-needs-recording]')) {
    if (el.disabled !== !on) el.disabled = !on
  }
}

/** A close cross: inline currentColor SVG (view-kit has no such icon). */
function cross(): SVGSVGElement {
  const NS = 'http://www.w3.org/2000/svg'
  const svg = document.createElementNS(NS, 'svg')
  for (const [k, v] of Object.entries({ viewBox: '0 0 24 24', width: '14', height: '14', fill: 'none', stroke: 'currentColor', 'stroke-width': '1.8', 'stroke-linecap': 'round', 'aria-hidden': 'true' })) svg.setAttribute(k, v)
  const path = document.createElementNS(NS, 'path')
  path.setAttribute('d', 'M6 6l12 12M18 6L6 18')
  svg.append(path)
  return svg
}

// Dialogs: built when asked for, shown modally in the top layer, removed when closed.

function dialog(name: string, title: string, body: HTMLElement[], foot: HTMLElement[]): HTMLDialogElement {
  const box = h('dialog', { class: 'documents-dialog', 'data-documents-dialog': name, 'aria-label': title },
    h('form', { method: 'dialog', class: 'documents-dialog-form' },
      h('header', { class: 'documents-dialog-head' }, h('h2', {}, title),
        h('button', { type: 'submit', value: 'cancel', class: 'documents-close', 'aria-label': 'Close', 'data-documents-close': '' }, cross())),
      h('div', { class: 'documents-dialog-body' }, ...body),
      h('footer', { class: 'documents-dialog-foot' }, ...foot),
    )) as HTMLDialogElement
  box.addEventListener('close', () => box.remove())
  document.body.append(box)
  box.showModal()
  return box
}

function select(name: string, options: [string, string][]): HTMLSelectElement {
  return h('select', { class: 'documents-select', name, 'data-documents-field': name }, ...options.map(([v, l]) => h('option', { value: v }, l))) as HTMLSelectElement
}

function row(label: string, control: HTMLElement): HTMLElement {
  return h('label', { class: 'documents-row' }, h('span', {}, label), control)
}

async function recording(id: string): Promise<Recording> {
  return call<Recording>(`/api/recordings/${encodeURIComponent(id)}`)
}

/** Export: a playable file through FFmpeg, or the FormRec package. */
export async function exportDialog(id: string, preset?: { format: string }): Promise<void> {
  const [rec, info] = await Promise.all([recording(id), call<{ ffmpeg: boolean }>('/api/documents/info')])
  const studio = (rec.tracks ?? []).length > 0
  const format = select('format', [['mp4', 'MP4 video (H.264, AAC)'], ['webm', 'WebM video'], ['m4a', 'M4A audio'], ['wav', 'WAV audio']])
  const layout = select('layout', [['bubble', 'Screen with the camera in a corner'], ['screen', 'Screen only'], ['camera', 'Camera only'], ['side', 'Screen and camera side by side']])
  const captions = select('captions', [['none', 'No captions'], ['sidecar', 'Captions as an .srt file'], ['burn', 'Captions burnt into the picture']])
  if (preset) format.value = preset.format
  const noise = h('input', { type: 'checkbox', 'data-documents-field': 'noiseFilter' }) as HTMLInputElement
  const bar = h('progress', { class: 'documents-progress', max: '1', value: '0', 'data-documents-progress': '' }) as HTMLProgressElement
  const status = h('p', { class: 'documents-status', 'data-documents-status': '' }, info.ffmpeg ? 'Ready.' : 'Video export needs FFmpeg on this computer (FORMREC_FFMPEG or the PATH). The package below always works.')
  const links = h('div', { class: 'documents-links', 'data-documents-links': '' })
  const start = h('button', { type: 'button', class: 'btn documents-primary', 'data-documents-start': '', disabled: !info.ffmpeg }, 'Export') as HTMLButtonElement
  const pkg = h('a', { class: 'btn', href: `/api/documents/package/${encodeURIComponent(id)}`, 'data-documents-package': id }, icon('download', 14), 'FormRec Package (.frec)')
  // The package route needs the bearer token, which a plain link cannot send: download through fetch instead.
  pkg.addEventListener('click', (e) => { e.preventDefault(); void downloadPackage(id, rec.title) })
  const box = dialog('export', `Export "${rec.title}"`, [
    row('Format', format),
    studio ? row('Layout', layout) : h('span', { hidden: true }),
    row('Captions', captions),
    row('Apply noise filter', noise),
    bar, status, links,
  ], [pkg, h('span', { class: 'documents-grow' }), start])
  start.addEventListener('click', async () => {
    start.disabled = true
    status.textContent = 'Exporting...'
    bar.value = 0
    try {
      let job = await post<Job>(`/api/documents/export/${encodeURIComponent(id)}`, { format: format.value, layout: layout.value, captions: captions.value, noiseFilter: noise.checked })
      while (job.state === 'running' && box.open) {
        await new Promise((r) => setTimeout(r, 400))
        job = await call<Job>(`/api/documents/jobs/${job.job}`)
        bar.value = job.progress
      }
      if (job.state === 'failed') throw new Error(job.error ?? 'the export failed')
      if (job.state === 'done' && job.file) {
        bar.value = 1
        status.textContent = 'Done. The file is also kept in the recording\'s folder.'
        links.replaceChildren(
          h('a', { class: 'btn', href: mediaUrl(id, job.file), download: job.file, 'data-documents-download': job.file }, icon('download', 14), job.file),
          ...(job.captionsFile ? [h('a', { class: 'btn', href: mediaUrl(id, job.captionsFile), download: job.captionsFile, 'data-documents-download': job.captionsFile }, icon('download', 14), job.captionsFile)] : []),
        )
      }
    } catch (error) {
      status.textContent = (error as Error).message
    } finally {
      start.disabled = false
    }
  })
}

/** Download the .frec through fetch (the route needs the bearer token), then hand it to the browser as a file. */
export async function downloadPackage(id: string, title: string): Promise<void> {
  say('Packing the recording...')
  try {
    const res = await fetch(`/api/documents/package/${encodeURIComponent(id)}`, { headers: authHeaders() })
    if (!res.ok) throw new Error(((await res.json().catch(() => ({}))) as { error?: string }).error ?? res.statusText)
    const url = URL.createObjectURL(await res.blob())
    const name = /filename="([^"]+)"/.exec(res.headers.get('content-disposition') ?? '')?.[1] ?? `${title}.frec`
    const a = h('a', { href: url, download: name, hidden: true })
    document.body.append(a)
    a.click()
    a.remove()
    setTimeout(() => URL.revokeObjectURL(url), 30_000)
    say(`Saved ${name}`, 2500)
  } catch (error) {
    say(`Could not export the package: ${(error as Error).message}`, 6000)
  }
}

interface GuideInfo { steps: number; hidden: number; built: boolean; canBuild: boolean; reason?: string; ffmpeg: boolean; pdf: boolean; formmd: boolean; confluence: boolean }
interface GuideMade { kind: 'file' | 'page'; file?: string; bytes?: number; url?: string; steps: number; hidden: number; updated?: boolean }

/** The summary line, written before the dialog opens so it is complete in its first frame. */
function guideSummary(info: GuideInfo): string {
  if (!info.canBuild) return info.reason ?? 'A guide cannot be made from this recording.'
  if (!info.built) return 'The pictures are taken from the recording when you make the guide (needs FFmpeg).'
  return `${info.steps} step${info.steps === 1 ? '' : 's'}${info.hidden > 0 ? `, ${info.hidden} hidden in the interactive demo and left out` : ''}.`
}

/** Guide: the recording's steps as numbered pictures with their words, as a file or a page in form.md or Confluence. */
export async function guideDialog(id: string): Promise<void> {
  const [rec, info] = await Promise.all([recording(id), call<GuideInfo>(`/api/documents/guide/${encodeURIComponent(id)}`)])
  const options: [string, string, boolean][] = [
    ['html', 'Web page (one HTML file)', true],
    ['markdown', 'Markdown with pictures (zip)', true],
    ['pdf', info.pdf ? 'PDF' : 'PDF (needs the recorder browser)', info.pdf],
    ['formmd', info.formmd ? 'Page in form.md' : 'Page in form.md (not connected)', info.formmd],
    ['confluence', info.confluence ? 'Page in Confluence' : 'Page in Confluence (not connected)', info.confluence],
  ]
  const format = h('select', { class: 'documents-select', name: 'format', 'data-documents-field': 'format' },
    ...options.map(([v, l, on]) => h('option', { value: v, disabled: !on }, l))) as HTMLSelectElement
  const status = h('p', { class: 'documents-status', 'data-documents-status': '', role: 'status' }, guideSummary(info))
  const links = h('div', { class: 'documents-links', 'data-documents-links': '' })
  const ok = info.canBuild && (info.built || info.ffmpeg)
  const start = h('button', { type: 'button', class: 'btn documents-primary', 'data-documents-start': '', disabled: !ok }, 'Make guide') as HTMLButtonElement
  if (!ok && info.canBuild) status.textContent = 'A guide needs FFmpeg on this computer (FORMREC_FFMPEG or the PATH) to take the pictures.'
  const box = dialog('guide', `Guide for "${rec.title}"`, [row('Format', format), status, links], [h('span', { class: 'documents-grow' }), start])
  start.addEventListener('click', async () => {
    start.disabled = true
    status.textContent = 'Making the guide...'
    links.replaceChildren()
    try {
      const made = await post<GuideMade>(`/api/documents/guide/${encodeURIComponent(id)}`, { format: format.value })
      const left = made.hidden > 0 ? `, ${made.hidden} hidden step${made.hidden === 1 ? '' : 's'} left out` : ''
      if (made.kind === 'page' && made.url) {
        status.textContent = `${made.updated ? 'Updated' : 'Published'}: ${made.steps} steps${left}.`
        links.replaceChildren(h('a', { class: 'btn', href: made.url, target: '_blank', rel: 'noopener', 'data-documents-guide-page': '' }, 'Open the page'))
      } else {
        status.textContent = `Done: ${made.steps} steps${left}. A copy is kept in documents/guides in the data folder.`
        links.replaceChildren(h('button', { type: 'button', class: 'btn', 'data-documents-guide-download': format.value }, icon('download', 14), 'Download'))
        links.firstElementChild?.addEventListener('click', () => void downloadGuide(id, rec.title, format.value))
      }
    } catch (error) {
      const said = (error as Error).message
      status.textContent = said.charAt(0).toUpperCase() + said.slice(1)
    } finally {
      if (box.open) start.disabled = false
    }
  })
}

/** Download the guide through fetch (the route needs the bearer token), then hand it to the browser as a file. */
async function downloadGuide(id: string, title: string, format: string): Promise<void> {
  try {
    const res = await fetch(`/api/documents/guide/${encodeURIComponent(id)}?format=${encodeURIComponent(format)}`, { headers: authHeaders() })
    if (!res.ok) throw new Error(((await res.json().catch(() => ({}))) as { error?: string }).error ?? res.statusText)
    const url = URL.createObjectURL(await res.blob())
    const name = /filename="([^"]+)"/.exec(res.headers.get('content-disposition') ?? '')?.[1] ?? `${title}-guide`
    const a = h('a', { href: url, download: name, hidden: true })
    document.body.append(a)
    a.click()
    a.remove()
    setTimeout(() => URL.revokeObjectURL(url), 30_000)
  } catch (error) {
    say(`Could not download the guide: ${(error as Error).message}`, 6000)
  }
}

export async function renameDialog(id: string): Promise<void> {
  const rec = await recording(id)
  const input = h('input', { class: 'documents-input', type: 'text', value: rec.title, maxlength: '200', required: true, 'data-documents-field': 'title' }) as HTMLInputElement
  const error = h('p', { class: 'documents-status', 'data-documents-status': '' }, 'The title changes; links to this recording keep working.')
  const save = h('button', { type: 'button', class: 'btn documents-primary', 'data-documents-save': '' }, 'Rename') as HTMLButtonElement
  const box = dialog('rename', 'Rename', [row('Title', input), error], [h('span', { class: 'documents-grow' }), save])
  input.select()
  const go = async (): Promise<void> => {
    try {
      await post(`/api/documents/recordings/${encodeURIComponent(id)}`, { title: input.value }, 'PATCH')
      box.close()
      void refreshRecent()
      if (currentRecording() === id) window.dispatchEvent(new HashChangeEvent('hashchange'))
    } catch (e) {
      error.textContent = (e as Error).message
    }
  }
  save.addEventListener('click', () => void go())
  input.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); void go() } })
}

export async function revealRecording(id: string): Promise<void> {
  try {
    await post(`/api/documents/reveal/${encodeURIComponent(id)}`)
  } catch (error) {
    say((error as Error).message, 4000)
  }
}

/** A formrec:// link: route the window, or open the file it names. */
export async function openLink(link: string): Promise<void> {
  const parsed = await call<DeepLink>(`/api/documents/deeplink?url=${encodeURIComponent(link)}`)
  if (parsed.action === 'route') location.hash = parsed.hash
  else if (parsed.action === 'open') {
    say(`Opening ${parsed.file.split(/[\\/]/).pop() ?? ''}...`)
    try {
      const done = await post<{ recording: Recording }>('/api/documents/open', { path: parsed.file })
      sheet.hidden = true
      void refreshRecent()
      location.hash = `#/f/${done.recording.id}`
    } catch (error) {
      say((error as Error).message, 6000)
    }
  } else say(`FormRec cannot open that link: ${parsed.error}`, 5000)
}

function withRecording(run: (id: string) => void | Promise<void>): () => void | Promise<void> {
  return () => {
    const id = currentRecording()
    if (id) return run(id)
    say('Open a recording first.', 2500)
  }
}

commands.add({ id: 'documents-open', label: 'Open...', shortcut: 'mod+o', run: () => picker.click() })
commands.add({ id: 'documents-export-package', label: 'Export as FormRec Package...', run: withRecording(async (id) => downloadPackage(id, (await recording(id)).title)) })
commands.add({ id: 'documents-export', label: 'Export...', shortcut: 'mod+e', run: withRecording(exportDialog) })
commands.add({ id: 'documents-reveal', label: revealLabel(), run: withRecording(revealRecording) })
commands.add({ id: 'documents-rename', label: 'Rename...', run: withRecording(renameDialog) })
commands.add({ id: 'documents-clear-recent', label: 'Clear Recent', run: async () => { await post('/api/documents/recent', undefined, 'DELETE'); recentCache = []; drawRecent() } })

// The one export entry point (R3-28, R4-54): the split control in the player's row and in the card menu (export-control.ts);
// the FormRec package is an item of its menu, so it is not a second recording action.
const exportOptions = (rec: Recording, variant: 'player' | 'card', src: (file: string) => string): HTMLElement => exportControl({
  id: rec.id, variant, src,
  dialog: (preset) => exportDialog(rec.id, preset),
  pack: () => downloadPackage(rec.id, rec.title),
})
recordingActions.add({
  id: 'documents-export',
  label: 'Export...',
  order: 40,
  row: (rec) => exportOptions(rec, 'card', (file) => mediaUrl(rec.id, file)),
  run: (rec) => exportDialog(rec.id),
})
recordingActions.add({
  id: 'documents-guide',
  label: 'Guide...',
  order: 41,
  when: (rec) => rec.chapters.length > 0 && Boolean(rec.video ?? rec.tracks?.some((t) => t.kind === 'screen')),
  run: (rec) => guideDialog(rec.id),
})
recordingActions.add({ id: 'documents-rename', label: 'Rename...', order: 42, run: (rec) => renameDialog(rec.id) })
recordingActions.add({ id: 'documents-reveal', label: revealLabel(), order: 43, run: (rec) => revealRecording(rec.id) })

// The player's Export button; opening a recording also puts it first in Open Recent.
playerActions.add({
  id: 'documents-export',
  order: 40,
  render(ctx) {
    if (!ctx.demo) void post('/api/documents/recent', { id: ctx.rec.id }).then(() => refreshRecent(), () => undefined)
    return exportOptions(ctx.rec, 'player', ctx.src)
  },
})

function wire(): void {
  document.body.append(sheet, picker)
  document.addEventListener('click', (e) => {
    const cmd = (e.target as HTMLElement).closest<HTMLElement>('[data-documents-cmd]')?.dataset['documentsCmd']
    if (cmd) void commands.all().find((c) => c.id === cmd)?.run()
    // The recent list is redrawn once its menu has closed (menus.ts hides the list on the same click).
    setTimeout(drawRecent, 0)
  })
  document.addEventListener('pointerdown', () => setTimeout(drawRecent, 0))
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape') setTimeout(drawRecent, 0) })
  window.addEventListener('hashchange', () => { markExportItem(); void refreshRecent() })
  window.addEventListener('formrec:open-link', (e) => { const link = (e as CustomEvent<string>).detail; if (typeof link === 'string') void openLink(link) })
  // The desktop app's file association (web/src/features/desktop.ts): { detail: { path } }, opened like open?file=.
  window.addEventListener('formrec:open-file', (e) => {
    const file = (e as CustomEvent<{ path?: unknown }>).detail?.path
    if (typeof file === 'string') void openLink(`formrec://open?file=${encodeURIComponent(file)}`)
  })
  let depth = 0
  const files = (e: DragEvent): boolean => e.dataTransfer?.types.includes('Files') === true
  // The library view takes drops of videos itself (its own overlay says so); this sheet stays out of its way.
  const overLibrary = (e: DragEvent): boolean => (e.target as Element | null)?.closest?.('[data-view="library"]') != null
  window.addEventListener('dragenter', (e) => { if (!files(e)) return; depth++; if (!overLibrary(e)) say('Drop a FormRec package or a video to open it'); else if (sheet.dataset['state'] !== 'busy') sheet.hidden = true })
  window.addEventListener('dragover', (e) => { if (files(e)) { e.preventDefault(); if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy' } })
  window.addEventListener('dragleave', (e) => { if (!files(e)) return; depth = Math.max(0, depth - 1); if (depth === 0 && sheet.dataset['state'] !== 'busy') sheet.hidden = true })
  window.addEventListener('drop', (e) => {
    if (!files(e)) return
    depth = 0
    // The library view took it (videos go to its upload queue): open nothing twice.
    if (e.defaultPrevented) { if (sheet.dataset['state'] !== 'busy') sheet.hidden = true; return }
    e.preventDefault()
    const file = e.dataTransfer?.files[0]
    if (file) void openUpload(file)
    else sheet.hidden = true
  })
  if (/Mac|iPhone|iPad/.test(navigator.platform)) for (const key of document.querySelectorAll<HTMLElement>('[data-key="open"]')) key.textContent = 'Cmd O'
  markExportItem()
  void refreshRecent()
}

if (typeof document !== 'undefined') {
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', wire, { once: true })
  else wire()
}
