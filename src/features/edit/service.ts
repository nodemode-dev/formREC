/**
 * The edit feature's work: edit.json and its versions, applying operations, suggestions (fillers, silences), and every
 * render (exports, the GIF preview, thumbnails, the waveform and filmstrip the editor draws). Routes and MCP tools are
 * thin layers over this class.
 */
import { chmod, copyFile, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises'
import { randomBytes } from 'node:crypto'
import path from 'node:path'
import { z } from 'zod'
import type { Recording } from '../../model/recording.js'
import { newId, type Library } from '../../store/library.js'
import { readSidecar, writeSidecar } from '../store.js'
import { readStudioMeta, keptRanges, rewoundRanges } from '../../studio/meta.js'
import { addZoomItems, annotateFilter, readBubble, readTranscript } from './adapters.js'
import { candidateTimes, pickFrame } from './frames.js'
import {
  buildGraph, fileSource, ffmpegInfo, fitted, gifTail, mainBox, outputArgs, probe, recordingSource, RenderError, runFfmpeg, segmentKey,
  type Format, type Graph, type Layout, type SourceSpec,
} from './media.js'
import {
  cutSource, deleteRange, editedDuration, editedToSource, EditError, fillerSuggestions, insert, isOriginal, mapCues,
  mergeRanges, move, normalize, parseSilences, parseVtt, removeSegment, silenceSuggestions, sourceToEdited, splitAt, srt, transcriptCues, trim,
  type Cue, type Range, type Suggestion,
} from './ops.js'
import {
  BackgroundSchema, EditFileSchema, EditStateSchema, FEATURE_ID, MusicSchema, originalState, RECORDING_ID,
  type EditFile, type EditState, type Segment,
} from './schema.js'
import { dropRenditions, makeRenditions, type RenditionsOptions, type RenditionsResult } from './renditions.js'
import { findTts, synthesize } from './tts.js'
import { stitchAllowed } from '../workspace/video-settings.js'

export class NotFound extends Error {}

const RangeSchema = z.object({ startMs: z.number().min(0), endMs: z.number().min(0) })

export const OpSchema = z.discriminatedUnion('op', [
  z.object({ op: z.literal('trim'), startMs: z.number().min(0), endMs: z.number().min(0) }),
  z.object({ op: z.literal('delete'), startMs: z.number().min(0), endMs: z.number().min(0) }),
  z.object({ op: z.literal('split'), atMs: z.number().min(0) }),
  z.object({
    op: z.literal('insert'),
    at: z.union([z.literal('start'), z.literal('end'), z.number().min(0)]),
    recordingId: z.string().regex(RECORDING_ID).optional(),
    file: z.string().optional(),
    startMs: z.number().min(0).optional(),
    endMs: z.number().min(0).optional(),
  }),
  z.object({ op: z.literal('move'), index: z.number().int().min(0), to: z.number().int().min(0) }),
  z.object({ op: z.literal('remove'), index: z.number().int().min(0) }),
  z.object({ op: z.literal('cut-source'), ranges: z.array(RangeSchema).min(1).max(5000), label: z.string().max(120).optional() }),
  z.object({
    op: z.literal('set'),
    background: BackgroundSchema.optional(),
    music: MusicSchema.nullable().optional(),
    noise: z.enum(['off', 'light', 'strong', 'voice']).optional(),
    captions: z.boolean().optional(),
  }),
  z.object({ op: z.literal('remove-tts'), id: z.string() }),
])
export type Op = z.infer<typeof OpSchema>

export const ExportSchema = z.object({
  format: z.enum(['mp4', 'webm', 'gif', 'm4a', 'wav']).default('mp4'),
  height: z.union([z.literal(360), z.literal(480), z.literal(720), z.literal(1080), z.literal(1280), z.literal(1920), z.literal(2160)]).default(720),
  /** The picture's width, for exports that keep a source's own aspect (the share renditions); default 16:9. */
  width: z.number().int().min(64).max(7680).optional(),
  /** Overrides the edit's own captions setting for this export. */
  captions: z.boolean().optional(),
  /** How a studio take's screen and camera are composed (documents' Export dialog): bubble is the default. */
  layout: z.enum(['bubble', 'screen', 'camera', 'side', 'stack']).default('bubble'),
  /** Fill the picture's box by cropping its middle, with no bars (a clip of another shape); annotations are not drawn then. */
  cover: z.boolean().optional(),
  /** Export only this span of the recording's own timeline (ms), after the edit's cuts: a short clip. */
  span: z.object({ startMs: z.number().min(0), endMs: z.number().min(0) }).optional(),
  /**
   * The export dialog's "Apply noise filter" (effects, R2-15). Downloads keep the original audio unless this is true: then
   * the voice goes through FFmpeg noise reduction (arnndn when FORMREC_RNNOISE_MODEL names a model, else afftdn), on top
   * of whatever the edit's own noise setting already does.
   */
  noiseFilter: z.boolean().optional(),
  /** False leaves the AI avatar, its voice and the keycaps out: the share renditions, over which the share page draws them live. */
  avatar: z.boolean().optional(),
})
export type ExportInput = z.input<typeof ExportSchema>

/** What a caller that is not the export dialog can add: another folder for the file, its own caption cues and style. */
export interface ExportExtras {
  /** The folder the finished file goes to, in place of the recording's own (the clips feature writes into a clip's folder). */
  into?: string
  /** Caption cues on the recording's own timeline, in place of the transcript's lines. */
  cues?: Cue[]
  /** The subtitles filter's force_style for the burnt-in captions. */
  captionStyle?: string
}

export interface Job {
  id: string
  recordingId: string
  format: Format
  state: 'running' | 'done' | 'failed'
  percent: number
  file?: string
  error?: string
  notes: string[]
  version: number
  startedAt: string
  finishedAt?: string
}

const OUTPUTS = /^edit-(v\d+(-\d+p)?(-(screen|camera|side))?(-clean)?|preview|thumb)\.(mp4|webm|gif|m4a|wav|png)$/
const COPYABLE = /^(video\.webm|library-import\.(mp4|mov|m4v)|documents-video\.mp4|captions\.vtt|chapters\.vtt|walkthrough\.json|track-[a-z0-9][a-z0-9-]{0,40}\.(webm|mp4)|transcripts\.json|effects\.json|annotate\.json|clicks\.jsonl|edit\.json|edit-[a-z0-9-]{1,40}\.(mp4|webm|gif|m4a|wav|png|jpg|mp3|ogg|mov))$/
const rand = (): string => randomBytes(5).toString('hex')

export class EditService {
  private readonly jobs = new Map<string, Job>()
  private readonly busy = new Map<string, Promise<unknown>>()
  private readonly watchers = new Set<(id: string) => void>()

  constructor(readonly library: Library, readonly now: () => Date = () => new Date()) {}

  async recording(id: string): Promise<Recording> {
    if (!RECORDING_ID.test(id)) throw new NotFound(`no recording ${id}`)
    const rec = await this.library.get(id)
    if (!rec) throw new NotFound(`no recording ${id}`)
    return rec
  }

  /** edit.json, or the recording as recorded (version 0) when it has never been edited. */
  async file(id: string): Promise<{ rec: Recording; edit: EditFile; saved: boolean }> {
    const rec = await this.recording(id)
    const saved = await readSidecar(this.library, id, FEATURE_ID, EditFileSchema)
    if (saved) return { rec, edit: saved, saved: true }
    return { rec, saved: false, edit: { formrec: 1, current: 0, versions: [{ n: 0, createdAt: rec.createdAt, label: 'As recorded', state: await this.baseState(rec) }] } }
  }

  /**
   * The edit a recording starts from: its kept ranges (src/studio/meta.ts keptRanges), so footage trimmed with Live
   * Rewind is not in the edit list. A recording without trims starts from all of it (originalState).
   */
  async baseState(rec: Recording): Promise<EditState> {
    const kept = keptRanges(rec, await readStudioMeta(this.library, rec.id))
    if (kept.length === 1 && kept[0]!.startMs === 0 && kept[0]!.endMs >= Math.round(rec.durationMs)) return originalState(rec.durationMs)
    return EditStateSchema.parse({ segments: kept.map((k) => ({ source: 'self', startMs: k.startMs, endMs: k.endMs })) })
  }

  /**
   * What a render draws: the state with the Live Rewind trims cut from its self segments. A base state already has
   * them cut (this changes nothing); an edit saved before a trim was made (or restored) follows studio.json as it is
   * now, so a rewound span is in no export, GIF or thumbnail.
   */
  async effective(rec: Recording, state: EditState): Promise<EditState> {
    const rewound = rewoundRanges(rec, await readStudioMeta(this.library, rec.id))
    if (rewound.length === 0) return state
    const segments = cutSource(state.segments, rewound)
    return segments.length > 0 ? { ...state, segments } : state
  }

  async state(id: string): Promise<EditState> {
    const { edit } = await this.file(id)
    return currentState(edit)
  }

  /** One change becomes a new version (R2-09); returns the new edit.json. */
  private async commit(id: string, label: string, change: (state: EditState, rec: Recording) => EditState | Promise<EditState>): Promise<EditFile> {
    return this.serial(id, async () => {
      const { rec, edit } = await this.file(id)
      const state = EditStateSchema.parse(await change(currentState(edit), rec))
      const n = Math.max(...edit.versions.map((v) => v.n)) + 1
      const next: EditFile = { formrec: 1, current: n, versions: [...edit.versions, { n, createdAt: this.now().toISOString(), label: label.slice(0, 160), state }].slice(-1000) }
      const saved = await writeSidecar(this.library, id, FEATURE_ID, EditFileSchema, next)
      for (const fn of this.watchers) {
        try { fn(id) } catch { /* a listener never fails an edit */ }
      }
      return saved
    })
  }

  /** One write at a time per recording, so two quick edits never lose one. */
  private async serial<T>(id: string, work: () => Promise<T>): Promise<T> {
    const before = this.busy.get(id) ?? Promise.resolve()
    const run = before.catch(() => undefined).then(work)
    this.busy.set(id, run)
    try {
      return await run
    } finally {
      if (this.busy.get(id) === run) this.busy.delete(id)
    }
  }

  async apply(id: string, op: Op): Promise<EditFile> {
    return this.commit(id, describe(op), async (s, rec) => {
      const segs = s.segments
      switch (op.op) {
        case 'trim': return { ...s, segments: trim(segs, op.startMs, op.endMs) }
        case 'delete': return { ...s, segments: deleteRange(segs, op.startMs, op.endMs) }
        case 'split': return { ...s, segments: splitAt(segs, op.atMs) }
        case 'insert': return { ...s, segments: insert(segs, op.at, await this.clipSegment(rec, op)) }
        case 'move': return { ...s, segments: move(segs, op.index, op.to) }
        case 'remove': return { ...s, segments: removeSegment(segs, op.index) }
        case 'cut-source': return { ...s, segments: cutSource(segs, op.ranges) }
        case 'set': return {
          ...s,
          background: op.background ?? s.background,
          music: op.music === undefined ? s.music : op.music,
          noise: op.noise ?? s.noise,
          captions: op.captions ?? s.captions,
        }
        case 'remove-tts': return { ...s, tts: s.tts.filter((t) => t.id !== op.id) }
      }
    })
  }

  private async clipSegment(rec: Recording, op: Extract<Op, { op: 'insert' }>): Promise<Segment> {
    if (op.recordingId) {
      if (op.recordingId === rec.id) throw new EditError('to repeat part of this recording, split it instead')
      const other = await this.recording(op.recordingId)
      if (!(await stitchAllowed(this.library, other.id))) throw new EditError(`stitching is turned off for "${other.title.slice(0, 80)}" (its settings, Allow stitching)`)
      const startMs = op.startMs ?? 0
      return { source: 'recording', recordingId: other.id, title: other.title.slice(0, 200), startMs, endMs: Math.min(op.endMs ?? other.durationMs, other.durationMs) }
    }
    if (op.file) {
      const segFile = z.string().regex(/^edit-clip-[a-z0-9]{6,20}\.(mp4|webm|mov|m4a|wav|mp3|ogg)$/).parse(op.file)
      const full = path.join(this.library.folder(rec.id), segFile)
      const src = await fileSource(full, `file:${segFile}`)
      return { source: 'file', file: segFile, startMs: op.startMs ?? 0, endMs: Math.min(op.endMs ?? src.durationMs, src.durationMs) }
    }
    throw new EditError('say which recording or file to add')
  }

  /** Back to a version, or to the recording as recorded (R2-08); itself a new version, so nothing is lost. */
  async revert(id: string, version?: number): Promise<EditFile> {
    const { edit, rec } = await this.file(id)
    if (version === undefined || version === 0) {
      const base = await this.baseState(rec)
      return this.commit(id, 'Reverted to the original', () => base)
    }
    const target = edit.versions.find((v) => v.n === version)
    if (!target) throw new NotFound(`there is no version ${version}`)
    return this.commit(id, `Back to version ${version}`, () => target.state)
  }

  /** What the editor and the MCP tools show. */
  async info(id: string) {
    const { rec, edit, saved } = await this.file(id)
    const state = currentState(edit)
    const transcript = await readTranscript(this.library, id)
    const names = await readdir(this.library.folder(id)).catch(() => [] as string[])
    const outputs = await Promise.all(names.filter((n) => OUTPUTS.test(n)).sort().map(async (n) => ({ file: n, bytes: (await stat(path.join(this.library.folder(id), n))).size })))
    return {
      id,
      title: rec.title,
      mode: rec.mode,
      durationMs: rec.durationMs,
      editedMs: editedDuration(state.segments),
      original: isOriginal(state.segments, rec.durationMs) && state.tts.length === 0,
      saved,
      current: edit.current,
      state,
      versions: edit.versions.map((v) => ({ n: v.n, createdAt: v.createdAt, label: v.label, editedMs: editedDuration(v.state.segments) })),
      transcript: transcript ? { language: transcript.language, words: transcript.words.map((w) => ({ text: w.text, startMs: w.startMs, endMs: w.endMs, speaker: w.speaker, filler: w.filler })) } : null,
      outputs,
    }
  }

  async fillers(id: string, repeats = false): Promise<Suggestion[]> {
    const t = await readTranscript(this.library, id)
    if (!t) throw new EditError('this recording has no transcript yet; make one first (Transcript), then fillers can be found')
    return fillerSuggestions(t.words, { repeats })
  }

  /** Pauses in the recording's own sound, found with FFmpeg silencedetect. */
  async silences(id: string, opts: { minMs?: number; noiseDb?: number; padMs?: number } = {}): Promise<Suggestion[]> {
    const rec = await this.recording(id)
    const db = Math.max(-80, Math.min(-10, opts.noiseDb ?? -35))
    const graph = await this.graph(rec, originalState(rec.durationMs), { want: { video: false, audio: true }, bare: true, audioTail: `silencedetect=noise=${db}dB:d=0.3` })
    const r = await runFfmpeg(['-hide_banner', '-nostats', ...graph.args, '-map', '[fa]', '-f', 'null', '-'], { timeoutMs: 20 * 60_000 })
    if (r.code !== 0) throw new RenderError(`FFmpeg could not read the sound: ${tail(r.stderr)}`)
    return silenceSuggestions(parseSilences(r.stderr, rec.durationMs), { minMs: opts.minMs, padMs: opts.padMs })
  }

  /** The one "clean up" action (R2-47): fillers (when there is a transcript), long pauses, and noise reduction. */
  async cleanup(id: string, opts: { fillers?: boolean; repeats?: boolean; silences?: boolean; noise?: 'off' | 'light' | 'strong' | 'voice'; minSilenceMs?: number } = {}) {
    const found: Suggestion[] = []
    const notes: string[] = []
    if (opts.fillers !== false) {
      try { found.push(...(await this.fillers(id, opts.repeats ?? true))) } catch (error) { notes.push((error as Error).message) }
    }
    if (opts.silences !== false) found.push(...(await this.silences(id, { minMs: opts.minSilenceMs })))
    const noise = opts.noise ?? 'light'
    const edit = await this.commit(id, `Clean up: ${found.filter((f) => f.kind !== 'silence').length} fillers, ${found.filter((f) => f.kind === 'silence').length} pauses, noise ${noise}`, (s) => ({
      ...s,
      segments: found.length > 0 ? cutSource(s.segments, found) : s.segments,
      noise,
    }))
    return { edit, removed: found, notes }
  }

  async sources(rec: Recording, segments: readonly Segment[], layout: Layout = 'bubble', avatar = true): Promise<Map<string, SourceSpec>> {
    const map = new Map<string, SourceSpec>()
    for (const s of segments) {
      const key = segmentKey(s, rec.id)
      if (map.has(key)) continue
      if (s.source === 'self') map.set(key, await recordingSource(this.library, rec, await readBubble(this.library, rec.id), key, layout, avatar))
      else if (s.source === 'recording') {
        const other = await this.library.get(s.recordingId)
        if (!other) throw new RenderError(`the stitched recording ${s.recordingId} is no longer in the library`)
        map.set(key, await recordingSource(this.library, other, await readBubble(this.library, other.id), key))
      } else map.set(key, await fileSource(path.join(this.library.folder(rec.id), s.file), key))
    }
    return map
  }

  private async graph(rec: Recording, state: EditState, opts: Partial<Graph> & { want: Graph['want'] }, segments = state.segments, layout: Layout = 'bubble', avatar = true) {
    const info = await ffmpegInfo()
    if (!info.found) throw new RenderError(`FFmpeg was not found (${info.path}). Install FFmpeg (https://ffmpeg.org/download.html) or set FORMREC_FFMPEG to its path.`)
    return buildGraph({
      width: 1280, height: 720, segments, sources: await this.sources(rec, segments, layout, avatar), selfKey: rec.id, state,
      folder: this.library.folder(rec.id), rnnoiseModel: info.rnnoiseModel, ...opts,
    })
  }

  /** Captions for the edited timeline: the transcript's when there is one, else captions.vtt. */
  async cues(rec: Recording, segments: readonly Segment[]): Promise<Cue[]> {
    const t = await readTranscript(this.library, rec.id)
    // Words that were cut (fillers, deleted transcript words) are left out of the captions too.
    const kept = t ? t.words.filter((w) => sourceToEdited(segments, (w.startMs + w.endMs) / 2) !== undefined) : []
    let cues: Cue[] = t ? transcriptCues(kept.length === t.words.length ? t : { words: kept, segments: [] }) : []
    if (cues.length === 0) cues = parseVtt(await readFile(path.join(this.library.folder(rec.id), 'captions.vtt'), 'utf8').catch(() => ''))
    return mapCues(segments, cues)
  }

  jobsFor(id: string): Job[] {
    return [...this.jobs.values()].filter((j) => j.recordingId === id)
  }

  job(jobId: string): Job | undefined {
    return this.jobs.get(jobId)
  }

  /** Starts an export (P-05, R3-28) and returns its job at once; `done` resolves when it finishes. */
  async startExport(id: string, input: ExportInput, onProgress?: (job: Job) => void, signal?: AbortSignal, as?: string, extras: ExportExtras = {}): Promise<{ job: Job; done: Promise<Job> }> {
    const opts = ExportSchema.parse(input)
    const { rec, edit } = await this.file(id)
    let state = await this.effective(rec, currentState(edit))
    if (opts.span) state = { ...state, segments: spanOf(state.segments, opts.span) }
    const running = this.jobsFor(id).find((j) => j.state === 'running')
    if (running) throw new EditError(`an export of this recording is already running (${running.id})`)
    const job: Job = { id: `job-${rand()}`, recordingId: id, format: opts.format, state: 'running', percent: 0, notes: [], version: edit.current, startedAt: this.now().toISOString() }
    this.jobs.set(job.id, job)
    const done = this.render(rec, state, opts, job, onProgress, signal, as, extras).then(
      (file) => Object.assign(job, { state: 'done', percent: 100, file, finishedAt: this.now().toISOString() }),
      (error: unknown) => Object.assign(job, { state: 'failed', error: (error as Error).message, finishedAt: this.now().toISOString() }),
    ).then((j) => { onProgress?.(j); return j })
    return { job, done }
  }

  private async render(rec: Recording, state: EditState, opts: z.infer<typeof ExportSchema>, job: Job, onProgress?: (job: Job) => void, signal?: AbortSignal, as?: string, extras: ExportExtras = {}): Promise<string> {
    const folder = this.library.folder(rec.id)
    const video = opts.format !== 'm4a' && opts.format !== 'wav'
    const height = opts.format === 'gif' ? Math.min(opts.height, 480) : opts.height
    const width = opts.width ? Math.round(opts.width / 2) * 2 : Math.round((height * 16) / 9 / 2) * 2
    const burn = video && (opts.captions ?? state.captions)
    let captionsFile: string | undefined
    if (burn) {
      const info = await ffmpegInfo()
      const cues = extras.cues ? mapCues(state.segments, extras.cues) : await this.cues(rec, state.segments)
      if (!info.subtitles) job.notes.push('This FFmpeg has no subtitles filter (libass), so captions were not burnt in.')
      else if (cues.length === 0) job.notes.push('There are no captions to burn in (no transcript and no captions).')
      else {
        captionsFile = `edit-captions-${rand()}.srt`
        await writeFile(path.join(folder, captionsFile), srt(cues), { mode: 0o600 })
      }
    }
    let annotate: Awaited<ReturnType<typeof annotateFilter>>
    const name = as ?? `edit-v${job.version}${video && opts.format !== 'gif' ? `-${height}p` : ''}${video && opts.layout !== 'bubble' ? `-${opts.layout}` : ''}${opts.noiseFilter ? '-clean' : ''}.${opts.format}`
    const part = path.join(extras.into ?? folder, `.${name}.${rand()}.part`)
    const muxer: Record<Format, string> = { mp4: 'mp4', webm: 'webm', gif: 'gif', m4a: 'ipod', wav: 'wav' }
    const out = outputArgs(opts.format, part)
    out.splice(out.length - 1, 0, '-f', muxer[opts.format])
    try {
      if (video && opts.cover) job.notes.push('The picture is cropped to fill the shape, so the annotations are not drawn.')
      else if (video) annotate = await this.annotation(rec, state, opts.layout, width, height, opts.avatar !== false)
      const graph = await this.graph(rec, state, {
        width, height, want: { video, audio: opts.format !== 'gif' }, captionsFile, annotate, noiseFilter: opts.noiseFilter,
        cover: opts.cover, captionStyle: extras.captionStyle,
        videoTail: opts.format === 'gif' ? gifTail(Math.min(width, 640)) : undefined,
      }, state.segments, opts.layout, opts.avatar !== false)
      job.notes.push(...graph.notes)
      const r = await runFfmpeg(['-hide_banner', '-nostats', '-y', '-progress', 'pipe:1', ...graph.args, ...out], {
        cwd: folder,
        signal,
        timeoutMs: Math.max(10 * 60_000, graph.totalMs * 20),
        onTime: (ms) => {
          const p = Math.min(99, Math.round((ms / Math.max(1, graph.totalMs)) * 100))
          if (p !== job.percent) { job.percent = p; onProgress?.(job) }
        },
      })
      if (r.code !== 0) throw new RenderError(`FFmpeg could not render the export: ${tail(r.stderr)}`)
      await chmod(part, 0o600)
      await rename(part, path.join(extras.into ?? folder, name))
      return name
    } finally {
      await rm(part, { force: true })
      if (captionsFile) await rm(path.join(folder, captionsFile), { force: true })
      if (annotate) await rm(path.join(folder, annotate.dir), { recursive: true, force: true })
    }
  }

  /**
   * The annotate track prepared for an export at width x height (annotate's own prepareExport, through the adapter):
   * sized to the self source's main picture as it is fitted in the export, which is the picture annotations are
   * normalised to.
   */
  private async annotation(rec: Recording, state: EditState, layout: Layout, width: number, height: number, keycast = true) {
    if (!state.segments.some((s) => s.source === 'self')) return undefined
    const pad = state.background.kind === 'none' ? 0 : Math.round(height * state.background.padding)
    const even = (n: number): number => Math.max(2, Math.round(n / 2) * 2)
    const CW = even(width - 2 * pad)
    const CH = even(height - 2 * pad)
    const src = (await this.sources(rec, [{ source: 'self', startMs: 0, endMs: 1 }], layout)).get(rec.id)
    if (!src?.video) return undefined
    const box = mainBox(src, CW, CH)
    const size = src.video.width && src.video.height ? fitted(src.video.width, src.video.height, box.w, box.h) : { w: box.w, h: box.h }
    return annotateFilter(this.library, rec, size.w, size.h, state.segments, keycast)
  }

  /** Captions of the current edit as SubRip, on the edited timeline (documents' sidecar captions). */
  async captionsSrt(id: string): Promise<string> {
    const { rec, edit } = await this.file(id)
    const state = await this.effective(rec, currentState(edit))
    return srt(await this.cues(rec, state.segments))
  }

  /** Renders a few frames of the edit at edited times, as small greyscale pictures (analysis) or one PNG. */
  private async frameAt(rec: Recording, state: EditState, times: number[], out: { png?: string; gray?: { w: number; h: number } }): Promise<Buffer> {
    const pieces: Segment[] = []
    for (const t of times) {
      const hit = editedToSource(state.segments, Math.max(0, Math.min(t, editedDuration(state.segments) - 1)))
      if (hit) pieces.push({ ...hit.segment, startMs: hit.sourceMs, endMs: hit.sourceMs + 100 })
    }
    if (pieces.length === 0) throw new EditError('there is nothing to take a picture of')
    const gray = out.gray
    const graph = await this.graph(rec, state, {
      width: gray ? 320 : 1280, height: gray ? 180 : 720, want: { video: true, audio: false },
      videoTail: gray ? `scale=${gray.w}:${gray.h},format=gray` : undefined,
    }, pieces)
    const args = ['-hide_banner', '-nostats', '-y', ...graph.args, '-map', '[fv]']
    if (gray) args.push('-f', 'rawvideo', 'pipe:1')
    else args.push('-frames:v', '1', '-f', 'image2', '-c:v', 'png', out.png!)
    const r = await runFfmpeg(args, { cwd: this.library.folder(rec.id), timeoutMs: 10 * 60_000 })
    if (r.code !== 0) throw new RenderError(`FFmpeg could not take the picture: ${tail(r.stderr)}`)
    return r.stdout
  }

  /**
   * The thumbnail (R2-18, R2-20, P-09): 'auto' looks at eight frames across the edit and keeps the sharp, typical one;
   * 'frame' takes the frame at atMs (edited time). Written to edit-thumb.png.
   */
  async thumbnail(id: string, opts: { kind: 'auto' | 'frame'; atMs?: number }): Promise<{ file: string; atMs: number }> {
    const rec = await this.recording(id)
    const state = await this.effective(rec, await this.state(id))
    const total = editedDuration(state.segments)
    let atMs = Math.max(0, Math.min(total - 1, opts.atMs ?? 0))
    if (opts.kind === 'auto') {
      const times = candidateTimes(total)
      const w = 64
      const h = 36
      const raw = await this.frameAt(rec, state, times, { gray: { w, h } })
      const size = w * h
      const frames: Uint8Array[] = []
      for (let i = 0; i + size <= raw.length; i += size) frames.push(new Uint8Array(raw.subarray(i, i + size)))
      const best = pickFrame(frames, w, h)
      atMs = times[Math.min(times.length - 1, Math.floor((best * times.length) / Math.max(1, frames.length)))] ?? atMs
    }
    const folder = this.library.folder(id)
    const part = path.join(folder, `.edit-thumb.${rand()}.part.png`)
    try {
      await this.frameAt(rec, state, [atMs], { png: part })
      await chmod(part, 0o600)
      await rename(part, path.join(folder, 'edit-thumb.png'))
    } finally {
      await rm(part, { force: true })
    }
    return { file: 'edit-thumb.png', atMs }
  }

  /** A custom thumbnail (R2-18): a PNG, JPEG or WebP, decoded and written again as a 1280x720 PNG. */
  async customThumbnail(id: string, image: Buffer): Promise<{ file: string }> {
    await this.recording(id)
    const kind = image.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) ? 'png_pipe'
      : image[0] === 0xff && image[1] === 0xd8 ? 'jpeg_pipe'
        : image.subarray(0, 4).toString('latin1') === 'RIFF' && image.subarray(8, 12).toString('latin1') === 'WEBP' ? 'webp_pipe' : undefined
    if (!kind) throw new EditError('a thumbnail must be a PNG, JPEG or WebP picture')
    const folder = this.library.folder(id)
    const src = path.join(folder, `.edit-upload.${rand()}.part`)
    const part = path.join(folder, `.edit-thumb.${rand()}.part.png`)
    try {
      await writeFile(src, image, { mode: 0o600 })
      const r = await runFfmpeg(['-hide_banner', '-y', '-protocol_whitelist', 'file', '-f', kind, '-i', src, '-frames:v', '1',
        '-vf', 'scale=1280:720:force_original_aspect_ratio=decrease,pad=1280:720:(ow-iw)/2:(oh-ih)/2:color=black', '-f', 'image2', '-c:v', 'png', part], { timeoutMs: 60_000 })
      if (r.code !== 0) throw new EditError(`the picture could not be read: ${tail(r.stderr)}`)
      await chmod(part, 0o600)
      await rename(part, path.join(folder, 'edit-thumb.png'))
    } finally {
      await rm(src, { force: true })
      await rm(part, { force: true })
    }
    return { file: 'edit-thumb.png' }
  }

  /** The GIF preview (R2-19): the first seconds of the edit (or from startMs), 480 wide. */
  async gif(id: string, opts: { startMs?: number; lengthMs?: number } = {}): Promise<{ file: string }> {
    const rec = await this.recording(id)
    const state = await this.effective(rec, await this.state(id))
    const total = editedDuration(state.segments)
    const start = Math.max(0, Math.min(opts.startMs ?? 0, total - 100))
    const length = Math.max(500, Math.min(opts.lengthMs ?? 4000, 15_000, total - start))
    let segs = state.segments
    if (start > 0 || start + length < total) segs = trim(segs, start, start + length)
    const folder = this.library.folder(id)
    const part = path.join(folder, `.edit-preview.${rand()}.part`)
    let annotate: Awaited<ReturnType<typeof annotateFilter>>
    try {
      annotate = await this.annotation(rec, { ...state, segments: segs }, 'bubble', 854, 480)
      const graph = await this.graph(rec, { ...state, segments: segs }, { width: 854, height: 480, want: { video: true, audio: false }, videoTail: gifTail(480), annotate }, segs)
      const r = await runFfmpeg(['-hide_banner', '-nostats', '-y', ...graph.args, ...outputArgs('gif', part).slice(0, -1), '-f', 'gif', part], { cwd: folder, timeoutMs: 10 * 60_000 })
      if (r.code !== 0) throw new RenderError(`FFmpeg could not make the GIF: ${tail(r.stderr)}`)
      await chmod(part, 0o600)
      await rename(part, path.join(folder, 'edit-preview.gif'))
    } finally {
      await rm(part, { force: true })
      if (annotate) await rm(path.join(folder, annotate.dir), { recursive: true, force: true })
    }
    return { file: 'edit-preview.gif' }
  }

  /** The waveform of the recording's own sound: `count` peaks from 0 to 1 across its timeline. */
  async peaks(id: string, count = 600): Promise<number[]> {
    const rec = await this.recording(id)
    const graph = await this.graph(rec, originalState(rec.durationMs), { want: { video: false, audio: true }, bare: true, audioTail: 'aresample=4000,aformat=sample_fmts=s16:channel_layouts=mono' })
    const r = await runFfmpeg(['-hide_banner', '-nostats', ...graph.args, '-map', '[fa]', '-f', 's16le', 'pipe:1'], { timeoutMs: 10 * 60_000 })
    if (r.code !== 0) throw new RenderError(`FFmpeg could not read the sound: ${tail(r.stderr)}`)
    const samples = new Int16Array(r.stdout.buffer, r.stdout.byteOffset, Math.floor(r.stdout.length / 2))
    const out: number[] = []
    const per = samples.length / count
    let max = 1
    for (let i = 0; i < count; i++) {
      let peak = 0
      for (let j = Math.floor(i * per); j < Math.floor((i + 1) * per); j++) peak = Math.max(peak, Math.abs(samples[j] ?? 0))
      out.push(peak)
      max = Math.max(max, peak)
    }
    return out.map((p) => Math.round((p / max) * 1000) / 1000)
  }

  /** A strip of `count` frames across the recording as recorded (edit-filmstrip.jpg), for the editor's timeline. */
  async filmstrip(id: string, count = 20): Promise<{ file: string; frames: number }> {
    const rec = await this.recording(id)
    const dur = Math.max(1, rec.durationMs)
    const times = Array.from({ length: count }, (_, i) => ((i + 0.5) * dur) / count)
    const pieces: Segment[] = times.map((t) => ({ source: 'self', startMs: t, endMs: Math.min(dur, t + 100) }))
    const graph = await this.graph(rec, originalState(rec.durationMs), { width: 160, height: 90, bare: true, want: { video: true, audio: false }, videoTail: `fps=10,tile=${count}x1` }, pieces)
    const folder = this.library.folder(id)
    const part = path.join(folder, `.edit-filmstrip.${rand()}.part.jpg`)
    try {
      const r = await runFfmpeg(['-hide_banner', '-nostats', '-y', ...graph.args, '-map', '[fv]', '-frames:v', '1', '-f', 'image2', '-c:v', 'mjpeg', '-q:v', '5', part], { cwd: folder, timeoutMs: 10 * 60_000 })
      if (r.code !== 0) throw new RenderError(`FFmpeg could not make the filmstrip: ${tail(r.stderr)}`)
      await chmod(part, 0o600)
      await rename(part, path.join(folder, 'edit-filmstrip.jpg'))
    } finally {
      await rm(part, { force: true })
    }
    return { file: 'edit-filmstrip.jpg', frames: count }
  }

  /** Replace a span's speech with a synthesised voice (R2-10). Times are on the recording's own timeline. */
  async speak(id: string, input: { startMs: number; endMs: number; text: string }): Promise<EditFile> {
    const rec = await this.recording(id)
    const engine = await findTts(process.env, this.library.dataDir)
    if (!engine) throw new EditError('No voice is ready. Set up the built-in voice (Kokoro) in Settings, Voice, or set FORMREC_TTS to a program, then try again.')
    const startMs = Math.max(0, Math.min(input.startMs, input.endMs))
    const endMs = Math.min(rec.durationMs, Math.max(input.startMs, input.endMs))
    if (endMs - startMs < 200) throw new EditError('select at least a fifth of a second to replace')
    const text = z.string().min(1).max(500).parse(input.text.trim())
    const ttsId = rand()
    const file = `edit-tts-${ttsId}.wav`
    const full = path.join(this.library.folder(id), file)
    await synthesize(engine, text, full)
    await chmod(full, 0o600).catch(() => undefined)
    const durationMs = (await probe(full)).durationMs
    return this.commit(id, `Replaced ${((endMs - startMs) / 1000).toFixed(1)} s with synthesised speech`, (s) => {
      if (s.tts.length >= 10) throw new EditError('a recording can have at most 10 replaced spans')
      return { ...s, tts: [...s.tts, { id: ttsId, startMs, endMs, text, engine: engine.name, file, durationMs }] }
    })
  }

  /** Stores an uploaded media file as a clip (R2-03, R2-11) or music (R2-16), normalised by FFmpeg. */
  async importMedia(id: string, body: Buffer | { uploaded: string }, kind: 'clip' | 'music', name = ''): Promise<{ file: string; durationMs: number; name: string }> {
    await this.recording(id)
    const folder = this.library.folder(id)
    const src = Buffer.isBuffer(body) ? path.join(folder, `.edit-upload.${rand()}.part`) : body.uploaded
    const file = kind === 'clip' ? `edit-clip-${rand()}.mp4` : `edit-music-${rand()}.m4a`
    const part = path.join(folder, `.${file}.part`)
    try {
      if (Buffer.isBuffer(body)) await writeFile(src, body, { mode: 0o600 })
      const p = await probe(src)
      if (kind === 'clip' && !p.hasVideo && !p.hasAudio) throw new EditError('the file holds no pictures or sound that FFmpeg can read')
      if (kind === 'music' && !p.hasAudio) throw new EditError('the file holds no sound that FFmpeg can read')
      const args = kind === 'clip'
        ? ['-hide_banner', '-y', '-protocol_whitelist', 'file', '-i', src, ...(p.hasVideo ? ['-map', '0:v:0', '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '20', '-pix_fmt', 'yuv420p', '-vf', 'scale=trunc(iw/2)*2:trunc(ih/2)*2'] : ['-f', 'lavfi', '-i', 'color=c=black:s=1280x720:r=30', '-map', '1:v', '-c:v', 'libx264', '-shortest']),
          ...(p.hasAudio ? ['-map', '0:a:0', '-c:a', 'aac', '-b:a', '192k'] : []), '-f', 'mp4', part]
        : ['-hide_banner', '-y', '-protocol_whitelist', 'file', '-i', src, '-map', '0:a:0', '-vn', '-c:a', 'aac', '-b:a', '192k', '-f', 'ipod', part]
      const r = await runFfmpeg(args, { timeoutMs: 30 * 60_000 })
      if (r.code !== 0) throw new EditError(`FFmpeg could not read the file: ${tail(r.stderr)}`)
      await chmod(part, 0o600)
      await rename(part, path.join(folder, file))
      const durationMs = (await probe(path.join(folder, file))).durationMs ?? 0
      return { file, durationMs, name: path.basename(name).slice(0, 200) }
    } finally {
      await rm(src, { force: true })
      await rm(part, { force: true })
    }
  }

  /**
   * Zoom operations (automatic zoom, src/features/autozoom): zoom items on the recording's timeline, which the player
   * draws and the one exporter applies with the rest of the annotate track. An item whose id is already there is replaced.
   */
  async applyZooms(id: string, items: readonly unknown[]): Promise<{ added: number }> {
    await this.recording(id)
    return { added: await addZoomItems(this.library, id, items, this.now()) }
  }

  /** Duplicate (R4-16): a new recording, "Copy of <title>", with the media, transcript and edit; not its comments or views. */
  async duplicate(id: string): Promise<Recording> {
    const rec = await this.recording(id)
    const now = this.now()
    const title = `Copy of ${rec.title}`.slice(0, 200)
    const copyId = newId(title, now)
    const from = this.library.folder(id)
    const to = await this.library.prepare(copyId)
    try {
      for (const name of await readdir(from)) {
        if (!COPYABLE.test(name)) continue
        await copyFile(path.join(from, name), path.join(to, name))
        await chmod(path.join(to, name), 0o600)
      }
      return await this.library.save({ ...rec, id: copyId, title, createdAt: now.toISOString() })
    } catch (error) {
      await this.library.remove(copyId)
      throw error
    }
  }

  /**
   * The share renditions (R3-33): share-360.mp4 ... share-2160.mp4 and share-renditions.json, made from the recording's
   * main export. Does nothing when the inputs are unchanged. See renditions.ts.
   */
  renditions(id: string, opts: RenditionsOptions = {}): Promise<RenditionsResult> {
    return makeRenditions(this, id, opts)
  }

  /** Removes the renditions of a recording (it changed, or sharing stopped). */
  async dropRenditions(id: string): Promise<void> {
    await dropRenditions(this.library.folder(id))
  }

  /** Calls `fn` with the id of a recording whenever an edit changes it; returns the function that stops listening. */
  onChange(fn: (id: string) => void): () => void {
    this.watchers.add(fn)
    return () => { this.watchers.delete(fn) }
  }

  /** The newest export of the current version in the wanted format, if any. */
  async latestExport(id: string, format: Format): Promise<string | undefined> {
    const info = await this.info(id)
    // A "-clean" export (Apply noise filter) is never the one a share or a download hands out: those keep the original sound.
    const mine = info.outputs.map((o) => o.file).filter((f) => f.startsWith(`edit-v${info.current}`) && f.endsWith(`.${format}`) && !f.endsWith(`-clean.${format}`))
    return mine[mine.length - 1]
  }
}

/** The parts of this recording's own segments inside a span of its timeline (other sources are left out). */
export function spanOf(segments: readonly Segment[], span: { startMs: number; endMs: number }): Segment[] {
  const out: Segment[] = []
  for (const s of segments) {
    if (s.source !== 'self') continue
    const a = Math.max(s.startMs, span.startMs)
    const b = Math.min(s.endMs, span.endMs)
    if (b - a >= 100) out.push({ ...s, startMs: a, endMs: b })
  }
  if (out.length === 0) throw new EditError('nothing of the recording is left in that span')
  return out
}

export function currentState(edit: EditFile): EditState {
  return (edit.versions.find((v) => v.n === edit.current) ?? edit.versions[edit.versions.length - 1]!).state
}

function describe(op: Op): string {
  const s = (ms: number): string => `${(ms / 1000).toFixed(1)} s`
  switch (op.op) {
    case 'trim': return `Trimmed to ${s(op.startMs)} - ${s(op.endMs)}`
    case 'delete': return `Deleted ${s(op.startMs)} - ${s(op.endMs)}`
    case 'split': return `Split at ${s(op.atMs)}`
    case 'insert': return `Added a clip at ${typeof op.at === 'number' ? s(op.at) : `the ${op.at}`}`
    case 'move': return `Moved clip ${op.index + 1} to ${op.to + 1}`
    case 'remove': return `Removed clip ${op.index + 1}`
    case 'cut-source': return op.label ?? `Cut ${mergeRanges(op.ranges).length} spans`
    case 'set': return `Changed ${Object.keys(op).filter((k) => k !== 'op').join(', ') || 'nothing'}`
    case 'remove-tts': return 'Removed a replaced span'
  }
}

function tail(stderr: string): string {
  return stderr.trim().split('\n').slice(-3).join(' ').slice(0, 600)
}

export { EditError, normalize, type Range }
