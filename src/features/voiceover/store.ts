import { randomBytes } from 'node:crypto'
import { chmod, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { z } from 'zod'
import type { Library } from '../../store/library.js'
import { BadId } from '../../store/library.js'
import type { Recording } from '../../model/recording.js'
import { readFeatureJson, readSidecar, writeFeatureJson, writeSidecar } from '../store.js'
import { clampSpeed, DEFAULT_SPEED, DEFAULT_VOICE, kokoro, MAX_SPEED, MIN_SPEED, VoiceError, type Cue } from './kokoro.js'

export const FEATURE = 'voiceover'
export const LINE_FILE = /^voiceover-[a-z0-9]{6,20}\.wav$/
export const MAX_LINES = 200
export const MAX_TEXT = 2000
const STEP = /^[A-Za-z0-9][A-Za-z0-9._-]{0,80}$/
const VOICE = /^[a-z]{2}_[a-z0-9]{1,30}$/
export const DUCK_LEVEL = 0.25
export const LOUDNESS = 'loudnorm=I=-16:TP=-1.5:LRA=11'
export const MAX_NOTES = 40_000

export const SettingsSchema = z.object({
  voice: z.string().regex(VOICE).default(DEFAULT_VOICE),
  speed: z.number().min(MIN_SPEED).max(MAX_SPEED).default(DEFAULT_SPEED),
  duck: z.boolean().default(true),
  duckLevel: z.number().min(0).max(1).default(DUCK_LEVEL),
  loudness: z.boolean().default(true),
})
export type VoiceSettings = z.infer<typeof SettingsSchema>
export const SettingsPatchSchema = z.object({
  voice: z.string().regex(VOICE).optional(),
  speed: z.number().min(MIN_SPEED).max(MAX_SPEED).optional(),
  duck: z.boolean().optional(),
  duckLevel: z.number().min(0).max(1).optional(),
  loudness: z.boolean().optional(),
})

const CueSchema = z.object({ start: z.number(), end: z.number(), text: z.string().max(MAX_TEXT) })
const LineSchema = z.object({
  stepId: z.string().regex(STEP),
  text: z.string().max(MAX_TEXT),
  atMs: z.number().int().min(0),
  custom: z.boolean().default(false),
  lineVoice: z.string().regex(VOICE).optional(),
  lineSpeed: z.number().min(MIN_SPEED).max(MAX_SPEED).optional(),
  file: z.string().regex(LINE_FILE).optional(),
  durationMs: z.number().int().min(0).optional(),
  voice: z.string().regex(VOICE).optional(),
  speed: z.number().min(MIN_SPEED).max(MAX_SPEED).optional(),
  spokenText: z.string().max(MAX_TEXT).optional(),
  cues: z.array(CueSchema).max(400).optional(),
  madeAt: z.string().optional(),
})
type StoredLine = z.infer<typeof LineSchema>
const StoredSchema = z.object({
  voiceover: z.literal(1).default(1),
  on: z.boolean().default(true),
  voice: z.string().regex(VOICE).optional(),
  speed: z.number().min(MIN_SPEED).max(MAX_SPEED).optional(),
  lines: z.array(LineSchema).max(MAX_LINES).default([]),
})
type Stored = z.infer<typeof StoredSchema>

export const ChangeSchema = z.object({
  on: z.boolean().optional(),
  voice: z.string().regex(VOICE).nullable().optional(),
  speed: z.number().min(MIN_SPEED).max(MAX_SPEED).nullable().optional(),
  lines: z.array(z.object({
    stepId: z.string().regex(STEP),
    text: z.string().max(MAX_TEXT).optional(),
    atMs: z.number().int().min(0).optional(),
    voice: z.string().regex(VOICE).nullable().optional(),
    speed: z.number().min(MIN_SPEED).max(MAX_SPEED).nullable().optional(),
  })).max(MAX_LINES).optional(),
  add: z.object({ text: z.string().min(1).max(MAX_TEXT), atMs: z.number().int().min(0) }).optional(),
  remove: z.string().regex(STEP).optional(),
  fromNotes: z.string().max(MAX_NOTES).optional(),
})
export type Change = z.infer<typeof ChangeSchema>

export interface LineState {
  stepId: string
  title: string
  text: string
  atMs: number
  endMs: number
  custom: boolean
  file: string | null
  durationMs: number | null
  voice: string | null
  speed: number | null
  lineVoice: string | null
  lineSpeed: number | null
  stale: boolean
  overrunMs: number
  cues: Cue[]
}

export interface VoiceoverState {
  id: string
  on: boolean
  voice: string
  speed: number
  duck: boolean
  duckLevel: number
  loudness: boolean
  recordingVoice: string | null
  recordingSpeed: number | null
  lines: LineState[]
  made: number
}

export async function readVoiceSettings(dataDir: string): Promise<VoiceSettings> {
  const stored = await readFeatureJson(dataDir, FEATURE, 'settings', SettingsSchema).catch(() => undefined)
  return stored ?? SettingsSchema.parse({})
}

export async function writeVoiceSettings(dataDir: string, patch: z.infer<typeof SettingsPatchSchema>): Promise<VoiceSettings> {
  const next = SettingsSchema.parse({ ...(await readVoiceSettings(dataDir)), ...SettingsPatchSchema.parse(patch) })
  return writeFeatureJson(dataDir, FEATURE, 'settings', SettingsSchema, next)
}

async function stored(library: Library, id: string): Promise<Stored> {
  return (await readSidecar(library, id, FEATURE, StoredSchema).catch(() => undefined)) ?? StoredSchema.parse({})
}

async function save(library: Library, id: string, value: Stored): Promise<void> {
  await writeSidecar(library, id, FEATURE, StoredSchema, value)
}

async function recording(library: Library, id: string): Promise<Recording> {
  const rec = await library.get(id)
  if (!rec) throw new BadId(`no recording ${id}`)
  return rec
}

function baseLines(rec: Recording, own: Stored): StoredLine[] {
  const byStep = new Map(own.lines.map((l) => [l.stepId, l]))
  const out: StoredLine[] = []
  for (const c of rec.chapters) {
    const mine = byStep.get(c.stepId)
    const text = mine && !mine.custom ? mine.text : (c.say ?? '').trim()
    if (!text && !mine) continue
    out.push({ ...(mine ?? {}), stepId: c.stepId, text, atMs: mine?.atMs ?? Math.round(c.startMs), custom: false })
  }
  for (const l of own.lines) if (l.custom) out.push(l)
  return out.sort((a, b) => a.atMs - b.atMs)
}

const NOTE_TIME = /^(?:(\d{1,2}):)?(\d{1,2}):(\d{2})(?:\.(\d{1,3}))?(?:\s+|$)/
const NOTE_BULLET = /^\s*(?:[-*+]|\d{1,3}[.)])\s+/

