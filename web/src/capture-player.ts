/**
 * The player's view of how a studio take was captured: "Export with sound" (the camera or the screen with the
 * microphone in one MP4 that QuickTime plays, at the size it was recorded), and the Capture panel (the preset, what the
 * browser applied to each track, the size asked for and delivered, the clips with their times, and every file of the
 * take labelled with what it holds, so nobody opens the silent camera file expecting sound). The export is edit's one
 * exporter (src/features/edit) with the picture alone and no bubble; this only picks the picture and its size.
 * Registered by features/studio.ts.
 */
import type { Recording, Track } from './api.js'
import { clock, h } from './dom.js'
import { editApi, follow } from './edit-api.js'
import { button, icon } from './view-kit.js'
import { playerActions, playerPanels, type PlayerContext } from './features/registry.js'
import { clipReport } from './levels.js'
import type { Capture } from './capture-meta.js'

/** The heights edit's exporter renders. */
const HEIGHTS = [360, 480, 720, 1080, 1280, 1920, 2160] as const

/** The export size for a picture: its delivered height rounded down to one the exporter makes, its own shape kept. */
export function exportSize(delivered: { width?: number; height?: number } | undefined): { height: number; width?: number } {
  const w = delivered?.width
  const hgt = delivered?.height
  if (!w || !hgt) return { height: 1080 }
  const height = [...HEIGHTS].reverse().find((x) => x <= hgt) ?? 360
  const width = Math.max(64, Math.round((height * w) / hgt / 2) * 2)
  return { height, width }
}

/** What each file of a take holds, in words: the camera and screen files are pictures only. */
export function fileLabel(t: Pick<Track, 'kind' | 'person' | 'id'>): string {
  if (t.kind === 'mic') return t.id.endsWith('-system') ? `${t.person}: sound only (Opus)` : `${t.person} microphone: sound only (Opus)`
  return `${t.person} ${t.kind}: picture only, no sound`
}

const pictures = (rec: Recording): Track[] => (rec.tracks ?? []).filter((t) => t.host && (t.kind === 'camera' || t.kind === 'screen'))
const hasSound = (rec: Recording): boolean => (rec.tracks ?? []).some((t) => t.kind === 'mic')

function deliveredOf(rec: Recording, kind: 'camera' | 'screen'): { width?: number; height?: number } | undefined {
  return rec.capture?.tracks.find((t) => t.kind === kind)?.settings
}

/** Render, follow and download one picture with the sound; the button says how far it is. */
async function exportWithSound(ctx: PlayerContext, kind: 'camera' | 'screen', btn: HTMLButtonElement): Promise<void> {
  const label = btn.querySelector('.rv-label')
  const say = (text: string): void => { if (label) label.textContent = text }
  btn.disabled = true
  try {
    const size = exportSize(deliveredOf(ctx.rec, kind))
    const job = await follow(await editApi.export(ctx.rec.id, { format: 'mp4', ...size, layout: kind }), (j) => say(`Rendering ${j.percent}%`))
    if (job.state !== 'done' || !job.file) throw new Error(job.error ?? 'The export failed.')
    h('a', { href: ctx.src(job.file), download: `${ctx.rec.id}-${kind}-with-sound.mp4` }).click()
    say(`${kind === 'camera' ? 'Camera' : 'Screen'} with sound`)
    btn.title = ''
  } catch (error) {
    say('Export failed')
    btn.title = (error as Error).message
  } finally {
    btn.disabled = false
  }
}

function exportButton(ctx: PlayerContext, kind: 'camera' | 'screen', text: string, attrs: Record<string, string> = {}): HTMLButtonElement {
  const b = button(text, 'download', { class: 'rv-btn rv-with-sound', 'data-export-with-sound': kind, title: `One MP4 with the ${kind} and the microphone, at the size it was recorded`, ...attrs })
  b.addEventListener('click', () => void exportWithSound(ctx, kind, b))
  return b
}

playerActions.add({
  id: 'with-sound',
  order: 22,
  render(ctx) {
    const main = (ctx.rec.tracks ?? []).find((t) => t.file === ctx.rec.video)
    if (ctx.demo || !main || (main.kind !== 'camera' && main.kind !== 'screen') || !hasSound(ctx.rec)) return h('span', { hidden: true })
    return exportButton(ctx, main.kind, 'Export with sound')
  },
})

const flag = (v: boolean | undefined): string => (v === undefined ? 'not reported' : v ? 'on' : 'off')

