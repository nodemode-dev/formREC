/**
 * Turn a stopped session into a recording: tracks placed on the take's
 * timeline, the main picture chosen, marks made chapters.
 */
import path from 'node:path'
import type { Session, SessionTrack } from '../model/session.js'
import { trackFileName, type Recording, type RecordedTrack } from '../model/recording.js'
import { markSpans, stepIdFor, type PersonRecording } from '../model/person.js'
import { resolveAnchors, type CodebaseContext } from '../anchors/resolve.js'
import type { Library } from '../store/library.js'
import { makeSeekable } from './remux.js'
import { SessionError } from '../store/sessions.js'
import { finishMaster } from './master.js'

export function takeDurationMs(session: Session, now: number): number {
  const take = session.take
  if (!take) return 0
  const end = take.stoppedAt ?? now
  const paused = take.pausedMs + (take.pausedAt && !take.stoppedAt ? now - take.pausedAt : 0)
  return Math.max(0, end - take.startedAt - paused)
}

export function placeTracks(session: Session): RecordedTrack[] {
  const start = session.take?.startedAt ?? 0
  return session.tracks
    .filter((t) => t.bytes > 0)
    .map((t: SessionTrack) => ({
      id: t.id,
      kind: t.kind,
      person: t.person,
      host: t.host,
      file: trackFileName(t.id, t.format),
      // A tiny negative offset is clock-estimate error: the track started with the take.
      offsetMs: Math.max(0, Math.round(t.takeOffsetMs ?? t.startedAt - start)),
      durationMs: Math.round(t.durationMs ?? 0),
      bytes: t.bytes,
      complete: t.ended,
    }))
}

/** The host's screen, else the host's camera, else any camera; none for audio. */
export function mainPicture(tracks: readonly RecordedTrack[]): string | undefined {
  const pick =
    tracks.find((t) => t.host && t.kind === 'screen') ??
    tracks.find((t) => t.host && t.kind === 'camera') ??
    tracks.find((t) => t.kind === 'camera' || t.kind === 'screen')
  return pick?.file
}

export interface FinishInput {
  session: Session
  details: PersonRecording
  library: Library
  codebase: CodebaseContext
  now: number
  remux?: (file: string) => Promise<boolean>
}

export async function finishSession(input: FinishInput): Promise<Recording> {
  const { session, details, library } = input
  if (session.state !== 'stopped' && session.state !== 'saving') throw new SessionError(409, `stop the take before saving (it is ${session.state})`)
  const tracks = placeTracks(session)
  const remux = input.remux ?? makeSeekable
  for (const track of tracks) await remux(path.join(library.folder(session.id), track.file))
  const durationMs = Math.max(
    takeDurationMs(session, input.now),
    ...tracks.map((t) => Math.max(0, t.offsetMs) + t.durationMs),
  )
  const chapters = []
  for (const span of markSpans({ ...details, durationMs })) {
    chapters.push({
      stepId: stepIdFor(span),
      title: span.mark.title,
      say: span.mark.say,
      startMs: span.startMs,
      endMs: span.endMs,
      ui: span.mark.ui,
      code: await resolveAnchors(span.mark.code, input.codebase),
    })
  }
  // The master WAV is described from the file this server holds; a client's claim to one is never taken.
  const master = details.capture ? await finishMaster(library, session.id) : undefined
  const capture = details.capture ? { ...details.capture, ...(master ? { master } : {}) } : undefined
  return library.save({
    formrec: 1,
    id: session.id,
    title: details.title,
    summary: details.summary,
    source: 'person',
    mode: session.mode,
    createdAt: session.createdAt,
    video: mainPicture(tracks),
    tracks,
    pauses: session.take?.pauses ?? [],
    durationMs,
    codebase: input.codebase.root ? { root: input.codebase.root, commit: input.codebase.commit, repoUrl: input.codebase.repoUrl } : undefined,
    chapters,
    ...(capture ? { capture } : {}),
  })
}