export interface NoteLine { stepId?: string; atMs: number; text: string }

export function notesToLines(notes: string, chapters: readonly Pick<Recording['chapters'][number], 'stepId' | 'title' | 'startMs'>[], durationMs: number): NoteLine[] {
  const timed: NoteLine[] = []
  const paragraphs: string[] = []
  let open: string[] = []
  const close = (): void => {
    if (open.length > 0) paragraphs.push(open.join(' '))
    open = []
  }
  for (const raw of notes.split(/\r?\n/)) {
    const row = raw.replace(NOTE_BULLET, '').trim()
    if (!row || row.startsWith('#')) { close(); continue }
    const m = NOTE_TIME.exec(row)
    if (!m) { open.push(row); continue }
    close()
    const atMs = ((Number(m[1] ?? 0) * 60 + Number(m[2])) * 60 + Number(m[3])) * 1000 + Number((m[4] ?? '0').padEnd(3, '0'))
    let text = row.slice(m[0].length).trim()
    const titled = chapters.find((c) => c.title && text.startsWith(`${c.title}:`))
    if (titled) text = text.slice(titled.title.length + 1).trim()
    if (text) timed.push({ atMs: Math.min(atMs, durationMs), text: text.slice(0, MAX_TEXT) })
  }
  close()
  const taken = new Set<string>()
  for (const t of timed) {
    const near = chapters.find((c) => !taken.has(c.stepId) && Math.abs(c.startMs - t.atMs) <= 1000)
    if (near) { t.stepId = near.stepId; t.atMs = Math.round(near.startMs); taken.add(near.stepId) }
  }
  const free = chapters.filter((c) => !taken.has(c.stepId))
  const out = [...timed]
  for (const [i, text] of paragraphs.entries()) {
    const c = free[i]
    if (c) { out.push({ stepId: c.stepId, atMs: Math.round(c.startMs), text: text.slice(0, MAX_TEXT) }); continue }
    const rest = paragraphs.length - free.length
    const from = free.length > 0 ? Math.round(free[free.length - 1]!.startMs) : 0
    const k = i - free.length + (free.length > 0 ? 1 : 0)
    const parts = rest + (free.length > 0 ? 1 : 0)
    out.push({ atMs: Math.round(from + ((durationMs - from) * k) / Math.max(1, parts)), text: text.slice(0, MAX_TEXT) })
  }
  return out.sort((a, b) => a.atMs - b.atMs)
}