function settingsLine(t: Capture['tracks'][number]): string {
  const s = t.settings
  if (t.kind === 'mic' || t.kind === 'system') {
    const rate = s.sampleRate ? `${s.sampleRate} Hz` : 'rate not reported'
    const ch = s.channelCount ? `${s.channelCount} ch` : ''
    return [rate, ch, `echo cancellation ${flag(s.echoCancellation)}`, `noise suppression ${flag(s.noiseSuppression)}`, `auto gain ${flag(s.autoGainControl)}`].filter(Boolean).join(', ')
  }
  return [s.width && s.height ? `${s.width} x ${s.height}` : 'size not reported', s.frameRate ? `${Math.round(s.frameRate)} fps` : ''].filter(Boolean).join(', ')
}

function capturePanel(ctx: PlayerContext): HTMLElement {
  const rec = ctx.rec
  const cap = rec.capture
  const rows: HTMLElement[] = []
  const row = (name: string, value: Node | string, attr: string): HTMLElement => h('li', { class: 'rv-cap-row', [attr]: '' }, h('span', { class: 'rv-cap-name' }, name), h('span', { class: 'rv-cap-value' }, value))
  if (cap) {
    rows.push(row('Preset', cap.preset === 'voice-master' ? 'Voice master: no processing, lossless master' : 'Standard', 'data-capture-preset'))
    rows.push(row('Asked for', `${cap.requested.quality} (${cap.requested.width} x ${cap.requested.height})`, 'data-capture-requested'))
    for (const t of cap.tracks) rows.push(row(`${t.kind === 'system' ? 'System audio' : t.kind[0]!.toUpperCase() + t.kind.slice(1)}${t.label ? `, ${t.label}` : ''}`, settingsLine(t), `data-capture-track-${t.kind}`))
    if (cap.micEffects) rows.push(row('Effects', 'The microphone went through the Effects chain.', 'data-capture-effects'))
    if (cap.roomToneMs) rows.push(row('Room tone', `The first ${cap.roomToneMs / 1000} s`, 'data-capture-roomtone'))
    const clips = cap.levels?.clips ?? []
    const times = clips.slice(0, 40).map((c) => {
      const a = h('a', { href: '#', class: 'rv-cap-clip', 'data-capture-clip': String(c.atMs) }, clock(c.atMs))
      a.addEventListener('click', (e) => { e.preventDefault(); ctx.seek(c.atMs) })
      return a
    })
    rows.push(row('Clipping', h('span', {}, clipReport(clips).replace(/, at .*$/, clips.length ? ':' : ''), ...times.flatMap((a) => [' ', a])), 'data-capture-clips'))
    const check = cap.levels?.check
    if (check) rows.push(row('Level check', `${check.advice === 'ok' ? 'in the band' : check.advice === 'up' ? 'too quiet' : check.advice === 'down' ? 'too loud' : 'nothing heard'}${check.peakDb === null ? '' : `, peaks about ${check.peakDb} dBFS`}`, 'data-capture-check'))
  } else {
    rows.push(row('Capture', 'This recording was made before FormREC wrote down how it was captured.', 'data-capture-none'))
  }
  const files: HTMLElement[] = (rec.tracks ?? []).map((t) => h('li', { class: 'rv-cap-file', 'data-capture-file': t.file },
    icon(t.kind, 14), h('span', { class: 'rv-cap-file-name' }, t.file), h('span', { class: 'rv-cap-file-what' }, fileLabel(t))))
  if (rec.capture?.master) {
    const m = rec.capture.master
    files.push(h('li', { class: 'rv-cap-file', 'data-capture-file': m.file },
      icon('wave', 14), h('a', { class: 'rv-cap-file-name', href: ctx.src(m.file), download: `${rec.id}-mic-master.wav` }, m.file),
      h('span', { class: 'rv-cap-file-what' }, `Microphone master: lossless ${m.bitsPerSample}-bit ${m.sampleRate / 1000} kHz WAV, sound only`)))
  }
  const exports = pictures(rec).filter(() => hasSound(rec)).map((t) => exportButton(ctx, t.kind as 'camera' | 'screen', `${t.kind === 'camera' ? 'Camera' : 'Screen'} with sound`, { 'data-capture-export': t.kind }))
  return h('div', { class: 'rv-cap', 'data-capture-panel': '' },
    h('ul', { class: 'rv-cap-list' }, ...rows),
    h('h3', { class: 'rv-cap-head' }, 'Files'),
    h('ul', { class: 'rv-cap-files' }, ...files),
    exports.length ? h('div', { class: 'rv-row rv-cap-exports' }, ...exports) : null,
  )
}

playerPanels.add({
  id: 'capture',
  title: 'Capture',
  order: 74,
  when: (ctx) => ctx.rec.source === 'person' && (ctx.rec.tracks?.length ?? 0) > 0,
  render: capturePanel,
})
