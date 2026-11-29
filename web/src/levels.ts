/**
 * The input level's arithmetic, with no browser in it: sample peaks in dBFS, the zone a peak falls in, the peak hold,
 * clip counting with take times, the plain-words hints and the pre-roll level check. The meter (meter.ts) and the
 * studio read these; tests/levels.test.ts covers them.
 *
 * The target is speech peaks between -18 and -12 dBFS: loud enough to sit well above the room, with 12 dB of room
 * before the converter runs out for a laugh or a plosive.
 */

/** The meter's scale runs from FLOOR_DB to 0 dBFS. */
export const FLOOR_DB = -60
/** Below this a block is the room, not a voice. */
export const SILENCE_DB = -50
/** Speech peaks below this are too quiet. */
export const QUIET_DB = -24
/** The target band for speech peaks. */
export const BAND_LOW_DB = -18
export const BAND_HIGH_DB = -12
/** From here up the meter is red: one more step and the converter clips. */
export const RED_DB = -3
/** A sample at or above this is counted as a clip (a full-scale sample, with a little slack for converters that stop at 0.9999). */
export const CLIP_DB = -0.1
export const CLIP_LEVEL = 10 ** (CLIP_DB / 20)
/** How long the peak hold mark stays before it falls. */
export const HOLD_MS = 1500
/** Clipped samples closer than this belong to one clip (a clap is a burst of full-scale samples). */
export const CLIP_GAP_MS = 250
/** Quiet speech for this long brings up the too-quiet hint. */
export const QUIET_HINT_MS = 3000
/** This many red-zone hits inside RED_WINDOW_MS bring up the too-loud hint. */
export const RED_HITS = 3
export const RED_WINDOW_MS = 10_000

export type Zone = 'silent' | 'quiet' | 'low' | 'target' | 'high' | 'red'

/** A linear peak (0 to 1, or above 1 for a float source) in dBFS; -Infinity for silence. */
export function dbfs(peak: number): number {
  if (!(peak > 0)) return -Infinity
  return 20 * Math.log10(peak)
}

/** The largest absolute sample of a block. */
export function blockPeak(samples: ArrayLike<number>): number {
  let top = 0
  for (let i = 0; i < samples.length; i += 1) {
    const s = Math.abs(samples[i]!)
    if (s > top) top = s
  }
  return top
}

/** Where a peak in dBFS sits on the meter. */
export function zoneOf(db: number): Zone {
  if (db < SILENCE_DB) return 'silent'
  if (db < QUIET_DB) return 'quiet'
  if (db < BAND_LOW_DB) return 'low'
  if (db <= BAND_HIGH_DB) return 'target'
  if (db < RED_DB) return 'high'
  return 'red'
}

/** A dBFS value as a fraction of the meter's width (FLOOR_DB at 0, 0 dBFS at 1). */
export function dbToFraction(db: number): number {
  if (!Number.isFinite(db)) return 0
  return Math.max(0, Math.min(1, (db - FLOOR_DB) / -FLOOR_DB))
}

/** The numeric readout: one decimal, "-inf" for silence, never wider than "-60.0". */
export function dbText(db: number): string {
  if (!Number.isFinite(db) || db < FLOOR_DB) return '-inf'
  return Math.min(0, db).toFixed(1)
}

/** The peak hold: the highest peak of the last HOLD_MS. A value, so each step returns the next one. */
export interface Hold { db: number; atMs: number }

export function holdStep(hold: Hold | undefined, db: number, nowMs: number, holdMs = HOLD_MS): Hold {
  if (!hold || db >= hold.db || nowMs - hold.atMs > holdMs) return { db, atMs: nowMs }
  return hold
}

/** One clip: where it began on the take's timeline, and the highest sample in it. */
export interface Clip { atMs: number; peakDb: number }

/** The clips of a take so far, and the last moment a clipped sample was seen (to merge bursts). */
export interface ClipLog { clips: readonly Clip[]; lastMs: number }

export const EMPTY_CLIPS: ClipLog = { clips: [], lastMs: -Infinity }

/** Feed a block's peak at a take time: a clipped block starts a new clip unless the last one was under CLIP_GAP_MS ago. */
export function clipStep(log: ClipLog, peak: number, atMs: number, gapMs = CLIP_GAP_MS): ClipLog {
  if (peak < CLIP_LEVEL) return log
  const db = dbfs(peak)
  const last = log.clips[log.clips.length - 1]
  if (last && atMs - log.lastMs < gapMs) {
    const merged = { atMs: last.atMs, peakDb: Math.max(last.peakDb, db) }
    return { clips: [...log.clips.slice(0, -1), merged], lastMs: atMs }
  }
  return { clips: [...log.clips, { atMs: Math.max(0, Math.round(atMs)), peakDb: db }], lastMs: atMs }
}

/** m:ss (or h:mm:ss) for a take time. */
export function takeClock(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000))
  const h = Math.floor(s / 3600)
  const m = Math.floor((s % 3600) / 60)
  const ss = String(s % 60).padStart(2, '0')
  return h > 0 ? `${h}:${String(m).padStart(2, '0')}:${ss}` : `${m}:${ss}`
}