export async function stateOf(library: Library, id: string): Promise<VoiceoverState> {
  const rec = await recording(library, id)
  const own = await stored(library, id)
  const settings = await readVoiceSettings(library.dataDir)
  const voice = own.voice ?? settings.voice
  const speed = own.speed ?? settings.speed
  const titles = new Map(rec.chapters.map((c) => [c.stepId, c]))
  const lines = baseLines(rec, own)
  const states: LineState[] = lines.map((l, i) => {
    const chapter = titles.get(l.stepId)
    const next = lines[i + 1]?.atMs ?? rec.durationMs
    const endMs = Math.max(l.atMs, Math.min(chapter?.endMs ?? next, next))
    const made = Boolean(l.file)
    const stale = made && (l.spokenText !== l.text || l.voice !== (l.lineVoice ?? voice) || l.speed !== (l.lineSpeed ?? speed))
    return {
      stepId: l.stepId,
      title: chapter?.title ?? 'Added line',
      text: l.text,
      atMs: l.atMs,
      endMs,
      custom: l.custom,
      file: l.file ?? null,
      durationMs: l.durationMs ?? null,
      voice: l.voice ?? null,
      speed: l.speed ?? null,
      lineVoice: l.lineVoice ?? null,
      lineSpeed: l.lineSpeed ?? null,
      stale,
      overrunMs: made ? Math.max(0, l.atMs + (l.durationMs ?? 0) - Math.max(endMs, next)) : 0,
      cues: l.cues ?? [],
    }
  })
  return {
    id, on: own.on, voice, speed, duck: settings.duck, duckLevel: settings.duckLevel, loudness: settings.loudness,
    recordingVoice: own.voice ?? null, recordingSpeed: own.speed ?? null,
    lines: states, made: states.filter((l) => l.file).length,
  }
}

export async function change(library: Library, id: string, input: Change): Promise<VoiceoverState> {
  const c = ChangeSchema.parse(input)
  const rec = await recording(library, id)
  const own = await stored(library, id)
  let lines = baseLines(rec, own)
  if (c.lines) {
    const edits = new Map(c.lines.map((l) => [l.stepId, l]))
    lines = lines.map((l) => {
      const e = edits.get(l.stepId)
      if (!e) return l
      const next: StoredLine = { ...l, ...(e.text !== undefined ? { text: e.text.trim() } : {}), ...(e.atMs !== undefined ? { atMs: Math.min(e.atMs, rec.durationMs) } : {}) }
      if (e.voice !== undefined) next.lineVoice = e.voice ?? undefined
      if (e.speed !== undefined) next.lineSpeed = e.speed ?? undefined
      return next
    })
  }
  if (c.fromNotes !== undefined) {
    for (const n of notesToLines(c.fromNotes, rec.chapters, rec.durationMs)) {
      const at = n.stepId ? lines.findIndex((l) => l.stepId === n.stepId) : -1
      if (at >= 0) lines[at] = { ...lines[at]!, text: n.text }
      else if (n.stepId) lines.push({ stepId: n.stepId, text: n.text, atMs: n.atMs, custom: false })
      else if (lines.length < MAX_LINES) lines.push({ stepId: `line-${randomBytes(5).toString('hex')}`, text: n.text, atMs: n.atMs, custom: true })
    }
  }
  if (c.add) {
    if (lines.length >= MAX_LINES) throw new VoiceError(`a recording can have at most ${MAX_LINES} voice-over lines`, 400)
    lines.push({ stepId: `line-${randomBytes(5).toString('hex')}`, text: c.add.text.trim(), atMs: Math.min(c.add.atMs, rec.durationMs), custom: true })
  }
  if (c.remove) {
    const gone = lines.find((l) => l.stepId === c.remove)
    if (gone?.file) await rm(path.join(library.folder(id), gone.file), { force: true })
    lines = gone?.custom ? lines.filter((l) => l !== gone) : lines.map((l) => (l === gone ? { stepId: l.stepId, text: '', atMs: l.atMs, custom: false } : l))
  }
  const next: Stored = {
    ...own,
    ...(c.on !== undefined ? { on: c.on } : {}),
    voice: c.voice === null ? undefined : c.voice ?? own.voice,
    speed: c.speed === null ? undefined : c.speed ?? own.speed,
    lines,
  }
  await save(library, id, next)
  return stateOf(library, id)
}

