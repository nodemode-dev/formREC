/**
 * Bring one Zoom cloud meeting into the library. The MP4 goes through the library's one importer (importVideoFile in
 * src/features/library/index.ts; there is no second importer here); the transcript VTT is attached through the
 * transcripts feature's importTranscript; the chat file becomes a document (zoom-chat.md) and the audio-only M4A is
 * kept (zoom-audio.m4a) beside the recording; the meeting's topic, start time and duration stay in zoom.json. The
 * recording's date becomes the meeting's start. Imported meetings are remembered by Zoom's meeting uuid
 * (<data>/zoom/imported.json), so nothing imports twice, even when two checks overlap.
 */
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import path from 'node:path'
import { z } from 'zod'
import { atomicWrite } from '../../store/library.js'
import { importVideoFile, type ImportHost } from '../library/index.js'
import { readSidecar, writeSidecar, featureDir } from '../store.js'
import { importTranscript } from '../transcripts/index.js'
import { downloadText, downloadTo, type ZoomFile, type ZoomMeeting } from './client.js'
import { FEATURE_ID, readImported, updateImported } from './settings.js'

export const ZOOM_FILES = /^zoom-(audio\.m4a|chat\.md)$/

export const ZoomFileSchema = z.object({
  zoom: z.literal(1),
  uuid: z.string().max(300),
  meetingId: z.string().max(40).optional(),
  topic: z.string().max(300),
  startTime: z.string().max(40),
  durationMinutes: z.number(),
  importedAt: z.string(),
  files: z.object({ video: z.string(), audio: z.string().optional(), transcript: z.boolean(), chat: z.string().optional() }),
  warnings: z.array(z.string().max(500)).default([]),
})
export type ZoomRecordingFile = z.infer<typeof ZoomFileSchema>

export type ImportOutcome =
  | { status: 'imported'; recordingId: string; topic: string; transcript: boolean; chat: boolean; audio: boolean; warnings: string[] }
  | { status: 'skipped'; recordingId: string; topic: string; reason: string }

const VIDEO_PREFERENCE = ['shared_screen_with_speaker_view', 'shared_screen_with_gallery_view', 'shared_screen', 'active_speaker', 'gallery_view', 'speaker_view']
const ready = (f: ZoomFile): boolean => (f.status ?? 'completed') === 'completed' && Boolean(f.download_url)
const kind = (f: ZoomFile): string => (f.file_type ?? '').toUpperCase()

/** The files of a meeting FormRec uses: the best MP4, the audio, the transcript VTT, the chat. */
export function pickFiles(files: readonly ZoomFile[]): { video?: ZoomFile; audio?: ZoomFile; transcript?: ZoomFile; chat?: ZoomFile } {
  const done = files.filter(ready)
  const mp4s = done.filter((f) => kind(f) === 'MP4' && f.recording_type !== 'audio_only')
  const rank = (f: ZoomFile): number => { const i = VIDEO_PREFERENCE.indexOf(f.recording_type ?? ''); return i < 0 ? VIDEO_PREFERENCE.length : i }
  return {
    video: [...mp4s].sort((a, b) => rank(a) - rank(b))[0],
    audio: done.find((f) => kind(f) === 'M4A'),
    transcript: done.find((f) => kind(f) === 'TRANSCRIPT' && (f.file_extension ?? 'VTT').toUpperCase() === 'VTT') ?? done.find((f) => kind(f) === 'CC'),
    chat: done.find((f) => kind(f) === 'CHAT'),
  }
}

/** Zoom's chat file ("HH:MM:SS<TAB>Name:<TAB>message" per line) as a Markdown document. */
export function chatDocument(topic: string, startTime: string, text: string): string {
  const lines = text.split(/\r?\n/).filter((l) => l.trim()).map((line) => {
    const m = /^(\d{1,2}:\d{2}:\d{2})\t+([^\t]+?):\t+(.*)$/.exec(line)
    return m ? `- ${m[1]} **${m[2]!.replace(/\*/g, '')}**: ${m[3]}` : `- ${line}`
  })
  return [`# ${topic}: chat`, '', `Zoom meeting${startTime ? ` of ${startTime.slice(0, 10)}` : ''}.`, '', ...lines, ''].join('\n')
}

