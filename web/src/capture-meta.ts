/**
 * What a take records about its own capture, for recording.json's `capture`: each track's getSettings() (the
 * processing the browser actually applied, the sample rate, the size it delivered), the quality asked for, and a
 * plain note when a source delivered less than the preset. Only known keys of plain types are kept, so nothing a
 * browser adds later (or a device id) is written. Pure; tests/capture-meta.test.ts covers it.
 */
import type { SoundPreset } from './voice-master.js'
import type { Clip, LevelCheck } from './levels.js'

export type CaptureKind = 'screen' | 'camera' | 'mic' | 'system'

const NUMBERS = ['width', 'height', 'frameRate', 'aspectRatio', 'sampleRate', 'sampleSize', 'channelCount', 'latency'] as const
const BOOLEANS = ['echoCancellation', 'noiseSuppression', 'autoGainControl'] as const
const STRINGS = ['displaySurface', 'facingMode', 'resizeMode'] as const

export type TrackSettings = Partial<Record<(typeof NUMBERS)[number], number> & Record<(typeof BOOLEANS)[number], boolean> & Record<(typeof STRINGS)[number], string>>

export interface CaptureTrack { kind: CaptureKind; label: string; settings: TrackSettings }

export interface Capture {
  preset: SoundPreset
  requested: { quality: string; width: number; height: number }
  tracks: CaptureTrack[]
  /** The microphone went through the Effects chain (Standard with a noise filter); never in Voice master. */
  micEffects: boolean
  roomToneMs?: number
  master?: { file: string; sampleRate: number; bitsPerSample: number; channels: number; durationMs: number }
  levels?: { clips: Clip[]; check?: { peakDb: number | null; maxDb: number | null; clips: number; advice: LevelCheck['advice']; byDb: number } }
}

/** The keys of getSettings() this app writes down, rounded where a float would be noise. */
export function trackSettings(raw: Record<string, unknown>): TrackSettings {
  const out: Record<string, number | boolean | string> = {}
  for (const k of NUMBERS) {
    const v = raw[k]
    if (typeof v === 'number' && Number.isFinite(v)) out[k] = Math.round(v * 1000) / 1000
  }
  for (const k of BOOLEANS) if (typeof raw[k] === 'boolean') out[k] = raw[k] as boolean
  for (const k of STRINGS) if (typeof raw[k] === 'string') out[k] = (raw[k] as string).slice(0, 40)
  return out as TrackSettings
}

export function captureTrack(kind: CaptureKind, track: { label: string; getSettings(): MediaTrackSettings }): CaptureTrack {
  return { kind, label: track.label.slice(0, 200), settings: trackSettings(track.getSettings() as unknown as Record<string, unknown>) }
}

/** "The camera delivers 1280 x 720, less than 1080p asks for (1920 x 1080)." or undefined when it delivered the preset. */
export function deliveredNote(kind: CaptureKind, requested: Capture['requested'], settings: TrackSettings): string | undefined {
  const { width, height } = settings
  if (kind !== 'camera' && kind !== 'screen') return undefined
  if (typeof width !== 'number' || typeof height !== 'number') return undefined
  // Compare the shorter sides, so a portrait camera at the preset's size counts as delivering it.
  if (Math.min(width, height) >= Math.min(requested.width, requested.height)) return undefined
  const name = kind === 'camera' ? 'The camera' : 'The screen'
  return `${name} delivers ${width} x ${height}, less than ${requested.quality} asks for (${requested.width} x ${requested.height}).`
}

/** A dBFS number for JSON: rounded to a tenth, null for silence. */
export function jsonDb(db: number): number | null {
  return Number.isFinite(db) ? Math.round(db * 10) / 10 : null
}

export function checkForJson(check: LevelCheck): NonNullable<Capture['levels']>['check'] {
  return { peakDb: jsonDb(check.peakDb), maxDb: jsonDb(check.maxDb), clips: check.clips, advice: check.advice, byDb: check.byDb }
}
