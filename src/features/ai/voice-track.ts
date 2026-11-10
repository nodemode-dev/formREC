/**
 * The voice-over as an audio track of the recording (Loom R2-45: "saved as an audio track so it plays everywhere").
 * A recording with tracks (a studio take) gets a microphone track `ai-voice`, track-ai-voice.webm (Opus, made with
 * FFmpeg), named "AI voice (synthesised)": the player syncs it with the other tracks, edit's exporter mixes it with the
 * microphones, and the recording's package carries it. Making it again replaces it. A recording without tracks (a
 * walkthrough's single video) keeps the voice as ai-voice.wav only, because giving it tracks would change how every
 * feature reads it; the avatar layer and the exporter play that file themselves. Returns whether the track was made.
 */
import { execFile } from 'node:child_process'
import { rename, rm, stat } from 'node:fs/promises'
import { promisify } from 'node:util'
import type { RecordedTrack, Recording } from '../../model/recording.js'
import type { Library } from '../../store/library.js'
import { ffmpegPath } from '../../studio/remux.js'
import { readFile } from 'node:fs/promises'
import { wavDurationMs } from './avatar.js'

const run = promisify(execFile)

export const VOICE_TRACK_ID = 'ai-voice'
export const VOICE_PERSON = 'AI voice (synthesised)'

export async function voiceTrack(library: Library, rec: Recording, wavFile: string): Promise<boolean> {
  if (rec.tracks.length === 0) return false
  const out = library.trackFile(rec.id, VOICE_TRACK_ID)
  const tmp = `${out}.tmp.webm`
  try {
    await run(ffmpegPath(), ['-v', 'error', '-y', '-protocol_whitelist', 'file', '-i', wavFile, '-vn', '-c:a', 'libopus', '-b:a', '48k', tmp], { timeout: 300_000 })
    await rename(tmp, out)
  } catch {
    await rm(tmp, { force: true })
    return false
  }
  const track: RecordedTrack = {
    id: VOICE_TRACK_ID, kind: 'mic', person: VOICE_PERSON, host: false, file: `track-${VOICE_TRACK_ID}.webm`, offsetMs: 0,
    durationMs: wavDurationMs(await readFile(wavFile)), bytes: (await stat(out)).size, complete: true,
  }
  await library.save({ ...rec, tracks: [...rec.tracks.filter((t) => t.id !== VOICE_TRACK_ID), track] })
  return true
}