const safeName = (topic: string): string => (topic.replace(/[\\/:*?"<>|\u0000-\u001f]+/g, ' ').replace(/\s+/g, ' ').trim() || 'Zoom meeting').slice(0, 150)

const inflight = new Set<string>()

/** Import one meeting. Resolves 'skipped' when it was imported before (or is being imported right now). */
export async function importMeeting(host: ImportHost & { dataDir: string }, meeting: ZoomMeeting): Promise<ImportOutcome> {
  const key = meeting.uuid
  const topic = meeting.topic || 'Zoom meeting'
  const lock = `${host.dataDir}\0${key}`
  const before = (await readImported(host.dataDir)).items[key]
  if (before) return { status: 'skipped', recordingId: before.recordingId, topic, reason: 'imported before' }
  if (inflight.has(lock)) return { status: 'skipped', recordingId: '', topic, reason: 'being imported now' }
  inflight.add(lock)
  const base = await featureDir(host.dataDir, FEATURE_ID)
  const tmp = await mkdtemp(path.join(base, 'tmp-'))
  try {
    const picked = pickFiles(meeting.recording_files)
    if (!picked.video) throw new Error(`"${topic}" has no finished MP4 on Zoom yet (it may still be processing)`)
    const name = `${safeName(topic)}.mp4`
    const mp4 = path.join(tmp, 'meeting.mp4')
    await downloadTo(host.dataDir, picked.video.download_url!, mp4)
    const { recording } = await importVideoFile(host, mp4, name)
    const id = recording.id
    await updateImported(host.dataDir, (i) => ({ items: { ...i.items, [key]: { recordingId: id, importedAt: (host.now?.() ?? new Date()).toISOString(), topic } } }))
    const warnings: string[] = []
    const dir = host.library.folder(id)
    const files: ZoomRecordingFile['files'] = { video: picked.video.file_type ?? 'MP4', transcript: false }

    if (picked.transcript) {
      try {
        await importTranscript(host.library, id, { text: await downloadText(host.dataDir, picked.transcript.download_url!), format: 'vtt' })
        files.transcript = true
      } catch (error) { warnings.push(`transcript: ${(error as Error).message}`) }
    }
    if (picked.chat) {
      try {
        const text = await downloadText(host.dataDir, picked.chat.download_url!)
        await atomicWrite(path.join(dir, 'zoom-chat.md'), chatDocument(topic, meeting.start_time, text))
        files.chat = 'zoom-chat.md'
      } catch (error) { warnings.push(`chat: ${(error as Error).message}`) }
    }
    if (picked.audio) {
      try {
        const m4a = path.join(tmp, 'audio.m4a')
        await downloadTo(host.dataDir, picked.audio.download_url!, m4a)
        await atomicWrite(path.join(dir, 'zoom-audio.m4a'), await readFile(m4a))
        files.audio = 'zoom-audio.m4a'
      } catch (error) { warnings.push(`audio: ${(error as Error).message}`) }
    }

    const start = Date.parse(meeting.start_time)
    const minutes = meeting.duration
    await host.library.save({ ...recording, createdAt: Number.isNaN(start) ? recording.createdAt : new Date(start).toISOString(), summary: recording.summary || `Zoom meeting${minutes ? `, ${minutes} min` : ''}` })
    await writeSidecar(host.library, id, FEATURE_ID, ZoomFileSchema, {
      zoom: 1, uuid: key, meetingId: meeting.id === undefined ? undefined : String(meeting.id), topic, startTime: meeting.start_time, durationMinutes: minutes,
      importedAt: (host.now?.() ?? new Date()).toISOString(), files, warnings,
    })
    return { status: 'imported', recordingId: id, topic, transcript: files.transcript, chat: Boolean(files.chat), audio: Boolean(files.audio), warnings }
  } finally {
    inflight.delete(lock)
    await rm(tmp, { recursive: true, force: true })
  }
}

/** The Zoom details a recording was imported with, when it was imported from Zoom. */
export function zoomOf(host: Pick<ImportHost, 'library'>, id: string): Promise<ZoomRecordingFile | undefined> {
  return readSidecar(host.library, id, FEATURE_ID, ZoomFileSchema)
}