export async function generate(library: Library, id: string, opts: { stepId?: string; all?: boolean } = {}): Promise<VoiceoverState> {
  const rec = await recording(library, id)
  const before = await stateOf(library, id)
  const own = await stored(library, id)
  const lines = baseLines(rec, own)
  const wanted = before.lines.filter((l) => l.text.trim() && (opts.stepId ? l.stepId === opts.stepId : opts.all || !l.file || l.stale))
  if (opts.stepId && wanted.length === 0) throw new VoiceError(`there is no voice-over line ${opts.stepId} with text to speak`, 404)
  const engine = kokoro(library.dataDir)
  const folder = library.folder(id)
  for (const want of wanted) {
    const speech = await engine.speak(want.text, { voice: want.lineVoice ?? before.voice, speed: want.lineSpeed ?? before.speed })
    const file = `voiceover-${randomBytes(6).toString('hex')}.wav`
    await writeFile(path.join(folder, file), speech.audio, { mode: 0o600 })
    await chmod(path.join(folder, file), 0o600).catch(() => undefined)
    const at = lines.findIndex((l) => l.stepId === want.stepId)
    const old = lines[at]
    if (!old) continue
    if (old.file) await rm(path.join(folder, old.file), { force: true })
    lines[at] = {
      ...old, file, durationMs: Math.round(speech.seconds * 1000), voice: speech.voice, speed: speech.speed,
      spokenText: want.text, cues: speech.cues.slice(0, 400), madeAt: new Date().toISOString(),
    }
    await save(library, id, { ...own, lines })
  }
  return stateOf(library, id)
}

export async function removeAll(library: Library, id: string): Promise<VoiceoverState> {
  const own = await stored(library, id)
  for (const l of own.lines) if (l.file) await rm(path.join(library.folder(id), l.file), { force: true })
  await save(library, id, { ...own, lines: own.lines.map(({ stepId, text, atMs, custom, lineVoice, lineSpeed }) => ({ stepId, text, atMs, custom, lineVoice, lineSpeed })) })
  return stateOf(library, id)
}

export interface ExportVoiceover {
  lines: { file: string; offsetMs: number; durationMs: number }[]
  duck: boolean
  duckLevel: number
  loudness: boolean
}

export async function exportVoiceover(library: Library, rec: Pick<Recording, 'id'>): Promise<ExportVoiceover | undefined> {
  const own = await readSidecar(library, rec.id, FEATURE, StoredSchema).catch(() => undefined)
  if (!own || !own.on) return undefined
  const lines = own.lines.filter((l) => l.file && l.text.trim()).map((l) => ({ file: path.join(library.folder(rec.id), l.file!), offsetMs: l.atMs, durationMs: l.durationMs ?? 0 }))
  if (lines.length === 0) return undefined
  const settings = await readVoiceSettings(library.dataDir)
  return { lines, duck: settings.duck, duckLevel: settings.duckLevel, loudness: settings.loudness }
}

const vttTime = (ms: number): string => {
  const t = Math.max(0, Math.round(ms))
  const hh = String(Math.floor(t / 3_600_000)).padStart(2, '0')
  const mm = String(Math.floor((t % 3_600_000) / 60_000)).padStart(2, '0')
  const ss = String(Math.floor((t % 60_000) / 1000)).padStart(2, '0')
  return `${hh}:${mm}:${ss}.${String(t % 1000).padStart(3, '0')}`
}

export function voiceoverCues(state: Pick<VoiceoverState, 'lines'>): { startMs: number; endMs: number; text: string }[] {
  const out: { startMs: number; endMs: number; text: string }[] = []
  for (const l of state.lines) {
    if (!l.file) continue
    if (l.cues.length === 0) { out.push({ startMs: l.atMs, endMs: l.atMs + (l.durationMs ?? 0), text: l.text }); continue }
    for (const c of l.cues) out.push({ startMs: l.atMs + Math.round(c.start * 1000), endMs: l.atMs + Math.round(c.end * 1000), text: c.text })
  }
  return out.sort((a, b) => a.startMs - b.startMs)
}

export function voiceoverVtt(state: Pick<VoiceoverState, 'lines'>): string {
  const cues = voiceoverCues(state)
  return `WEBVTT\n\n${cues.map((c, i) => `${i + 1}\n${vttTime(c.startMs)} --> ${vttTime(Math.max(c.endMs, c.startMs + 1))}\n${c.text.replace(/-->/g, '->').replace(/\s*\n\s*/g, ' ')}\n`).join('\n')}`
}

export { clampSpeed }