/** The save screen's line: "No clipping.", or "Clipped 3 times, at 0:19, 0:56, 1:02." (the first `max` times listed). */
export function clipReport(clips: readonly Clip[], max = 12): string {
  if (clips.length === 0) return 'No clipping.'
  const times = clips.slice(0, max).map((c) => takeClock(c.atMs))
  const more = clips.length > max ? ` and ${clips.length - max} more` : ''
  return `Clipped ${clips.length === 1 ? 'once' : `${clips.length} times`}, at ${times.join(', ')}${more}.`
}

export type Hint = 'none' | 'quiet' | 'loud'

/** What the hint follows: when speech has stayed quiet since, and the recent red-zone hits. */
export interface HintState { quietSince?: number; redHits: readonly number[]; lastRed: number }

export const EMPTY_HINT: HintState = { redHits: [], lastRed: -Infinity }

/**
 * Feed a block's peak in dBFS at nowMs. Speech peaking in the quiet zone for QUIET_HINT_MS asks to come closer;
 * RED_HITS separate red-zone hits within RED_WINDOW_MS ask to back off. Silence (the room between sentences) neither
 * starts nor ends the quiet stretch; a block at the band or above ends it.
 */
export function hintStep(state: HintState, db: number, nowMs: number): { state: HintState; hint: Hint } {
  const zone = zoneOf(db)
  let quietSince = state.quietSince
  if (zone === 'quiet') quietSince = quietSince ?? nowMs
  else if (zone !== 'silent') quietSince = undefined
  let { redHits, lastRed } = state
  if (zone === 'red') {
    // One hit per burst: a red stretch counts once.
    if (nowMs - lastRed > CLIP_GAP_MS) redHits = [...redHits, nowMs]
    lastRed = nowMs
  }
  redHits = redHits.filter((t) => nowMs - t <= RED_WINDOW_MS)
  const next: HintState = { quietSince, redHits, lastRed }
  if (redHits.length >= RED_HITS) return { state: next, hint: 'loud' }
  if (quietSince !== undefined && nowMs - quietSince >= QUIET_HINT_MS) return { state: next, hint: 'quiet' }
  return { state: next, hint: 'none' }
}

export const HINT_TEXT: Record<Hint, string> = {
  none: 'Aim for speech peaks in the green band, -18 to -12 dBFS.',
  quiet: 'You are quiet: move closer or turn the input up.',
  loud: 'You keep hitting the red: move back or turn the input down.',
}

export type Advice = 'up' | 'down' | 'ok' | 'silent'

export interface LevelCheck {
  /** The typical speech peak (the 90th percentile of the speaking blocks), in dBFS. */
  peakDb: number
  /** The loudest block. */
  maxDb: number
  clips: number
  advice: Advice
  /** How far to move the input, in whole dB (0 when it is fine). */
  byDb: number
}

/**
 * The pre-roll check over the block peaks of a few seconds of speech: the speaking blocks' 90th percentile stands for
 * the speech peaks (the single loudest block is a plosive), compared with the band. A clip always says turn it down.
 */
export function levelCheck(peaks: readonly number[]): LevelCheck {
  const dbs = peaks.map(dbfs)
  const maxDb = dbs.reduce((m, d) => Math.max(m, d), -Infinity)
  // Consecutive clipped blocks are one clip, as during the take.
  const clips = peaks.filter((p, i) => p >= CLIP_LEVEL && !((peaks[i - 1] ?? 0) >= CLIP_LEVEL)).length
  const speech = dbs.filter((d) => d >= SILENCE_DB).sort((a, b) => a - b)
  if (speech.length === 0) return { peakDb: maxDb, maxDb, clips, advice: 'silent', byDb: 0 }
  const peakDb = speech[Math.min(speech.length - 1, Math.floor(speech.length * 0.9))]!
  if (clips > 0 || peakDb > BAND_HIGH_DB) return { peakDb, maxDb, clips, advice: 'down', byDb: Math.max(1, Math.ceil(peakDb - (BAND_LOW_DB + BAND_HIGH_DB) / 2)) }
  if (peakDb < BAND_LOW_DB) return { peakDb, maxDb, clips, advice: 'up', byDb: Math.ceil((BAND_LOW_DB + BAND_HIGH_DB) / 2 - peakDb) }
  return { peakDb, maxDb, clips, advice: 'ok', byDb: 0 }
}

export function adviceText(check: LevelCheck): string {
  const at = `your speech peaks at about ${dbText(check.peakDb)} dBFS`
  if (check.advice === 'silent') return 'Nothing was heard: check the microphone is the one you speak into.'
  if (check.advice === 'up') return `Turn your input up about ${check.byDb} dB: ${at}.`
  if (check.advice === 'down') return check.clips > 0 ? `Turn it down: it clipped ${check.clips === 1 ? 'once' : `${check.clips} times`} (${at}).` : `Turn it down about ${check.byDb} dB: ${at}.`
  return `Good: ${at}, inside the green band.`
}
